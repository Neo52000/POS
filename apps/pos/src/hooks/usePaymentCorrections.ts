import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import type { PosPaymentCorrection } from '@/types/pos';

export const PAYMENT_CORRECTIONS_KEY = 'payment-corrections';

/** Table absente : PWA publiée avant la migration 0.8.0. Aucune correction n'a pu être écrite. */
const MISSING_TABLE_CODES = ['PGRST205', '42P01'];

/** Corrections de moyen de paiement d'une session (lecture RLS), dans l'ordre d'écriture. */
export function useSessionPaymentCorrections(sessionId: string | null | undefined) {
  return useQuery({
    queryKey: [PAYMENT_CORRECTIONS_KEY, sessionId],
    enabled: !!sessionId,
    staleTime: 0,
    queryFn: async (): Promise<PosPaymentCorrection[]> => {
      const { data, error } = await supabase
        .from('pos_payment_corrections')
        .select('*')
        .eq('session_id', sessionId ?? '')
        .order('seq', { ascending: true });
      if (error) {
        if (MISSING_TABLE_CODES.includes(error.code)) return [];
        throw new Error(error.message);
      }
      return ((data ?? []) as PosPaymentCorrection[]).map((c) => ({
        ...c,
        seq: Number(c.seq),
        amount_cents: Number(c.amount_cents),
      }));
    },
  });
}
