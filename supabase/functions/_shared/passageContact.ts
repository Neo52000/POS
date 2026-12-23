// Pont contacts de passage (hors périmètre fiscal) : vente rattachée à une personne de passage
// ma-papeterie (passage_contacts). Outbox pos_transaction_passage_contacts (projet Pos), lue par
// pos_sales_sync_pending → pos_record_sales. L'écriture ne lève jamais : un échec n'affecte pas la vente.
import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { ApiError } from './http.ts';
import { mapapClient } from './mapapeterie.ts';

export async function recordPassageContact(
  db: SupabaseClient,
  transactionId: string,
  passageContactId: string,
): Promise<string | null> {
  const { error } = await db.rpc('pos_passage_contact_record', {
    p_transaction_id: transactionId,
    p_passage_contact_id: passageContactId,
  });
  if (error) {
    console.error(`[passage-contact] pos_passage_contact_record: ${error.message}`);
    return error.message;
  }
  return null;
}

/**
 * En-tête de facture de la personne de passage liée à une vente, relu en base (service role).
 * `null` si la vente n'a pas de contact. Une lecture en erreur lève : une facture ne doit jamais
 * partir sans l'identité du client à cause d'une panne passagère.
 */
export async function passageBillingFor(
  db: SupabaseClient,
  transactionId: string,
): Promise<Record<string, string> | null> {
  const { data: link, error: linkError } = await db
    .from('pos_transaction_passage_contacts')
    .select('passage_contact_id')
    .eq('transaction_id', transactionId)
    .maybeSingle();
  if (linkError) {
    throw new ApiError('DB_ERROR', `pos_transaction_passage_contacts: ${linkError.message}`);
  }
  if (!link) return null;
  const { data, error } = await mapapClient().rpc('pos_passage_billing_get', {
    p_contact_id: link.passage_contact_id,
  });
  if (error) throw new ApiError('DB_ERROR', `pos_passage_billing_get: ${error.message}`);
  return (data as Record<string, string> | null) ?? null;
}
