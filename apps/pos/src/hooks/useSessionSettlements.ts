import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import type { PosPayment } from '@/types/pos';

export const SESSION_SETTLEMENTS_KEY = 'session-settlements';

/** Règlement d'un ticket de la session (moyen + montant ; négatif sur un remboursement). */
export type SessionSettlement = Pick<PosPayment, 'transaction_id' | 'method' | 'amount_cents'>;

/** `in.(…)` par lots : une session chargée ne doit pas dépasser la longueur d'URL de PostgREST. */
const ID_CHUNK = 100;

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
    queryFn: async (): Promise<SessionSettlement[]> => {
      const txns = await supabase
        .from('pos_transactions')
        .select('id')
        .eq('session_id', sessionId ?? '');
      if (txns.error) throw new Error(txns.error.message);
      const ids = ((txns.data ?? []) as Array<{ id: string }>).map((t) => t.id);
      const out: SessionSettlement[] = [];
      for (let i = 0; i < ids.length; i += ID_CHUNK) {
        const { data, error } = await supabase
          .from('pos_payments')
          .select('transaction_id, method, amount_cents')
          .in('transaction_id', ids.slice(i, i + ID_CHUNK));
        if (error) throw new Error(error.message);
        for (const p of (data ?? []) as SessionSettlement[]) {
          out.push({ ...p, amount_cents: Number(p.amount_cents) });
        }
      }
      return out;
    },
  });
}
