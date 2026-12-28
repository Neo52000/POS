/**
 * Corrections de règlement. Moyen de paiement (0.8.0) : carte encaissée mais « espèces » choisi en
 * caisse, chèque saisi en carte… Le ticket et son paiement sont immuables : la correction est une
 * écriture additive (`pos_payment_corrections`), motivée et tracée au JET, tant que la session est
 * ouverte. Elle ne touche ni le chiffre d'affaires, ni la TVA : elle déplace un montant d'un moyen
 * à l'autre pour le contrôle carte / chèques et les espèces attendues du tiroir.
 * Montant encaissé (0.9.0) : montant mal tapé sur le TPE, chèque d'un autre montant. Même principe
 * (`pos_payment_amount_corrections`) : le ticket garde son montant, le montant réellement encaissé
 * est tracé à côté et sert au contrôle carte / chèques.
 */
import { formatEurCents } from './money.js';
import { formatParisDateTime } from './report.js';
import type { ReportRow } from './report.js';
import { PAYMENT_METHOD_LABELS, isPaymentMethod } from './cart.js';

const methodLabel = (method: string): string =>
  isPaymentMethod(method) ? PAYMENT_METHOD_LABELS[method] : method;

/** Moyens qu'une correction peut désigner (un acompte utilisé n'en est pas un). */
export const CORRECTABLE_METHODS = ['cb', 'cash', 'cheque', 'gift_ucia', 'transfer'] as const;
export type CorrectableMethod = (typeof CORRECTABLE_METHODS)[number];

export interface PaymentCorrectionFigure {
  ticket_number: number | string | null;
  from_method: string;
  to_method: string;
  /** Montant signé, net du rendu de monnaie (négatif sur un remboursement). */
  amount_cents: number;
  reason: string;
  reference?: string | null;
  created_at: string;
}

export interface PaymentCorrectionRecord extends PaymentCorrectionFigure {
  payment_id: string;
  /** Ordre d'écriture : la dernière correction d'un paiement est en vigueur. */
  seq: number;
}

export interface PaymentAmountCorrectionFigure {
  ticket_number: number | string | null;
  /** Moyen en vigueur au moment de la correction. */
  method: string;
  /** Montants signés (négatifs sur un remboursement). */
  from_amount_cents: number;
  to_amount_cents: number;
  reason: string;
  created_at: string;
}

export interface PaymentAmountCorrectionRecord extends PaymentAmountCorrectionFigure {
  payment_id: string;
  /** Ordre d'écriture : la dernière correction d'un paiement est en vigueur. */
  seq: number;
}

export interface SettlementPaymentRecord {
  id: string;
  transaction_id: string;
  method: string;
  amount_cents: number;
  reference?: string | null;
  manual_fallback?: boolean | null;
  tpe_response?: unknown;
  ticket_number: number | string | null;
  kind: string;
  change_cents: number;
  business_at: string;
}

export interface SettlementDepositRecord {
  id: string;
  kind: string;
  method: string;
  amount_cents: number;
  deposit_code: string;
  reference?: string | null;
  created_at: string;
}

export type SettlementOperationLock = 'deposit' | 'tpe_confirmed' | 'zero_amount';

/** Une opération encaissée (ou remboursée) pendant la session, sous son moyen en vigueur. */
export interface SettlementOperation {
  id: string;
  source: 'payment' | 'deposit';
  at: string;
  /** « Ticket n°123 », « Acompte AC-… ». */
  label: string;
  /** Montant encaissé en vigueur, signé, net du rendu de monnaie. */
  amount_cents: number;
  /** Montant du ticket, signé, net du rendu de monnaie. */
  original_amount_cents: number;
  original_method: string;
  method: string;
  reference: string | null;
  tpe_confirmed: boolean;
  manual_fallback: boolean;
  /** Moyen différent de celui du ticket. */
  corrected: boolean;
  /** Montant encaissé différent de celui du ticket. */
  amount_corrected: boolean;
  /** Raison pour laquelle le règlement n'est pas corrigeable, `null` sinon. */
  lock: SettlementOperationLock | null;
}

export function isTpeConfirmed(
  p: Pick<SettlementPaymentRecord, 'method' | 'manual_fallback' | 'tpe_response'>,
): boolean {
  const r = p.tpe_response as { status?: unknown } | null | undefined;
  return p.method === 'cb' && !p.manual_fallback && r?.status === 'approved';
}

/**
 * Montant net de chaque paiement : le rendu de monnaie s'impute sur les espèces, du plus gros
 * paiement au plus petit (à égalité, par identifiant). Même règle que la fonction SQL
 * `pos_payment_current_amount` : les deux doivent évoluer ensemble.
 */
function netAmounts(payments: readonly SettlementPaymentRecord[]): Map<string, number> {
  const net = new Map(payments.map((p) => [p.id, Number(p.amount_cents)]));
  const cash = payments
    .filter((p) => p.method === 'cash' && Number(p.amount_cents) > 0)
    .sort((a, b) => Number(b.amount_cents) - Number(a.amount_cents) || (a.id < b.id ? -1 : 1));
  const change = new Map<string, number>();
  for (const p of cash) {
    const left = change.get(p.transaction_id) ?? Math.max(0, Number(p.change_cents));
    const used = Math.min(left, Number(p.amount_cents));
    net.set(p.id, Number(p.amount_cents) - used);
    change.set(p.transaction_id, left - used);
  }
  return net;
}

/** Dernière correction de chaque paiement (`seq` le plus grand). */
function lastByPayment<T extends { payment_id: string; seq: number }>(
  corrections: readonly T[],
): Map<string, T> {
  const last = new Map<string, T>();
  for (const c of corrections) {
    const seen = last.get(c.payment_id);
    if (!seen || Number(c.seq) > Number(seen.seq)) last.set(c.payment_id, c);
  }
  return last;
}

/** Toutes les opérations d'une session, corrections appliquées, dans l'ordre chronologique. */
export function settlementOperations(
  payments: readonly SettlementPaymentRecord[],
  corrections: readonly PaymentCorrectionRecord[] = [],
  deposits: readonly SettlementDepositRecord[] = [],
  amountCorrections: readonly PaymentAmountCorrectionRecord[] = [],
): SettlementOperation[] {
  const net = netAmounts(payments);
  const lastMethod = lastByPayment(corrections);
  const lastAmount = lastByPayment(amountCorrections);

  const out: SettlementOperation[] = payments.map((p) => {
    const original = net.get(p.id) ?? Number(p.amount_cents);
    const a = lastAmount.get(p.id);
    const amount = a ? Number(a.to_amount_cents) : original;
    const c = lastMethod.get(p.id);
    const method = c?.to_method ?? p.method;
    const confirmed = isTpeConfirmed(p);
    let lock: SettlementOperationLock | null = null;
    if (p.method === 'deposit') lock = 'deposit';
    else if (confirmed) lock = 'tpe_confirmed';
    else if (original === 0) lock = 'zero_amount';
    return {
      id: p.id,
      source: 'payment',
      at: p.business_at,
      label: `${p.kind === 'refund' ? 'Remboursement' : 'Ticket'} n°${p.ticket_number ?? '-'}`,
      amount_cents: amount,
      original_amount_cents: original,
      original_method: p.method,
      method,
      reference: (c ? c.reference : p.reference) || null,
      tpe_confirmed: confirmed,
      manual_fallback: p.manual_fallback === true,
      corrected: method !== p.method,
      amount_corrected: amount !== original,
      lock,
    };
  });

  for (const d of deposits) {
    if (d.kind !== 'deposit' && d.kind !== 'refund') continue;
    const absolute = Math.abs(Number(d.amount_cents));
    const amount = d.kind === 'refund' ? -absolute : absolute;
    out.push({
      id: d.id,
      source: 'deposit',
      at: d.created_at,
      label: `${d.kind === 'refund' ? 'Remboursement acompte' : 'Acompte'} ${d.deposit_code}`,
      amount_cents: amount,
      original_amount_cents: amount,
      original_method: d.method,
      method: d.method,
      reference: d.reference || null,
      tpe_confirmed: false,
      manual_fallback: false,
      corrected: false,
      amount_corrected: false,
      lock: 'deposit',
    });
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export type VarianceHintKind = 'wrong_method_elsewhere' | 'wrong_method_here' | 'double_debit';

export interface VarianceHint {
  kind: VarianceHintKind;
  operation: SettlementOperation;
}

/**
 * Opérations dont le montant explique à lui seul l'écart d'un moyen :
 * - la banque encaisse plus : opération saisie sous un autre moyen, ou débitée deux fois ;
 * - la banque encaisse moins : opération saisie sous ce moyen mais réglée autrement.
 */
export function varianceHints(
  operations: readonly SettlementOperation[],
  method: string,
  varianceCents: number,
): VarianceHint[] {
  if (varianceCents === 0) return [];
  const hints: VarianceHint[] = [];
  for (const o of operations) {
    if (o.method === method) {
      if (o.amount_cents === -varianceCents)
        hints.push({ kind: 'wrong_method_here', operation: o });
      else if (o.amount_cents === varianceCents && varianceCents > 0)
        hints.push({ kind: 'double_debit', operation: o });
    } else if (o.amount_cents === varianceCents && o.lock === null) {
      hints.push({ kind: 'wrong_method_elsewhere', operation: o });
    }
  }
  return hints;
}

/** Effet net des corrections sur les espèces du tiroir. */
export function correctionsCashNet(
  corrections: ReadonlyArray<
    Pick<PaymentCorrectionFigure, 'from_method' | 'to_method' | 'amount_cents'>
  >,
): number {
  return corrections.reduce((sum, c) => {
    const amount = Number(c.amount_cents);
    return sum + (c.to_method === 'cash' ? amount : 0) - (c.from_method === 'cash' ? amount : 0);
  }, 0);
}

/** Lignes « Corrections de moyen de paiement » d'un rapport X / Z1. */
export function paymentCorrectionRows(
  corrections: readonly PaymentCorrectionFigure[],
): ReportRow[] {
  const rows: ReportRow[] = [];
  for (const c of corrections) {
    rows.push({
      label: `${formatParisDateTime(c.created_at).slice(-5)} Ticket n°${c.ticket_number ?? '-'}`,
      value: formatEurCents(Number(c.amount_cents)),
    });
    rows.push({
      label: `  ${methodLabel(c.from_method)} vers ${methodLabel(c.to_method)}`,
    });
    const detail = [c.reason, c.reference ? `réf. ${c.reference}` : null]
      .filter(Boolean)
      .join(' · ');
    if (detail) rows.push({ label: `  ${detail}` });
  }
  return rows;
}

/** Lignes « Corrections de montant encaissé » d'un rapport X / Z1. */
export function paymentAmountCorrectionRows(
  corrections: readonly PaymentAmountCorrectionFigure[],
): ReportRow[] {
  const rows: ReportRow[] = [];
  let net = 0;
  for (const c of corrections) {
    const from = Number(c.from_amount_cents);
    const to = Number(c.to_amount_cents);
    net += to - from;
    rows.push({
      label: `${formatParisDateTime(c.created_at).slice(-5)} Ticket n°${c.ticket_number ?? '-'}`,
      value: formatEurCents(to - from),
    });
    rows.push({
      label: `  ${methodLabel(c.method)} : ${formatEurCents(from)} vers ${formatEurCents(to)}`,
    });
    rows.push({ label: `  ${c.reason}` });
  }
  if (rows.length > 0)
    rows.push({ label: 'Écart avec les tickets', value: formatEurCents(net), bold: true });
  return rows;
}
