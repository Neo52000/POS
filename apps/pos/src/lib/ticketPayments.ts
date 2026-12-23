import { supabase } from '@/lib/supabase';
import type { PosPayment } from '@/types/pos';

/** Règlement d'un ticket (moyen + montant ; négatif sur un remboursement). */
export type TicketPayment = Pick<PosPayment, 'transaction_id' | 'method' | 'amount_cents'>;

/** `in.(…)` par lots : une journée chargée ne doit pas dépasser la longueur d'URL de PostgREST. */
const ID_CHUNK = 100;

/** Règlements des tickets donnés (`pos_payments`, lecture RLS). Lève si un lot échoue. */
export async function fetchTicketPayments(ids: readonly string[]): Promise<TicketPayment[]> {
  const out: TicketPayment[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await supabase
      .from('pos_payments')
      .select('transaction_id, method, amount_cents')
      .in('transaction_id', ids.slice(i, i + ID_CHUNK));
    if (error) throw new Error(error.message);
    for (const p of (data ?? []) as TicketPayment[]) {
      out.push({ ...p, amount_cents: Number(p.amount_cents) });
    }
  }
  return out;
}

/**
 * Tickets d'une session, lus par id croissant jusqu'à une page vide : PostgREST plafonne chaque
 * réponse. Reprise après le dernier id (et non par décalage) : un ticket créé pendant la lecture
 * ne peut pas faire compter un autre deux fois.
 */
export async function fetchSessionTicketIds(sessionId: string): Promise<string[]> {
  const ids: string[] = [];
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const { data, error } = await supabase
      .from('pos_transactions')
      .select('id')
      .eq('session_id', sessionId)
      .gt('id', after)
      .order('id')
      .limit(1000);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as Array<{ id: string }>;
    const last = page[page.length - 1];
    if (!last) return ids;
    for (const t of page) ids.push(t.id);
    after = last.id;
  }
}
