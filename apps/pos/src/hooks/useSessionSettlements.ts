import { useQuery } from '@tanstack/react-query';
import { fetchSessionTicketIds, fetchTicketPayments } from '@/lib/ticketPayments';
import type { TicketPayment } from '@/lib/ticketPayments';

export const SESSION_SETTLEMENTS_KEY = 'session-settlements';

/** Règlement d'un ticket de la session (moyen + montant ; négatif sur un remboursement). */
export type SessionSettlement = TicketPayment;

/**
 * Règlements de tous les tickets d'une session (`pos_transactions` puis `pos_payments`, lecture
 * RLS), pour le contrôle carte et chèques avant la clôture. Lecture seule : contrairement à
 * `pos_x_report`, rien n'est tracé au JET. Toujours relu à l'affichage (`staleTime` 0) : un
 * ticket saisi pour corriger un écart doit apparaître au retour sur l'écran de clôture.
 */
export function useSessionSettlements(sessionId: string | null | undefined) {
  return useQuery({
    queryKey: [SESSION_SETTLEMENTS_KEY, sessionId],
    enabled: !!sessionId,
    staleTime: 0,
    queryFn: async (): Promise<SessionSettlement[]> =>
      fetchTicketPayments(await fetchSessionTicketIds(sessionId ?? '')),
  });
}
