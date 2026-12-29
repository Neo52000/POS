-- =============================================================================
-- POS NF525 (0.10.0) — signatures en échec : comptage et remise en file
-- -----------------------------------------------------------------------------
-- Un ticket refusé 50 fois par Fiskaly passe `failed` et sort de
-- pos_pending_signatures : plus aucun essai, plus aucun écran pour le voir.
--   * pos_signature_backlog()              : par caisse, tickets en attente et en
--                                            échec, le plus ancien, dernière erreur.
--   * pos_requeue_failed_signatures(...)   : remet les tickets en échec dans la file
--                                            (admin, motif obligatoire, JET).
-- signature_attempts repart à 1 et non à 0 : l'essai suivant lit d'abord Fiskaly
-- (_shared/fiskaly/client.ts), une signature déjà acceptée est reprise.
-- Aucun effet sur l'enregistrement des ventes, le chaînage, les hash ou les
-- clôtures : seules les colonnes de signature, déjà modifiables tant que le ticket
-- n'est pas signé, changent. Idempotente (CREATE OR REPLACE).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.pos_signature_backlog()
RETURNS TABLE (
  register_id   uuid,
  register_code text,
  fiskaly_env   text,
  pending_count bigint,
  failed_count  bigint,
  oldest_at     timestamptz,
  last_error    text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF NOT public.is_pos_admin() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'FORBIDDEN_ROLE';
  END IF;
  RETURN QUERY
    SELECT r.id, r.code, r.fiskaly_env::text,
           count(*) FILTER (WHERE t.signature_status = 'pending_signature'),
           count(*) FILTER (WHERE t.signature_status = 'failed'),
           min(t.business_at),
           (array_agg(t.last_signature_error ORDER BY t.ticket_number DESC)
              FILTER (WHERE t.last_signature_error IS NOT NULL))[1]
    FROM public.pos_transactions t
    JOIN public.pos_registers r ON r.id = t.register_id
    WHERE t.signature_status IN ('pending_signature', 'failed')
    GROUP BY r.id, r.code, r.fiskaly_env
    ORDER BY r.code;
END;
$$;
COMMENT ON FUNCTION public.pos_signature_backlog() IS
  'POS NF525 (0.10.0, admin) : par caisse, tickets non signés (en attente, en échec), le plus ancien et la dernière erreur.';
REVOKE ALL ON FUNCTION public.pos_signature_backlog() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_signature_backlog() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.pos_requeue_failed_signatures(
  p_reason      text,
  p_register_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_reason text := public.pos_admin_require(p_reason);
  v_total  integer := 0;
  v_reg    record;
BEGIN
  FOR v_reg IN
    WITH moved AS (
      UPDATE public.pos_transactions t
      SET signature_status = 'pending_signature', signature_attempts = 1
      WHERE t.signature_status = 'failed'
        AND (p_register_id IS NULL OR t.register_id = p_register_id)
      RETURNING t.register_id, t.ticket_number
    )
    SELECT m.register_id, count(*)::integer AS n, min(m.ticket_number) AS first_ticket,
           max(m.ticket_number) AS last_ticket,
           to_jsonb((array_agg(m.ticket_number ORDER BY m.ticket_number))[1:500]) AS tickets
    FROM moved m
    GROUP BY m.register_id
    ORDER BY m.register_id
  LOOP
    PERFORM public.pos_insert_event(v_reg.register_id, NULL, auth.uid(), 'signature_requeued',
      jsonb_build_object('count', v_reg.n, 'first_ticket_number', v_reg.first_ticket,
                         'last_ticket_number', v_reg.last_ticket, 'ticket_numbers', v_reg.tickets,
                         'reason', v_reason));
    v_total := v_total + v_reg.n;
  END LOOP;
  RETURN v_total;
END;
$$;
COMMENT ON FUNCTION public.pos_requeue_failed_signatures(text, uuid) IS
  'POS NF525 (0.10.0, admin) : remet les tickets en échec de signature dans la file de pos-sign-pending (motif de 10 caractères, JET signature_requeued par caisse). Retourne le nombre de tickets.';
REVOKE ALL ON FUNCTION public.pos_requeue_failed_signatures(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_requeue_failed_signatures(text, uuid) TO authenticated, service_role;

-- Vérification : scripts/sql-tests/pos/26_requeue_signatures.sql
-- Rollback : DROP FUNCTION public.pos_requeue_failed_signatures(text, uuid);
--            DROP FUNCTION public.pos_signature_backlog();
