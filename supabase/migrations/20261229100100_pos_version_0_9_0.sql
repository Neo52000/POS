-- =============================================================================
-- POS — version 0.9.0 (PERIMETRE-NF525.md §4 et §6)
-- -----------------------------------------------------------------------------
-- MAJEURE (règle §4 : nouvelle voie d'écriture sur les données d'encaissement) :
-- correction tracée du montant encaissé (20261229100000_pos_payment_amount_corrections).
-- Ticket, paiement d'origine, chiffre d'affaires, TVA, grand total perpétuel,
-- hash ticket v1, hash de clôture v2, numérotation et format d'archive inchangés.
-- Aligne pos_settings.software (imprimé sur chaque ticket, compliance.version) ;
-- le changement est tracé au JET (settings_change) avec ce motif.
-- =============================================================================

DO $$
BEGIN
  PERFORM set_config('pos.change_reason', 'Version 0.9.0 (correction tracée du montant encaissé, migration)', true);
  PERFORM set_config('pos.change_via', 'migration', true);
  UPDATE public.pos_settings
  SET value = jsonb_set(value, '{version}', to_jsonb('0.9.0'::text))
  WHERE key = 'software'
    AND value ->> 'version' IS DISTINCT FROM '0.9.0';
  PERFORM set_config('pos.change_reason', '', true);
  PERFORM set_config('pos.change_via', '', true);
END $$;

-- Vérification :
--   SELECT value FROM public.pos_settings WHERE key = 'software';  -- version 0.9.0
-- Rollback (tracé de la même façon) :
--   UPDATE public.pos_settings SET value = jsonb_set(value, '{version}', '"0.8.0"') WHERE key = 'software';
