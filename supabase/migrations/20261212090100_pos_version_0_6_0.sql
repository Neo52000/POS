-- =============================================================================
-- POS — version 0.6.0 (PERIMETRE-NF525.md §4 et §6)
-- -----------------------------------------------------------------------------
-- Évolution de nature MAJEURE (règle §4 : versions 0.x, second chiffre) : effet
-- sur l'enregistrement (registre immuable des acomptes pos_deposits et de leurs
-- imputations pos_deposit_applications, RPC pos_record_deposit /
-- pos_refund_deposit, moyen de paiement `deposit` contrôlé par
-- pos_finalize_sale, événements JET deposit / deposit_refund) et sur les
-- clôtures (espèces attendues X / Z1 incluant les acomptes espèces). Chiffre
-- d'affaires, TVA, grand total perpétuel, hash ticket v1, hash de clôture v2,
-- numérotation des tickets et format d'archive inchangés.
-- Aligne pos_settings.software (imprimé sur chaque ticket, compliance.version) ;
-- le changement est tracé au JET (settings_change) avec ce motif.
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('pos.change_reason', 'Version 0.6.0 (acomptes, migration)', true);
  PERFORM set_config('pos.change_via', 'migration', true);
  UPDATE public.pos_settings
  SET value = jsonb_set(value, '{version}', to_jsonb('0.6.0'::text))
  WHERE key = 'software'
    AND value ->> 'version' IS DISTINCT FROM '0.6.0';
  PERFORM set_config('pos.change_reason', '', true);
  PERFORM set_config('pos.change_via', '', true);
END $$;

-- Vérification :
--   SELECT value FROM public.pos_settings WHERE key = 'software';  -- version 0.6.0
-- Rollback (tracé de la même façon) :
--   UPDATE public.pos_settings SET value = jsonb_set(value, '{version}', '"0.5.0"') WHERE key = 'software';
