import {
  CLOSING_REPORT_KIND,
  buildCashMovementVoucher,
  buildReport,
  changeFromPayments,
  normalizePaymentFigures,
  sessionDepositFigures,
  summarizeTickets,
} from '@pos/core';
import type { ReportFigures, ReportPayload, TicketPayload } from '@pos/core';
import { env } from '@/lib/env';
import { headerFrom } from '@/lib/ticket';
import { cachedTicketSettings } from '@/lib/ticketSettings';
import { useSessionStore } from '@/stores/sessionStore';
import type {
  PosCashMovement,
  PosClosing,
  PosDeposit,
  PosPaymentAmountCorrection,
  PosPaymentCorrection,
  PosSession,
  PosSettlementAddition,
  XReportResult,
} from '@/types/pos';

/** Version imprimée : celle de `pos_settings.software` (serveur), sinon celle de la PWA. */
function appVersion(): string {
  return cachedTicketSettings()?.software?.version ?? env.appVersion;
}

/** Caisse d'essai (`pos_registers.is_test`) : mention sur tous les rapports (0.4.0). */
function testRegister(): boolean {
  return useSessionStore.getState().register?.is_test === true;
}

function operatorName(email: string | null | undefined): string | null {
  return email ? (email.split('@')[0] ?? null) : null;
}

const movementFigure = (m: PosCashMovement) => ({
  kind: m.kind,
  amount_cents: Number(m.amount_cents),
  reason: m.reason,
  reference: m.reference,
  created_at: m.created_at,
});

/** Bon de mouvement d'espèces (0.5.0), à joindre au bordereau de remise en banque. */
export function cashMovementVoucher(
  movement: PosCashMovement,
  session: Pick<PosSession, 'session_number'> | null,
  operatorEmail?: string | null,
): ReportPayload {
  return buildCashMovementVoucher(movementFigure(movement), {
    register_code: useSessionStore.getState().register?.code ?? '',
    header: headerFrom(cachedTicketSettings()),
    session_number: session?.session_number ?? null,
    operator: operatorName(operatorEmail),
    app_version: appVersion(),
    test_register: testRegister(),
  });
}

/** Lecture X serveur (`pos_x_report`) → rapport imprimable. */
export function xReport(x: XReportResult, operatorEmail?: string | null): ReportPayload {
  return buildReport(
    {
      ...x.figures,
      payments: normalizePaymentFigures(x.figures.payments),
      payment_corrections: x.figures.payment_corrections?.items ?? null,
      payment_amount_corrections: x.figures.payment_corrections?.amounts ?? null,
      settlement_additions: x.figures.payment_corrections?.additions ?? null,
    },
    {
      kind: 'X',
      register_code: x.register_code,
      header: headerFrom(cachedTicketSettings()),
      period_start: x.session.opened_at,
      period_end: null,
      printed_at: x.generated_at,
      app_version: appVersion(),
      test_register: testRegister(),
      number: x.x_number,
      session_number: x.session.session_number,
      operator: operatorName(operatorEmail),
    },
  );
}

/** Clôture enregistrée (`pos_closings`) → rapport Z1 / Z2 / Z3 (duplicata si réimpression). */
export function closingReport(
  closing: PosClosing,
  opts: {
    registerCode: string;
    session?: PosSession | null;
    duplicate?: boolean;
    /** Mouvements d'espèces de la session (0.5.0), déjà inclus dans `expected_cash_cents`. */
    movements?: readonly PosCashMovement[];
    /** Acomptes de la session (0.6.0, hors CA) : Z1 uniquement. */
    deposits?: readonly PosDeposit[];
    /** Corrections de moyen de paiement (0.8.0), déjà incluses dans `expected_cash_cents`. */
    corrections?: readonly PosPaymentCorrection[];
    /** Montants encaissés différents du ticket (0.9.0), hors chiffre d'affaires. */
    amountCorrections?: readonly PosPaymentAmountCorrection[];
    /** Carte et chèques sans ticket (0.10.0), hors chiffre d'affaires. */
    additions?: readonly PosSettlementAddition[];
  },
): ReportPayload {
  const session = opts.session && opts.session.id === closing.session_id ? opts.session : null;
  const payments = normalizePaymentFigures(closing.payments_breakdown);
  const appliedCents = payments
    .filter((p) => p.method === 'deposit')
    .reduce((sum, p) => sum + p.amount_cents, 0);
  const deposits =
    closing.period_type === 'daily' && ((opts.deposits?.length ?? 0) > 0 || appliedCents !== 0)
      ? sessionDepositFigures(opts.deposits ?? [], appliedCents)
      : null;
  const figures: ReportFigures = {
    txn_count: Number(closing.txn_count),
    first_ticket_number: closing.first_ticket_number,
    last_ticket_number: closing.last_ticket_number,
    total_ht_cents: Number(closing.total_ht_cents),
    total_vat_cents: Number(closing.total_vat_cents),
    total_ttc_cents: Number(closing.total_ttc_cents),
    refunds_ttc_cents: Number(closing.refunds_ttc_cents),
    vat_breakdown: closing.vat_breakdown ?? [],
    payments,
    // Règlements = montants remis : le rendu déduit permet d'afficher les espèces nettes.
    change_cents: changeFromPayments(payments, Number(closing.total_ttc_cents)),
    grand_total_perpetual_cents: Number(closing.grand_total_perpetual_cents),
    // Z1 0.4.0 : trous hors ligne non résolus (absent des clôtures antérieures).
    ...(closing.offline_gaps
      ? {
          offline_gaps: {
            count: Number(closing.offline_gaps.count),
            chain_breaks: Number(closing.offline_gaps.chain_breaks ?? 0),
          },
        }
      : {}),
    ...(session && session.expected_cash_cents != null
      ? {
          cash: {
            opening_float_cents: session.opening_float_cents,
            expected_cash_cents: session.expected_cash_cents,
            counted_cash_cents: session.counted_cash_cents,
            variance_cents: session.variance_cents,
            ...(opts.movements && opts.movements.length > 0
              ? { movements: opts.movements.map(movementFigure) }
              : {}),
          },
        }
      : {}),
    ...(deposits ? { deposits } : {}),
    ...(closing.period_type === 'daily' && opts.corrections && opts.corrections.length > 0
      ? { payment_corrections: [...opts.corrections] }
      : {}),
    ...(closing.period_type === 'daily' &&
    opts.amountCorrections &&
    opts.amountCorrections.length > 0
      ? { payment_amount_corrections: [...opts.amountCorrections] }
      : {}),
    ...(closing.period_type === 'daily' && opts.additions && opts.additions.length > 0
      ? { settlement_additions: [...opts.additions] }
      : {}),
  };
  return buildReport(figures, {
    kind: CLOSING_REPORT_KIND[closing.period_type],
    register_code: opts.registerCode,
    header: headerFrom(cachedTicketSettings()),
    period_start: closing.period_start,
    period_end: closing.period_end,
    printed_at: opts.duplicate ? new Date().toISOString() : closing.created_at,
    app_version: appVersion(),
    test_register: testRegister(),
    number: closing.closing_number,
    session_number: session?.session_number ?? null,
    hash: closing.hash,
    duplicate: opts.duplicate === true,
  });
}

/** Lecture X du mode formation : tickets locaux uniquement, marquée « FORMATION ». */
export function trainingXReport(
  tickets: TicketPayload[],
  opts: { registerCode: string; startedAt: string | null; operatorEmail?: string | null },
): ReportPayload {
  const now = new Date().toISOString();
  return buildReport(summarizeTickets(tickets), {
    kind: 'X',
    register_code: opts.registerCode,
    header: headerFrom(cachedTicketSettings()),
    period_start: opts.startedAt ?? now,
    period_end: null,
    printed_at: now,
    app_version: appVersion(),
    test_register: testRegister(),
    operator: operatorName(opts.operatorEmail),
    training: true,
  });
}
