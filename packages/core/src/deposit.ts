/**
 * Acomptes (0.6.0) : encaissement hors chiffre d'affaires d'une avance sur un devis, puis
 * imputation sur la vente du solde par le moyen de paiement `deposit` (référence = code ACP).
 *
 * Livraison de biens : la TVA est exigible à la livraison (art. 269-2-a CGI). L'acompte n'a donc
 * ni ticket, ni TVA, ni grand total perpétuel ; il entre dans les règlements du jour (rapprochement
 * TPE) et, en espèces, dans les espèces attendues du tiroir. La vente du solde porte la totalité
 * du chiffre d'affaires et de la TVA.
 */
import { PAYMENT_METHOD_LABELS } from './cart.js';
import { formatEurCents } from './money.js';
import { REPORT_PAYLOAD_VERSION, formatParisDateTime } from './report.js';
import type { ReportPayload, ReportRow } from './report.js';
import { SOFTWARE_NAME } from './ticket.js';
import type { TicketHeader } from './ticket.js';

/** Moyens acceptés pour verser ou rembourser un acompte (`pos_deposits.method`). */
export const DEPOSIT_METHODS = ['cb', 'cash', 'cheque', 'transfer'] as const;
export type DepositMethod = (typeof DEPOSIT_METHODS)[number];

export function isDepositMethod(v: unknown): v is DepositMethod {
  return typeof v === 'string' && (DEPOSIT_METHODS as readonly string[]).includes(v);
}

export function depositMethodLabel(method: string): string {
  return isDepositMethod(method) ? PAYMENT_METHOD_LABELS[method] : method;
}

/** Code imprimé : `ACP-<caisse>-<nnnnnn>` (attribué par le serveur). */
export const DEPOSIT_CODE_RE = /^ACP-.+-\d{6,}$/;

/** Taux d'acompte proposé par défaut (modifiable à la saisie). */
export const DEFAULT_DEPOSIT_RATE = 0.3;

/** Acompte proposé : `rate` du total, arrondi à l'euro supérieur, jamais au-delà du total. */
export function suggestedDepositCents(totalTtcCents: number, rate = DEFAULT_DEPOSIT_RATE): number {
  if (!Number.isFinite(totalTtcCents) || totalTtcCents <= 0) return 0;
  const raw = Math.ceil((totalTtcCents * rate) / 100) * 100;
  return Math.min(Math.max(raw, 100), Math.round(totalTtcCents));
}

/** Acompte avec son solde (`pos_deposit_balances`). */
export interface DepositBalance {
  id: string;
  deposit_code: string;
  created_at: string;
  customer_account_id: string;
  quote_id: string | null;
  quote_number: string | null;
  method: string;
  amount_cents: number;
  applied_cents: number;
  refunded_cents: number;
  available_cents: number;
}

export interface DepositAllocation {
  deposit_code: string;
  amount_cents: number;
}

/**
 * Imputation automatique sur une vente : les acomptes du devis d'abord (puis les autres), du plus
 * ancien au plus récent, sans dépasser `totalTtcCents` (un acompte ne se rend jamais en monnaie).
 */
export function allocateDeposits(
  deposits: readonly DepositBalance[],
  totalTtcCents: number,
  quoteId?: string | null,
): DepositAllocation[] {
  let remaining = Math.max(0, Math.round(totalTtcCents));
  const ordered = [...deposits]
    .filter((d) => d.available_cents > 0)
    .sort((a, b) => {
      const qa = quoteId && a.quote_id === quoteId ? 0 : 1;
      const qb = quoteId && b.quote_id === quoteId ? 0 : 1;
      return qa - qb || a.created_at.localeCompare(b.created_at);
    });
  const out: DepositAllocation[] = [];
  for (const d of ordered) {
    if (remaining <= 0) break;
    const amount = Math.min(d.available_cents, remaining);
    out.push({ deposit_code: d.deposit_code, amount_cents: amount });
    remaining -= amount;
  }
  return out;
}

export interface DepositFigureByMethod {
  method: string;
  amount_cents: number;
  count?: number;
}

/** Agrégats d'acomptes d'une session (`pos_session_deposit_figures`, X et JET session_close). */
export interface SessionDepositFigures {
  received: DepositFigureByMethod[];
  refunded: DepositFigureByMethod[];
  /** Acomptes imputés sur les ventes de la session (moyen `deposit`). */
  applied_cents: number;
  cash_in_cents: number;
  cash_out_cents: number;
}

/** Acompte individuel (`pos_deposits`), pour recalculer les agrégats côté PWA (Z1 relu). */
export interface DepositRecordFigure {
  kind: 'deposit' | 'refund' | string;
  method: string;
  amount_cents: number;
}

export function sessionDepositFigures(
  records: readonly DepositRecordFigure[],
  appliedCents: number,
): SessionDepositFigures {
  const group = (kind: string): DepositFigureByMethod[] => {
    const m = new Map<string, DepositFigureByMethod>();
    for (const r of records) {
      if (r.kind !== kind) continue;
      const e = m.get(r.method) ?? { method: r.method, amount_cents: 0, count: 0 };
      e.amount_cents += Math.abs(Number(r.amount_cents));
      e.count = (e.count ?? 0) + 1;
      m.set(r.method, e);
    }
    return [...m.values()].sort((a, b) => a.method.localeCompare(b.method));
  };
  const cash = (kind: string): number =>
    records
      .filter((r) => r.kind === kind && r.method === 'cash')
      .reduce((s, r) => s + Math.abs(Number(r.amount_cents)), 0);
  return {
    received: group('deposit'),
    refunded: group('refund'),
    applied_cents: appliedCents,
    cash_in_cents: cash('deposit'),
    cash_out_cents: cash('refund'),
  };
}

export function hasDepositActivity(d: SessionDepositFigures | null | undefined): boolean {
  return !!d && (d.received.length > 0 || d.refunded.length > 0 || d.applied_cents !== 0);
}

/** Section « Acomptes (hors CA) » d'un rapport X / Z1. */
export function depositReportRows(d: SessionDepositFigures): ReportRow[] {
  const rows: ReportRow[] = [];
  const sum = (l: readonly DepositFigureByMethod[]) => l.reduce((s, x) => s + x.amount_cents, 0);
  for (const r of d.received) {
    rows.push({
      label: `Versés ${depositMethodLabel(r.method)}${r.count != null ? ` (${r.count})` : ''}`,
      value: formatEurCents(r.amount_cents),
    });
  }
  for (const r of d.refunded) {
    rows.push({
      label: `Remboursés ${depositMethodLabel(r.method)}${r.count != null ? ` (${r.count})` : ''}`,
      value: formatEurCents(-r.amount_cents),
    });
  }
  rows.push({
    label: 'Encaissé net (hors CA)',
    value: formatEurCents(sum(d.received) - sum(d.refunded)),
    bold: true,
  });
  rows.push({ label: 'Imputés sur ventes', value: formatEurCents(d.applied_cents) });
  return rows;
}

export interface DepositReceiptFigure {
  deposit_code: string;
  kind: 'deposit' | 'refund';
  refund_of_code?: string | null;
  created_at: string;
  amount_cents: number;
  method: string;
  reference?: string | null;
  customer_name?: string | null;
  quote_number?: string | null;
  quote_total_ttc_cents?: number | null;
  /** Solde restant de l'acompte après l'opération. */
  available_cents?: number | null;
  reason?: string | null;
}

export interface DepositReceiptContext {
  register_code: string;
  header: TicketHeader;
  session_number?: number | null;
  operator?: string | null;
  app_version: string;
  test_register?: boolean;
  training?: boolean;
  duplicate?: boolean;
}

/**
 * Reçu d'acompte imprimé (thermique). Transmis au pont au format `ReportPayload` (kind `X`, comme
 * le bon de mouvement d'espèces) ; « Document non fiscal — hors chiffre d'affaires ».
 */
export function buildDepositReceipt(
  d: DepositReceiptFigure,
  ctx: DepositReceiptContext,
): ReportPayload {
  const refund = d.kind === 'refund';
  const ident: ReportRow[] = [
    { label: 'N°', value: d.deposit_code, bold: true },
    { label: 'Caisse', value: ctx.register_code },
  ];
  if (ctx.session_number != null)
    ident.push({ label: 'Session', value: `n°${ctx.session_number}` });
  ident.push({ label: 'Date', value: formatParisDateTime(d.created_at) });
  if (ctx.operator) ident.push({ label: 'Vendeur', value: ctx.operator });

  const detail: ReportRow[] = [];
  if (d.customer_name) detail.push({ label: 'Client', value: d.customer_name });
  if (d.quote_number) detail.push({ label: 'Devis', value: d.quote_number });
  if (d.quote_total_ttc_cents)
    detail.push({ label: 'Total devis TTC', value: formatEurCents(d.quote_total_ttc_cents) });
  if (refund && d.refund_of_code) detail.push({ label: 'Acompte', value: d.refund_of_code });
  detail.push({
    label: refund ? 'Remboursé' : 'Acompte versé',
    value: formatEurCents(refund ? -Math.abs(d.amount_cents) : Math.abs(d.amount_cents)),
    bold: true,
  });
  detail.push({ label: 'Règlement', value: depositMethodLabel(d.method) });
  if (d.reference) detail.push({ label: 'Référence', value: d.reference });
  if (refund && d.reason) detail.push({ label: 'Motif', value: d.reason });
  if (d.available_cents != null)
    detail.push({ label: 'Solde disponible', value: formatEurCents(d.available_cents) });

  const footer = [
    "Document non fiscal : hors chiffre d'affaires.",
    refund
      ? 'Remboursement du solde non imputé de l’acompte.'
      : 'Acompte déduit de la facture du solde (TVA exigible à la livraison).',
  ];
  if (!refund) footer.push('À conserver et présenter lors du règlement du solde.');
  if (ctx.training) footer.push('MODE FORMATION - SANS VALEUR');
  if (ctx.test_register) footer.push("CAISSE D'ESSAI - HORS EXPLOITATION");

  return {
    version: REPORT_PAYLOAD_VERSION,
    kind: 'X',
    title: refund ? "REMBOURSEMENT D'ACOMPTE" : "REÇU D'ACOMPTE",
    subtitle: 'Document non fiscal',
    register_code: ctx.register_code,
    header: ctx.header,
    printed_at: d.created_at,
    sections: [{ rows: ident }, { title: refund ? 'Remboursement' : 'Acompte', rows: detail }],
    footer,
    ...(ctx.training ? { training: true } : {}),
    ...(ctx.duplicate ? { duplicate: true } : {}),
    software: SOFTWARE_NAME,
    app_version: ctx.app_version,
  };
}
