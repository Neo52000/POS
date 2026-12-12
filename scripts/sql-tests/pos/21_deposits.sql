-- =============================================================================
-- POS NF525 — test SQL 21 (projet « Pos ») : acomptes (0.6.0)
-- -----------------------------------------------------------------------------
-- Écrit sur la caisse TEST-01. Rejouable : oui.
-- Scénario : devis 249,00 € ; acompte CB 99,00 € (ACP) ; acompte espèces
-- 20,00 € remboursé 5,00 € ; vente du solde 249,00 € = acompte 99,00 € + CB
-- 150,00 €.
-- Vérifie : validations, idempotence (client_deposit_id), numéro ACP continu,
-- JET deposit / deposit_refund, refus d'imputation (DEPOSIT_NOT_FOUND,
-- DEPOSIT_CUSTOMER_MISMATCH, DEPOSIT_INSUFFICIENT, remboursement, dépassement du
-- total), imputation enregistrée, solde à 0, CA = 249,00 (acompte hors CA),
-- espèces attendues X = Z1 (+ acomptes espèces − remboursements), agrégats
-- `deposits`, chaîne des tickets intacte, immutabilité.
-- =============================================================================
CREATE TEMP TABLE IF NOT EXISTS pos_test_results (step text, ok boolean, detail text);
TRUNCATE pos_test_results;

DO $$
DECLARE
  v_reg      uuid;
  v_cashier  uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  v_other    uuid := gen_random_uuid();
  v_quote    uuid := gen_random_uuid();
  v_open     uuid;
  v_session  public.pos_sessions;
  v_client   uuid := gen_random_uuid();
  v_d1       jsonb;
  v_d1b      jsonb;
  v_d2       jsonb;
  v_r1       jsonb;
  v_code     text;
  v_code2    text;
  v_sale     jsonb;
  v_x        jsonb;
  v_res      jsonb;
  v_case     text;
  v_expect   text;
  v_n        int;
  v_prev_gtp bigint;
  v_lines    jsonb := '[{"line_no":1,"label":"Fauteuil","qty":1,"unit_price_ttc_cents":24900,"vat_rate":20}]'::jsonb;
BEGIN
  INSERT INTO public.pos_registers (code, label, is_test) VALUES ('TEST-01', 'Caisse de test SQL', true) ON CONFLICT (code) DO NOTHING;
  SELECT id INTO v_reg FROM public.pos_registers WHERE code = 'TEST-01';
  SELECT id INTO v_open FROM public.pos_sessions WHERE register_id = v_reg AND status = 'open';
  IF v_open IS NOT NULL THEN
    PERFORM public.pos_close_session(v_open, 0, 'fermeture préalable (test 21)', v_cashier);
  END IF;
  SELECT coalesce((SELECT grand_total_perpetual_cents FROM public.pos_closings
                   WHERE register_id = v_reg AND period_type = 'daily' ORDER BY closing_number DESC LIMIT 1), 0)
  INTO v_prev_gtp;
  v_session := public.pos_open_session(v_reg, 5000, v_cashier);

  -- ---------------------------------------------------------- 1. validations
  FOR v_case IN SELECT unnest(ARRAY['amount', 'method', 'customer', 'client', 'cheque_ref', 'fallback_reason']) LOOP
    BEGIN
      PERFORM public.pos_record_deposit(
        v_session.id,
        CASE WHEN v_case = 'client' THEN NULL ELSE gen_random_uuid() END,
        CASE WHEN v_case = 'customer' THEN NULL ELSE v_customer END,
        NULL, v_quote, 'DEV-2026-0070',
        CASE WHEN v_case = 'amount' THEN 0 ELSE 9900 END,
        CASE v_case WHEN 'method' THEN 'gift_ucia' WHEN 'cheque_ref' THEN 'cheque' ELSE 'cb' END,
        NULL, '{}'::jsonb, v_case = 'fallback_reason', v_cashier);
      RAISE EXCEPTION 'validation % acceptée à tort', v_case;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
  END LOOP;
  INSERT INTO pos_test_results VALUES ('validation', true, 'montant, moyen, client, clé, référence chèque, motif fallback refusés');

  -- ------------------------------------------------- 2. écriture et idempotence
  v_d1  := public.pos_record_deposit(v_session.id, v_client, v_customer, '{"display_name":"ACME"}'::jsonb, v_quote,
                                     ' DEV-2026-0070 ', 9900, 'cb', NULL, '{"AE":"10"}'::jsonb, false, v_cashier);
  v_d1b := public.pos_record_deposit(v_session.id, v_client, v_customer, NULL, v_quote, 'DEV-2026-0070', 9900, 'cb',
                                     NULL, NULL, false, v_cashier);
  v_code := v_d1 #>> '{deposit,deposit_code}';
  IF (v_d1 ->> 'idempotent_replay')::boolean OR NOT (v_d1b ->> 'idempotent_replay')::boolean
     OR v_d1 #>> '{deposit,id}' <> v_d1b #>> '{deposit,id}'
     OR v_d1 #>> '{deposit,quote_number}' <> 'DEV-2026-0070'
     OR v_code !~ '^ACP-TEST-01-[0-9]{6}$'
     OR (SELECT count(*) FROM public.pos_deposits WHERE client_deposit_id = v_client) <> 1 THEN
    RAISE EXCEPTION 'idempotence : % / %', v_d1, v_d1b;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e
                 WHERE e.id = (v_d1 #>> '{deposit,event_id}')::bigint AND e.event_type = 'deposit'
                   AND (e.payload ->> 'amount_cents')::bigint = 9900 AND e.payload ->> 'deposit_code' = v_code
                   AND e.payload ->> 'quote_number' = 'DEV-2026-0070') THEN
    RAISE EXCEPTION 'JET deposit absent ou incomplet';
  END IF;

  v_d2 := public.pos_record_deposit(v_session.id, gen_random_uuid(), v_customer, NULL, NULL, NULL, 2000, 'cash',
                                    NULL, NULL, false, v_cashier);
  v_code2 := v_d2 #>> '{deposit,deposit_code}';
  IF (v_d2 #>> '{deposit,deposit_number}')::bigint <> (v_d1 #>> '{deposit,deposit_number}')::bigint + 1 THEN
    RAISE EXCEPTION 'numérotation ACP non continue : % puis %', v_code, v_code2;
  END IF;
  INSERT INTO pos_test_results VALUES ('record', true, v_code || ' enregistré une fois (rejeu), JET deposit, numéro continu');

  -- ------------------------------------------------------- 3. remboursement
  BEGIN
    PERFORM public.pos_refund_deposit(v_session.id, gen_random_uuid(), (v_d2 #>> '{deposit,id}')::uuid, 2500, 'cash',
                                      'trop', NULL, NULL, false, v_cashier);
    RAISE EXCEPTION 'remboursement > solde accepté';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'DEPOSIT_INSUFFICIENT' THEN RAISE; END IF;
  END;
  v_r1 := public.pos_refund_deposit(v_session.id, gen_random_uuid(), (v_d2 #>> '{deposit,id}')::uuid, 500, 'cash',
                                    'Annulation partielle', NULL, NULL, false, v_cashier);
  IF (v_r1 ->> 'available_cents')::bigint <> 1500
     OR public.pos_deposit_available((v_d2 #>> '{deposit,id}')::uuid) <> 1500
     OR v_r1 #>> '{deposit,kind}' <> 'refund'
     OR NOT EXISTS (SELECT 1 FROM public.pos_events e WHERE e.id = (v_r1 #>> '{deposit,event_id}')::bigint
                      AND e.event_type = 'deposit_refund' AND e.payload ->> 'refund_of_deposit_code' = v_code2) THEN
    RAISE EXCEPTION 'remboursement : %', v_r1;
  END IF;
  INSERT INTO pos_test_results VALUES ('refund', true, 'remboursement partiel 5,00, solde 15,00, dépassement refusé, JET deposit_refund');

  -- ------------------------------------------------- 4. imputation refusée
  FOR v_case IN SELECT unnest(ARRAY['unknown', 'customer', 'insufficient', 'exceeds_total', 'no_ref']) LOOP
    BEGIN
      PERFORM public.pos_finalize_sale(jsonb_build_object(
        'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'sale',
        'business_at', now(), 'cashier_id', v_cashier,
        'customer_account_id', CASE WHEN v_case = 'customer' THEN v_other ELSE v_customer END,
        'lines', CASE WHEN v_case = 'exceeds_total'
                      THEN '[{"line_no":1,"label":"Stylo","qty":1,"unit_price_ttc_cents":500,"vat_rate":20}]'::jsonb
                      ELSE v_lines END,
        'payments', CASE v_case
          WHEN 'unknown'       THEN jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',9900,'reference','ACP-XX-000001'),
                                                      jsonb_build_object('method','cb','amount_cents',15000))
          WHEN 'insufficient'  THEN jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',9901,'reference',v_code),
                                                      jsonb_build_object('method','cb','amount_cents',14999))
          WHEN 'exceeds_total' THEN jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',9900,'reference',v_code))
          WHEN 'no_ref'        THEN jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',9900),
                                                      jsonb_build_object('method','cb','amount_cents',15000))
          ELSE jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',9900,'reference',v_code),
                                 jsonb_build_object('method','cb','amount_cents',15000)) END,
        'change_cents', CASE WHEN v_case = 'exceeds_total' THEN 9400 ELSE 0 END));
      RAISE EXCEPTION 'imputation % acceptée à tort', v_case;
    EXCEPTION WHEN OTHERS THEN
      v_expect := CASE v_case WHEN 'unknown' THEN 'DEPOSIT_NOT_FOUND' WHEN 'customer' THEN 'DEPOSIT_CUSTOMER_MISMATCH'
                              WHEN 'insufficient' THEN 'DEPOSIT_INSUFFICIENT' WHEN 'no_ref' THEN 'VALIDATION'
                              ELSE 'PAYMENTS_MISMATCH' END;
      IF SQLERRM <> v_expect THEN
        RAISE EXCEPTION 'imputation % : % (attendu %)', v_case, SQLERRM, v_expect;
      END IF;
    END;
  END LOOP;
  IF (SELECT count(*) FROM public.pos_deposit_applications a JOIN public.pos_deposits d ON d.id = a.deposit_id
      WHERE d.customer_account_id = v_customer) <> 0 THEN
    RAISE EXCEPTION 'imputation écrite malgré le refus';
  END IF;
  INSERT INTO pos_test_results VALUES ('apply_refused', true, 'inconnu, autre client, solde insuffisant, > total, sans référence refusés');

  -- ---------------------------------------------------- 5. vente du solde
  v_sale := public.pos_finalize_sale(jsonb_build_object(
    'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'sale',
    'business_at', now(), 'cashier_id', v_cashier, 'customer_account_id', v_customer,
    'quote_id', v_quote, 'quote_number', 'DEV-2026-0070', 'lines', v_lines,
    'payments', jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',9900,'reference',v_code),
                                  jsonb_build_object('method','cb','amount_cents',15000))));
  IF (v_sale #>> '{transaction,total_ttc_cents}')::bigint <> 24900
     OR public.pos_deposit_available((v_d1 #>> '{deposit,id}')::uuid) <> 0
     OR NOT EXISTS (SELECT 1 FROM public.pos_deposit_applications a
                    WHERE a.transaction_id = (v_sale ->> 'transaction_id')::uuid AND a.amount_cents = 9900)
     OR NOT EXISTS (SELECT 1 FROM public.pos_events e WHERE e.event_type = 'sale'
                    AND e.payload ->> 'transaction_id' = v_sale ->> 'transaction_id'
                    AND e.payload #>> '{deposits,0,deposit_code}' = v_code) THEN
    RAISE EXCEPTION 'vente du solde : %', v_sale;
  END IF;
  -- Rejeu de l'acompte déjà imputé : refusé.
  BEGIN
    PERFORM public.pos_finalize_sale(jsonb_build_object(
      'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'sale',
      'business_at', now(), 'cashier_id', v_cashier, 'customer_account_id', v_customer, 'lines', v_lines,
      'payments', jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',100,'reference',v_code),
                                    jsonb_build_object('method','cb','amount_cents',24800))));
    RAISE EXCEPTION 'double imputation acceptée';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'DEPOSIT_INSUFFICIENT' THEN RAISE; END IF;
  END;
  -- Remboursement d'un ticket : moyen deposit interdit.
  BEGIN
    PERFORM public.pos_finalize_sale(jsonb_build_object(
      'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'refund',
      'refund_of_transaction_id', v_sale ->> 'transaction_id', 'refund_reason', 'retour client',
      'business_at', now(), 'cashier_id', v_cashier, 'customer_account_id', v_customer,
      'lines', '[{"line_no":1,"label":"Fauteuil","qty":-1,"unit_price_ttc_cents":24900,"vat_rate":20}]'::jsonb,
      'payments', jsonb_build_array(jsonb_build_object('method','deposit','amount_cents',-24900,'reference',v_code))));
    RAISE EXCEPTION 'remboursement en acompte accepté';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT IN ('VALIDATION', 'PAYMENTS_MISMATCH') THEN RAISE; END IF;
  END;
  IF (SELECT bool_and(v.ok) FROM public.pos_verify_chain(v_reg) v) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'chaîne des tickets rompue';
  END IF;
  INSERT INTO pos_test_results VALUES ('apply', true, 'solde 249,00 = acompte 99,00 + CB 150,00, imputation liée, solde 0, double imputation refusée, chaîne OK');

  -- ------------------------------------------------------ 6. lecture X ≡ Z1
  -- Espèces : fond 50,00 + acompte espèces 20,00 − remboursement 5,00 = 65,00.
  v_x := public.pos_x_report(v_session.id);
  IF (v_x #>> '{figures,cash,expected_cash_cents}')::bigint <> 6500
     OR (v_x #>> '{figures,total_ttc_cents}')::bigint <> 24900
     OR (v_x #>> '{figures,grand_total_perpetual_cents}')::bigint <> v_prev_gtp + 24900
     OR (v_x #>> '{figures,deposits,applied_cents}')::bigint <> 9900
     OR (v_x #>> '{figures,deposits,cash_in_cents}')::bigint <> 2000
     OR (v_x #>> '{figures,deposits,cash_out_cents}')::bigint <> 500
     OR jsonb_array_length(v_x #> '{figures,deposits,received}') <> 2
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_x #> '{figures,payments}') p
                    WHERE p ->> 'method' = 'deposit' AND (p ->> 'amount_cents')::bigint = 9900) THEN
    RAISE EXCEPTION 'lecture X : %', v_x -> 'figures';
  END IF;
  v_res := public.pos_close_session(v_session.id, 6500, 'test 21', v_cashier);
  IF (v_res #>> '{session,expected_cash_cents}')::bigint <> 6500
     OR (v_res #>> '{session,variance_cents}')::bigint <> 0
     OR (v_res #>> '{closing,total_ttc_cents}')::bigint <> 24900
     OR (v_res #>> '{closing,grand_total_perpetual_cents}')::bigint <> v_prev_gtp + 24900 THEN
    RAISE EXCEPTION 'clôture : %', v_res;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e
                 WHERE e.session_id = v_session.id AND e.event_type = 'session_close'
                   AND (e.payload #>> '{deposits,applied_cents}')::bigint = 9900) THEN
    RAISE EXCEPTION 'JET session_close : acomptes absents';
  END IF;
  INSERT INTO pos_test_results VALUES ('x_equals_z1', true, 'attendu X = Z1 = 6500 (acomptes espèces), CA / GTP = 249,00 (acomptes hors CA)');

  -- ----------------------------------------------------- 7. session fermée
  BEGIN
    PERFORM public.pos_record_deposit(v_session.id, gen_random_uuid(), v_customer, NULL, NULL, NULL, 100, 'cash',
                                      NULL, NULL, false, v_cashier);
    RAISE EXCEPTION 'acompte accepté sur session fermée';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'SESSION_NOT_OPEN' THEN RAISE; END IF;
  END;
  INSERT INTO pos_test_results VALUES ('closed_session', true, 'SESSION_NOT_OPEN après la clôture');

  -- -------------------------------------------------------- 8. immutabilité
  v_n := 0;
  BEGIN
    UPDATE public.pos_deposits SET amount_cents = 1 WHERE client_deposit_id = v_client;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'NF525:%immutable%' THEN v_n := v_n + 1; ELSE RAISE; END IF;
  END;
  BEGIN
    DELETE FROM public.pos_deposits WHERE client_deposit_id = v_client;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'NF525:%immutable%' THEN v_n := v_n + 1; ELSE RAISE; END IF;
  END;
  BEGIN
    TRUNCATE public.pos_deposits CASCADE;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'NF525:%immutable%' THEN v_n := v_n + 1; ELSE RAISE; END IF;
  END;
  BEGIN
    DELETE FROM public.pos_deposit_applications WHERE transaction_id = (v_sale ->> 'transaction_id')::uuid;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE 'NF525:%immutable%' THEN v_n := v_n + 1; ELSE RAISE; END IF;
  END;
  IF v_n <> 4 THEN RAISE EXCEPTION 'immutabilité : % refus sur 4', v_n; END IF;
  INSERT INTO pos_test_results VALUES ('immutability', true, 'UPDATE, DELETE, TRUNCATE (acomptes, imputations) refusés');
END $$;

SELECT * FROM pos_test_results;
