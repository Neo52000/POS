/**
 * Acomptes simulés (0.6.0, E2E_MOCK) : miroir de pos_record_deposit / pos_refund_deposit /
 * pos_deposit_balances et des contrôles d'imputation de pos_finalize_sale.
 */
import { sessionDepositFigures } from '@pos/core';
import type { CheckoutPayload, DepositBalance, SessionDepositFigures } from '@pos/core';
import { ApiError } from '@/lib/apiError';
import type {
  PosDeposit,
  RecordDepositInput,
  RecordDepositResult,
  RefundDepositInput,
} from '@/types/pos';
import { MOCK_CUSTOMERS, MOCK_REGISTER } from './mockData';
import { mockSave, mockState } from './mockStore';

function available(d: PosDeposit): number {
  const st = mockState();
  const applied = st.depositApplications
    .filter((a) => a.deposit_id === d.id)
    .reduce((s, a) => s + a.amount_cents, 0);
  const refunded = st.deposits
    .filter((r) => r.refund_of_deposit_id === d.id)
    .reduce((s, r) => s + r.amount_cents, 0);
  return d.amount_cents - applied - refunded;
}

function requireOpenSession(sessionId: string) {
  const session = mockState().session;
  if (!session || session.status !== 'open' || session.id !== sessionId) {
    throw new ApiError('SESSION_NOT_OPEN', 'SESSION_NOT_OPEN', null, 409);
  }
  return session;
}

function nextNumber(): { n: number; code: string } {
  const st = mockState();
  st.depositCounter += 1;
  return {
    n: st.depositCounter,
    code: `ACP-${MOCK_REGISTER.code}-${String(st.depositCounter).padStart(6, '0')}`,
  };
}

export function mockDepositList(
  accountId: string,
  quoteId?: string | null,
  openOnly = true,
): DepositBalance[] {
  const st = mockState();
  return st.deposits
    .filter((d) => d.kind === 'deposit' && d.customer_account_id === accountId)
    .filter((d) => !quoteId || d.quote_id === quoteId)
    .map((d) => {
      const applied = st.depositApplications
        .filter((a) => a.deposit_id === d.id)
        .reduce((s, a) => s + a.amount_cents, 0);
      return {
        id: d.id,
        deposit_code: d.deposit_code,
        created_at: d.created_at,
        customer_account_id: d.customer_account_id,
        quote_id: d.quote_id,
        quote_number: d.quote_number,
        method: d.method,
        amount_cents: d.amount_cents,
        applied_cents: applied,
        refunded_cents: d.amount_cents - applied - available(d),
        available_cents: available(d),
      };
    })
    .filter((d) => !openOnly || d.available_cents > 0);
}

export function mockDepositRecord(input: RecordDepositInput): RecordDepositResult {
  const st = mockState();
  const existing = st.deposits.find((d) => d.client_deposit_id === input.client_deposit_id);
  if (existing)
    return { deposit: existing, available_cents: available(existing), idempotent_replay: true };
  const session = requireOpenSession(input.session_id);
  if (!(input.amount_cents > 0)) throw new ApiError('VALIDATION', 'VALIDATION', null, 400);
  const customer = MOCK_CUSTOMERS.find((c) => c.id === input.customer_account_id);
  const { n, code } = nextNumber();
  const deposit: PosDeposit = {
    id: crypto.randomUUID(),
    register_id: session.register_id,
    session_id: session.id,
    deposit_number: n,
    deposit_code: code,
    kind: 'deposit',
    refund_of_deposit_id: null,
    customer_account_id: input.customer_account_id,
    customer_snapshot: input.passage_contact_name
      ? { display_name: `Passage — ${input.passage_contact_name}` }
      : customer
        ? { display_name: customer.display_name, company_name: customer.company_name ?? undefined }
        : null,
    quote_id: input.quote_id ?? null,
    quote_number: input.quote_number ?? null,
    amount_cents: input.amount_cents,
    method: input.method,
    reference: input.reference ?? null,
    manual_fallback: input.manual_fallback ?? false,
    reason: null,
    client_deposit_id: input.client_deposit_id,
    created_by: st.user?.id ?? null,
    created_at: new Date().toISOString(),
  };
  st.deposits.push(deposit);
  st.events.push({
    type: 'deposit',
    payload: { deposit_code: code, amount_cents: input.amount_cents },
    at: deposit.created_at,
  });
  mockSave();
  return { deposit, available_cents: deposit.amount_cents, idempotent_replay: false };
}

export function mockDepositRefund(input: RefundDepositInput): RecordDepositResult {
  const st = mockState();
  const existing = st.deposits.find((d) => d.client_deposit_id === input.client_deposit_id);
  if (existing) {
    const origin = st.deposits.find((d) => d.id === existing.refund_of_deposit_id);
    return {
      deposit: existing,
      available_cents: origin ? available(origin) : 0,
      idempotent_replay: true,
    };
  }
  const session = requireOpenSession(input.session_id);
  const origin = st.deposits.find((d) => d.id === input.deposit_id && d.kind === 'deposit');
  if (!origin) throw new ApiError('DEPOSIT_NOT_FOUND', 'DEPOSIT_NOT_FOUND', null, 404);
  const avail = available(origin);
  if (input.amount_cents > avail) {
    throw new ApiError('DEPOSIT_INSUFFICIENT', 'DEPOSIT_INSUFFICIENT', null, 422);
  }
  const { n, code } = nextNumber();
  const refund: PosDeposit = {
    ...origin,
    id: crypto.randomUUID(),
    session_id: session.id,
    deposit_number: n,
    deposit_code: code,
    kind: 'refund',
    refund_of_deposit_id: origin.id,
    amount_cents: input.amount_cents,
    method: input.method,
    reference: input.reference ?? null,
    manual_fallback: input.manual_fallback ?? false,
    reason: input.reason,
    client_deposit_id: input.client_deposit_id,
    created_at: new Date().toISOString(),
  };
  st.deposits.push(refund);
  mockSave();
  return { deposit: refund, available_cents: avail - input.amount_cents, idempotent_replay: false };
}

/** Contrôles de pos_finalize_sale ; renvoie les imputations à inscrire après la vente. */
export function mockCheckDeposits(
  payload: CheckoutPayload,
  totalTtcCents: number,
): Array<{ deposit_id: string; amount_cents: number }> {
  const byCode = new Map<string, number>();
  for (const p of payload.payments) {
    if (p.method !== 'deposit') continue;
    if (payload.kind !== 'sale' || p.amount_cents <= 0 || !p.reference) {
      throw new ApiError('VALIDATION', 'VALIDATION', null, 400);
    }
    byCode.set(p.reference, (byCode.get(p.reference) ?? 0) + p.amount_cents);
  }
  const out: Array<{ deposit_id: string; amount_cents: number }> = [];
  let total = 0;
  for (const [code, amount] of byCode) {
    const d = mockState().deposits.find((x) => x.deposit_code === code && x.kind === 'deposit');
    if (!d) throw new ApiError('DEPOSIT_NOT_FOUND', 'DEPOSIT_NOT_FOUND', null, 404);
    if (d.customer_account_id !== payload.customer_account_id) {
      throw new ApiError('DEPOSIT_CUSTOMER_MISMATCH', 'DEPOSIT_CUSTOMER_MISMATCH', null, 422);
    }
    if (amount > available(d)) {
      throw new ApiError('DEPOSIT_INSUFFICIENT', 'DEPOSIT_INSUFFICIENT', null, 422);
    }
    total += amount;
    out.push({ deposit_id: d.id, amount_cents: amount });
  }
  if (total > 0 && total > totalTtcCents) {
    throw new ApiError('PAYMENTS_MISMATCH', 'PAYMENTS_MISMATCH', null, 422);
  }
  return out;
}

export function mockRecordApplications(
  transactionId: string,
  apps: Array<{ deposit_id: string; amount_cents: number }>,
): void {
  for (const a of apps)
    mockState().depositApplications.push({ ...a, transaction_id: transactionId });
}

export function mockSessionDepositFigures(sessionId: string): SessionDepositFigures {
  const st = mockState();
  const applied = st.transactions
    .filter((t) => t.transaction.session_id === sessionId)
    .flatMap((t) => t.payments)
    .filter((p) => p.method === 'deposit')
    .reduce((s, p) => s + Number(p.amount_cents), 0);
  return sessionDepositFigures(
    st.deposits.filter((d) => d.session_id === sessionId),
    applied,
  );
}

export function mockDepositsCashNet(sessionId: string): number {
  const f = mockSessionDepositFigures(sessionId);
  return f.cash_in_cents - f.cash_out_cents;
}
