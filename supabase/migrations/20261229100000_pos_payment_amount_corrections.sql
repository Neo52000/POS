-- =============================================================================
-- POS NF525 0.9.0 : correction tracée du montant encaissé d'un règlement
-- =============================================================================
-- Contexte. La 0.8.0 corrige le moyen d'un règlement, pas son montant. Un montant
-- mal tapé sur le TPE (saisie manuelle) ou un chèque d'un autre montant laisse un
-- écart à la fermeture que la caissière voit mais ne peut pas expliquer.
--
-- Le paiement et le ticket restent intacts : ils sont immuables et chaînés. Le
-- montant réellement encaissé est un enregistrement à part, immuable et tracé au
-- JET, qui s'ajoute à côté du paiement d'origine.
--
-- * pos_payment_amount_corrections : table append-only, écrite par la seule RPC.
-- * pos_payment_current_amount(paiement) : montant en vigueur (dernière correction,
--   sinon montant du paiement net du rendu monnaie). Usage interne.
-- * pos_correct_payment_amount(paiement, montant, motif, uuid client) : session
--   OUVERTE exigée, motif obligatoire, idempotente, écriture au JET (événement
--   `payment_amount_correction`, chaîné comme tout événement).
--   Refus : carte confirmée par le TPE, acompte imputé, montant d'origine nul, et
--   espèces (le comptage du tiroir constate déjà leur montant).
--   Montant nul ou de signe opposé refusé : une vente non payée relève de
--   l'annulation ou du remboursement.
-- * pos_correct_payment_method : porte désormais sur le montant en vigueur.
-- * pos_session_correction_figures : ajoute `amounts` et `amount_net_cents`, repris
--   par la lecture X et par la clôture.
--
-- Inchangés : ticket, TVA, chiffre d'affaires, grand total perpétuel, clôtures
-- (pos_compute_closing, `payments_breakdown` = montants des tickets), espèces
-- attendues, hash ticket v1, hash de clôture v2, numérotation, format d'archive.
-- Idempotent.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.pos_payment_amount_corrections (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                  bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,  -- ordre d'application (la dernière fait foi)
  register_id          uuid        NOT NULL REFERENCES public.pos_registers (id),
  session_id           uuid        NOT NULL REFERENCES public.pos_sessions (id),
  transaction_id       uuid        NOT NULL REFERENCES public.pos_transactions (id),
  payment_id           uuid        NOT NULL REFERENCES public.pos_payments (id),
  ticket_number        bigint      NOT NULL,
  method               text        NOT NULL CHECK (method IN ('cb', 'cheque', 'gift_ucia', 'transfer')),
  from_amount_cents    bigint      NOT NULL CHECK (from_amount_cents <> 0),
  to_amount_cents      bigint      NOT NULL CHECK (to_amount_cents <> 0),  -- négatif sur un remboursement
  reason               text        NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  client_correction_id uuid        NOT NULL UNIQUE,
  event_id             bigint      REFERENCES public.pos_events (id),
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (from_amount_cents <> to_amount_cents),
  CHECK (sign(from_amount_cents) = sign(to_amount_cents))
);
COMMENT ON TABLE public.pos_payment_amount_corrections IS
  'POS NF525 (0.9.0) : montants réellement encaissés d''une session ouverte quand ils diffèrent du ticket ; s''ajoutent au paiement d''origine, qui reste intact ; immuable, tracé au JET (payment_amount_correction).';
CREATE INDEX IF NOT EXISTS pos_payment_amount_corrections_session_idx ON public.pos_payment_amount_corrections (session_id, seq);
CREATE INDEX IF NOT EXISTS pos_payment_amount_corrections_payment_idx ON public.pos_payment_amount_corrections (payment_id, seq);

-- Immutabilité : UPDATE / DELETE / TRUNCATE interdits, aucune écriture directe.
DROP TRIGGER IF EXISTS trg_pos_payment_amount_corrections_immutable ON public.pos_payment_amount_corrections;
CREATE TRIGGER trg_pos_payment_amount_corrections_immutable
  BEFORE UPDATE OR DELETE ON public.pos_payment_amount_corrections
  FOR EACH ROW EXECUTE FUNCTION public.pos_forbid_change();
DROP TRIGGER IF EXISTS trg_pos_payment_amount_corrections_no_truncate ON public.pos_payment_amount_corrections;
CREATE TRIGGER trg_pos_payment_amount_corrections_no_truncate
  BEFORE TRUNCATE ON public.pos_payment_amount_corrections
  FOR EACH STATEMENT EXECUTE FUNCTION public.pos_forbid_truncate();
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.pos_payment_amount_corrections
  FROM anon, authenticated, service_role;

ALTER TABLE public.pos_payment_amount_corrections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_payment_amount_corrections_select ON public.pos_payment_amount_corrections;
CREATE POLICY pos_payment_amount_corrections_select ON public.pos_payment_amount_corrections
  FOR SELECT TO authenticated USING (public.is_pos());
GRANT SELECT ON public.pos_payment_amount_corrections TO authenticated;

-- -----------------------------------------------------------------------------
-- pos_payment_current_amount : montant en vigueur d'un paiement.
-- Espèces : net du rendu, imputé du plus gros paiement espèces au plus petit
-- (même règle que settlementOperations de @pos/core).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_payment_current_amount(p_payment_id uuid)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_payment public.pos_payments;
  v_change  bigint;
  v_amount  bigint;
BEGIN
  SELECT c.to_amount_cents INTO v_amount FROM public.pos_payment_amount_corrections c
  WHERE c.payment_id = p_payment_id ORDER BY c.seq DESC LIMIT 1;
  IF FOUND THEN
    RETURN v_amount;
  END IF;

  SELECT * INTO v_payment FROM public.pos_payments p WHERE p.id = p_payment_id;
  SELECT t.change_cents INTO v_change FROM public.pos_transactions t WHERE t.id = v_payment.transaction_id;
  v_amount := v_payment.amount_cents;
  IF v_payment.method = 'cash' AND v_change > 0 AND v_payment.amount_cents > 0 THEN
    SELECT p.amount_cents - least(p.amount_cents, greatest(0, v_change - p.before_cents)) INTO v_amount
    FROM (SELECT q.id, q.amount_cents,
                 coalesce(sum(q.amount_cents) OVER (ORDER BY q.amount_cents DESC, q.id
                          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)::bigint AS before_cents
          FROM public.pos_payments q
          WHERE q.transaction_id = v_payment.transaction_id AND q.method = 'cash' AND q.amount_cents > 0) p
    WHERE p.id = p_payment_id;
  END IF;
  RETURN v_amount;
END;
$$;
COMMENT ON FUNCTION public.pos_payment_current_amount(uuid) IS
  'POS NF525 (0.9.0) : montant en vigueur d''un paiement (dernière correction de montant, sinon montant net du rendu). Interne.';
REVOKE ALL ON FUNCTION public.pos_payment_current_amount(uuid) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- pos_session_correction_figures : corrections d'une session (X et clôture).
-- cash_net_cents   : effet des changements de moyen sur les espèces attendues.
-- amounts          : corrections de montant ; amount_net_cents = leur somme.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_session_correction_figures(p_session_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT m.figures || a.figures
  FROM (
    SELECT jsonb_build_object(
      'cash_net_cents', coalesce(sum(CASE WHEN c.to_method = 'cash' THEN c.amount_cents
                                          WHEN c.from_method = 'cash' THEN -c.amount_cents
                                          ELSE 0 END), 0)::bigint,
      'items', coalesce(jsonb_agg(jsonb_build_object(
                 'ticket_number', c.ticket_number, 'from_method', c.from_method, 'to_method', c.to_method,
                 'amount_cents', c.amount_cents, 'reason', c.reason, 'reference', c.reference,
                 'created_at', c.created_at) ORDER BY c.seq), '[]'::jsonb)) AS figures
    FROM public.pos_payment_corrections c
    WHERE c.session_id = p_session_id
  ) m, (
    SELECT jsonb_build_object(
      'amount_net_cents', coalesce(sum(c.to_amount_cents - c.from_amount_cents), 0)::bigint,
      'amounts', coalesce(jsonb_agg(jsonb_build_object(
                   'ticket_number', c.ticket_number, 'method', c.method,
                   'from_amount_cents', c.from_amount_cents, 'to_amount_cents', c.to_amount_cents,
                   'reason', c.reason, 'created_at', c.created_at) ORDER BY c.seq), '[]'::jsonb)) AS figures
    FROM public.pos_payment_amount_corrections c
    WHERE c.session_id = p_session_id
  ) a;
$$;
COMMENT ON FUNCTION public.pos_session_correction_figures(uuid) IS
  'POS NF525 (0.9.0) : corrections de moyen et de montant d''une session, effet net sur les espèces attendues.';
REVOKE ALL ON FUNCTION public.pos_session_correction_figures(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_session_correction_figures(uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_correct_payment_amount : enregistrement (seule voie d'écriture).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_correct_payment_amount(
  p_payment_id           uuid,
  p_amount_cents         bigint,
  p_reason               text,
  p_client_correction_id uuid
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
  v_existing   public.pos_payment_amount_corrections;
  v_correction public.pos_payment_amount_corrections;
  v_user       uuid := auth.uid();
  v_reason     text := btrim(coalesce(p_reason, ''));
  v_method     text;
  v_from       bigint;
  v_event_id   bigint;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_client_correction_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_client_correction_id","reason":"required"}'::jsonb);
  END IF;
  -- Idempotence : un rejeu (réseau coupé après l'écriture) renvoie la correction existante.
  SELECT * INTO v_existing FROM public.pos_payment_amount_corrections c WHERE c.client_correction_id = p_client_correction_id;
  IF FOUND THEN
    RETURN jsonb_build_object('correction', to_jsonb(v_existing), 'idempotent_replay', true);
  END IF;

  IF p_amount_cents IS NULL OR p_amount_cents = 0 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"non-zero amount required"}'::jsonb);
  END IF;
  IF length(v_reason) < 1 OR length(v_reason) > 200 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reason","reason":"1..200 characters required"}'::jsonb);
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
  SELECT * INTO v_existing FROM public.pos_payment_amount_corrections c WHERE c.client_correction_id = p_client_correction_id;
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
  SELECT c.to_method INTO v_method FROM public.pos_payment_corrections c
  WHERE c.payment_id = p_payment_id ORDER BY c.seq DESC LIMIT 1;
  v_method := coalesce(v_method, v_payment.method);
  IF v_method = 'cash' THEN
    PERFORM public.pos_error('PAYMENT_NOT_CORRECTABLE', '{"reason":"cash"}'::jsonb);
  END IF;

  v_from := public.pos_payment_current_amount(p_payment_id);
  IF v_from = 0 THEN
    PERFORM public.pos_error('PAYMENT_NOT_CORRECTABLE', '{"reason":"zero_amount"}'::jsonb);
  END IF;
  IF sign(v_from) <> sign(p_amount_cents) THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"same sign as the payment required"}'::jsonb);
  END IF;
  IF v_from = p_amount_cents THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"already the current amount"}'::jsonb);
  END IF;

  v_event_id := public.pos_insert_event(v_session.register_id, v_session.id, v_user, 'payment_amount_correction',
    jsonb_build_object('session_id', v_session.id, 'session_number', v_session.session_number,
                       'client_correction_id', p_client_correction_id, 'payment_id', p_payment_id,
                       'transaction_id', v_txn.id, 'ticket_number', v_txn.ticket_number, 'method', v_method,
                       'original_amount_cents', v_payment.amount_cents,
                       'from_amount_cents', v_from, 'to_amount_cents', p_amount_cents, 'reason', v_reason));

  INSERT INTO public.pos_payment_amount_corrections
    (register_id, session_id, transaction_id, payment_id, ticket_number, method,
     from_amount_cents, to_amount_cents, reason, client_correction_id, event_id, created_by)
  VALUES
    (v_session.register_id, v_session.id, v_txn.id, p_payment_id, v_txn.ticket_number, v_method,
     v_from, p_amount_cents, v_reason, p_client_correction_id, v_event_id, v_user)
  RETURNING * INTO v_correction;

  RETURN jsonb_build_object('correction', to_jsonb(v_correction), 'idempotent_replay', false);
END;
$$;
COMMENT ON FUNCTION public.pos_correct_payment_amount(uuid, bigint, text, uuid) IS
  'POS NF525 (0.9.0) : enregistre le montant réellement encaissé d''un règlement (session ouverte, motif obligatoire, JET). Idempotente. Retourne {correction, idempotent_replay}.';
REVOKE ALL ON FUNCTION public.pos_correct_payment_amount(uuid, bigint, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_correct_payment_amount(uuid, bigint, text, uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_correct_payment_method : identique à la 0.8.0, sur le montant en vigueur.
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

  -- Montant en vigueur : dernière correction de montant, sinon montant du ticket net du rendu.
  v_amount := public.pos_payment_current_amount(p_payment_id);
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

-- -----------------------------------------------------------------------------
-- Vérification
-- -----------------------------------------------------------------------------
-- SELECT proname FROM pg_proc WHERE proname IN ('pos_correct_payment_amount', 'pos_payment_current_amount');
-- SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.pos_payment_amount_corrections'::regclass AND NOT tgisinternal;
--
-- Rollback : ré-exécuter 20261228100000 (pos_session_correction_figures et
-- pos_correct_payment_method), puis
--   DROP FUNCTION public.pos_correct_payment_amount(uuid, bigint, text, uuid);
--   DROP FUNCTION public.pos_payment_current_amount(uuid);
-- La table se conserve dès qu'elle contient une ligne (piste d'audit).
