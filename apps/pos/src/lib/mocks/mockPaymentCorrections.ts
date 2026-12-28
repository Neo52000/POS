import { CORRECTABLE_METHODS, correctionsCashNet, settlementOperations } from '@pos/core';
import type { PosPaymentCorrection, CorrectPaymentMethodResult } from '@/types/pos';
import { mockSave, mockState } from './mockStore';

const REFERENCE_REQUIRED = ['cheque', 'gift_ucia', 'transfer'];

export function mockSessionCorrections(sessionId: string): PosPaymentCorrection[] {
  return mockState().paymentCorrections.filter((c) => c.session_id === sessionId);
}

/** Effet des corrections sur les espèces attendues, comme le serveur. */
export function mockCorrectionsCashNet(sessionId: string): number {
  return correctionsCashNet(mockSessionCorrections(sessionId));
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
  const full = st.transactions.find((t) => t.payments.some((p) => p.id === params['p_payment_id']));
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
  ).find((o) => o.id === params['p_payment_id']);
  if (!operation || operation.lock) return { error: 'PAYMENT_NOT_CORRECTABLE' };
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
