-- =============================================================================
-- POS — signatures en attente : page partagée entre les caisses
-- -----------------------------------------------------------------------------
-- pos_pending_signatures triait par caisse puis par ticket : une caisse bloquée
-- avec p_limit tickets en attente remplissait toute la page de pos-sign-pending,
-- les autres caisses n'étaient plus rejouées. Le tri passe au rang du ticket dans
-- sa caisse (le 1er de chaque caisse, puis le 2e…). L'ordre ticket_number
-- croissant est gardé dans chaque caisse.
-- Lecture seule : même signature, mêmes tickets éligibles, mêmes droits. Aucun
-- effet sur l'enregistrement, le chaînage, les hash ou les clôtures.
-- Idempotente (CREATE OR REPLACE).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.pos_pending_signatures(p_limit int DEFAULT 50)
RETURNS SETOF public.pos_transactions
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  PERFORM public.pos_require_service_role();
  RETURN QUERY
    SELECT t.*
    FROM (
      SELECT p.id, row_number() OVER (PARTITION BY p.register_id ORDER BY p.ticket_number) AS rang
      FROM public.pos_transactions p
      WHERE p.signature_status = 'pending_signature' AND p.signature_attempts < 50
    ) r
    JOIN public.pos_transactions t ON t.id = r.id
    ORDER BY r.rang, t.register_id
    LIMIT least(greatest(coalesce(p_limit, 50), 1), 500);
END;
$$;
COMMENT ON FUNCTION public.pos_pending_signatures(int) IS 'POS NF525 (service role) : tickets en attente de signature (< 50 tentatives), répartis entre les caisses, ticket_number croissant dans chaque caisse.';

-- Vérification : scripts/sql-tests/pos/22_pending_signatures.sql
-- Rollback : rejouer la définition de 20260923195205_pos_rpc.sql (ORDER BY t.register_id, t.ticket_number).
