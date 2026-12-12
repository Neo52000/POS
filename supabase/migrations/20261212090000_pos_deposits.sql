-- =============================================================================
-- POS NF525 — 0.6.0 : acomptes (projet Pos)
-- -----------------------------------------------------------------------------
-- Un acompte versé sur un devis (livraison de biens : TVA exigible à la
-- livraison, art. 269-2-a CGI) est une opération de règlement HORS chiffre
-- d'affaires : ni ticket de vente, ni TVA, ni grand total perpétuel. Le CA et la
-- TVA sont constatés en totalité sur la vente du solde, réglée en partie par le
-- moyen de paiement `deposit` (« Acompte ») qui impute l'acompte.
--
-- * pos_deposits : registre IMMUABLE (ni UPDATE, ni DELETE, ni TRUNCATE),
--   numéroté par caisse (compteur `deposit`, strictement +1), code
--   ACP-<caisse>-<nnnnnn>. kind = deposit (versement) | refund (remboursement
--   du solde non imputé, lié à l'acompte d'origine).
-- * pos_deposit_applications : imputations IMMUABLES, écrites par
--   pos_finalize_sale dans la transaction SQL de la vente (acompte verrouillé :
--   pas de double imputation).
-- * pos_record_deposit / pos_refund_deposit : seules voies d'écriture
--   (SECURITY DEFINER), session ouverte et non périmée, idempotentes
--   (client_deposit_id), tracées au JET (`deposit`, `deposit_refund`, charge
--   utile complète : conservée par l'archive du JET).
-- * pos_finalize_sale : moyen `deposit` (référence = code ACP obligatoire),
--   contrôles DEPOSIT_NOT_FOUND / DEPOSIT_CUSTOMER_MISMATCH /
--   DEPOSIT_INSUFFICIENT, interdit sur un remboursement.
-- * Espèces attendues (pos_close_session, pos_x_report) : + acomptes espèces
--   − remboursements d'acomptes espèces ; le moyen `deposit` n'est pas de
--   l'argent encaissé (déjà compté le jour du versement).
--
-- Inchangés : hash ticket v1 (le moyen de paiement est déjà dans le digest des
-- paiements), calcul et hash v2 des clôtures, numérotation des tickets, format
-- d'archive. Idempotent.
-- =============================================================================

-- ------------------------------------------------------------------ compteurs
ALTER TABLE public.pos_counters DROP CONSTRAINT IF EXISTS pos_counters_kind_check;
ALTER TABLE public.pos_counters ADD CONSTRAINT pos_counters_kind_check
  CHECK (kind IN ('ticket', 'session', 'closing', 'event', 'deposit'));

INSERT INTO public.pos_counters (register_id, kind, value)
SELECT r.id, 'deposit', 0 FROM public.pos_registers r
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION public.pos_registers_init_counters()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  INSERT INTO public.pos_counters (register_id, kind, value)
  SELECT NEW.id, k, 0
  FROM unnest(ARRAY['ticket', 'session', 'closing', 'event', 'deposit']) AS k
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.pos_registers_init_counters() IS 'POS NF525 : trigger AFTER INSERT sur pos_registers, crée les compteurs à 0 (acomptes inclus, 0.6.0).';
REVOKE EXECUTE ON FUNCTION public.pos_registers_init_counters() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------- moyen de paiement
ALTER TABLE public.pos_payments DROP CONSTRAINT IF EXISTS pos_payments_method_check;
ALTER TABLE public.pos_payments ADD CONSTRAINT pos_payments_method_check
  CHECK (method IN ('cb', 'cash', 'cheque', 'gift_ucia', 'transfer', 'deposit'));

-- -------------------------------------------------------------- registre
CREATE TABLE IF NOT EXISTS public.pos_deposits (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  register_id          uuid        NOT NULL REFERENCES public.pos_registers (id),
  session_id           uuid        NOT NULL REFERENCES public.pos_sessions (id),
  deposit_number       bigint      NOT NULL CHECK (deposit_number > 0),
  deposit_code         text        NOT NULL UNIQUE,
  kind                 text        NOT NULL CHECK (kind IN ('deposit', 'refund')),
  refund_of_deposit_id uuid        REFERENCES public.pos_deposits (id),
  customer_account_id  uuid        NOT NULL,
  customer_snapshot    jsonb,
  quote_id             uuid,
  quote_number         text        CHECK (quote_number IS NULL OR length(quote_number) <= 60),
  amount_cents         bigint      NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 100000000),
  method               text        NOT NULL CHECK (method IN ('cb', 'cash', 'cheque', 'transfer')),
  reference            text        CHECK (reference IS NULL OR length(reference) <= 120),
  tpe_response         jsonb,
  manual_fallback      boolean     NOT NULL DEFAULT false,
  reason               text        CHECK (reason IS NULL OR length(reason) <= 300),
  client_deposit_id    uuid        NOT NULL UNIQUE,
  event_id             bigint      REFERENCES public.pos_events (id),
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (register_id, deposit_number),
  CHECK ((kind = 'refund') = (refund_of_deposit_id IS NOT NULL))
);
COMMENT ON TABLE public.pos_deposits IS
  'POS NF525 (0.6.0) : acomptes encaissés (deposit) et remboursés (refund), hors chiffre d''affaires ; immuable, numéroté par caisse (ACP-<caisse>-<n>), tracé au JET.';
CREATE INDEX IF NOT EXISTS pos_deposits_session_idx  ON public.pos_deposits (session_id, created_at);
CREATE INDEX IF NOT EXISTS pos_deposits_customer_idx ON public.pos_deposits (customer_account_id, created_at);
CREATE INDEX IF NOT EXISTS pos_deposits_refund_idx   ON public.pos_deposits (refund_of_deposit_id) WHERE refund_of_deposit_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.pos_deposit_applications (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id     uuid        NOT NULL REFERENCES public.pos_deposits (id),
  transaction_id uuid        NOT NULL REFERENCES public.pos_transactions (id),
  amount_cents   bigint      NOT NULL CHECK (amount_cents > 0),
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (deposit_id, transaction_id)
);
COMMENT ON TABLE public.pos_deposit_applications IS
  'POS NF525 (0.6.0) : imputation d''un acompte sur une vente (moyen de paiement deposit), écrite par pos_finalize_sale ; immuable.';
CREATE INDEX IF NOT EXISTS pos_deposit_applications_txn_idx ON public.pos_deposit_applications (transaction_id);

-- Immutabilité : UPDATE / DELETE / TRUNCATE interdits, aucune écriture directe.
DROP TRIGGER IF EXISTS trg_pos_deposits_immutable ON public.pos_deposits;
CREATE TRIGGER trg_pos_deposits_immutable
  BEFORE UPDATE OR DELETE ON public.pos_deposits
  FOR EACH ROW EXECUTE FUNCTION public.pos_forbid_change();
DROP TRIGGER IF EXISTS trg_pos_deposits_no_truncate ON public.pos_deposits;
CREATE TRIGGER trg_pos_deposits_no_truncate
  BEFORE TRUNCATE ON public.pos_deposits
  FOR EACH STATEMENT EXECUTE FUNCTION public.pos_forbid_truncate();
DROP TRIGGER IF EXISTS trg_pos_deposit_applications_immutable ON public.pos_deposit_applications;
CREATE TRIGGER trg_pos_deposit_applications_immutable
  BEFORE UPDATE OR DELETE ON public.pos_deposit_applications
  FOR EACH ROW EXECUTE FUNCTION public.pos_forbid_change();
DROP TRIGGER IF EXISTS trg_pos_deposit_applications_no_truncate ON public.pos_deposit_applications;
CREATE TRIGGER trg_pos_deposit_applications_no_truncate
  BEFORE TRUNCATE ON public.pos_deposit_applications
  FOR EACH STATEMENT EXECUTE FUNCTION public.pos_forbid_truncate();

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.pos_deposits
  FROM anon, authenticated, service_role;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.pos_deposit_applications
  FROM anon, authenticated, service_role;

ALTER TABLE public.pos_deposits ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_deposits_select ON public.pos_deposits;
CREATE POLICY pos_deposits_select ON public.pos_deposits
  FOR SELECT TO authenticated USING (public.is_pos());
GRANT SELECT ON public.pos_deposits TO authenticated;

ALTER TABLE public.pos_deposit_applications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_deposit_applications_select ON public.pos_deposit_applications;
CREATE POLICY pos_deposit_applications_select ON public.pos_deposit_applications
  FOR SELECT TO authenticated USING (public.is_pos());
GRANT SELECT ON public.pos_deposit_applications TO authenticated;

-- -----------------------------------------------------------------------------
-- Solde disponible d'un acompte = versé − imputé − remboursé.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_deposit_available(p_deposit_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT d.amount_cents
         - coalesce((SELECT sum(a.amount_cents) FROM public.pos_deposit_applications a WHERE a.deposit_id = d.id), 0)
         - coalesce((SELECT sum(r.amount_cents) FROM public.pos_deposits r WHERE r.refund_of_deposit_id = d.id), 0)
  FROM public.pos_deposits d
  WHERE d.id = p_deposit_id AND d.kind = 'deposit';
$$;
COMMENT ON FUNCTION public.pos_deposit_available(uuid) IS 'POS NF525 (0.6.0) : solde disponible d''un acompte (versé − imputé − remboursé), NULL si inconnu.';
REVOKE ALL ON FUNCTION public.pos_deposit_available(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_deposit_available(uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Acomptes d'un client (lecture) : versements avec leur solde ; p_open_only =
-- solde > 0 ; p_quote_id filtre un devis.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_deposit_balances(
  p_customer_account_id uuid,
  p_quote_id            uuid    DEFAULT NULL,
  p_open_only           boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM public.pos_require_pos();
  SELECT coalesce(jsonb_agg(x.j ORDER BY x.created_at), '[]'::jsonb) INTO v_out
  FROM (
    SELECT d.created_at, jsonb_build_object(
             'id', d.id, 'deposit_code', d.deposit_code, 'created_at', public.pos_canonical_ts(d.created_at),
             'customer_account_id', d.customer_account_id, 'customer_snapshot', d.customer_snapshot,
             'quote_id', d.quote_id, 'quote_number', d.quote_number, 'method', d.method,
             'amount_cents', d.amount_cents,
             'applied_cents', coalesce((SELECT sum(a.amount_cents) FROM public.pos_deposit_applications a WHERE a.deposit_id = d.id), 0),
             'refunded_cents', coalesce((SELECT sum(r.amount_cents) FROM public.pos_deposits r WHERE r.refund_of_deposit_id = d.id), 0),
             'available_cents', public.pos_deposit_available(d.id)) AS j
    FROM public.pos_deposits d
    WHERE d.kind = 'deposit'
      AND d.customer_account_id = p_customer_account_id
      AND (p_quote_id IS NULL OR d.quote_id = p_quote_id)
  ) x
  WHERE NOT coalesce(p_open_only, true) OR (x.j ->> 'available_cents')::bigint > 0;
  RETURN v_out;
END;
$$;
COMMENT ON FUNCTION public.pos_deposit_balances(uuid, uuid, boolean) IS
  'POS NF525 (0.6.0) : acomptes d''un client (option devis), avec imputé, remboursé et solde disponible.';
REVOKE ALL ON FUNCTION public.pos_deposit_balances(uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_deposit_balances(uuid, uuid, boolean) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Contrôles communs (session ouverte non périmée, moyen de paiement).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_deposit_check_payment(
  p_method          text,
  p_reference       text,
  p_tpe_response    jsonb,
  p_manual_fallback boolean
)
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF p_method IS NULL OR p_method NOT IN ('cb', 'cash', 'cheque', 'transfer') THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_method","reason":"cb | cash | cheque | transfer"}'::jsonb);
  END IF;
  IF p_method IN ('cheque', 'transfer') AND nullif(btrim(coalesce(p_reference, '')), '') IS NULL THEN
    PERFORM public.pos_error('VALIDATION', jsonb_build_object('field', 'p_reference', 'reason', 'required for ' || p_method));
  END IF;
  IF p_reference IS NOT NULL AND length(btrim(p_reference)) > 120 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reference","reason":"<= 120 characters"}'::jsonb);
  END IF;
  IF p_method = 'cb' AND coalesce(p_manual_fallback, false)
     AND nullif(btrim(coalesce(p_tpe_response ->> 'reason', '')), '') IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_tpe_response.reason","reason":"required when manual_fallback"}'::jsonb);
  END IF;
  IF p_method <> 'cb' AND coalesce(p_manual_fallback, false) THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_manual_fallback","reason":"card payments only"}'::jsonb);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.pos_deposit_check_payment(text, text, jsonb, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.pos_deposit_lock_session(p_session_id uuid)
RETURNS public.pos_sessions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_session   public.pos_sessions;
  v_day_start timestamptz;
BEGIN
  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_session.status <> 'open' THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', p_session_id));
  END IF;
  -- Comme une vente : argent encaissé ⇒ Z de la veille établi d'abord (0.4.0 lot 2).
  SELECT b.period_start INTO v_day_start FROM public.pos_period_bounds('daily', now()) b;
  IF v_session.opened_at < v_day_start THEN
    PERFORM public.pos_error('SESSION_STALE', jsonb_build_object(
      'session_id', v_session.id, 'session_number', v_session.session_number,
      'opened_at', v_session.opened_at, 'day_start', v_day_start, 'register_id', v_session.register_id));
  END IF;
  RETURN v_session;
END;
$$;
REVOKE ALL ON FUNCTION public.pos_deposit_lock_session(uuid) FROM PUBLIC, anon, authenticated;

-- Numéro continu par caisse et code ACP-<caisse>-<nnnnnn>.
CREATE OR REPLACE FUNCTION public.pos_deposit_next_number(p_register_id uuid, OUT o_number bigint, OUT o_code text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  UPDATE public.pos_counters SET value = value + 1
  WHERE register_id = p_register_id AND kind = 'deposit'
  RETURNING value INTO o_number;
  IF o_number IS NULL THEN
    PERFORM public.pos_error('REGISTER_NOT_FOUND', jsonb_build_object('register_id', p_register_id, 'reason', 'missing deposit counter'));
  END IF;
  SELECT 'ACP-' || r.code || '-' || lpad(o_number::text, 6, '0') INTO o_code
  FROM public.pos_registers r WHERE r.id = p_register_id;
END;
$$;
REVOKE ALL ON FUNCTION public.pos_deposit_next_number(uuid) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- pos_record_deposit : encaissement d'un acompte (seule voie d'écriture).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_record_deposit(
  p_session_id          uuid,
  p_client_deposit_id   uuid,
  p_customer_account_id uuid,
  p_customer_snapshot   jsonb,
  p_quote_id            uuid,
  p_quote_number        text,
  p_amount_cents        bigint,
  p_method              text,
  p_reference           text    DEFAULT NULL,
  p_tpe_response        jsonb   DEFAULT NULL,
  p_manual_fallback     boolean DEFAULT false,
  p_created_by          uuid    DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_session  public.pos_sessions;
  v_existing public.pos_deposits;
  v_deposit  public.pos_deposits;
  v_user     uuid := coalesce(auth.uid(), p_created_by);
  v_ref      text := nullif(btrim(coalesce(p_reference, '')), '');
  v_quote_no text := nullif(btrim(coalesce(p_quote_number, '')), '');
  v_snapshot jsonb;
  v_num      record;
  v_id       uuid := gen_random_uuid();
  v_event_id bigint;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_client_deposit_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_client_deposit_id","reason":"required"}'::jsonb);
  END IF;
  SELECT * INTO v_existing FROM public.pos_deposits d WHERE d.client_deposit_id = p_client_deposit_id;
  IF FOUND THEN
    RETURN jsonb_build_object('deposit', to_jsonb(v_existing), 'available_cents', public.pos_deposit_available(v_existing.id),
                              'idempotent_replay', true);
  END IF;

  IF p_customer_account_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_customer_account_id","reason":"required"}'::jsonb);
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents <= 0 OR p_amount_cents > 100000000 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"integer 1..100000000 required"}'::jsonb);
  END IF;
  IF v_quote_no IS NOT NULL AND length(v_quote_no) > 60 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_quote_number","reason":"<= 60 characters"}'::jsonb);
  END IF;
  PERFORM public.pos_deposit_check_payment(p_method, v_ref, p_tpe_response, p_manual_fallback);
  IF jsonb_typeof(p_customer_snapshot) = 'object' THEN
    v_snapshot := jsonb_strip_nulls(p_customer_snapshot);
  END IF;

  v_session := public.pos_deposit_lock_session(p_session_id);
  SELECT * INTO v_num FROM public.pos_deposit_next_number(v_session.register_id);

  v_event_id := public.pos_insert_event(v_session.register_id, p_session_id, v_user, 'deposit',
    jsonb_build_object('deposit_id', v_id, 'deposit_number', v_num.o_number, 'deposit_code', v_num.o_code,
                       'session_number', v_session.session_number, 'client_deposit_id', p_client_deposit_id,
                       'customer_account_id', p_customer_account_id, 'customer_snapshot', v_snapshot,
                       'quote_id', p_quote_id, 'quote_number', v_quote_no,
                       'amount_cents', p_amount_cents, 'method', p_method, 'reference', v_ref,
                       'manual_fallback', coalesce(p_manual_fallback, false)));

  INSERT INTO public.pos_deposits
    (id, register_id, session_id, deposit_number, deposit_code, kind, customer_account_id, customer_snapshot,
     quote_id, quote_number, amount_cents, method, reference, tpe_response, manual_fallback,
     client_deposit_id, event_id, created_by)
  VALUES
    (v_id, v_session.register_id, p_session_id, v_num.o_number, v_num.o_code, 'deposit', p_customer_account_id, v_snapshot,
     p_quote_id, v_quote_no, p_amount_cents, p_method, v_ref, p_tpe_response, coalesce(p_manual_fallback, false),
     p_client_deposit_id, v_event_id, v_user)
  RETURNING * INTO v_deposit;

  RETURN jsonb_build_object('deposit', to_jsonb(v_deposit), 'available_cents', v_deposit.amount_cents,
                            'idempotent_replay', false);
END;
$$;
COMMENT ON FUNCTION public.pos_record_deposit(uuid, uuid, uuid, jsonb, uuid, text, bigint, text, text, jsonb, boolean, uuid) IS
  'POS NF525 (0.6.0) : encaisse un acompte hors CA (session ouverte non périmée), numéro ACP continu par caisse, idempotent (client_deposit_id), JET deposit. Retourne {deposit, available_cents, idempotent_replay}.';
REVOKE ALL ON FUNCTION public.pos_record_deposit(uuid, uuid, uuid, jsonb, uuid, text, bigint, text, text, jsonb, boolean, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_record_deposit(uuid, uuid, uuid, jsonb, uuid, text, bigint, text, text, jsonb, boolean, uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_refund_deposit : remboursement (partiel ou total) du solde NON imputé.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_refund_deposit(
  p_session_id        uuid,
  p_client_deposit_id uuid,
  p_deposit_id        uuid,
  p_amount_cents      bigint,
  p_method            text,
  p_reason            text,
  p_reference         text    DEFAULT NULL,
  p_tpe_response      jsonb   DEFAULT NULL,
  p_manual_fallback   boolean DEFAULT false,
  p_created_by        uuid    DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_session  public.pos_sessions;
  v_existing public.pos_deposits;
  v_origin   public.pos_deposits;
  v_refund   public.pos_deposits;
  v_user     uuid := coalesce(auth.uid(), p_created_by);
  v_ref      text := nullif(btrim(coalesce(p_reference, '')), '');
  v_reason   text := btrim(coalesce(p_reason, ''));
  v_avail    bigint;
  v_num      record;
  v_id       uuid := gen_random_uuid();
  v_event_id bigint;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_client_deposit_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_client_deposit_id","reason":"required"}'::jsonb);
  END IF;
  SELECT * INTO v_existing FROM public.pos_deposits d WHERE d.client_deposit_id = p_client_deposit_id;
  IF FOUND THEN
    RETURN jsonb_build_object('deposit', to_jsonb(v_existing),
                              'available_cents', public.pos_deposit_available(v_existing.refund_of_deposit_id),
                              'idempotent_replay', true);
  END IF;

  IF p_amount_cents IS NULL OR p_amount_cents <= 0 OR p_amount_cents > 100000000 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"integer 1..100000000 required"}'::jsonb);
  END IF;
  IF length(v_reason) < 3 OR length(v_reason) > 300 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reason","reason":"3..300 characters required"}'::jsonb);
  END IF;
  PERFORM public.pos_deposit_check_payment(p_method, v_ref, p_tpe_response, p_manual_fallback);

  v_session := public.pos_deposit_lock_session(p_session_id);

  -- Verrou de l'acompte d'origine : sérialise imputations et remboursements.
  SELECT * INTO v_origin FROM public.pos_deposits d WHERE d.id = p_deposit_id AND d.kind = 'deposit' FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.pos_error('DEPOSIT_NOT_FOUND', jsonb_build_object('deposit_id', p_deposit_id));
  END IF;
  v_avail := public.pos_deposit_available(v_origin.id);
  IF p_amount_cents > v_avail THEN
    PERFORM public.pos_error('DEPOSIT_INSUFFICIENT', jsonb_build_object(
      'deposit_code', v_origin.deposit_code, 'requested_cents', p_amount_cents, 'available_cents', v_avail));
  END IF;

  SELECT * INTO v_num FROM public.pos_deposit_next_number(v_session.register_id);

  v_event_id := public.pos_insert_event(v_session.register_id, p_session_id, v_user, 'deposit_refund',
    jsonb_build_object('deposit_id', v_id, 'deposit_number', v_num.o_number, 'deposit_code', v_num.o_code,
                       'session_number', v_session.session_number, 'client_deposit_id', p_client_deposit_id,
                       'refund_of_deposit_id', v_origin.id, 'refund_of_deposit_code', v_origin.deposit_code,
                       'customer_account_id', v_origin.customer_account_id,
                       'amount_cents', p_amount_cents, 'method', p_method, 'reference', v_ref,
                       'manual_fallback', coalesce(p_manual_fallback, false), 'reason', v_reason));

  INSERT INTO public.pos_deposits
    (id, register_id, session_id, deposit_number, deposit_code, kind, refund_of_deposit_id, customer_account_id,
     customer_snapshot, quote_id, quote_number, amount_cents, method, reference, tpe_response, manual_fallback,
     reason, client_deposit_id, event_id, created_by)
  VALUES
    (v_id, v_session.register_id, p_session_id, v_num.o_number, v_num.o_code, 'refund', v_origin.id, v_origin.customer_account_id,
     v_origin.customer_snapshot, v_origin.quote_id, v_origin.quote_number, p_amount_cents, p_method, v_ref, p_tpe_response,
     coalesce(p_manual_fallback, false), v_reason, p_client_deposit_id, v_event_id, v_user)
  RETURNING * INTO v_refund;

  RETURN jsonb_build_object('deposit', to_jsonb(v_refund), 'available_cents', v_avail - p_amount_cents,
                            'idempotent_replay', false);
END;
$$;
COMMENT ON FUNCTION public.pos_refund_deposit(uuid, uuid, uuid, bigint, text, text, text, jsonb, boolean, uuid) IS
  'POS NF525 (0.6.0) : rembourse tout ou partie du solde non imputé d''un acompte (numéro ACP continu, idempotent, JET deposit_refund).';
REVOKE ALL ON FUNCTION public.pos_refund_deposit(uuid, uuid, uuid, bigint, text, text, text, jsonb, boolean, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_refund_deposit(uuid, uuid, uuid, bigint, text, text, text, jsonb, boolean, uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Agrégats d'acomptes d'une session (X, Z1, JET session_close).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_session_deposit_figures(p_session_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT jsonb_build_object(
    'received', coalesce((SELECT jsonb_agg(jsonb_build_object('method', g.method, 'amount_cents', g.amt, 'count', g.cnt) ORDER BY g.method)
                          FROM (SELECT d.method, sum(d.amount_cents)::bigint AS amt, count(*)::int AS cnt
                                FROM public.pos_deposits d WHERE d.session_id = p_session_id AND d.kind = 'deposit'
                                GROUP BY d.method) g), '[]'::jsonb),
    'refunded', coalesce((SELECT jsonb_agg(jsonb_build_object('method', g.method, 'amount_cents', g.amt, 'count', g.cnt) ORDER BY g.method)
                          FROM (SELECT d.method, sum(d.amount_cents)::bigint AS amt, count(*)::int AS cnt
                                FROM public.pos_deposits d WHERE d.session_id = p_session_id AND d.kind = 'refund'
                                GROUP BY d.method) g), '[]'::jsonb),
    'applied_cents', coalesce((SELECT sum(p.amount_cents) FROM public.pos_payments p
                               JOIN public.pos_transactions t ON t.id = p.transaction_id
                               WHERE t.session_id = p_session_id AND p.method = 'deposit'), 0)::bigint,
    'cash_in_cents', coalesce((SELECT sum(d.amount_cents) FROM public.pos_deposits d
                               WHERE d.session_id = p_session_id AND d.kind = 'deposit' AND d.method = 'cash'), 0)::bigint,
    'cash_out_cents', coalesce((SELECT sum(d.amount_cents) FROM public.pos_deposits d
                                WHERE d.session_id = p_session_id AND d.kind = 'refund' AND d.method = 'cash'), 0)::bigint);
$$;
COMMENT ON FUNCTION public.pos_session_deposit_figures(uuid) IS
  'POS NF525 (0.6.0) : acomptes d''une session — versés et remboursés par moyen, imputés sur les ventes, flux espèces.';
REVOKE ALL ON FUNCTION public.pos_session_deposit_figures(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_session_deposit_figures(uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_finalize_sale (corps 0.4.0 de 20261031180400_pos_offline_refs.sql) :
-- moyen de paiement `deposit` (imputation d'acompte) ; calcul, hash v1,
-- numérotation et JET inchangés hors la clé `deposits` de l'événement de vente.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_finalize_sale(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_client_txn_id  uuid;
  v_register_id    uuid;
  v_session_id     uuid;
  v_kind           text;
  v_refund_of      uuid;
  v_refund_reason  text;
  v_business_at    timestamptz;
  v_customer_id    uuid;
  v_quote_id       uuid;
  v_cashier_id     uuid;
  v_change         bigint;
  v_register       public.pos_registers;
  v_session        public.pos_sessions;
  v_existing       public.pos_transactions;
  v_target         public.pos_transactions;
  v_txn            public.pos_transactions;
  v_cart           jsonb;
  v_totals         jsonb;
  v_received       jsonb;
  v_payments       jsonb := '[]'::jsonb;
  v_pay            jsonb;
  v_pay_idx        int := 0;
  v_method         text;
  v_amount         bigint;
  v_reference      text;
  v_tendered       bigint := 0;
  v_has_cash       boolean := false;
  v_chk            record;
  v_snapshot       jsonb;
  v_ticket_number  bigint;
  v_prev_hash      text;
  v_lines_digest   text;
  v_pay_digest     text;
  v_hash           text;
  v_lines_out      jsonb;
  v_payments_out   jsonb;
  v_offline        boolean;
  v_deferred       boolean;
  v_tol            jsonb;
  v_orig_session   uuid;
  v_day_start      timestamptz;
  v_dep_pay        record;
  v_dep            public.pos_deposits;
  v_dep_avail      bigint;
  v_dep_apply      jsonb := '[]'::jsonb;
  v_dep_total      bigint := 0;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"payload","reason":"object expected"}'::jsonb);
  END IF;

  -- ---------------------------------------------------------------- en-tête
  BEGIN
    v_client_txn_id := (p_payload ->> 'client_txn_id')::uuid;
    v_register_id   := (p_payload ->> 'register_id')::uuid;
    v_session_id    := (p_payload ->> 'session_id')::uuid;
    v_refund_of     := nullif(p_payload ->> 'refund_of_transaction_id', '')::uuid;
    v_customer_id   := nullif(p_payload ->> 'customer_account_id', '')::uuid;
    v_quote_id      := nullif(p_payload ->> 'quote_id', '')::uuid;
    v_business_at   := (p_payload ->> 'business_at')::timestamptz;
    v_cashier_id    := coalesce(auth.uid(), nullif(p_payload ->> 'cashier_id', '')::uuid);
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format THEN
    PERFORM public.pos_error('VALIDATION', jsonb_build_object('reason', 'invalid identifier or date', 'sqlerrm', SQLERRM));
  END;

  v_kind          := p_payload ->> 'kind';
  v_refund_reason := nullif(btrim(coalesce(p_payload ->> 'refund_reason', '')), '');
  v_change        := coalesce((p_payload ->> 'change_cents')::bigint, 0);

  IF v_client_txn_id IS NULL OR v_register_id IS NULL OR v_session_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"reason":"client_txn_id, register_id and session_id are required"}'::jsonb);
  END IF;
  IF v_kind IS NULL OR v_kind NOT IN ('sale', 'refund') THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"kind","reason":"sale|refund"}'::jsonb);
  END IF;
  IF v_business_at IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"business_at","reason":"ISO timestamp required"}'::jsonb);
  END IF;
  IF v_cashier_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"cashier_id","reason":"auth.uid() or payload.cashier_id required"}'::jsonb);
  END IF;
  IF v_change < 0 THEN
    PERFORM public.pos_error('PAYMENTS_MISMATCH', '{"reason":"change_cents must be >= 0"}'::jsonb);
  END IF;

  SELECT * INTO v_register FROM public.pos_registers r WHERE r.id = v_register_id;
  IF NOT FOUND THEN
    PERFORM public.pos_error('REGISTER_NOT_FOUND', jsonb_build_object('register_id', v_register_id));
  END IF;

  -- ------------------------------------------------ verrou caisse + idempotence
  -- Le verrou sérialise les ventes d'une même caisse (numérotation, chaînage) et
  -- garantit que la relecture d'idempotence voit une éventuelle vente concurrente.
  PERFORM pg_advisory_xact_lock(hashtext('pos_txn:' || v_register_id::text));

  SELECT * INTO v_existing FROM public.pos_transactions t WHERE t.client_txn_id = v_client_txn_id;
  IF FOUND THEN
    SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_no), '[]'::jsonb) INTO v_lines_out
    FROM public.pos_transaction_lines l WHERE l.transaction_id = v_existing.id;
    SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.created_at, p.id), '[]'::jsonb) INTO v_payments_out
    FROM public.pos_payments p WHERE p.transaction_id = v_existing.id;
    RETURN jsonb_build_object(
      'idempotent_replay', true,
      'transaction_id',    v_existing.id,
      'transaction',       to_jsonb(v_existing),
      'lines',             v_lines_out,
      'payments',          v_payments_out
    );
  END IF;

  -- ------------------------------------------- horodatage (lot 4, anti-antidatage)
  -- Placé après l'idempotence : le rejeu d'une vente déjà enregistrée réussit toujours.
  v_offline  := coalesce((p_payload ->> 'offline_queued')::boolean, false);
  v_deferred := coalesce((p_payload ->> 'deferred_capture')::boolean, false);
  IF v_offline AND v_kind = 'refund' THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"offline_queued","reason":"refunds are not allowed offline"}'::jsonb);
  END IF;
  -- deferred_capture (lot 4 bis) : paiement déjà capté par le TPE, enregistrement retardé par une
  -- coupure. Exige une CB réelle (preuve : transaction TPE) ; ouvre la fenêtre hors ligne et le
  -- rattachement de session, y compris pour un remboursement.
  IF v_deferred AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(coalesce(p_payload -> 'payments', '[]'::jsonb)) p
       WHERE p ->> 'method' = 'cb' AND NOT coalesce((p ->> 'manual_fallback')::boolean, false)) THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"deferred_capture","reason":"requires a card payment captured by the terminal"}'::jsonb);
  END IF;
  SELECT s.value INTO v_tol FROM public.pos_settings s WHERE s.key = 'clock_tolerance';
  v_tol := coalesce(v_tol, '{}'::jsonb);
  IF v_offline OR v_deferred THEN
    IF v_business_at < now() - make_interval(hours => coalesce((v_tol ->> 'offline_hours')::int, 72))
       OR v_business_at > now() + make_interval(mins => coalesce((v_tol ->> 'future_minutes')::int, 5)) THEN
      PERFORM public.pos_error('BUSINESS_AT_OUT_OF_RANGE', jsonb_build_object(
        'business_at', v_business_at, 'server_now', now(), 'offline_queued', v_offline,
        'deferred_capture', v_deferred, 'tolerance', v_tol));
    END IF;
  ELSIF abs(extract(epoch FROM (v_business_at - now()))) > 60 * coalesce((v_tol ->> 'online_minutes')::int, 10) THEN
    PERFORM public.pos_error('BUSINESS_AT_OUT_OF_RANGE', jsonb_build_object(
      'business_at', v_business_at, 'server_now', now(), 'offline_queued', false, 'tolerance', v_tol));
  END IF;

  -- ---------------------------------------------------------------- session
  -- Vente hors ligne rejouée après la clôture de sa session : rattachée à la
  -- session ouverte de la caisse (elle entre dans le Z suivant ; business_date
  -- d'origine conservée ; événement JET offline_reattached). Le Z déjà calculé
  -- n'est jamais modifié.
  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = v_session_id AND s.register_id = v_register_id;
  IF NOT FOUND THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', v_session_id, 'register_id', v_register_id));
  END IF;
  IF v_session.status <> 'open' THEN
    IF NOT (v_offline OR v_deferred) THEN
      PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', v_session_id, 'register_id', v_register_id));
    END IF;
    SELECT * INTO v_session FROM public.pos_sessions s WHERE s.register_id = v_register_id AND s.status = 'open';
    IF NOT FOUND THEN
      PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object(
        'session_id', v_session_id, 'register_id', v_register_id, 'reason', 'offline sale replay needs an open session'));
    END IF;
    v_orig_session := v_session_id;
    v_session_id   := v_session.id;
  END IF;

  -- 0.4.0 lot 2 : clôture Z journalière garantie. Une session ouverte avant le début du
  -- jour courant (heure de Paris) est périmée : aucune vente ni remboursement, en ligne ou
  -- rejoué, tant que son Z1 n'est pas établi (SESSION_STALE, 409). Le rejeu hors ligne
  -- garde son rattachement : après le Z, la vente rejoint la nouvelle session.
  SELECT b.period_start INTO v_day_start FROM public.pos_period_bounds('daily', now()) b;
  IF v_session.opened_at < v_day_start THEN
    PERFORM public.pos_error('SESSION_STALE', jsonb_build_object(
      'session_id', v_session.id, 'session_number', v_session.session_number,
      'opened_at', v_session.opened_at, 'day_start', v_day_start, 'register_id', v_register_id));
  END IF;

  -- ------------------------------------------------------- calcul du panier
  v_cart   := public.pos_compute_cart(p_payload -> 'lines');
  v_totals := v_cart -> 'totals';

  v_received := p_payload -> 'totals';
  IF v_received IS NOT NULL AND jsonb_typeof(v_received) = 'object' THEN
    IF (v_received ->> 'total_ht_cents')::bigint  IS DISTINCT FROM (v_totals ->> 'total_ht_cents')::bigint
    OR (v_received ->> 'total_vat_cents')::bigint IS DISTINCT FROM (v_totals ->> 'total_vat_cents')::bigint
    OR (v_received ->> 'total_ttc_cents')::bigint IS DISTINCT FROM (v_totals ->> 'total_ttc_cents')::bigint THEN
      PERFORM public.pos_error('TOTALS_MISMATCH', jsonb_build_object('expected', v_totals, 'received', v_received));
    END IF;
  END IF;

  -- ------------------------------------------------------------ paiements
  IF p_payload -> 'payments' IS NULL OR jsonb_typeof(p_payload -> 'payments') <> 'array'
     OR jsonb_array_length(p_payload -> 'payments') = 0 THEN
    PERFORM public.pos_error('PAYMENTS_MISMATCH', '{"reason":"at least one payment required"}'::jsonb);
  END IF;

  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_payload -> 'payments') LOOP
    v_pay_idx   := v_pay_idx + 1;
    v_method    := v_pay ->> 'method';
    v_amount    := (v_pay ->> 'amount_cents')::bigint;
    v_reference := nullif(btrim(coalesce(v_pay ->> 'reference', '')), '');

    IF v_method IS NULL OR v_method NOT IN ('cb', 'cash', 'cheque', 'gift_ucia', 'transfer', 'deposit') THEN
      PERFORM public.pos_error('VALIDATION', jsonb_build_object('payment', v_pay_idx, 'field', 'method', 'reason', 'cb|cash|cheque|gift_ucia|transfer|deposit'));
    END IF;
    IF v_amount IS NULL THEN
      PERFORM public.pos_error('VALIDATION', jsonb_build_object('payment', v_pay_idx, 'field', 'amount_cents', 'reason', 'integer required'));
    END IF;
    IF v_method IN ('cheque', 'gift_ucia', 'transfer', 'deposit') AND v_reference IS NULL THEN
      PERFORM public.pos_error('VALIDATION', jsonb_build_object('payment', v_pay_idx, 'field', 'reference', 'reason', 'required for ' || v_method));
    END IF;
    IF v_method = 'cb' AND coalesce((v_pay ->> 'manual_fallback')::boolean, false)
       AND nullif(btrim(coalesce(v_pay -> 'tpe_response' ->> 'reason', '')), '') IS NULL THEN
      PERFORM public.pos_error('VALIDATION', jsonb_build_object('payment', v_pay_idx, 'field', 'tpe_response.reason', 'reason', 'required when manual_fallback'));
    END IF;
    IF (v_kind = 'sale' AND v_amount < 0) OR (v_kind = 'refund' AND v_amount > 0) THEN
      PERFORM public.pos_error('PAYMENTS_MISMATCH', jsonb_build_object('payment', v_pay_idx, 'reason', 'amount sign inconsistent with kind ' || v_kind));
    END IF;
    -- 0.6.0 : imputation d'acompte — ventes uniquement, montant > 0 (le remboursement d'un
    -- acompte passe par pos_refund_deposit, jamais par un ticket).
    IF v_method = 'deposit' AND (v_kind <> 'sale' OR v_amount <= 0) THEN
      PERFORM public.pos_error('VALIDATION', jsonb_build_object('payment', v_pay_idx, 'field', 'method', 'reason', 'deposit: sale with amount > 0 only'));
    END IF;

    v_tendered := v_tendered + v_amount;
    v_has_cash := v_has_cash OR v_method = 'cash';
    v_payments := v_payments || jsonb_build_object(
      'method',          v_method,
      'amount_cents',    v_amount,
      'reference',       v_reference,
      'tpe_response',    v_pay -> 'tpe_response',
      'manual_fallback', coalesce((v_pay ->> 'manual_fallback')::boolean, false)
    );
  END LOOP;

  IF v_tendered - v_change <> (v_totals ->> 'total_ttc_cents')::bigint THEN
    PERFORM public.pos_error('PAYMENTS_MISMATCH', jsonb_build_object(
      'reason', 'sum(payments) - change_cents must equal total_ttc_cents',
      'tendered_cents', v_tendered, 'change_cents', v_change, 'total_ttc_cents', (v_totals ->> 'total_ttc_cents')::bigint));
  END IF;
  IF v_change > 0 AND NOT v_has_cash THEN
    PERFORM public.pos_error('PAYMENTS_MISMATCH', jsonb_build_object('reason', 'change_cents > 0 requires a cash payment', 'change_cents', v_change));
  END IF;
  IF v_kind = 'refund' AND v_change <> 0 THEN
    PERFORM public.pos_error('PAYMENTS_MISMATCH', jsonb_build_object('reason', 'change_cents must be 0 on a refund', 'change_cents', v_change));
  END IF;

  -- ---------------------------------------------------------- remboursement
  IF v_kind = 'refund' THEN
    IF v_refund_of IS NULL THEN
      PERFORM public.pos_error('VALIDATION', '{"field":"refund_of_transaction_id","reason":"required for refund"}'::jsonb);
    END IF;
    IF v_refund_reason IS NULL THEN
      PERFORM public.pos_error('VALIDATION', '{"field":"refund_reason","reason":"required for refund"}'::jsonb);
    END IF;
    SELECT * INTO v_target FROM public.pos_transactions t
    WHERE t.id = v_refund_of AND t.register_id = v_register_id AND t.kind = 'sale';
    IF NOT FOUND THEN
      PERFORM public.pos_error('REFUND_TARGET_NOT_FOUND', jsonb_build_object('refund_of_transaction_id', v_refund_of, 'register_id', v_register_id));
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_cart -> 'lines') l WHERE (l ->> 'qty')::numeric > 0) THEN
      PERFORM public.pos_error('VALIDATION', '{"field":"lines.qty","reason":"refund lines must have negative qty"}'::jsonb);
    END IF;

    -- Par produit (ou libellé si pas de product_id) : déjà remboursé + demandé <= vendu
    FOR v_chk IN
      WITH req AS (
        SELECT coalesce(l ->> 'product_id', 'label:' || (l ->> 'label')) AS k, sum(-(l ->> 'qty')::numeric) AS q
        FROM jsonb_array_elements(v_cart -> 'lines') l GROUP BY 1
      ), sold AS (
        SELECT coalesce(l.product_id::text, 'label:' || l.label) AS k, sum(l.qty) AS q
        FROM public.pos_transaction_lines l WHERE l.transaction_id = v_refund_of GROUP BY 1
      ), done AS (
        SELECT coalesce(l.product_id::text, 'label:' || l.label) AS k, sum(-l.qty) AS q
        FROM public.pos_transaction_lines l
        JOIN public.pos_transactions t ON t.id = l.transaction_id
        WHERE t.refund_of_transaction_id = v_refund_of GROUP BY 1
      )
      SELECT req.k, req.q AS requested, coalesce(sold.q, 0) AS sold, coalesce(done.q, 0) AS already
      FROM req LEFT JOIN sold USING (k) LEFT JOIN done USING (k)
      WHERE req.q + coalesce(done.q, 0) > coalesce(sold.q, 0)
      ORDER BY req.k
      LIMIT 1
    LOOP
      PERFORM public.pos_error('REFUND_EXCEEDS_SOLD', jsonb_build_object(
        'key', v_chk.k, 'requested', v_chk.requested, 'already_refunded', v_chk.already, 'sold', v_chk.sold,
        'refund_of_transaction_id', v_refund_of));
    END LOOP;
  ELSE
    v_refund_of     := NULL;
    v_refund_reason := NULL;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_cart -> 'lines') l WHERE (l ->> 'qty')::numeric < 0) THEN
      PERFORM public.pos_error('VALIDATION', '{"field":"lines.qty","reason":"sale lines must have positive qty"}'::jsonb);
    END IF;
  END IF;

  -- ------------------------------------------------------- client / devis
  -- Le snapshot client (customer_360 ma-papeterie) est fourni par l'Edge
  -- Function pos-checkout via le bridge pos_customer_get ; quote_id /
  -- quote_number sont vérifiés par l'Edge Function (QUOTE_NOT_FOUND) et
  -- stockés tels quels.
  IF jsonb_typeof(p_payload -> 'customer_snapshot') = 'object' THEN
    v_snapshot := jsonb_strip_nulls(p_payload -> 'customer_snapshot');
  END IF;

  -- ------------------------------------------------ acomptes imputés (0.6.0)
  -- Référence = code ACP. Acompte verrouillé (FOR UPDATE) jusqu'à la fin de la
  -- transaction : deux ventes concurrentes ne peuvent pas imputer le même solde.
  FOR v_dep_pay IN
    SELECT p ->> 'reference' AS ref, sum((p ->> 'amount_cents')::bigint)::bigint AS amt
    FROM jsonb_array_elements(v_payments) p
    WHERE p ->> 'method' = 'deposit'
    GROUP BY 1 ORDER BY 1
  LOOP
    SELECT * INTO v_dep FROM public.pos_deposits d WHERE d.deposit_code = v_dep_pay.ref AND d.kind = 'deposit' FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM public.pos_error('DEPOSIT_NOT_FOUND', jsonb_build_object('deposit_code', v_dep_pay.ref));
    END IF;
    IF v_dep.customer_account_id IS DISTINCT FROM v_customer_id THEN
      PERFORM public.pos_error('DEPOSIT_CUSTOMER_MISMATCH', jsonb_build_object(
        'deposit_code', v_dep.deposit_code, 'customer_account_id', v_customer_id));
    END IF;
    v_dep_avail := public.pos_deposit_available(v_dep.id);
    IF v_dep_pay.amt > v_dep_avail THEN
      PERFORM public.pos_error('DEPOSIT_INSUFFICIENT', jsonb_build_object(
        'deposit_code', v_dep.deposit_code, 'requested_cents', v_dep_pay.amt, 'available_cents', v_dep_avail));
    END IF;
    v_dep_total := v_dep_total + v_dep_pay.amt;
    v_dep_apply := v_dep_apply || jsonb_build_object('deposit_id', v_dep.id, 'deposit_code', v_dep.deposit_code,
                                                     'amount_cents', v_dep_pay.amt);
  END LOOP;
  -- Un acompte ne se rend pas en monnaie : il ne dépasse jamais le total de la vente.
  IF v_dep_total > 0 AND v_dep_total > (v_totals ->> 'total_ttc_cents')::bigint THEN
    PERFORM public.pos_error('PAYMENTS_MISMATCH', jsonb_build_object(
      'reason', 'deposits exceed total_ttc_cents', 'deposits_cents', v_dep_total,
      'total_ttc_cents', (v_totals ->> 'total_ttc_cents')::bigint));
  END IF;

  -- -------------------------------------------- numérotation + chaînage
  UPDATE public.pos_counters
  SET value = value + 1
  WHERE register_id = v_register_id AND kind = 'ticket'
  RETURNING value INTO v_ticket_number;
  IF v_ticket_number IS NULL THEN
    PERFORM public.pos_error('REGISTER_NOT_FOUND', jsonb_build_object('register_id', v_register_id, 'reason', 'missing counter'));
  END IF;

  IF v_ticket_number = 1 THEN
    v_prev_hash := '';
  ELSE
    SELECT t.hash INTO v_prev_hash FROM public.pos_transactions t
    WHERE t.register_id = v_register_id AND t.ticket_number = v_ticket_number - 1;
    IF v_prev_hash IS NULL THEN
      PERFORM public.pos_error('CHAIN_INCONSISTENT', jsonb_build_object('register_id', v_register_id, 'missing_ticket', v_ticket_number - 1));
    END IF;
  END IF;

  v_lines_digest := public.pos_lines_digest_from_json(v_cart -> 'lines');
  v_pay_digest   := public.pos_payments_digest_from_json(v_payments);
  v_hash := public.pos_sha256(public.pos_build_canonical_txn(
    v_ticket_number, v_register.code, v_client_txn_id, v_business_at, v_kind,
    (v_totals ->> 'total_ht_cents')::bigint, (v_totals ->> 'total_vat_cents')::bigint, (v_totals ->> 'total_ttc_cents')::bigint,
    v_cart -> 'vat_breakdown', v_customer_id, v_lines_digest, v_pay_digest, v_prev_hash));

  -- ------------------------------------------------------------ insertion
  INSERT INTO public.pos_transactions (
    client_txn_id, register_id, session_id, ticket_number, kind,
    refund_of_transaction_id, refund_reason, business_at, business_date, cashier_id,
    customer_account_id, customer_snapshot, quote_id, quote_number, invoice_requested,
    total_ht_cents, total_vat_cents, total_ttc_cents, vat_breakdown,
    tendered_cents, change_cents, offline_queued, provisional_ref,
    prev_hash, hash, hash_version, signature_status, app_version
  ) VALUES (
    v_client_txn_id, v_register_id, v_session_id, v_ticket_number, v_kind,
    v_refund_of, v_refund_reason, v_business_at, (v_business_at AT TIME ZONE 'Europe/Paris')::date, v_cashier_id,
    v_customer_id, v_snapshot, v_quote_id, nullif(p_payload ->> 'quote_number', ''), coalesce((p_payload ->> 'invoice_requested')::boolean, false),
    (v_totals ->> 'total_ht_cents')::bigint, (v_totals ->> 'total_vat_cents')::bigint, (v_totals ->> 'total_ttc_cents')::bigint,
    v_cart -> 'vat_breakdown',
    v_tendered, v_change, v_offline, nullif(p_payload ->> 'provisional_ref', ''),
    v_prev_hash, v_hash, 1, 'pending_signature', nullif(p_payload ->> 'app_version', '')
  )
  RETURNING * INTO v_txn;

  INSERT INTO public.pos_transaction_lines (
    transaction_id, line_no, product_id, ean, sku, label, qty,
    unit_price_ttc_cents, unit_price_ht_cents, vat_rate, discount_percent, discount_reason,
    line_ttc_cents, line_ht_cents, line_vat_cents, eco_tax_cents,
    pricing_rule_id, price_tier_title, public_price_ttc_cents
  )
  SELECT v_txn.id, (l ->> 'line_no')::int, (l ->> 'product_id')::uuid, l ->> 'ean', l ->> 'sku', l ->> 'label', (l ->> 'qty')::numeric,
         (l ->> 'unit_price_ttc_cents')::bigint, (l ->> 'unit_price_ht_cents')::bigint, (l ->> 'vat_rate')::numeric,
         (l ->> 'discount_percent')::numeric, l ->> 'discount_reason',
         (l ->> 'line_ttc_cents')::bigint, (l ->> 'line_ht_cents')::bigint, (l ->> 'line_vat_cents')::bigint, (l ->> 'eco_tax_cents')::bigint,
         (l ->> 'pricing_rule_id')::uuid, l ->> 'price_tier_title', (l ->> 'public_price_ttc_cents')::bigint
  FROM jsonb_array_elements(v_cart -> 'lines') l;

  INSERT INTO public.pos_payments (transaction_id, method, amount_cents, reference, tpe_response, manual_fallback)
  SELECT v_txn.id, p ->> 'method', (p ->> 'amount_cents')::bigint, p ->> 'reference', p -> 'tpe_response', (p ->> 'manual_fallback')::boolean
  FROM jsonb_array_elements(v_payments) p;

  INSERT INTO public.pos_deposit_applications (deposit_id, transaction_id, amount_cents)
  SELECT (a ->> 'deposit_id')::uuid, v_txn.id, (a ->> 'amount_cents')::bigint
  FROM jsonb_array_elements(v_dep_apply) a;

  -- ------------------------------------------------------- stock (outbox)
  -- Le stock_boutique vit dans ma-papeterie : une ligne d'outbox par ligne de
  -- ticket avec product_id, appliquée par l'Edge Function pos-stock-sync
  -- (bridge pos_apply_stock_movements, idempotent). Vente : -qty ;
  -- remboursement : +|qty|. Les quantités fractionnaires sont arrondies (::int).
  INSERT INTO public.pos_stock_sync (transaction_id, product_id, qty_delta, idempotency_key)
  SELECT v_txn.id,
         (l ->> 'product_id')::uuid,
         -(((l ->> 'qty')::numeric)::int),
         v_txn.id::text || ':' || (l ->> 'line_no')
  FROM jsonb_array_elements(v_cart -> 'lines') l
  WHERE nullif(l ->> 'product_id', '') IS NOT NULL
    AND ((l ->> 'qty')::numeric)::int <> 0;

  -- ------------------------------------------------------------- JET
  -- Chaînage local de la file hors ligne (0.4.0 lot 5) : tracé au JET, jamais dans le hash v1.
  PERFORM public.pos_insert_event(v_register_id, v_session_id, v_cashier_id, v_kind,
    jsonb_build_object('transaction_id', v_txn.id, 'ticket_number', v_ticket_number, 'client_txn_id', v_client_txn_id,
                       'total_ttc_cents', v_txn.total_ttc_cents, 'refund_of_transaction_id', v_refund_of,
                       'offline_queued', v_txn.offline_queued, 'provisional_ref', v_txn.provisional_ref,
                       'deferred_capture', v_deferred)
    || jsonb_strip_nulls(jsonb_build_object(
         'offline_chain_prev', nullif(p_payload ->> 'offline_chain_prev', ''),
         'offline_chain_hash', nullif(p_payload ->> 'offline_chain_hash', ''),
         'deposits', CASE WHEN jsonb_array_length(v_dep_apply) > 0 THEN v_dep_apply END)),
    v_business_at);
  -- Référence provisoire OFF-<caisse>-<AAAAMMJJ>-<nnn> : inscrite, trous signalés (offline_gap).
  IF v_txn.provisional_ref IS NOT NULL THEN
    PERFORM public.pos_offline_ref_record(v_register_id, v_session_id, v_txn.provisional_ref, v_client_txn_id,
      v_txn.id, 'sale', nullif(p_payload ->> 'offline_chain_prev', ''), nullif(p_payload ->> 'offline_chain_hash', ''));
  END IF;
  IF v_orig_session IS NOT NULL THEN
    PERFORM public.pos_insert_event(v_register_id, v_session_id, v_cashier_id, 'offline_reattached',
      jsonb_build_object('transaction_id', v_txn.id, 'ticket_number', v_ticket_number,
                         'original_session_id', v_orig_session, 'session_id', v_session_id,
                         'provisional_ref', v_txn.provisional_ref),
      v_business_at);
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.line_no), '[]'::jsonb) INTO v_lines_out
  FROM public.pos_transaction_lines l WHERE l.transaction_id = v_txn.id;
  SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.created_at, p.id), '[]'::jsonb) INTO v_payments_out
  FROM public.pos_payments p WHERE p.transaction_id = v_txn.id;

  RETURN jsonb_build_object(
    'idempotent_replay', false,
    'transaction_id',    v_txn.id,
    'transaction',       to_jsonb(v_txn),
    'lines',             v_lines_out,
    'payments',          v_payments_out
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.pos_finalize_sale(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_finalize_sale(jsonb) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_close_session / pos_x_report (corps 0.5.0) : acomptes espèces dans les
-- espèces attendues, agrégats `deposits` (X, JET session_close).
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
  v_expected := v_session.opening_float_cents + v_cash_in - v_change + v_mv_in - v_mv_out
                + (v_dep ->> 'cash_in_cents')::bigint - (v_dep ->> 'cash_out_cents')::bigint;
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
                       'deposits', v_dep));

  RETURN jsonb_build_object('session', to_jsonb(v_session), 'closing', to_jsonb(v_closing));
END;
$$;
COMMENT ON FUNCTION public.pos_close_session(uuid, bigint, text, uuid) IS 'POS NF525 : ferme une session (espèces attendues incluant les mouvements d''espèces 0.5.0 et les acomptes espèces 0.6.0, écart), crée la clôture Z daily et journalise session_close. Retourne {session, closing}.';

-- -----------------------------------------------------------------------------
-- pos_x_report : espèces attendues et détail des mouvements (corps 0.3.0).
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
                             + (v_dep ->> 'cash_in_cents')::bigint - (v_dep ->> 'cash_out_cents')::bigint,
      'movements_in_cents', v_mv_in,
      'movements_out_cents', v_mv_out,
      'movements', v_mv_list),
    'deposits', v_dep,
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
--   SELECT * FROM public.pos_deposits ORDER BY created_at DESC LIMIT 10;
--   SELECT * FROM public.pos_deposit_applications ORDER BY created_at DESC LIMIT 10;
--   SELECT payload FROM public.pos_events WHERE event_type IN ('deposit', 'deposit_refund') ORDER BY id DESC LIMIT 10;
--
-- ROLLBACK (avant toute donnée d'acompte ; après, le registre est conservé) :
--   rejouer pos_finalize_sale de 20261031180400, pos_close_session / pos_x_report de 20261103120000.
