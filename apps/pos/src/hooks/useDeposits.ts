import { useQuery } from '@tanstack/react-query';
import { edge } from '@/lib/edge';
import { supabase } from '@/lib/supabase';
import type { PosDeposit } from '@/types/pos';

export const DEPOSITS_KEY = 'deposits';

/** Acomptes ouverts (solde > 0) d'un client (`pos-deposit` list, 0.6.0). */
export function useCustomerDeposits(accountId: string | null, enabled = true) {
  return useQuery({
    queryKey: [DEPOSITS_KEY, 'customer', accountId],
    queryFn: () => edge.depositList(accountId as string, { openOnly: true }),
    enabled: !!accountId && enabled,
    staleTime: 10_000,
  });
}

/** Acomptes versés / remboursés d'une session (`pos_deposits`, lecture RLS) : rapport Z1 relu. */
export function useSessionDeposits(sessionId: string | null | undefined) {
  return useQuery({
    queryKey: [DEPOSITS_KEY, 'session', sessionId],
    enabled: !!sessionId,
    queryFn: async (): Promise<PosDeposit[]> => {
      const { data, error } = await supabase
        .from('pos_deposits')
        .select('*')
        .eq('session_id', sessionId ?? '')
        .order('created_at', { ascending: true });
      if (error) throw new Error(error.message);
      return ((data ?? []) as PosDeposit[]).map((d) => ({
        ...d,
        amount_cents: Number(d.amount_cents),
      }));
    },
  });
}
