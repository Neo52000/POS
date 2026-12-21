import { describe, expect, it } from 'vitest';

import {
  hasSettlementVariance,
  settlementCheck,
  settlementCheckNote,
  settlementExpected,
} from './settlementCheck.js';

const plain = (s: string): string => s.replace(/[\u00a0\u202f]/g, ' ');

describe('settlementExpected', () => {
  it('additionne carte et chèques, ignore les autres moyens', () => {
    const e = settlementExpected([
      { method: 'cb', amount_cents: 3000 },
      { method: 'cb', amount_cents: 540 },
      { method: 'cash', amount_cents: 5000 },
      { method: 'cheque', amount_cents: 11000 },
      { method: 'deposit', amount_cents: 2000 },
      { method: 'transfer', amount_cents: 900 },
    ]);
    expect(e.cb).toEqual({ method: 'cb', amount_cents: 3540, count: 2 });
    expect(e.cheque).toEqual({ method: 'cheque', amount_cents: 11000, count: 1 });
  });

  it('déduit un remboursement carte (règlement négatif)', () => {
    const e = settlementExpected([
      { method: 'cb', amount_cents: 4304 },
      { method: 'cb', amount_cents: -429 },
    ]);
    expect(e.cb).toEqual({ method: 'cb', amount_cents: 3875, count: 2 });
  });

  it('ajoute les acomptes versés et retire les acomptes remboursés', () => {
    const e = settlementExpected(
      [{ method: 'cb', amount_cents: 1000 }],
      [
        { kind: 'deposit', method: 'cb', amount_cents: 10000 },
        { kind: 'refund', method: 'cb', amount_cents: 2500 },
        { kind: 'deposit', method: 'cheque', amount_cents: 6000 },
        { kind: 'deposit', method: 'cash', amount_cents: 5000 },
      ],
    );
    expect(e.cb).toEqual({ method: 'cb', amount_cents: 8500, count: 3 });
    expect(e.cheque).toEqual({ method: 'cheque', amount_cents: 6000, count: 1 });
  });

  it('session sans carte ni chèque : attendu nul', () => {
    const e = settlementExpected([{ method: 'cash', amount_cents: 1030 }]);
    expect(e.cb.amount_cents).toBe(0);
    expect(e.cb.count).toBe(0);
    expect(e.cheque.amount_cents).toBe(0);
  });
});

describe('settlementCheck', () => {
  it('écart = relevé − attendu', () => {
    const c = settlementCheck({ method: 'cb', amount_cents: 6040 }, 16040);
    expect(c.variance_cents).toBe(10000);
    expect(hasSettlementVariance([c])).toBe(true);
  });

  it('aucun écart quand le TPE et la caisse concordent', () => {
    const c = settlementCheck({ method: 'cb', amount_cents: 6040 }, 6040);
    expect(c.variance_cents).toBe(0);
    expect(hasSettlementVariance([c])).toBe(false);
  });

  it('une carte encaissée sans aucun ticket carte ressort en écart', () => {
    const c = settlementCheck({ method: 'cb', amount_cents: 0 }, 8997);
    expect(c.variance_cents).toBe(8997);
  });
});

describe('settlementCheckNote', () => {
  it('trace chaque moyen et le motif', () => {
    const note = settlementCheckNote(
      [
        settlementCheck({ method: 'cb', amount_cents: 6040 }, 16040),
        settlementCheck({ method: 'cheque', amount_cents: 0 }, 0),
      ],
      '  acompte commande web  ',
    );
    expect(plain(note)).toBe(
      'Contrôle règlements : Carte bancaire caisse 60,40 € / TPE 160,40 € (écart 100,00 €) ; ' +
        'Chèque caisse 0,00 € / tiroir 0,00 € (écart 0,00 €). Motif : acompte commande web',
    );
  });

  it('sans motif quand tout concorde', () => {
    const note = settlementCheckNote([settlementCheck({ method: 'cb', amount_cents: 500 }, 500)]);
    expect(plain(note)).toBe(
      'Contrôle règlements : Carte bancaire caisse 5,00 € / TPE 5,00 € (écart 0,00 €)',
    );
  });
});
