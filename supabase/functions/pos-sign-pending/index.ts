// Cron (toutes les 2 min) : rejoue la signature Fiskaly des transactions pending_signature,
// dans l'ordre des numéros de ticket de chaque caisse (ordre du chaînage).
import { requireService } from '../_shared/auth.ts';
import { errorResponse, handleOptions, json } from '../_shared/http.ts';
import { signPending, type PendingTicket } from '../_shared/signPending.ts';
import { signTransaction } from '../_shared/signing.ts';

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;
  try {
    const { db } = requireService(req);
    const { data, error } = await db.rpc('pos_pending_signatures', { p_limit: 50 });
    if (error) throw error;
    const rows = (data ?? []) as PendingTicket[];
    const { signed, failed } = await signPending(rows, (id) => signTransaction(db, id));
    return json(200, { retried: rows.length, signed, failed });
  } catch (e) {
    return errorResponse(e);
  }
});
