-- =============================================================================
-- POS — version 0.7.0 (PERIMETRE-NF525.md §4 et §6)
-- -----------------------------------------------------------------------------
-- Évolution de nature MINEURE (règle §4 : évolution fonctionnelle sans effet sur
-- l'enregistrement, la sécurisation, la conservation ou l'archivage) : contrôle
-- carte et chèques à l'écran de clôture (PWA, trace dans pos_sessions.notes par
-- le paramètre p_notes existant de pos_close_session) et ligne « Rendu monnaie »
-- déduite à l'affichage des rapports Z. Aucune table, RPC ou Edge Function
-- modifiée ; chiffre d'affaires, TVA, grand total perpétuel, hash ticket v1,
-- hash de clôture v2, numérotation et format d'archive inchangés.
-- Aligne pos_settings.software (imprimé sur chaque ticket, compliance.version) ;
-- le changement est tracé au JET (settings_change) avec ce motif.
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('pos.change_reason', 'Version 0.7.0 (contrôle carte et chèques à la clôture, migration)', true);
  PERFORM set_config('pos.change_via', 'migration', true);
  UPDATE public.pos_settings
  SET value = jsonb_set(value, '{version}', to_jsonb('0.7.0'::text))
  WHERE key = 'software'
    AND value ->> 'version' IS DISTINCT FROM '0.7.0';
  PERFORM set_config('pos.change_reason', '', true);
  PERFORM set_config('pos.change_via', '', true);
END $$;

-- Vérification :
--   SELECT value FROM public.pos_settings WHERE key = 'software';  -- version 0.7.0
-- Rollback (tracé de la même façon) :
--   UPDATE public.pos_settings SET value = jsonb_set(value, '{version}', '"0.6.0"') WHERE key = 'software';
