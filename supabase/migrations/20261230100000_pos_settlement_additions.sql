-- =============================================================================
-- POS — opérations ajoutées au contrôle carte et chèques (0.10.0)
-- -----------------------------------------------------------------------------
-- Contexte : au pointage de fin de journée, le ticket du TPE ou la remise de
-- chèques peut contenir une opération que la caisse n'a pas. Deux cas :
--   * une VENTE sans ticket : elle se régularise par un vrai ticket
--     (pos-checkout, ligne libre), hors de cette migration ;
--   * un encaissement qui n'est pas une vente de cette caisse (commande web ou
--     facture réglée sur le TPE) : il s'ajoute ici, avec un motif.
-- Session ouverte la veille (vente refusée, SESSION_STALE) : la vente sans
-- ticket s'ajoute ici (nature vente_sans_ticket), le ticket se fait dans la
-- session suivante, avec une ligne négative de nature regularisation.
--
-- Écriture additive : une erreur s'annule par une ligne inverse liée
-- (cancels_addition_id), jamais par une modification.
--
-- Inchangés : tickets, paiements, chiffre d'affaires, TVA, grand total
-- perpétuel, espèces attendues, payments_breakdown, hash ticket v1, hash de
-- clôture v2, numérotation, archives. Les ajouts comptent dans l'attendu du
-- contrôle carte / chèques et s'impriment sur le X et le Z.
-- Idempotent : ré-exécutable sans effet.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.pos_settlement_additions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                 bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  register_id         uuid NOT NULL REFERENCES public.pos_registers(id),
  session_id          uuid NOT NULL REFERENCES public.pos_sessions(id),
  method              text NOT NULL CHECK (method IN ('cb', 'cheque')),
  nature              text NOT NULL CHECK (nature IN ('hors_vente', 'vente_sans_ticket', 'regularisation')),
  amount_cents        bigint NOT NULL CHECK (amount_cents <> 0),
  reason              text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  reference           text CHECK (reference IS NULL OR length(reference) <= 60),
  cancels_addition_id uuid UNIQUE REFERENCES public.pos_settlement_additions(id),
  client_addition_id  uuid NOT NULL UNIQUE,
  event_id            bigint REFERENCES public.pos_events(id),
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp()
);
COMMENT ON TABLE public.pos_settlement_additions IS
  'POS NF525 (0.10.0) : opérations carte ou chèque absentes de la caisse, ajoutées au contrôle de fin de journée. Append-only, sans effet sur le CA, la TVA ni les tickets.';
CREATE INDEX IF NOT EXISTS idx_pos_settlement_additions_session
  ON public.pos_settlement_additions (session_id, seq);

DROP TRIGGER IF EXISTS trg_pos_settlement_additions_immutable ON public.pos_settlement_additions;
CREATE TRIGGER trg_pos_settlement_additions_immutable
  BEFORE UPDATE OR DELETE ON public.pos_settlement_additions
  FOR EACH ROW EXECUTE FUNCTION public.pos_forbid_change();
DROP TRIGGER IF EXISTS trg_pos_settlement_additions_no_truncate ON public.pos_settlement_additions;
CREATE TRIGGER trg_pos_settlement_additions_no_truncate
  BEFORE TRUNCATE ON public.pos_settlement_additions
  FOR EACH STATEMENT EXECUTE FUNCTION public.pos_forbid_truncate();
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.pos_settlement_additions
  FROM anon, authenticated, service_role;

ALTER TABLE public.pos_settlement_additions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_settlement_additions_select ON public.pos_settlement_additions;
CREATE POLICY pos_settlement_additions_select ON public.pos_settlement_additions
  FOR SELECT TO authenticated USING (public.is_pos());
GRANT SELECT ON public.pos_settlement_additions TO authenticated;

-- -----------------------------------------------------------------------------
-- pos_session_correction_figures : 0.9.0 + opérations ajoutées (X et clôture).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_session_correction_figures(p_session_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT m.figures || a.figures || x.figures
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
  ) a, (
    SELECT jsonb_build_object(
      'addition_net_cents', coalesce(sum(s.amount_cents), 0)::bigint,
      'additions', coalesce(jsonb_agg(jsonb_build_object(
                     'method', s.method, 'nature', s.nature, 'amount_cents', s.amount_cents,
                     'reason', s.reason, 'reference', s.reference,
                     'cancels_addition_id', s.cancels_addition_id,
                     'created_at', s.created_at) ORDER BY s.seq), '[]'::jsonb)) AS figures
    FROM public.pos_settlement_additions s
    WHERE s.session_id = p_session_id
  ) x;
$$;
COMMENT ON FUNCTION public.pos_session_correction_figures(uuid) IS
  'POS NF525 (0.10.0) : corrections de moyen et de montant d''une session, opérations ajoutées au contrôle, effet net sur les espèces attendues.';
REVOKE ALL ON FUNCTION public.pos_session_correction_figures(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_session_correction_figures(uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_add_settlement_operation : ajout d'une opération manquante.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_add_settlement_operation(
  p_session_id         uuid,
  p_method             text,
  p_nature             text,
  p_amount_cents       bigint,
  p_reason             text,
  p_reference          text,
  p_client_addition_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_session   public.pos_sessions;
  v_existing  public.pos_settlement_additions;
  v_addition  public.pos_settlement_additions;
  v_user      uuid := auth.uid();
  v_reason    text := btrim(coalesce(p_reason, ''));
  v_ref       text := nullif(btrim(coalesce(p_reference, '')), '');
  v_day_start timestamptz;
  v_event_id  bigint;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_client_addition_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_client_addition_id","reason":"required"}'::jsonb);
  END IF;
  -- Idempotence : un rejeu (réseau coupé après l'écriture) renvoie l'ajout existant.
  SELECT * INTO v_existing FROM public.pos_settlement_additions a WHERE a.client_addition_id = p_client_addition_id;
  IF FOUND THEN
    RETURN jsonb_build_object('addition', to_jsonb(v_existing), 'idempotent_replay', true);
  END IF;

  IF p_method IS NULL OR p_method NOT IN ('cb', 'cheque') THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_method","reason":"cb | cheque"}'::jsonb);
  END IF;
  IF p_nature IS NULL OR p_nature NOT IN ('hors_vente', 'vente_sans_ticket', 'regularisation') THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_nature","reason":"hors_vente | vente_sans_ticket | regularisation"}'::jsonb);
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents = 0 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"non-zero amount required"}'::jsonb);
  END IF;
  IF p_nature = 'vente_sans_ticket' AND p_amount_cents < 0 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"positive amount required"}'::jsonb);
  END IF;
  IF p_nature = 'regularisation' AND p_amount_cents > 0 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_amount_cents","reason":"negative amount required"}'::jsonb);
  END IF;
  IF length(v_reason) < 1 OR length(v_reason) > 200 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reason","reason":"1..200 characters required"}'::jsonb);
  END IF;
  IF v_ref IS NOT NULL AND length(v_ref) > 60 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reference","reason":"<= 60 characters"}'::jsonb);
  END IF;
  IF v_ref IS NULL AND p_method = 'cheque' THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reference","reason":"required for cheque"}'::jsonb);
  END IF;

  -- Le verrou de session sérialise ajouts, corrections, ventes et clôture.
  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = p_session_id FOR UPDATE;
  IF NOT FOUND OR v_session.status <> 'open' THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', p_session_id));
  END IF;

  -- Rejeu concurrent : la première requête a écrit pendant l'attente du verrou.
  SELECT * INTO v_existing FROM public.pos_settlement_additions a WHERE a.client_addition_id = p_client_addition_id;
  IF FOUND THEN
    RETURN jsonb_build_object('addition', to_jsonb(v_existing), 'idempotent_replay', true);
  END IF;

  -- Une vente se régularise par un ticket dès que la session l'accepte : l'ajout
  -- sans ticket est réservé à la session de la veille (ventes refusées).
  IF p_nature = 'vente_sans_ticket' THEN
    SELECT b.period_start INTO v_day_start FROM public.pos_period_bounds('daily', now()) b;
    IF v_session.opened_at >= v_day_start THEN
      PERFORM public.pos_error('VALIDATION', '{"field":"p_nature","reason":"ticket required while the session accepts sales"}'::jsonb);
    END IF;
  END IF;

  v_event_id := public.pos_insert_event(v_session.register_id, v_session.id, v_user, 'settlement_addition',
    jsonb_build_object('session_id', v_session.id, 'session_number', v_session.session_number,
                       'client_addition_id', p_client_addition_id, 'method', p_method, 'nature', p_nature,
                       'amount_cents', p_amount_cents, 'reason', v_reason, 'reference', v_ref));

  INSERT INTO public.pos_settlement_additions
    (register_id, session_id, method, nature, amount_cents, reason, reference,
     client_addition_id, event_id, created_by)
  VALUES
    (v_session.register_id, v_session.id, p_method, p_nature, p_amount_cents, v_reason, v_ref,
     p_client_addition_id, v_event_id, v_user)
  RETURNING * INTO v_addition;

  RETURN jsonb_build_object('addition', to_jsonb(v_addition), 'idempotent_replay', false);
END;
$$;
COMMENT ON FUNCTION public.pos_add_settlement_operation(uuid, text, text, bigint, text, text, uuid) IS
  'POS NF525 (0.10.0) : ajoute une opération carte ou chèque absente de la caisse au contrôle de fin de journée (session ouverte, motif obligatoire, JET). Idempotente. Retourne {addition, idempotent_replay}.';
REVOKE ALL ON FUNCTION public.pos_add_settlement_operation(uuid, text, text, bigint, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_add_settlement_operation(uuid, text, text, bigint, text, text, uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- pos_cancel_settlement_addition : ligne inverse liée, une seule par ajout.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pos_cancel_settlement_addition(
  p_addition_id        uuid,
  p_reason             text,
  p_client_addition_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_target   public.pos_settlement_additions;
  v_session  public.pos_sessions;
  v_existing public.pos_settlement_additions;
  v_addition public.pos_settlement_additions;
  v_user     uuid := auth.uid();
  v_reason   text := btrim(coalesce(p_reason, ''));
  v_event_id bigint;
BEGIN
  PERFORM public.pos_require_pos();

  IF p_client_addition_id IS NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_client_addition_id","reason":"required"}'::jsonb);
  END IF;
  IF length(v_reason) < 1 OR length(v_reason) > 200 THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_reason","reason":"1..200 characters required"}'::jsonb);
  END IF;
  SELECT * INTO v_target FROM public.pos_settlement_additions a WHERE a.id = p_addition_id;
  IF NOT FOUND THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_addition_id","reason":"unknown addition"}'::jsonb);
  END IF;
  IF v_target.cancels_addition_id IS NOT NULL THEN
    PERFORM public.pos_error('VALIDATION', '{"field":"p_addition_id","reason":"a cancellation cannot be cancelled"}'::jsonb);
  END IF;

  SELECT * INTO v_session FROM public.pos_sessions s WHERE s.id = v_target.session_id FOR UPDATE;

  -- Déjà annulée : même résultat, quelle que soit la requête (double appui, rejeu).
  SELECT * INTO v_existing FROM public.pos_settlement_additions a WHERE a.cancels_addition_id = p_addition_id;
  IF FOUND THEN
    RETURN jsonb_build_object('addition', to_jsonb(v_existing), 'idempotent_replay', true);
  END IF;
  IF v_session.status <> 'open' THEN
    PERFORM public.pos_error('SESSION_NOT_OPEN', jsonb_build_object('session_id', v_session.id));
  END IF;

  v_event_id := public.pos_insert_event(v_session.register_id, v_session.id, v_user, 'settlement_addition',
    jsonb_build_object('session_id', v_session.id, 'session_number', v_session.session_number,
                       'client_addition_id', p_client_addition_id, 'method', v_target.method,
                       'nature', v_target.nature, 'amount_cents', -v_target.amount_cents,
                       'reason', v_reason, 'reference', v_target.reference,
                       'cancels_addition_id', p_addition_id));

  INSERT INTO public.pos_settlement_additions
    (register_id, session_id, method, nature, amount_cents, reason, reference,
     cancels_addition_id, client_addition_id, event_id, created_by)
  VALUES
    (v_session.register_id, v_session.id, v_target.method, v_target.nature, -v_target.amount_cents, v_reason,
     v_target.reference, p_addition_id, p_client_addition_id, v_event_id, v_user)
  RETURNING * INTO v_addition;

  RETURN jsonb_build_object('addition', to_jsonb(v_addition), 'idempotent_replay', false);
END;
$$;
COMMENT ON FUNCTION public.pos_cancel_settlement_addition(uuid, text, uuid) IS
  'POS NF525 (0.10.0) : annule une opération ajoutée au contrôle par une ligne inverse liée (session ouverte, motif, JET). Idempotente. Retourne {addition, idempotent_replay}.';
REVOKE ALL ON FUNCTION public.pos_cancel_settlement_addition(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_cancel_settlement_addition(uuid, text, uuid) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Vérification
-- -----------------------------------------------------------------------------
-- SELECT proname FROM pg_proc WHERE proname IN ('pos_add_settlement_operation', 'pos_cancel_settlement_addition');
-- SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.pos_settlement_additions'::regclass AND NOT tgisinternal;
--
-- Rollback : ré-exécuter pos_session_correction_figures de 20261229100000, puis
--   DROP FUNCTION public.pos_add_settlement_operation(uuid, text, text, bigint, text, text, uuid);
--   DROP FUNCTION public.pos_cancel_settlement_addition(uuid, text, uuid);
-- La table se conserve dès qu'elle contient une ligne (piste d'audit).
