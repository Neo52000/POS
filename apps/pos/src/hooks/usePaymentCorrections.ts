import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import type {
  PosPaymentAmountCorrection,
  PosPaymentCorrection,
  PosSettlementAddition,
} from '@/types/pos';

export const PAYMENT_CORRECTIONS_KEY = 'payment-corrections';
export const PAYMENT_AMOUNT_CORRECTIONS_KEY = 'payment-amount-corrections';
export const SETTLEMENT_ADDITIONS_KEY = 'settlement-additions';

/** Table absente : PWA publiée avant la migration (0.8.0 ou 0.9.0). Aucune correction n'a pu être écrite. */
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

/** Corrections de montant encaissé d'une session (0.9.0), dans l'ordre d'écriture. */
export function useSessionPaymentAmountCorrections(sessionId: string | null | undefined) {
  return useQuery({
    queryKey: [PAYMENT_AMOUNT_CORRECTIONS_KEY, sessionId],
    enabled: !!sessionId,
    staleTime: 0,
    queryFn: async (): Promise<PosPaymentAmountCorrection[]> => {
      const { data, error } = await supabase
        .from('pos_payment_amount_corrections')
        .select('*')
        .eq('session_id', sessionId ?? '')
        .order('seq', { ascending: true });
      if (error) {
        if (MISSING_TABLE_CODES.includes(error.code)) return [];
        throw new Error(error.message);
      }
      return ((data ?? []) as PosPaymentAmountCorrection[]).map((c) => ({
        ...c,
        seq: Number(c.seq),
        from_amount_cents: Number(c.from_amount_cents),
        to_amount_cents: Number(c.to_amount_cents),
      }));
    },
  });
}

/** Opérations ajoutées au contrôle carte et chèques d'une session (0.10.0), dans l'ordre d'écriture. */
export function useSessionSettlementAdditions(sessionId: string | null | undefined) {
  return useQuery({
    queryKey: [SETTLEMENT_ADDITIONS_KEY, sessionId],
    enabled: !!sessionId,
    staleTime: 0,
    queryFn: async (): Promise<PosSettlementAddition[]> => {
      const { data, error } = await supabase
        .from('pos_settlement_additions')
        .select('*')
        .eq('session_id', sessionId ?? '')
        .order('seq', { ascending: true });
      if (error) {
        if (MISSING_TABLE_CODES.includes(error.code)) return [];
        throw new Error(error.message);
      }
      return ((data ?? []) as PosSettlementAddition[]).map((a) => ({
        ...a,
        seq: Number(a.seq),
        amount_cents: Number(a.amount_cents),
      }));
    },
  });
}
