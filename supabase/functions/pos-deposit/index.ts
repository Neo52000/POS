// =============================================================================
// pos-deposit — acomptes (0.6.0), opérations de règlement HORS chiffre d'affaires.
//   { action: 'record', ... } → pos_record_deposit (session ouverte, idempotent, JET deposit)
//   { action: 'refund', ... } → pos_refund_deposit (solde non imputé, JET deposit_refund)
//   { action: 'list', customer_account_id, quote_id?, open_only? } → pos_deposit_balances
// Les RPC sont appelées avec le JWT vendeur (is_pos(), auth.uid() comme créateur). Snapshot
// client relu côté ma-papeterie (jamais fourni par l'appelant). L'imputation se fait à la vente
// du solde (pos-checkout, moyen `deposit`), contrôlée par pos_finalize_sale.
// =============================================================================
import { z } from 'npm:zod@3';
import { requirePos } from '../_shared/auth.ts';
import { ApiError, errorResponse, handleOptions, json, readJson } from '../_shared/http.ts';
import { fetchCustomerSnapshot } from '../_shared/mapapeterie.ts';

const uuid = z.string().uuid();
const amount = z.number().int().positive().max(100_000_000);
const method = z.enum(['cb', 'cash', 'cheque', 'transfer']);
const payment = {
  method,
  reference: z.string().trim().max(120).nullable().optional(),
  tpe_response: z.unknown().optional(),
  manual_fallback: z.boolean().default(false),
};

const Schema = z
  .discriminatedUnion('action', [
    z.object({
      action: z.literal('record'),
      client_deposit_id: uuid,
      session_id: uuid,
      customer_account_id: uuid,
      // Personne de passage : son nom sur le reçu (fiche « Client passage »).
      passage_contact_name: z.string().trim().min(1).max(160).optional(),
      quote_id: uuid.nullable().optional(),
      quote_number: z.string().trim().max(60).nullable().optional(),
      amount_cents: amount,
      ...payment,
    }),
    z.object({
      action: z.literal('refund'),
      client_deposit_id: uuid,
      session_id: uuid,
      deposit_id: uuid,
      amount_cents: amount,
      reason: z.string().trim().min(3).max(300),
      ...payment,
    }),
    z.object({
      action: z.literal('list'),
      customer_account_id: uuid,
      quote_id: uuid.nullable().optional(),
      open_only: z.boolean().default(true),
    }),
  ])
  .superRefine((v, ctx) => {
    if (v.action === 'list') return;
    if (['cheque', 'transfer'].includes(v.method) && !(v.reference ?? '').trim()) {
      ctx.addIssue({ code: 'custom', message: `référence obligatoire pour ${v.method}` });
    }
    if (v.method === 'cb' && v.manual_fallback) {
      const r = (v.tpe_response as { reason?: string } | undefined)?.reason;
      if (!r) ctx.addIssue({ code: 'custom', message: 'tpe_response.reason requis pour un fallback manuel CB' });
    }
  });

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;
  try {
    if (req.method !== 'POST') throw new ApiError('VALIDATION', 'POST attendu');
    const auth = await requirePos(req);
    const parsed = Schema.safeParse(await readJson(req));
    if (!parsed.success) throw new ApiError('VALIDATION', 'Payload invalide', parsed.error.flatten());
    const input = parsed.data;
    const rpc = auth.userDb ?? auth.db;

    if (input.action === 'list') {
      const { data, error } = await rpc.rpc('pos_deposit_balances', {
        p_customer_account_id: input.customer_account_id,
        p_quote_id: input.quote_id ?? null,
        p_open_only: input.open_only,
      });
      if (error) throw error;
      return json(200, { deposits: data ?? [] });
    }

    if (input.action === 'record') {
      const snap = await fetchCustomerSnapshot(input.customer_account_id);
      if (!snap) throw new ApiError('NOT_FOUND', 'Client introuvable', { account_id: input.customer_account_id });
      const snapshot = {
        id: snap.id,
        display_name: input.passage_contact_name
          ? `Passage — ${input.passage_contact_name}`
          : snap.display_name ?? snap.company_name ?? '',
        company_name: snap.company_name,
        siret: snap.siret,
        vat_number: snap.vat_number,
        customer_type: snap.customer_type,
      };
      const { data, error } = await rpc.rpc('pos_record_deposit', {
        p_session_id: input.session_id,
        p_client_deposit_id: input.client_deposit_id,
        p_customer_account_id: input.customer_account_id,
        p_customer_snapshot: snapshot,
        p_quote_id: input.quote_id ?? null,
        p_quote_number: input.quote_number ?? null,
        p_amount_cents: input.amount_cents,
        p_method: input.method,
        p_reference: input.reference ?? null,
        p_tpe_response: input.tpe_response ?? null,
        p_manual_fallback: input.manual_fallback,
        p_created_by: auth.userId,
      });
      if (error) throw error;
      return json(200, data);
    }

    const { data, error } = await rpc.rpc('pos_refund_deposit', {
      p_session_id: input.session_id,
      p_client_deposit_id: input.client_deposit_id,
      p_deposit_id: input.deposit_id,
      p_amount_cents: input.amount_cents,
      p_method: input.method,
      p_reason: input.reason,
      p_reference: input.reference ?? null,
      p_tpe_response: input.tpe_response ?? null,
      p_manual_fallback: input.manual_fallback,
      p_created_by: auth.userId,
    });
    if (error) throw error;
    return json(200, data);
  } catch (e) {
    return errorResponse(e);
  }
});
