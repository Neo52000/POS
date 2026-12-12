/**
 * Acomptes (0.6.0) côté PWA : reçu thermique, facture d'acompte A4, lecture des acomptes d'une
 * session (rapport Z1 relu). Opérations hors chiffre d'affaires (voir `@pos/core` deposit).
 */
import { buildDepositReceipt, buildDepositReceiptHtml, depositMethodLabel } from '@pos/core';
import type { InvoiceParty, ReportPayload } from '@pos/core';
import { env } from '@/lib/env';
import { headerFrom } from '@/lib/ticket';
import { cachedTicketSettings } from '@/lib/ticketSettings';
import { useSessionStore } from '@/stores/sessionStore';
import type { PosDeposit } from '@/types/pos';

export interface DepositPrintContext {
  /** Code de l'acompte d'origine (remboursement). */
  refundOfCode?: string | null;
  quoteTotalTtcCents?: number | null;
  availableCents?: number | null;
  sessionNumber?: number | null;
  operatorEmail?: string | null;
  duplicate?: boolean;
}

function customerName(d: PosDeposit): string | null {
  const s = d.customer_snapshot;
  return s ? s.company_name || s.display_name || null : null;
}

/** Reçu d'acompte / de remboursement imprimé par le pont (format ReportPayload). */
export function depositReceipt(d: PosDeposit, ctx: DepositPrintContext = {}): ReportPayload {
  const register = useSessionStore.getState().register;
  return buildDepositReceipt(
    {
      deposit_code: d.deposit_code,
      kind: d.kind,
      refund_of_code: ctx.refundOfCode ?? null,
      created_at: d.created_at,
      amount_cents: Number(d.amount_cents),
      method: d.method,
      reference: d.reference,
      customer_name: customerName(d),
      quote_number: d.quote_number,
      quote_total_ttc_cents: ctx.quoteTotalTtcCents ?? null,
      available_cents: ctx.availableCents ?? null,
      reason: d.reason,
    },
    {
      register_code: register?.code ?? '',
      header: headerFrom(cachedTicketSettings()),
      session_number: ctx.sessionNumber ?? null,
      operator: ctx.operatorEmail ? (ctx.operatorEmail.split('@')[0] ?? null) : null,
      app_version: cachedTicketSettings()?.software?.version ?? env.appVersion,
      test_register: register?.is_test === true,
      duplicate: ctx.duplicate,
    },
  );
}

/** Destinataire de la facture d'acompte : snapshot client figé à l'encaissement. */
export function depositParty(d: PosDeposit): InvoiceParty | null {
  const s = d.customer_snapshot;
  if (!s) return null;
  const passage = (s.display_name ?? '').startsWith('Passage — ');
  return {
    name: passage
      ? (s.display_name ?? '').slice('Passage — '.length)
      : s.company_name || s.display_name || 'Client',
    address_lines: [],
    ...(s.siret ? { siret: s.siret } : {}),
    ...(s.vat_number ? { vat_number: s.vat_number } : {}),
  };
}

/** Facture d'acompte (ou reçu de remboursement) A4, HTML autonome. */
export function depositInvoiceHtml(d: PosDeposit, ctx: DepositPrintContext = {}): string {
  return buildDepositReceiptHtml(
    {
      deposit_code: d.deposit_code,
      kind: d.kind,
      ...(ctx.refundOfCode ? { refund_of_code: ctx.refundOfCode } : {}),
      created_at: d.created_at,
      amount_cents: Number(d.amount_cents),
      method_label: depositMethodLabel(d.method),
      reference: d.reference,
      quote_number: d.quote_number,
      quote_total_ttc_cents: ctx.quoteTotalTtcCents ?? null,
      register_code: useSessionStore.getState().register?.code ?? '',
      ...(ctx.operatorEmail ? { cashier_name: ctx.operatorEmail.split('@')[0] ?? '' } : {}),
      header: headerFrom(cachedTicketSettings()),
    },
    depositParty(d),
  );
}
