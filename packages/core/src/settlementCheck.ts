/**
 * Contrôle des règlements à la clôture : la carte bancaire et les chèques enregistrés en caisse
 * doivent correspondre à ce que la banque encaissera (télécollecte du TPE, chèques du tiroir).
 *
 * Le TPE et le tiroir vivent hors de la caisse : une vente passée sur le TPE sans ticket, ou un
 * moyen de paiement mal choisi, n'apparaît qu'au rapprochement bancaire, une fois le Z figé. Le
 * contrôle se fait donc avant la clôture, tant qu'un ticket manquant peut encore être saisi.
 *
 * Attendu d'une session = règlements des tickets (un remboursement est négatif) + acomptes versés
 * − acomptes remboursés, par moyen. Les acomptes sont hors chiffre d'affaires mais passent bien
 * par le TPE ou le tiroir.
 */
import { PAYMENT_METHOD_LABELS } from './cart.js';
import type { DepositRecordFigure } from './deposit.js';
import { formatEurCents } from './money.js';

/** Moyens rapprochés d'un encaissement bancaire à la clôture. */
export const SETTLEMENT_CHECK_METHODS = ['cb', 'cheque'] as const;
export type SettlementCheckMethod = (typeof SETTLEMENT_CHECK_METHODS)[number];

/** Ce que l'opérateur relève : total de la télécollecte du TPE, total des chèques du tiroir. */
export const SETTLEMENT_CHECK_SOURCES: Readonly<Record<SettlementCheckMethod, string>> = {
  cb: 'TPE',
  cheque: 'tiroir',
};

export interface SettlementExpected {
  method: SettlementCheckMethod;
  /** Montant net attendu (remboursements déduits). */
  amount_cents: number;
  /** Nombre d'opérations (règlements et acomptes, remboursements compris). */
  count: number;
}

export type SettlementExpectedByMethod = Readonly<
  Record<SettlementCheckMethod, SettlementExpected>
>;

/** Attendu carte et chèques d'une session, à partir de ses règlements et de ses acomptes. */
export function settlementExpected(
  payments: ReadonlyArray<{ method: string; amount_cents: number }>,
  deposits: ReadonlyArray<DepositRecordFigure> = [],
): SettlementExpectedByMethod {
  const out: Record<SettlementCheckMethod, SettlementExpected> = {
    cb: { method: 'cb', amount_cents: 0, count: 0 },
    cheque: { method: 'cheque', amount_cents: 0, count: 0 },
  };
  const isChecked = (m: string): m is SettlementCheckMethod =>
    (SETTLEMENT_CHECK_METHODS as readonly string[]).includes(m);
  for (const p of payments) {
    if (!isChecked(p.method)) continue;
    out[p.method].amount_cents += Number(p.amount_cents);
    out[p.method].count += 1;
  }
  for (const d of deposits) {
    if (!isChecked(d.method)) continue;
    const amount = Math.abs(Number(d.amount_cents));
    if (d.kind === 'deposit') out[d.method].amount_cents += amount;
    else if (d.kind === 'refund') out[d.method].amount_cents -= amount;
    else continue;
    out[d.method].count += 1;
  }
  return out;
}

export interface SettlementCheck {
  method: SettlementCheckMethod;
  expected_cents: number;
  /** Montant relevé par l'opérateur (TPE, tiroir). */
  declared_cents: number;
  /** Relevé − attendu, comme l'écart de caisse : positif = la banque encaisse plus que la caisse. */
  variance_cents: number;
}

export function settlementCheck(
  expected: Pick<SettlementExpected, 'method' | 'amount_cents'>,
  declaredCents: number,
): SettlementCheck {
  return {
    method: expected.method,
    expected_cents: expected.amount_cents,
    declared_cents: declaredCents,
    variance_cents: declaredCents - expected.amount_cents,
  };
}

export function hasSettlementVariance(checks: readonly SettlementCheck[]): boolean {
  return checks.some((c) => c.variance_cents !== 0);
}

/**
 * Trace du contrôle, conservée dans les notes de la session (`pos_sessions.notes`) :
 * « Contrôle règlements : Carte bancaire caisse 60,40 € / TPE 160,40 € (écart 100,00 €) ; … ».
 */
export function settlementCheckNote(
  checks: readonly SettlementCheck[],
  reason?: string | null,
): string {
  const parts = checks.map(
    (c) =>
      `${PAYMENT_METHOD_LABELS[c.method]} caisse ${formatEurCents(c.expected_cents)} / ` +
      `${SETTLEMENT_CHECK_SOURCES[c.method]} ${formatEurCents(c.declared_cents)} ` +
      `(écart ${formatEurCents(c.variance_cents)})`,
  );
  const motive = reason?.trim();
  return `Contrôle règlements : ${parts.join(' ; ')}${motive ? `. Motif : ${motive}` : ''}`;
}
