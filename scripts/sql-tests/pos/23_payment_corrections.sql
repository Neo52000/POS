-- =============================================================================
-- POS NF525 — test SQL 23 (projet « Pos ») : corrections de moyen de paiement (0.8.0)
-- -----------------------------------------------------------------------------
-- Écrit sur la caisse TEST-01 (session ouverte, 4 ventes, 5 corrections, lecture
-- X, clôture). Rejouable : oui.
-- Vérifie : validations, refus carte confirmée TPE / session fermée, montant net
-- du rendu (un ou plusieurs paiements espèces), chaînage des corrections,
-- idempotence, JET payment_correction lié, espèces attendues X ≡ Z1, paiement
-- d'origine / chiffre d'affaires / payments_breakdown inchangés, immutabilité.
-- =============================================================================
CREATE TEMP TABLE IF NOT EXISTS pos_test_results (step text, ok boolean, detail text);
TRUNCATE pos_test_results;

DO $$
DECLARE
  v_reg      uuid;
  v_cashier  uuid := gen_random_uuid();
  v_open     uuid;
  v_session  public.pos_sessions;
  v_client   uuid := gen_random_uuid();
  v_cash     uuid;   -- vente 20,00 espèces (tendu 50,00, rendu 30,00)
  v_manual   uuid;   -- vente 7,00 carte en saisie manuelle
  v_tpe      uuid;   -- vente 9,00 carte confirmée TPE
  v_multi    uuid;   -- vente 12,00 en deux paiements espèces (10,00 + 5,00, rendu 3,00)
  v_small    uuid;
  v_c1       jsonb;
  v_c2       jsonb;
  v_x        jsonb;
  v_res      jsonb;
  v_code     text;
  v_stmt     text;
  v_n        int;

BEGIN
  INSERT INTO public.pos_registers (code, label, is_test) VALUES ('TEST-01', 'Caisse de test SQL', true) ON CONFLICT (code) DO NOTHING;
  SELECT id INTO v_reg FROM public.pos_registers WHERE code = 'TEST-01';
  SELECT id INTO v_open FROM public.pos_sessions WHERE register_id = v_reg AND status = 'open';
  IF v_open IS NOT NULL THEN
    PERFORM public.pos_close_session(v_open, 0, 'fermeture préalable (test 23)', v_cashier);
  END IF;
  v_session := public.pos_open_session(v_reg, 5000, v_cashier);

  FOR v_code, v_res, v_n IN
    SELECT * FROM (VALUES
      ('cash',   '[{"method":"cash","amount_cents":5000}]'::jsonb, 2000),
      ('manual', '[{"method":"cb","amount_cents":700,"manual_fallback":true,"tpe_response":{"reason":"Pont KO"}}]'::jsonb, 700),
      ('tpe',    '[{"method":"cb","amount_cents":900,"manual_fallback":false,"tpe_response":{"status":"approved"}}]'::jsonb, 900),
      ('multi',  '[{"method":"cash","amount_cents":500},{"method":"cash","amount_cents":1000}]'::jsonb, 1200)
    ) AS t(a, b, c)
  LOOP
    v_x := public.pos_finalize_sale(jsonb_build_object(
      'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'sale',
      'business_at', now(), 'cashier_id', v_cashier,
      'lines', jsonb_build_array(jsonb_build_object('line_no', 1, 'label', v_code, 'qty', 1, 'unit_price_ttc_cents', v_n, 'vat_rate', 20)),
      'payments', v_res,
      'change_cents', CASE v_code WHEN 'cash' THEN 3000 WHEN 'multi' THEN 300 ELSE 0 END));
  END LOOP;
  SELECT p.id INTO v_cash   FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 5000;
  SELECT p.id INTO v_manual FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 700;
  SELECT p.id INTO v_tpe    FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 900;
  SELECT p.id INTO v_multi  FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 1000;
  SELECT p.id INTO v_small  FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 500;

  -- ---------------------------------------------------------- 1. validations
  FOR v_code IN SELECT unnest(ARRAY['method', 'reason', 'client', 'reference', 'payment', 'same']) LOOP
    BEGIN
      PERFORM public.pos_correct_payment_method(
        CASE WHEN v_code = 'payment' THEN gen_random_uuid() ELSE v_cash END,
        CASE v_code WHEN 'method' THEN 'deposit' WHEN 'reference' THEN 'cheque' WHEN 'same' THEN 'cash' ELSE 'cb' END,
        CASE WHEN v_code = 'reason' THEN '   ' ELSE 'test' END,
        NULL,
        CASE WHEN v_code = 'client' THEN NULL ELSE gen_random_uuid() END);
      RAISE EXCEPTION 'validation % acceptée à tort', v_code;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
  END LOOP;
  BEGIN
    PERFORM public.pos_correct_payment_method(v_tpe, 'cash', 'test', NULL, gen_random_uuid());
    RAISE EXCEPTION 'carte confirmée TPE corrigée à tort';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'PAYMENT_NOT_CORRECTABLE' THEN RAISE; END IF;
  END;
  INSERT INTO pos_test_results VALUES ('validation', true, 'moyen, motif, clé client, référence, paiement inconnu, moyen identique, carte TPE refusés');

  -- ------------------------------------------ 2. montant net, idempotence, JET
  v_c1 := public.pos_correct_payment_method(v_cash, 'cb', ' Payé par carte ', NULL, v_client);
  v_c2 := public.pos_correct_payment_method(v_cash, 'cb', 'Payé par carte', NULL, v_client);
  IF (v_c1 ->> 'idempotent_replay')::boolean OR NOT (v_c2 ->> 'idempotent_replay')::boolean
     OR v_c1 #>> '{correction,id}' <> v_c2 #>> '{correction,id}'
     OR (v_c1 #>> '{correction,amount_cents}')::bigint <> 2000
     OR v_c1 #>> '{correction,from_method}' <> 'cash'
     OR v_c1 #>> '{correction,reason}' <> 'Payé par carte' THEN
    RAISE EXCEPTION 'correction / idempotence : % / %', v_c1, v_c2;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e
                 WHERE e.id = (v_c1 #>> '{correction,event_id}')::bigint AND e.event_type = 'payment_correction'
                   AND e.payload ->> 'from_method' = 'cash' AND (e.payload ->> 'amount_cents')::bigint = 2000) THEN
    RAISE EXCEPTION 'JET payment_correction absent ou non lié';
  END IF;
  INSERT INTO pos_test_results VALUES ('correction', true, 'net du rendu 20,00, rejeu idempotent, JET lié');

  -- --------------------------------- 3. chaînage et plusieurs paiements espèces
  PERFORM public.pos_correct_payment_method(v_manual, 'cash', 'espèces', NULL, gen_random_uuid());
  v_c2 := public.pos_correct_payment_method(v_manual, 'cheque', 'en fait un chèque', 'CHQ 12', gen_random_uuid());
  IF v_c2 #>> '{correction,from_method}' <> 'cash' OR (v_c2 #>> '{correction,amount_cents}')::bigint <> 700 THEN
    RAISE EXCEPTION 'chaînage : %', v_c2;
  END IF;
  v_c1 := public.pos_correct_payment_method(v_multi, 'cb', 'carte', NULL, gen_random_uuid());
  v_c2 := public.pos_correct_payment_method(v_small, 'cb', 'carte', NULL, gen_random_uuid());
  IF (v_c1 #>> '{correction,amount_cents}')::bigint <> 700 OR (v_c2 #>> '{correction,amount_cents}')::bigint <> 500 THEN
    RAISE EXCEPTION 'rendu mal réparti : % / %', v_c1, v_c2;
  END IF;
  INSERT INTO pos_test_results VALUES ('chaînage', true, 'dernière correction en vigueur, rendu imputé une seule fois');

  -- ------------------------------------------- 4. X ≡ Z1, ventes inchangées
  -- Fond 50,00 + espèces nettes 32,00 − 20,00 − 12,00 (carte manuelle : +7,00 −7,00) = 50,00.
  v_x := public.pos_x_report(v_session.id);
  IF (v_x #>> '{figures,cash,expected_cash_cents}')::bigint <> 5000
     OR jsonb_array_length(v_x #> '{figures,payment_corrections,items}') <> 5
     OR (v_x #>> '{figures,payment_corrections,cash_net_cents}')::bigint <> -3200 THEN
    RAISE EXCEPTION 'X : %', v_x -> 'figures';
  END IF;
  v_res := public.pos_close_session(v_session.id, 5000, 'test 23', v_cashier);
  IF (v_res #>> '{session,expected_cash_cents}')::bigint <> 5000 OR (v_res #>> '{session,variance_cents}')::bigint <> 0
     OR (v_res #>> '{closing,total_ttc_cents}')::bigint <> 4800 THEN
    RAISE EXCEPTION 'Z : %', v_res;
  END IF;
  IF (SELECT method || amount_cents FROM public.pos_payments WHERE id = v_cash) <> 'cash5000'
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_res #> '{closing,payments_breakdown}') b
                    WHERE b ->> 'method' = 'cb' AND (b ->> 'amount_cents')::bigint = 1600) THEN
    RAISE EXCEPTION 'paiement ou ventilation d''origine modifiés : %', v_res #> '{closing,payments_breakdown}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e WHERE e.event_type = 'session_close' AND e.session_id = v_session.id
                 AND jsonb_array_length(e.payload #> '{payment_corrections,items}') = 5) THEN
    RAISE EXCEPTION 'JET session_close sans corrections';
  END IF;
  INSERT INTO pos_test_results VALUES ('X = Z1', true, 'espèces attendues 50,00, CA et ventilation d''origine inchangés');

  -- ------------------------------------------- 5. session fermée, immutabilité
  BEGIN
    PERFORM public.pos_correct_payment_method(v_cash, 'cash', 'trop tard', NULL, gen_random_uuid());
    RAISE EXCEPTION 'session fermée acceptée à tort';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'SESSION_NOT_OPEN' THEN RAISE; END IF;
  END;
  FOREACH v_stmt IN ARRAY ARRAY[
    'UPDATE public.pos_payment_corrections SET to_method = ''cash''',
    'DELETE FROM public.pos_payment_corrections',
    'TRUNCATE public.pos_payment_corrections'] LOOP
    BEGIN
      EXECUTE v_stmt;
      RAISE EXCEPTION 'accepté à tort : %', v_stmt;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM NOT LIKE 'NF525:%' THEN RAISE; END IF;
    END;
  END LOOP;
  INSERT INTO pos_test_results VALUES ('immutabilité', true, 'session fermée, UPDATE, DELETE, TRUNCATE refusés');
END $$;

SELECT * FROM pos_test_results;
