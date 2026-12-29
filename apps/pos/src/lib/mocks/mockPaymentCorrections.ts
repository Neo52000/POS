import {
  CORRECTABLE_METHODS,
  correctionsCashNet,
  SETTLEMENT_ADDITION_NATURES,
  settlementOperations,
  type SettlementAdditionNature,
  type SettlementCheckMethod,
  type SettlementOperation,
} from '@pos/core';
import type {
  CorrectPaymentAmountResult,
  CorrectPaymentMethodResult,
  PosPaymentAmountCorrection,
  PosPaymentCorrection,
  PosSession,
  PosSettlementAddition,
  SettlementAdditionResult,
  TransactionFull,
} from '@/types/pos';
import { isSessionStale } from '@/lib/sessionStale';
import { mockSave, mockState } from './mockStore';

const REFERENCE_REQUIRED = ['cheque', 'gift_ucia', 'transfer'];

export function mockSessionCorrections(sessionId: string): PosPaymentCorrection[] {
  return mockState().paymentCorrections.filter((c) => c.session_id === sessionId);
}

export function mockSessionAmountCorrections(sessionId: string): PosPaymentAmountCorrection[] {
  return mockState().paymentAmountCorrections.filter((c) => c.session_id === sessionId);
}

export function mockSessionSettlementAdditions(sessionId: string): PosSettlementAddition[] {
  return mockState().settlementAdditions.filter((a) => a.session_id === sessionId);
}

/** Effet des corrections sur les espèces attendues, comme le serveur. */
export function mockCorrectionsCashNet(sessionId: string): number {
  return correctionsCashNet(mockSessionCorrections(sessionId));
}

/** Règlement d'une session ouverte, corrections appliquées : contrôles communs aux deux RPC. */
function correctableOperation(
  paymentId: unknown,
):
  | { error: string }
  | { session: PosSession; full: TransactionFull; operation: SettlementOperation } {
  const st = mockState();
  const full = st.transactions.find((t) => t.payments.some((p) => p.id === paymentId));
  if (!full) return { error: 'VALIDATION' };
  const session = st.session;
  if (!session || session.status !== 'open' || session.id !== full.transaction.session_id) {
    return { error: 'SESSION_NOT_OPEN' };
  }
  const operation = settlementOperations(
    full.payments.map((p) => ({
      ...p,
      ticket_number: full.transaction.ticket_number,
      kind: full.transaction.kind,
      change_cents: Number(full.transaction.change_cents ?? 0),
      business_at: full.transaction.business_at,
    })),
    mockSessionCorrections(session.id),
    [],
    mockSessionAmountCorrections(session.id),
  ).find((o) => o.id === paymentId);
  if (!operation || operation.lock) return { error: 'PAYMENT_NOT_CORRECTABLE' };
  return { session, full, operation };
}

/** `pos_correct_payment_method` : mêmes contrôles et même ordre que la RPC SQL. */
export function mockCorrectPayment(
  params: Record<string, unknown>,
): CorrectPaymentMethodResult | { error: string } {
  const st = mockState();
  const clientId = String(params['p_client_correction_id'] ?? '');
  const to = String(params['p_to_method'] ?? '');
  const reason = String(params['p_reason'] ?? '').trim();
  const reference = String(params['p_reference'] ?? '').trim() || null;
  if (!clientId) return { error: 'VALIDATION' };
  const existing = st.paymentCorrections.find((c) => c.client_correction_id === clientId);
  if (existing) return { correction: existing, idempotent_replay: true };
  if (
    !(CORRECTABLE_METHODS as readonly string[]).includes(to) ||
    !reason ||
    reason.length > 200 ||
    (reference?.length ?? 0) > 60 ||
    (REFERENCE_REQUIRED.includes(to) && !reference)
  ) {
    return { error: 'VALIDATION' };
  }
  const target = correctableOperation(params['p_payment_id']);
  if ('error' in target) return target;
  const { session, full, operation } = target;
  if (operation.method === to) return { error: 'VALIDATION' };

  const correction: PosPaymentCorrection = {
    id: crypto.randomUUID(),
    seq: st.paymentCorrections.length + 1,
    register_id: session.register_id,
    session_id: session.id,
    transaction_id: full.transaction.id,
    payment_id: operation.id,
    ticket_number: full.transaction.ticket_number,
    from_method: operation.method,
    to_method: to,
    amount_cents: operation.amount_cents,
    reason,
    reference,
    client_correction_id: clientId,
    created_by: st.user?.id ?? null,
    created_at: new Date().toISOString(),
  };
  st.paymentCorrections.push(correction);
  st.events.push({ type: 'payment_correction', payload: correction, at: correction.created_at });
  mockSave();
  return { correction, idempotent_replay: false };
}

/** `pos_correct_payment_amount` : mêmes contrôles et même ordre que la RPC SQL. */
export function mockCorrectAmount(
  params: Record<string, unknown>,
): CorrectPaymentAmountResult | { error: string } {
  const st = mockState();
  const clientId = String(params['p_client_correction_id'] ?? '');
  const amount = Number(params['p_amount_cents'] ?? 0);
  const reason = String(params['p_reason'] ?? '').trim();
  if (!clientId) return { error: 'VALIDATION' };
  const existing = st.paymentAmountCorrections.find((c) => c.client_correction_id === clientId);
  if (existing) return { correction: existing, idempotent_replay: true };
  if (!Number.isInteger(amount) || amount === 0 || !reason || reason.length > 200) {
    return { error: 'VALIDATION' };
  }
  const target = correctableOperation(params['p_payment_id']);
  if ('error' in target) return target;
  const { session, full, operation } = target;
  if (operation.method === 'cash') return { error: 'PAYMENT_NOT_CORRECTABLE' };
  if (
    Math.sign(amount) !== Math.sign(operation.amount_cents) ||
    amount === operation.amount_cents
  ) {
    return { error: 'VALIDATION' };
  }

  const correction: PosPaymentAmountCorrection = {
    id: crypto.randomUUID(),
    seq: st.paymentAmountCorrections.length + 1,
    register_id: session.register_id,
    session_id: session.id,
    transaction_id: full.transaction.id,
    payment_id: operation.id,
    ticket_number: full.transaction.ticket_number,
    method: operation.method,
    from_amount_cents: operation.amount_cents,
    to_amount_cents: amount,
    reason,
    client_correction_id: clientId,
    created_by: st.user?.id ?? null,
    created_at: new Date().toISOString(),
  };
  st.paymentAmountCorrections.push(correction);
  st.events.push({
    type: 'payment_amount_correction',
    payload: correction,
    at: correction.created_at,
  });
  mockSave();
  return { correction, idempotent_replay: false };
}

function pushAddition(
  session: PosSession,
  row: Pick<
    PosSettlementAddition,
    | 'method'
    | 'nature'
    | 'amount_cents'
    | 'reason'
    | 'reference'
    | 'cancels_addition_id'
    | 'client_addition_id'
  >,
): SettlementAdditionResult {
  const st = mockState();
  const addition: PosSettlementAddition = {
    id: crypto.randomUUID(),
    seq: st.settlementAdditions.length + 1,
    register_id: session.register_id,
    session_id: session.id,
    ...row,
    created_by: st.user?.id ?? null,
    created_at: new Date().toISOString(),
  };
  st.settlementAdditions.push(addition);
  st.events.push({ type: 'settlement_addition', payload: addition, at: addition.created_at });
  mockSave();
  return { addition, idempotent_replay: false };
}

/** `pos_add_settlement_operation` : carte ou chèque sans ticket, session ouverte uniquement. */
export function mockAddSettlementOperation(
  params: Record<string, unknown>,
): SettlementAdditionResult | { error: string } {
  const st = mockState();
  const clientId = String(params['p_client_addition_id'] ?? '');
  if (!clientId) return { error: 'VALIDATION' };
  const existing = st.settlementAdditions.find((a) => a.client_addition_id === clientId);
  if (existing) return { addition: existing, idempotent_replay: true };
  const method = params['p_method'] as SettlementCheckMethod;
  const nature = params['p_nature'] as SettlementAdditionNature;
  const amount = Number(params['p_amount_cents'] ?? 0);
  const reason = String(params['p_reason'] ?? '').trim();
  const reference = String(params['p_reference'] ?? '').trim();
  if (
    !['cb', 'cheque'].includes(method) ||
    !SETTLEMENT_ADDITION_NATURES.includes(nature) ||
    !Number.isInteger(amount) ||
    amount === 0 ||
    (nature === 'vente_sans_ticket' && amount < 0) ||
    (nature === 'regularisation' && amount > 0) ||
    !reason ||
    reason.length > 200 ||
    reference.length > 60 ||
    (method === 'cheque' && !reference)
  ) {
    return { error: 'VALIDATION' };
  }
  const session = st.session;
  if (!session || session.status !== 'open' || session.id !== params['p_session_id']) {
    return { error: 'SESSION_NOT_OPEN' };
  }
  if (nature === 'vente_sans_ticket' && !isSessionStale(session.opened_at)) {
    return { error: 'VALIDATION' };
  }
  return pushAddition(session, {
    method,
    nature,
    amount_cents: amount,
    reason,
    reference: reference || null,
    cancels_addition_id: null,
    client_addition_id: clientId,
  });
}

/** `pos_cancel_settlement_addition` : ligne inverse liée, une seule fois par ajout. */
export function mockCancelSettlementAddition(
  params: Record<string, unknown>,
): SettlementAdditionResult | { error: string } {
  const st = mockState();
  const clientId = String(params['p_client_addition_id'] ?? '');
  const reason = String(params['p_reason'] ?? '').trim();
  if (!clientId || !reason || reason.length > 200) return { error: 'VALIDATION' };
  const target = st.settlementAdditions.find((a) => a.id === params['p_addition_id']);
  if (!target) return { error: 'NOT_FOUND' };
  if (target.cancels_addition_id) return { error: 'VALIDATION' };
  const done = st.settlementAdditions.find((a) => a.cancels_addition_id === target.id);
  if (done) return { addition: done, idempotent_replay: true };
  const session = st.session;
  if (!session || session.status !== 'open' || session.id !== target.session_id) {
    return { error: 'SESSION_NOT_OPEN' };
  }
  return pushAddition(session, {
    method: target.method,
    nature: target.nature,
    amount_cents: -target.amount_cents,
    reason,
    reference: target.reference,
    cancels_addition_id: target.id,
    client_addition_id: clientId,
  });
}
