-- =============================================================================
-- POS NF525 — 0.8.0 : correction tracée du moyen de paiement (projet Pos)
-- -----------------------------------------------------------------------------
-- Un ticket encaissé en espèces alors que le client a payé par carte (ou
-- l'inverse) crée un écart au contrôle carte / chèques et un écart inverse dans
-- le tiroir. La correction s'AJOUTE au ticket, elle ne le modifie jamais.
--
-- * pos_payment_corrections : registre IMMUABLE (ni UPDATE, ni DELETE, ni
--   TRUNCATE). Le paiement d'origine (pos_payments) reste intact. Une correction
--   erronée se corrige par une nouvelle correction (la dernière fait foi).
-- * pos_correct_payment_method(...) : seule voie d'écriture (SECURITY DEFINER),
--   session ouverte (périmée acceptée : aucun ticket n'est ajouté), idempotente
--   par client_correction_id, motif obligatoire, tracée au JET
--   (événement `payment_correction`, chaîné comme tout événement).
--   Refus : carte réellement confirmée par le TPE, acompte imputé, montant nul.
--   Montant calculé par le serveur : montant du paiement, net du rendu monnaie
--   pour les espèces.
-- * Espèces attendues : + corrections vers les espèces − corrections depuis les
--   espèces, à l'identique en lecture X et à la clôture.
--
-- Inchangés : ticket, TVA, chiffre d'affaires, grand total perpétuel, clôtures
-- (pos_compute_closing, `payments_breakdown` = moyens d'origine), hash ticket v1,
-- hash de clôture v2, numérotation, format d'archive. Idempotent.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.pos_payment_corrections (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                  bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,  -- ordre d'application (la dernière fait foi)
  register_id          uuid        NOT NULL REFERENCES public.pos_registers (id),
  session_id           uuid        NOT NULL REFERENCES public.pos_sessions (id),
  transaction_id       uuid        NOT NULL REFERENCES public.pos_transactions (id),
  payment_id           uuid        NOT NULL REFERENCES public.pos_payments (id),
  ticket_number        bigint      NOT NULL,
  from_method          text        NOT NULL CHECK (from_method IN ('cb', 'cash', 'cheque', 'gift_ucia', 'transfer')),
  to_method            text        NOT NULL CHECK (to_method IN ('cb', 'cash', 'cheque', 'gift_ucia', 'transfer')),
  amount_cents         bigint      NOT NULL CHECK (amount_cents <> 0),   -- négatif sur un remboursement
  reason               text        NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  reference            text        CHECK (reference IS NULL OR length(reference) <= 60),
  client_correction_id uuid        NOT NULL UNIQUE,
  event_id             bigint      REFERENCES public.pos_events (id),
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (from_method <> to_method)
);
COMMENT ON TABLE public.pos_payment_corrections IS
  'POS NF525 (0.8.0) : corrections de moyen de paiement d''une session ouverte ; s''ajoutent au paiement d''origine, qui reste intact ; immuable, tracé au JET (payment_correction).';
CREATE INDEX IF NOT EXISTS pos_payment_corrections_session_idx ON public.pos_payment_corrections (session_id, seq);
CREATE INDEX IF NOT EXISTS pos_payment_corrections_payment_idx ON public.pos_payment_corrections (payment_id, seq);

-- Immutabilité : UPDATE / DELETE / TRUNCATE interdits, aucune écriture directe.
DROP TRIGGER IF EXISTS trg_pos_payment_corrections_immutable ON public.pos_payment_corrections;
CREATE TRIGGER trg_pos_payment_corrections_immutable
  BEFORE UPDATE OR DELETE ON public.pos_payment_corrections
  FOR EACH ROW EXECUTE FUNCTION public.pos_forbid_change();
DROP TRIGGER IF EXISTS trg_pos_payment_corrections_no_truncate ON public.pos_payment_corrections;
CREATE TRIGGER trg_pos_payment_corrections_no_truncate
  BEFORE TRUNCATE ON public.pos_payment_corrections
  FOR EACH STATEMENT EXECUTE FUNCTION public.pos_forbid_truncate();
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.pos_payment_corrections
  FROM anon, authenticated, service_role;

ALTER TABLE public.pos_payment_corrections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_payment_corrections_select ON public.pos_payment_corrections;
CREATE POLICY pos_payment_corrections_select ON public.pos_payment_corrections
  FOR SELECT TO authenticated USING (public.is_pos());
GRANT SELECT ON public.pos_payment_corrections TO authenticated;

-- -----------------------------------------------------------------------------
-- pos_session_correction_figures : corrections d'une session (X et clôture).
-- cash_net_cents : effet sur les espèces attendues.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_session_correction_figures(p_session_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT jsonb_build_object(
    'cash_net_cents', coalesce(sum(CASE WHEN c.to_method = 'cash' THEN c.amount_cents
                                        WHEN c.from_method = 'cash' THEN -c.amount_cents
                                        ELSE 0 END), 0)::bigint,
    'items', coalesce(jsonb_agg(jsonb_build_object(
               'ticket_number', c.ticket_number, 'from_method', c.from_method, 'to_method', c.to_method,
               'amount_cents', c.amount_cents, 'reason', c.reason, 'reference', c.reference,
               'created_at', c.created_at) ORDER BY c.seq), '[]'::jsonb))
  FROM public.pos_payment_corrections c
  WHERE c.session_id = p_session_id;
$$;
COMMENT ON FUNCTION public.pos_session_correction_figures(uuid) IS
  'POS NF525 (0.8.0) : corrections de moyen de paiement d''une session et effet net sur les espèces attendues.';
REVOKE ALL ON FUNCTION public.pos_session_correction_figures(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_session_correction_figures(uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_correct_payment_method : enregistrement (seule voie d'écriture).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_correct_payment_method(
  p_payment_id           uuid,
  p_to_method            text,
  p_reason               text,
  p_reference            text DEFAULT NULL,
  p_client_correction_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_payment    public.pos_payments;
  v_txn        public.pos_transactions;
  v_session    public.pos_sessions;
  v_existing   public.pos_payment_corrections;
  v_correction public.pos_payment_corrections;
  v_user       uuid := auth.uid();
  v_reason     text := btrim(coalesce(p_reason, ''));
  v_ref        text := nullif(btrim(coalesce(p_reference, '')), '');
  v_from       text;
  v_amount     bigint;
  v_event_id   bigint;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_client_correction_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_client_correction_id","reason":"required"}'::jsonb);
  END IF;
  -- Idempotence : un rejeu (réseau coupé après l'écriture) renvoie la correction existante.
  SELECT * INTO v_existing FROM public.pos_payment_corrections c WHERE c.client_correction_id = p_client_correction_id;
  IF FOUND THEN
    RETURN jsonb_build_object('correction', to_jsonb(v_existing), 'idempotent_replay', true);
  END IF;

  IF p_to_method IS NULL OR p_to_method NOT IN ('cb', 'cash', 'cheque', 'gift_ucia', 'transfer') THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_to_method","reason":"cb | cash | cheque | gift_ucia | transfer"}'::jsonb);
  END IF;
  IF length(v_reason) < 1 OR length(v_reason) > 200 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reason","reason":"1..200 characters required"}'::jsonb);
  END IF;
  IF v_ref IS NOT NULL AND length(v_ref) > 60 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reference","reason":"<= 60 characters"}'::jsonb);
  END IF;
  IF v_ref IS NULL AND p_to_method IN ('cheque', 'gift_ucia', 'transfer') THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reference","reason":"required for cheque, gift_ucia, transfer"}'::jsonb);
  END IF;

  SELECT * INTO v_payment FROM public.pos_payments p WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_payment_id","reason":"unknown payment"}'::jsonb);
  END IF;
  SELECT * INTO v_txn FROM public.pos_transactions t WHERE t.id = v_payment.transaction_id;

  -- Le verrou de session sérialise corrections, ventes et clôture.
  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = v_txn.session_id FOR UPDATE;
  IF NOT FOUND OR v_session.status <> 'open' THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', v_txn.session_id));
  END IF;

  -- Rejeu concurrent : la première requête a écrit pendant l'attente du verrou.
  SELECT * INTO v_existing FROM public.pos_payment_corrections c WHERE c.client_correction_id = p_client_correction_id;
  IF FOUND THEN
    RETURN jsonb_build_object('correction', to_jsonb(v_existing), 'idempotent_replay', true);
  END IF;

  IF v_payment.method = 'deposit' THEN
    PERFORM public.pos_error('PAYMENT_NOT_CORRECTABLE', '{"reason":"deposit"}'::jsonb);
  END IF;
  IF v_payment.method = 'cb' AND NOT v_payment.manual_fallback
     AND v_payment.tpe_response ->> 'status' = 'approved' THEN
    PERFORM public.pos_error('PAYMENT_NOT_CORRECTABLE', '{"reason":"tpe_confirmed"}'::jsonb);
  END IF;

  -- Moyen en vigueur : dernière correction, sinon moyen d'origine.
  SELECT c.to_method INTO v_from FROM public.pos_payment_corrections c
  WHERE c.payment_id = p_payment_id ORDER BY c.seq DESC LIMIT 1;
  v_from := coalesce(v_from, v_payment.method);
  IF v_from = p_to_method THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_to_method","reason":"already the current method"}'::jsonb);
  END IF;

  -- Montant du paiement ; espèces : net du rendu, imputé du plus gros paiement
  -- espèces au plus petit (même règle que settlementOperations de @pos/core).
  v_amount := v_payment.amount_cents;
  IF v_payment.method = 'cash' AND v_txn.change_cents > 0 AND v_payment.amount_cents > 0 THEN
    SELECT p.amount_cents - least(p.amount_cents, greatest(0, v_txn.change_cents - p.before_cents)) INTO v_amount
    FROM (SELECT q.id, q.amount_cents,
                 coalesce(sum(q.amount_cents) OVER (ORDER BY q.amount_cents DESC, q.id
                          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)::bigint AS before_cents
          FROM public.pos_payments q
          WHERE q.transaction_id = v_txn.id AND q.method = 'cash' AND q.amount_cents > 0) p
    WHERE p.id = p_payment_id;
  END IF;
  IF v_amount = 0 THEN
    PERFORM public.pos_error('PAYMENT_NOT_CORRECTABLE', '{"reason":"zero_amount"}'::jsonb);
  END IF;

  v_event_id := public.pos_insert_event(v_session.register_id, v_session.id, v_user, 'payment_correction',
    jsonb_build_object('session_id', v_session.id, 'session_number', v_session.session_number,
                       'client_correction_id', p_client_correction_id, 'payment_id', p_payment_id,
                       'transaction_id', v_txn.id, 'ticket_number', v_txn.ticket_number,
                       'original_method', v_payment.method, 'from_method', v_from, 'to_method', p_to_method,
                       'amount_cents', v_amount, 'reason', v_reason, 'reference', v_ref));

  INSERT INTO public.pos_payment_corrections
    (register_id, session_id, transaction_id, payment_id, ticket_number, from_method, to_method,
     amount_cents, reason, reference, client_correction_id, event_id, created_by)
  VALUES
    (v_session.register_id, v_session.id, v_txn.id, p_payment_id, v_txn.ticket_number, v_from, p_to_method,
     v_amount, v_reason, v_ref, p_client_correction_id, v_event_id, v_user)
  RETURNING * INTO v_correction;

  RETURN jsonb_build_object('correction', to_jsonb(v_correction), 'idempotent_replay', false);
END;
$$;
COMMENT ON FUNCTION public.pos_correct_payment_method(uuid, text, text, text, uuid) IS
  'POS NF525 (0.8.0) : corrige le moyen de paiement d''un encaissement d''une session ouverte, par ajout (paiement d''origine intact) ; motif obligatoire ; refuse une carte confirmée par le TPE ; idempotent (client_correction_id) ; JET payment_correction. Retourne {correction, idempotent_replay}.';
REVOKE ALL ON FUNCTION public.pos_correct_payment_method(uuid, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_correct_payment_method(uuid, text, text, text, uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_close_session (corps 0.6.0) : espèces attendues incluant les corrections ;
-- détail dans l'événement `session_close`. Clôture Z calculée à l'identique.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_close_session(
  p_session_id         uuid,
  p_counted_cash_cents bigint,
  p_notes              text DEFAULT NULL,
  p_closed_by          uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_session   public.pos_sessions;
  v_closing   public.pos_closings;
  v_user      uuid := coalesce(auth.uid(), p_closed_by);
  v_now       timestamptz := clock_timestamp();   -- heure réelle (> opened_at même dans une seule transaction)
  v_cash_in   bigint := 0;   -- Σ paiements espèces (négatifs sur remboursements)
  v_change    bigint := 0;   -- Σ rendu monnaie
  v_mv_in     bigint := 0;   -- Σ apports d'espèces (0.5.0)
  v_mv_out    bigint := 0;   -- Σ remises en banque et retraits (0.5.0)
  v_dep       jsonb;     -- acomptes de la session (0.6.0)
  v_cor       jsonb;     -- corrections de moyen de paiement (0.8.0)
  v_expected  bigint;
  v_variance  bigint;
BEGIN
  PERFORM public.pos_require_pos();

  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_session.status <> 'open' THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', p_session_id));
  END IF;
  IF p_counted_cash_cents IS NULL OR p_counted_cash_cents < 0 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_counted_cash_cents","reason":"integer >= 0 required"}'::jsonb);
  END IF;

  -- Espèces attendues = fond + Σ espèces encaissées − Σ rendu monnaie + Σ apports − Σ sorties
  SELECT coalesce(sum(p.amount_cents), 0)::bigint INTO v_cash_in
  FROM public.pos_payments p
  JOIN public.pos_transactions t ON t.id = p.transaction_id
  WHERE t.session_id = p_session_id AND p.method = 'cash';

  SELECT coalesce(sum(t.change_cents), 0)::bigint INTO v_change
  FROM public.pos_transactions t
  WHERE t.session_id = p_session_id;

  SELECT coalesce(sum(m.amount_cents) FILTER (WHERE m.kind = 'cash_in'), 0)::bigint,
         coalesce(sum(m.amount_cents) FILTER (WHERE m.kind <> 'cash_in'), 0)::bigint
  INTO v_mv_in, v_mv_out
  FROM public.pos_cash_movements m
  WHERE m.session_id = p_session_id;

  -- 0.6.0 : + acomptes versés en espèces − acomptes remboursés en espèces.
  v_dep := public.pos_session_deposit_figures(p_session_id);
  v_cor := public.pos_session_correction_figures(p_session_id);
  v_expected := v_session.opening_float_cents + v_cash_in - v_change + v_mv_in - v_mv_out
                + (v_dep ->> 'cash_in_cents')::bigint - (v_dep ->> 'cash_out_cents')::bigint
                + (v_cor ->> 'cash_net_cents')::bigint;
  v_variance := p_counted_cash_cents - v_expected;

  -- Clôture Z (daily) de la session
  v_closing := public.pos_compute_closing(v_session.register_id, 'daily', v_session.opened_at, v_now, p_session_id, v_user);

  UPDATE public.pos_sessions
  SET status              = 'closed',
      closed_by           = v_user,
      closed_at           = v_now,
      counted_cash_cents  = p_counted_cash_cents,
      expected_cash_cents = v_expected,
      variance_cents      = v_variance,
      closing_id          = v_closing.id,
      notes               = p_notes
  WHERE id = p_session_id
  RETURNING * INTO v_session;

  PERFORM public.pos_insert_event(v_session.register_id, p_session_id, v_user, 'session_close',
    jsonb_build_object('session_id', p_session_id, 'session_number', v_session.session_number,
                       'counted_cash_cents', p_counted_cash_cents, 'expected_cash_cents', v_expected,
                       'variance_cents', v_variance, 'closing_id', v_closing.id, 'closing_number', v_closing.closing_number,
                       'cash_movements_in_cents', v_mv_in, 'cash_movements_out_cents', v_mv_out,
                       'deposits', v_dep,
                       'payment_corrections', v_cor));

  RETURN jsonb_build_object('session', to_jsonb(v_session), 'closing', to_jsonb(v_closing));
END;
$$;
COMMENT ON FUNCTION public.pos_close_session(uuid, bigint, text, uuid) IS 'POS NF525 : ferme une session (espèces attendues incluant les mouvements d''espèces 0.5.0 et les acomptes espèces 0.6.0 et les corrections de moyen de paiement 0.8.0, écart), crée la clôture Z daily et journalise session_close. Retourne {session, closing}.';

-- -----------------------------------------------------------------------------
-- pos_x_report (corps 0.6.0) : espèces attendues et détail des corrections.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_x_report(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_session  public.pos_sessions;
  v_code     text;
  v_now      timestamptz := clock_timestamp();
  v_figures  jsonb;
  v_vat_bd   jsonb;
  v_pay_bd   jsonb;
  v_cash_in  bigint;
  v_change   bigint;
  v_ttc      bigint;
  v_grand    bigint;
  v_event_id bigint;
  v_mv_in    bigint;
  v_mv_out   bigint;
  v_mv_list  jsonb;
  v_dep      jsonb;
  v_cor      jsonb;     -- corrections de moyen de paiement (0.8.0)
BEGIN
  PERFORM public.pos_require_pos();

  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = p_session_id;
  IF NOT FOUND OR v_session.status <> 'open' THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', p_session_id));
  END IF;
  SELECT r.code INTO v_code FROM public.pos_registers r WHERE r.id = v_session.register_id;

  SELECT jsonb_build_object(
           'txn_count',           count(*)::int,
           'sales_count',         (count(*) FILTER (WHERE t.kind = 'sale'))::int,
           'refunds_count',       (count(*) FILTER (WHERE t.kind = 'refund'))::int,
           'first_ticket_number', min(t.ticket_number),
           'last_ticket_number',  max(t.ticket_number),
           'total_ht_cents',      coalesce(sum(t.total_ht_cents), 0)::bigint,
           'total_vat_cents',     coalesce(sum(t.total_vat_cents), 0)::bigint,
           'total_ttc_cents',     coalesce(sum(t.total_ttc_cents), 0)::bigint,
           'refunds_ttc_cents',   coalesce(sum(t.total_ttc_cents) FILTER (WHERE t.kind = 'refund'), 0)::bigint,
           'change_cents',        coalesce(sum(t.change_cents), 0)::bigint),
         coalesce(sum(t.total_ttc_cents), 0)::bigint,
         coalesce(sum(t.change_cents), 0)::bigint
  INTO v_figures, v_ttc, v_change
  FROM public.pos_transactions t
  WHERE t.session_id = p_session_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'rate', public.pos_canonical_rate(g.rate), 'base_ht_cents', g.ht, 'vat_cents', g.vat, 'ttc_cents', g.ttc
         ) ORDER BY g.rate), '[]'::jsonb)
  INTO v_vat_bd
  FROM (
    SELECT (e ->> 'rate')::numeric AS rate,
           sum((e ->> 'base_ht_cents')::bigint)::bigint AS ht,
           sum((e ->> 'vat_cents')::bigint)::bigint     AS vat,
           sum((e ->> 'ttc_cents')::bigint)::bigint     AS ttc
    FROM public.pos_transactions t
    CROSS JOIN LATERAL jsonb_array_elements(t.vat_breakdown) e
    WHERE t.session_id = p_session_id
    GROUP BY 1
  ) g;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'method', s.method, 'amount_cents', s.amount, 'count', s.cnt
         ) ORDER BY s.method), '[]'::jsonb)
  INTO v_pay_bd
  FROM (
    SELECT p.method, sum(p.amount_cents)::bigint AS amount, count(*)::int AS cnt
    FROM public.pos_payments p
    JOIN public.pos_transactions t ON t.id = p.transaction_id
    WHERE t.session_id = p_session_id
    GROUP BY p.method
  ) s;

  -- Espèces attendues : même formule que pos_close_session.
  SELECT coalesce(sum(p.amount_cents), 0)::bigint INTO v_cash_in
  FROM public.pos_payments p
  JOIN public.pos_transactions t ON t.id = p.transaction_id
  WHERE t.session_id = p_session_id AND p.method = 'cash';

  SELECT coalesce(sum(m.amount_cents) FILTER (WHERE m.kind = 'cash_in'), 0)::bigint,
         coalesce(sum(m.amount_cents) FILTER (WHERE m.kind <> 'cash_in'), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object(
           'kind', m.kind, 'amount_cents', m.amount_cents, 'reason', m.reason,
           'reference', m.reference, 'created_at', public.pos_canonical_ts(m.created_at)
         ) ORDER BY m.created_at), '[]'::jsonb)
  INTO v_mv_in, v_mv_out, v_mv_list
  FROM public.pos_cash_movements m
  WHERE m.session_id = p_session_id;

  v_dep := public.pos_session_deposit_figures(p_session_id);
  v_cor := public.pos_session_correction_figures(p_session_id);

  -- Grand total perpétuel projeté : dernier GTP journalier + TTC net de la session.
  SELECT c.grand_total_perpetual_cents INTO v_grand
  FROM public.pos_closings c
  WHERE c.register_id = v_session.register_id AND c.period_type = 'daily'
  ORDER BY c.closing_number DESC
  LIMIT 1;
  v_grand := coalesce(v_grand, 0) + v_ttc;

  v_figures := v_figures || jsonb_build_object(
    'vat_breakdown', v_vat_bd,
    'payments', v_pay_bd,
    'cash', jsonb_build_object(
      'opening_float_cents', v_session.opening_float_cents,
      'expected_cash_cents', v_session.opening_float_cents + v_cash_in - v_change + v_mv_in - v_mv_out
                             + (v_dep ->> 'cash_in_cents')::bigint - (v_dep ->> 'cash_out_cents')::bigint
                             + (v_cor ->> 'cash_net_cents')::bigint,
      'movements_in_cents', v_mv_in,
      'movements_out_cents', v_mv_out,
      'movements', v_mv_list),
    'deposits', v_dep,
    'payment_corrections', v_cor,
    'grand_total_perpetual_cents', v_grand);

  v_event_id := public.pos_insert_event(v_session.register_id, p_session_id, auth.uid(), 'x_report',
    jsonb_build_object('session_id', p_session_id, 'session_number', v_session.session_number,
                       'txn_count', v_figures -> 'txn_count', 'total_ttc_cents', v_ttc));

  RETURN jsonb_build_object(
    'x_number', v_event_id,
    'generated_at', public.pos_canonical_ts(v_now),
    'register_code', v_code,
    'session', to_jsonb(v_session),
    'figures', v_figures);
END;
$$;
COMMENT ON FUNCTION public.pos_x_report(uuid) IS
  'POS NF525 : lecture X (intermédiaire, sans remise à zéro) d''une session ouverte ; agrégats identiques au Z1, espèces attendues (mouvements d''espèces 0.5.0 et acomptes espèces 0.6.0 inclus), acomptes de la session, GTP projeté ; tracée au JET (x_report).';
REVOKE ALL ON FUNCTION public.pos_x_report(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_x_report(uuid) TO authenticated, service_role;

-- Vérification :
--   SELECT * FROM public.pos_payment_corrections ORDER BY created_at DESC LIMIT 20;
--   SELECT payload FROM public.pos_events WHERE event_type = 'payment_correction' ORDER BY id DESC LIMIT 20;
-- Rollback : réappliquer pos_close_session et pos_x_report de 20261212090000_pos_deposits.sql,
--   puis révoquer EXECUTE sur pos_correct_payment_method. La table reste (données fiscales).
