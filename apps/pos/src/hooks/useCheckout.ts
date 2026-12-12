import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { CheckoutPayload, TicketPayload } from '@pos/core';
import { ApiError, describeApiError, isNetworkError } from '@/lib/apiError';
import { isOffline } from '@/lib/connectivity';
import { saveReceipt } from '@/lib/db';
import { edge } from '@/lib/edge';
import type { PosCheckoutResult } from '@/lib/edge';
import { enqueueSale, queueOfflineSale } from '@/lib/offlineQueue';
import type { ProvisionalTicketContext } from '@/lib/ticket';
import { buildTrainingTicket } from '@/lib/training';
import { isTrainingActive } from '@/stores/trainingStore';
import { TODAY_TICKETS_KEY } from './useTodayTickets';

function hasCapturedCb(payload: CheckoutPayload): boolean {
  return payload.payments.some((p) => p.method === 'cb' && p.manual_fallback !== true);
}

/** Imputation d'acompte (0.6.0) : le solde est contrôlé par le serveur, jamais hors ligne. */
function hasDeposit(payload: CheckoutPayload): boolean {
  return payload.payments.some((p) => p.method === 'deposit');
}

export interface CheckoutRequest {
  payload: CheckoutPayload;
  /** Contexte du ticket provisoire (utilisé seulement si la vente part en file hors ligne). */
  context: ProvisionalTicketContext;
}

export type CheckoutOutcome =
  | { status: 'recorded'; result: PosCheckoutResult; ticket: TicketPayload }
  | {
      status: 'queued';
      ticket: TicketPayload;
      provisionalRef: string;
      /** `offline` : caisse déjà hors ligne ; `network` : échec réseau pendant l'envoi. */
      reason: 'offline' | 'network';
    }
  /** Mode formation : ticket local « FORMATION », rien n'est envoyé au serveur. */
  | { status: 'training'; ticket: TicketPayload };

/**
 * Envoi d'une vente / d'un remboursement à `pos-checkout`.
 * - Hors ligne : la vente part en file (`offline_queued: true`, référence `OFF-…`), ticket provisoire.
 * - En ligne, échec NETWORK/TIMEOUT : bascule hors ligne et même traitement (même `client_txn_id`,
 *   `business_at` inchangé) ; le rejeu est idempotent côté serveur.
 * - Remboursement : jamais hors ligne (refus serveur). Seul cas mis en file : remboursement CB déjà
 *   crédité par le TPE puis échec réseau (`QUEUED_AFTER_CB`), marqué `deferred_capture` pour que le
 *   serveur l'accepte dans la fenêtre hors ligne (72 h) et le rattache à la session ouverte.
 * - Toute opération dont la CB est déjà captée et qui part en file porte `deferred_capture: true`.
 * Les limites hors ligne sont ignorées si une CB a déjà été débitée (la vente doit être tracée).
 * - Imputation d'acompte (0.6.0) : en ligne uniquement (solde vérifié par le serveur), sauf CB
 *   déjà captée dans la même vente (la vente doit alors être tracée et part en file).
 */
export async function submitCheckout({
  payload,
  context,
}: CheckoutRequest): Promise<CheckoutOutcome> {
  if (isTrainingActive()) {
    return { status: 'training', ticket: buildTrainingTicket(payload, context) };
  }
  const captured = hasCapturedCb(payload);
  const deferred: CheckoutPayload = captured ? { ...payload, deferred_capture: true } : payload;
  if (isOffline()) {
    if (payload.kind === 'refund') {
      throw new ApiError('OFFLINE_FORBIDDEN', 'Remboursement impossible hors ligne');
    }
    if (hasDeposit(payload) && !captured) {
      throw new ApiError('OFFLINE_FORBIDDEN', 'Imputation d’acompte impossible hors ligne');
    }
    const q = await queueOfflineSale(deferred, context, { force: captured });
    return {
      status: 'queued',
      ticket: q.ticket,
      provisionalRef: q.provisionalRef,
      reason: 'offline',
    };
  }
  try {
    const result = await edge.checkout(payload);
    void saveReceipt(result.transaction.id, result.ticket).catch(() => undefined);
    return { status: 'recorded', result, ticket: result.ticket };
  } catch (e) {
    if (!isNetworkError(e)) throw e;
    if (payload.kind === 'refund') {
      if (!captured) throw e;
      await enqueueSale(deferred, { error: describeApiError(e) });
      throw new ApiError('QUEUED_AFTER_CB', undefined, { client_txn_id: payload.client_txn_id });
    }
    // Acompte sans CB captée : rien n'est débité, la vente est reprise une fois le réseau revenu.
    if (hasDeposit(payload) && !captured) throw e;
    const q = await queueOfflineSale(deferred, context, {
      force: captured,
      error: describeApiError(e),
    });
    return {
      status: 'queued',
      ticket: q.ticket,
      provisionalRef: q.provisionalRef,
      reason: 'network',
    };
  }
}

export function useCheckout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: submitCheckout,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: TODAY_TICKETS_KEY });
      void qc.invalidateQueries({ queryKey: ['products'] });
    },
  });
}
