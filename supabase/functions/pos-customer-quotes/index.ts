// Devis ouverts d'un client pro — RPC ma-papeterie pos_customer_open_quotes (client_quotes + items),
// enrichis du solde d'acomptes disponible par devis (base Pos, pos_deposit_balances, 0.6.0).
import { z } from 'npm:zod@3';
import { requirePos } from '../_shared/auth.ts';
import { ApiError, errorResponse, handleOptions, json, readJson } from '../_shared/http.ts';
import { mapapClient } from '../_shared/mapapeterie.ts';

const Schema = z.object({ account_id: z.string().uuid() });

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;
  try {
    const auth = await requirePos(req);
    const parsed = Schema.safeParse(await readJson(req));
    if (!parsed.success) throw new ApiError('VALIDATION', 'Payload invalide', parsed.error.flatten());
    const { data, error } = await mapapClient().rpc('pos_customer_open_quotes', {
      p_account_id: parsed.data.account_id,
    });
    if (error) throw new ApiError('DB_ERROR', `pos_customer_open_quotes: ${error.message}`);
    // La RPC expose `quote_id` ; la caisse attend `id` (CustomerQuote) pour rattacher la vente au devis.
    // Acomptes ouverts du client (lecture seule, non bloquante : le devis reste importable).
    const available = new Map<string, number>();
    const { data: deps, error: depErr } = await (auth.userDb ?? auth.db).rpc('pos_deposit_balances', {
      p_customer_account_id: parsed.data.account_id,
      p_quote_id: null,
      p_open_only: true,
    });
    if (depErr) console.warn('[pos-customer-quotes] pos_deposit_balances', depErr.message);
    for (const d of (deps ?? []) as Array<{ quote_id: string | null; available_cents: number }>) {
      if (d.quote_id) available.set(d.quote_id, (available.get(d.quote_id) ?? 0) + Number(d.available_cents));
    }
    const quotes = ((data ?? []) as Array<Record<string, unknown>>).map((q) => {
      const id = String(q.id ?? q.quote_id);
      return { ...q, id, deposits_available_cents: available.get(id) ?? 0 };
    });
    return json(200, { quotes });
  } catch (e) {
    return errorResponse(e);
  }
});
