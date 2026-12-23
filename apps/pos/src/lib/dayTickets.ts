import { supabase } from '@/lib/supabase';
import type { PosTransaction } from '@/types/pos';

/**
 * Tickets d'une date métier d'une caisse, du plus récent au plus ancien (`pos_today_transactions`).
 * PostgREST plafonne chaque réponse, RPC comprises : lecture par numéro croissant jusqu'à une page
 * vide. Un ticket créé pendant la lecture arrive à la fin, sans décaler les autres.
 */
export async function fetchDayTickets(registerId: string, date: string): Promise<PosTransaction[]> {
  const tickets: PosTransaction[] = [];
  let after = 0;
  for (;;) {
    const { data, error } = await supabase
      .rpc('pos_today_transactions', { p_register_id: registerId, p_date: date })
      .gt('ticket_number', after)
      .order('ticket_number')
      .limit(1000);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as PosTransaction[];
    const last = page[page.length - 1];
    if (!last) return tickets.reverse();
    tickets.push(...page);
    after = Number(last.ticket_number);
  }
}
