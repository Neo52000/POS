import { describe, expect, it } from 'vitest';

import {
  correctionsCashNet,
  paymentAmountCorrectionRows,
  settlementOperations,
  varianceHints,
  type PaymentAmountCorrectionRecord,
  type PaymentCorrectionRecord,
  type SettlementPaymentRecord,
  settlementAdditionRows,
  type SettlementAdditionRecord,
} from './paymentCorrection.js';
import { formatEurCents } from './money.js';
import { buildReport, type ReportFigures } from './report.js';
import { settlementExpected } from './settlementCheck.js';

const pay = (
  id: string,
  patch: Partial<SettlementPaymentRecord> = {},
): SettlementPaymentRecord => ({
  id,
  transaction_id: `t-${id}`,
  method: 'cb',
  amount_cents: 1000,
  reference: null,
  manual_fallback: false,
  tpe_response: null,
  ticket_number: 12,
  kind: 'sale',
  change_cents: 0,
  business_at: '2026-12-28T09:00:00.000Z',
  ...patch,
});

const amt = (
  payment_id: string,
  seq: number,
  from: number,
  to: number,
): PaymentAmountCorrectionRecord => ({
  payment_id,
  seq,
  ticket_number: 12,
  method: 'cb',
  from_amount_cents: from,
  to_amount_cents: to,
  reason: 'Montant erroné tapé sur le TPE',
  created_at: '2026-12-28T17:05:00.000Z',
});

const cor = (
  payment_id: string,
  seq: number,
  from_method: string,
  to_method: string,
  amount_cents: number,
): PaymentCorrectionRecord => ({
  payment_id,
  seq,
  ticket_number: 12,
  from_method,
  to_method,
  amount_cents,
  reason: 'Erreur de moyen de paiement',
  reference: null,
  created_at: '2026-12-28T17:05:00.000Z',
});

describe('corrections de moyen de paiement', () => {
  it('liste chaque opération : rendu déduit, remboursement négatif, acompte verrouillé', () => {
    const ops = settlementOperations(
      [
        pay('b', { method: 'cash', amount_cents: 2000, change_cents: 782 }),
        pay('a', { kind: 'refund', amount_cents: -500, business_at: '2026-12-28T08:00:00.000Z' }),
      ],
      [],
      [
        {
          id: 'd',
          kind: 'refund',
          method: 'cb',
          amount_cents: 300,
          deposit_code: 'ACP-C1-000001',
          created_at: '2026-12-28T10:00:00.000Z',
        },
      ],
    );
    expect(ops.map((o) => [o.label, o.method, o.amount_cents, o.lock])).toEqual([
      ['Remboursement n°12', 'cb', -500, null],
      ['Ticket n°12', 'cash', 1218, null],
      ['Remboursement acompte ACP-C1-000001', 'cb', -300, 'deposit'],
    ]);
    expect(settlementExpected(ops).cb).toEqual({ method: 'cb', amount_cents: -800, count: 2 });
  });

  it('impute le rendu une seule fois sur les espèces d’un ticket à plusieurs paiements', () => {
    const t = { transaction_id: 't', method: 'cash', change_cents: 1200 };
    const ops = settlementOperations([
      pay('x', { ...t, amount_cents: 500 }),
      pay('y', { ...t, amount_cents: 1000 }),
    ]);
    expect(Object.fromEntries(ops.map((o) => [o.id, o.amount_cents]))).toEqual({ x: 300, y: 0 });
    expect(ops.find((o) => o.id === 'y')?.lock).toBe('zero_amount');
  });

  it('applique la dernière correction et permet le retour au moyen d’origine', () => {
    const p = [pay('a', { method: 'cash', amount_cents: 218 })];
    const one = settlementOperations(p, [cor('a', 1, 'cash', 'cb', 218)])[0]!;
    expect([one.method, one.original_method, one.corrected]).toEqual(['cb', 'cash', true]);
    const back = settlementOperations(p, [
      cor('a', 2, 'cb', 'cash', 218),
      cor('a', 1, 'cash', 'cb', 218),
    ])[0]!;
    expect([back.method, back.corrected]).toEqual(['cash', false]);
  });

  it('verrouille un paiement confirmé par le TPE, pas une saisie manuelle', () => {
    const ops = settlementOperations([
      pay('a', { tpe_response: { status: 'approved' } }),
      pay('b', { tpe_response: { status: 'approved' }, manual_fallback: true }),
    ]);
    expect(ops.map((o) => o.lock)).toEqual(['tpe_confirmed', null]);
  });

  it('propose les opérations qui expliquent l’écart, dans les deux sens', () => {
    const ops = settlementOperations([
      pay('esp', { method: 'cash', amount_cents: 218 }),
      pay('cb', { amount_cents: 218 }),
      pay('autre', { amount_cents: 999 }),
    ]);
    const hints = (v: number) => varianceHints(ops, 'cb', v).map((h) => [h.kind, h.operation.id]);
    expect(hints(218)).toEqual([
      ['wrong_method_elsewhere', 'esp'],
      ['double_debit', 'cb'],
    ]);
    expect(hints(-218)).toEqual([['wrong_method_here', 'cb']]);
    expect(hints(0)).toEqual([]);
  });

  it('calcule l’effet sur les espèces et l’imprime au rapport', () => {
    const list = [cor('a', 1, 'cash', 'cb', 218), cor('b', 2, 'cheque', 'cash', 1000)];
    expect(correctionsCashNet(list)).toBe(782);
    const figures: ReportFigures = {
      txn_count: 1,
      first_ticket_number: 12,
      last_ticket_number: 12,
      total_ht_cents: 182,
      total_vat_cents: 36,
      total_ttc_cents: 218,
      refunds_ttc_cents: 0,
      vat_breakdown: [],
      payments: [{ method: 'cash', amount_cents: 218, count: 1 }],
      cash: { opening_float_cents: 10000, expected_cash_cents: 10000 },
      payment_corrections: [cor('a', 1, 'cash', 'cb', 218)],
    };
    const meta = {
      kind: 'X' as const,
      register_code: 'C1',
      header: { company_name: 'P', address_lines: [], siret: '1', vat_number: 'FR1' },
      period_start: '2026-12-28T07:00:00.000Z',
      period_end: null,
      printed_at: '2026-12-28T18:00:00.000Z',
      app_version: '0.8.0',
    };
    const lines = (f: ReportFigures) =>
      buildReport(f, meta).sections.flatMap((s) => s.rows.map((r) => `${s.title}|${r.label}`));
    const out = lines(figures);
    expect(out.some((l) => l.endsWith('|Corrections de règlement'))).toBe(true);
    expect(out).toContain('Corrections de moyen de paiement|18:05 Ticket n°12');
    expect(out.join()).toContain('vers');
    expect(lines({ ...figures, payment_corrections: null }).join()).not.toContain('orrections');
  });

  it('applique le dernier montant encaissé et garde celui du ticket', () => {
    const ops = settlementOperations(
      [
        pay('a', { method: 'cb', amount_cents: 1700 }),
        pay('b', { method: 'cheque', amount_cents: 1000 }),
      ],
      [],
      [],
      [amt('a', 3, 1900, 1918), amt('a', 1, 1700, 1900)],
    );
    expect(ops.find((o) => o.id === 'a')).toMatchObject({
      amount_cents: 1918,
      original_amount_cents: 1700,
      amount_corrected: true,
      corrected: false,
      lock: null,
    });
    expect(ops.find((o) => o.id === 'b')).toMatchObject({
      amount_cents: 1000,
      original_amount_cents: 1000,
      amount_corrected: false,
    });
    expect(settlementExpected(ops).cb.amount_cents).toBe(1918);
    expect(varianceHints(ops, 'cb', -1918).map((h) => h.operation.id)).toEqual(['a']);
  });

  it('un montant ramené à celui du ticket n’est plus signalé', () => {
    const [op] = settlementOperations(
      [pay('a')],
      [],
      [],
      [amt('a', 1, 1000, 1200), amt('a', 2, 1200, 1000)],
    );
    expect(op).toMatchObject({ amount_cents: 1000, amount_corrected: false });
  });

  it('imprime les corrections de montant et leur écart cumulé', () => {
    const rows = paymentAmountCorrectionRows([amt('a', 1, 1700, 1918), amt('b', 2, 1000, 900)]);
    expect(rows).toHaveLength(7);
    expect(rows[0]?.label).toContain('Ticket n°12');
    expect(rows[1]?.label).toContain('vers');
    expect(rows[6]).toMatchObject({ value: formatEurCents(118), bold: true });
    expect(paymentAmountCorrectionRows([])).toEqual([]);
  });
});

const add = (
  id: string,
  seq: number,
  amount_cents: number,
  extra: Partial<SettlementAdditionRecord> = {},
): SettlementAdditionRecord => ({
  id,
  seq,
  method: 'cb',
  nature: 'hors_vente',
  amount_cents,
  reason: 'Facture réglée sur le TPE',
  created_at: '2026-12-29T15:00:00Z',
  ...extra,
});

describe('opérations ajoutées au contrôle', () => {
  it('entre dans l’attendu de son moyen, avec son signe', () => {
    const ops = settlementOperations(
      [pay('a')],
      [],
      [],
      [],
      [
        add('x', 1, 2500),
        add('y', 2, -300, { nature: 'regularisation' }),
        add('z', 3, 4000, { method: 'cheque', reference: '0012345' }),
      ],
    );
    const expected = settlementExpected(ops);
    expect(expected.cb).toMatchObject({ amount_cents: 1000 + 2500 - 300, count: 3 });
    expect(expected.cheque).toMatchObject({ amount_cents: 4000, count: 1 });
    expect(ops.find((o) => o.id === 'x')).toMatchObject({
      source: 'addition',
      label: 'Encaissement hors vente',
      lock: 'addition',
    });
  });

  it('un ajout annulé et son annulation ne sont plus à pointer', () => {
    const ops = settlementOperations(
      [],
      [],
      [],
      [],
      [add('x', 1, 2500), add('y', 2, -2500, { cancels_addition_id: 'x' })],
    );
    expect(ops).toEqual([]);
  });

  it('n’est jamais proposé comme cause d’un écart', () => {
    const ops = settlementOperations([], [], [], [], [add('x', 1, 2500)]);
    expect(varianceHints(ops, 'cb', 2500)).toEqual([]);
    expect(varianceHints(ops, 'cb', -2500)).toEqual([]);
  });

  it('imprime chaque ajout, annulation comprise, et le total', () => {
    const rows = settlementAdditionRows([
      add('x', 1, 2500, { reference: 'F-12' }),
      add('y', 2, -2500, { cancels_addition_id: 'x', reason: 'Saisi deux fois' }),
    ]);
    expect(rows).toHaveLength(7);
    expect(rows[2]?.label).toContain('réf. F-12');
    expect(rows[4]?.label).toContain('Annulation : Encaissement hors vente');
    expect(rows[6]).toMatchObject({ value: formatEurCents(0), bold: true });
    expect(settlementAdditionRows([])).toEqual([]);
  });
});
