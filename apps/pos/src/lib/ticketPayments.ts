import type { SettlementPaymentRecord } from '@pos/core';
import { supabase } from '@/lib/supabase';
import type { PosPayment, PosTransaction } from '@/types/pos';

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

/** Ticket d'une session, avec ce qu'il faut pour situer chacun de ses règlements. */
export type SessionTicket = Pick<
  PosTransaction,
  'id' | 'ticket_number' | 'kind' | 'change_cents' | 'business_at'
>;

/**
 * Tickets d'une session, lus par id croissant jusqu'à une page vide : PostgREST plafonne chaque
 * réponse. Reprise après le dernier id (et non par décalage) : un ticket créé pendant la lecture
 * ne peut pas faire compter un autre deux fois.
 */
export async function fetchSessionTickets(sessionId: string): Promise<SessionTicket[]> {
  const tickets: SessionTicket[] = [];
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const { data, error } = await supabase
      .from('pos_transactions')
      .select('id, ticket_number, kind, change_cents, business_at')
      .eq('session_id', sessionId)
      .gt('id', after)
      .order('id')
      .limit(1000);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as SessionTicket[];
    const last = page[page.length - 1];
    if (!last) return tickets;
    tickets.push(...page);
    after = last.id;
  }
}

/** Règlements détaillés de tous les tickets d'une session. Lève si une lecture échoue. */
export async function fetchSessionSettlements(
  sessionId: string,
): Promise<SettlementPaymentRecord[]> {
  const tickets = await fetchSessionTickets(sessionId);
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const ids = [...byId.keys()];
  const out: SettlementPaymentRecord[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await supabase
      .from('pos_payments')
      .select('id, transaction_id, method, amount_cents, reference, manual_fallback, tpe_response')
      .in('transaction_id', ids.slice(i, i + ID_CHUNK));
    if (error) throw new Error(error.message);
    for (const p of (data ?? []) as PosPayment[]) {
      const t = byId.get(p.transaction_id);
      if (!t) continue;
      out.push({
        id: p.id,
        transaction_id: p.transaction_id,
        method: p.method,
        amount_cents: Number(p.amount_cents),
        reference: p.reference,
        manual_fallback: p.manual_fallback,
        tpe_response: p.tpe_response,
        ticket_number: t.ticket_number,
        kind: t.kind,
        change_cents: Number(t.change_cents ?? 0),
        business_at: t.business_at,
      });
    }
  }
  return out;
}
