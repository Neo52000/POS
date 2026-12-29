-- =============================================================================
-- POS — version 0.11.0 (PERIMETRE-NF525.md §4 et §6)
-- MINEURE : paiement multiple à l'encaissement (PWA, SPEC §12.10). Aucune table, RPC ni
-- Edge Function modifiée ; enregistrement, hash, numérotation et clôtures inchangés.
-- Aligne pos_settings.software, tracé au JET (settings_change).
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('pos.change_reason', 'Version 0.11.0 (paiement multiple à l''encaissement, migration)', true);
  PERFORM set_config('pos.change_via', 'migration', true);
  UPDATE public.pos_settings
  SET value = jsonb_set(value, '{version}', to_jsonb('0.11.0'::text))
  WHERE key = 'software'
    AND value ->> 'version' IS DISTINCT FROM '0.11.0';
  PERFORM set_config('pos.change_reason', '', true);
  PERFORM set_config('pos.change_via', '', true);
END $$;

-- Vérification :
--   SELECT value FROM public.pos_settings WHERE key = 'software';  -- version 0.11.0
-- Rollback (tracé de la même façon) :
--   UPDATE public.pos_settings SET value = jsonb_set(value, '{version}', '"0.10.0"') WHERE key = 'software';
