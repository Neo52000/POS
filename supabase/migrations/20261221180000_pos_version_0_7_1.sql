-- =============================================================================
-- POS — version 0.7.1 (PERIMETRE-NF525.md §4 et §6)
-- -----------------------------------------------------------------------------
-- CORRECTIF (règle §4 : correction d'anomalie sans effet fonctionnel) : les
-- rapports X et Z affichent les espèces nettes du rendu monnaie au lieu du
-- montant remis, pour que la section « Règlements » retombe sur le TTC net.
-- Affichage seul (@pos/core, PWA). Aucune table, RPC ou Edge Function modifiée ;
-- clôtures enregistrées, chiffre d'affaires, TVA, grand total perpétuel, hash
-- ticket v1, hash de clôture v2, numérotation et format d'archive inchangés.
-- Aligne pos_settings.software (imprimé sur chaque ticket, compliance.version) ;
-- le changement est tracé au JET (settings_change) avec ce motif.
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('pos.change_reason', 'Version 0.7.1 (espèces nettes sur les rapports, migration)', true);
  PERFORM set_config('pos.change_via', 'migration', true);
  UPDATE public.pos_settings
  SET value = jsonb_set(value, '{version}', to_jsonb('0.7.1'::text))
  WHERE key = 'software'
    AND value ->> 'version' IS DISTINCT FROM '0.7.1';
  PERFORM set_config('pos.change_reason', '', true);
  PERFORM set_config('pos.change_via', '', true);
END $$;

-- Vérification :
--   SELECT value FROM public.pos_settings WHERE key = 'software';  -- version 0.7.1
-- Rollback (tracé de la même façon) :
--   UPDATE public.pos_settings SET value = jsonb_set(value, '{version}', '"0.7.0"') WHERE key = 'software';
