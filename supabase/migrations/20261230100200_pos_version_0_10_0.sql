-- =============================================================================
-- POS — version 0.10.0 (PERIMETRE-NF525.md §4 et §6)
-- MAJEURE (règle §4 : nouvelle voie d'écriture sur les données d'encaissement) :
--   - opérations ajoutées au contrôle carte et chèques (20261230100000) ;
--   - remise en file des signatures en échec (20261230100100).
-- Ticket, paiement, CA, TVA, grand total, hash v1/v2, numérotation et format d'archive
-- inchangés. Aligne pos_settings.software, tracé au JET (settings_change).
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('pos.change_reason', 'Version 0.10.0 (opérations ajoutées au contrôle, signatures en échec, migration)', true);
  PERFORM set_config('pos.change_via', 'migration', true);
  UPDATE public.pos_settings
  SET value = jsonb_set(value, '{version}', to_jsonb('0.10.0'::text))
  WHERE key = 'software'
    AND value ->> 'version' IS DISTINCT FROM '0.10.0';
  PERFORM set_config('pos.change_reason', '', true);
  PERFORM set_config('pos.change_via', '', true);
END $$;

-- Vérification :
--   SELECT value FROM public.pos_settings WHERE key = 'software';  -- version 0.10.0
-- Rollback (tracé de la même façon) :
--   UPDATE public.pos_settings SET value = jsonb_set(value, '{version}', '"0.9.0"') WHERE key = 'software';
