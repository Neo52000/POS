-- =============================================================================
-- POS NF525 — test SQL 24 (projet « Pos ») : corrections de montant encaissé (0.9.0)
-- -----------------------------------------------------------------------------
-- Écrit sur la caisse TEST-01 (session ouverte, 3 ventes, 5 corrections, lecture
-- X, clôture). Rejouable : oui.
-- Vérifie : validations, refus espèces / carte confirmée TPE / session fermée,
-- idempotence, JET payment_amount_correction lié, chaînage entre montants et
-- avec les corrections de moyen, espèces attendues X ≡ Z1, paiement d'origine /
-- chiffre d'affaires / payments_breakdown inchangés, immutabilité.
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
    PERFORM public.pos_close_session(v_open, 0, 'fermeture préalable (test 24)', v_cashier);
  END IF;
  v_session := public.pos_open_session(v_reg, 5000, v_cashier);

  FOR v_code, v_res, v_n IN
    SELECT * FROM (VALUES
      ('cash',   '[{"method":"cash","amount_cents":5000}]'::jsonb, 2000),
      ('manual', '[{"method":"cb","amount_cents":700,"manual_fallback":true,"tpe_response":{"reason":"Pont KO"}}]'::jsonb, 700),
      ('tpe',    '[{"method":"cb","amount_cents":900,"manual_fallback":false,"tpe_response":{"status":"approved"}}]'::jsonb, 900)
    ) AS t(a, b, c)
  LOOP
    v_x := public.pos_finalize_sale(jsonb_build_object(
      'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'sale',
      'business_at', now(), 'cashier_id', v_cashier,
      'lines', jsonb_build_array(jsonb_build_object('line_no', 1, 'label', v_code, 'qty', 1, 'unit_price_ttc_cents', v_n, 'vat_rate', 20)),
      'payments', v_res,
      'change_cents', CASE v_code WHEN 'cash' THEN 3000 ELSE 0 END));
  END LOOP;
  SELECT p.id INTO v_cash   FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 5000;
  SELECT p.id INTO v_manual FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 700;
  SELECT p.id INTO v_tpe    FROM public.pos_payments p JOIN public.pos_transactions t ON t.id = p.transaction_id WHERE t.session_id = v_session.id AND p.amount_cents = 900;

  -- ---------------------------------------------------------- 1. validations
  FOR v_code IN SELECT unnest(ARRAY['missing', 'zero', 'sign', 'same', 'reason', 'client', 'payment']) LOOP
    BEGIN
      PERFORM public.pos_correct_payment_amount(
        CASE WHEN v_code = 'payment' THEN gen_random_uuid() ELSE v_manual END,
        CASE v_code WHEN 'missing' THEN NULL WHEN 'zero' THEN 0 WHEN 'sign' THEN -900 WHEN 'same' THEN 700 ELSE 900 END,
        CASE WHEN v_code = 'reason' THEN '   ' ELSE 'test' END,
        CASE WHEN v_code = 'client' THEN NULL ELSE gen_random_uuid() END);
      RAISE EXCEPTION 'validation % acceptée à tort', v_code;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
  END LOOP;
  FOR v_code IN SELECT unnest(ARRAY['tpe', 'cash']) LOOP
    BEGIN
      PERFORM public.pos_correct_payment_amount(CASE v_code WHEN 'tpe' THEN v_tpe ELSE v_cash END, 1000, 'test', gen_random_uuid());
      RAISE EXCEPTION 'paiement % corrigé à tort', v_code;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'PAYMENT_NOT_CORRECTABLE' THEN RAISE; END IF;
    END;
  END LOOP;
  INSERT INTO pos_test_results VALUES ('validation', true, 'montant absent, nul, de signe opposé ou identique, motif, clé client, paiement inconnu, carte TPE, espèces refusés');

  -- --------------------------------------------------- 2. idempotence et JET
  v_c1 := public.pos_correct_payment_amount(v_manual, 900, ' Mal tapé sur le TPE ', v_client);
  v_c2 := public.pos_correct_payment_amount(v_manual, 900, 'Mal tapé sur le TPE', v_client);
  IF (v_c1 ->> 'idempotent_replay')::boolean OR NOT (v_c2 ->> 'idempotent_replay')::boolean
     OR v_c1 #>> '{correction,id}' <> v_c2 #>> '{correction,id}'
     OR (v_c1 #>> '{correction,from_amount_cents}')::bigint <> 700
     OR (v_c1 #>> '{correction,to_amount_cents}')::bigint <> 900
     OR v_c1 #>> '{correction,method}' <> 'cb'
     OR v_c1 #>> '{correction,reason}' <> 'Mal tapé sur le TPE' THEN
    RAISE EXCEPTION 'correction / idempotence : % / %', v_c1, v_c2;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e
                 WHERE e.id = (v_c1 #>> '{correction,event_id}')::bigint AND e.event_type = 'payment_amount_correction'
                   AND (e.payload ->> 'from_amount_cents')::bigint = 700 AND (e.payload ->> 'to_amount_cents')::bigint = 900) THEN
    RAISE EXCEPTION 'JET payment_amount_correction absent ou non lié';
  END IF;
  INSERT INTO pos_test_results VALUES ('correction', true, '7,00 → 9,00, rejeu idempotent, JET lié');

  -- ------------------------- 3. chaînage, y compris avec un changement de moyen
  v_c1 := public.pos_correct_payment_amount(v_manual, 918, 'relu sur le ticket TPE', gen_random_uuid());
  IF (v_c1 #>> '{correction,from_amount_cents}')::bigint <> 900 THEN
    RAISE EXCEPTION 'chaînage des montants : %', v_c1;
  END IF;
  -- Espèces 20,00 → carte (−20,00 au tiroir), carte 20,00 → 18,00, carte → espèces (+18,00).
  PERFORM public.pos_correct_payment_method(v_cash, 'cb', 'carte', NULL, gen_random_uuid());
  v_c1 := public.pos_correct_payment_amount(v_cash, 1800, 'montant du ticket TPE', gen_random_uuid());
  v_c2 := public.pos_correct_payment_method(v_cash, 'cash', 'finalement espèces', NULL, gen_random_uuid());
  IF (v_c1 #>> '{correction,from_amount_cents}')::bigint <> 2000 OR (v_c2 #>> '{correction,amount_cents}')::bigint <> 1800 THEN
    RAISE EXCEPTION 'chaînage moyen / montant : % / %', v_c1, v_c2;
  END IF;
  INSERT INTO pos_test_results VALUES ('chaînage', true, 'le dernier montant sert de départ, repris par la correction de moyen');

  -- ------------------------------------------- 4. X ≡ Z1, ventes inchangées
  -- Fond 50,00 + espèces nettes 20,00 − 20,00 + 18,00 = 68,00.
  v_x := public.pos_x_report(v_session.id);
  IF (v_x #>> '{figures,cash,expected_cash_cents}')::bigint <> 6800
     OR jsonb_array_length(v_x #> '{figures,payment_corrections,items}') <> 2
     OR jsonb_array_length(v_x #> '{figures,payment_corrections,amounts}') <> 3
     OR (v_x #>> '{figures,payment_corrections,cash_net_cents}')::bigint <> -200
     OR (v_x #>> '{figures,payment_corrections,amount_net_cents}')::bigint <> 18 THEN
    RAISE EXCEPTION 'X : %', v_x -> 'figures';
  END IF;
  v_res := public.pos_close_session(v_session.id, 6800, 'test 24', v_cashier);
  IF (v_res #>> '{session,expected_cash_cents}')::bigint <> 6800 OR (v_res #>> '{session,variance_cents}')::bigint <> 0
     OR (v_res #>> '{closing,total_ttc_cents}')::bigint <> 3600 THEN
    RAISE EXCEPTION 'Z : %', v_res;
  END IF;
  IF (SELECT method || amount_cents FROM public.pos_payments WHERE id = v_manual) <> 'cb700'
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_res #> '{closing,payments_breakdown}') b
                    WHERE b ->> 'method' = 'cb' AND (b ->> 'amount_cents')::bigint = 1600) THEN
    RAISE EXCEPTION 'paiement ou ventilation d''origine modifiés : %', v_res #> '{closing,payments_breakdown}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e WHERE e.event_type = 'session_close' AND e.session_id = v_session.id
                 AND jsonb_array_length(e.payload #> '{payment_corrections,amounts}') = 3) THEN
    RAISE EXCEPTION 'JET session_close sans corrections de montant';
  END IF;
  INSERT INTO pos_test_results VALUES ('X = Z1', true, 'espèces attendues 68,00, CA et ventilation d''origine inchangés');

  -- ------------------------------------------- 5. session fermée, immutabilité
  BEGIN
    PERFORM public.pos_correct_payment_amount(v_manual, 700, 'trop tard', gen_random_uuid());
    RAISE EXCEPTION 'session fermée acceptée à tort';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'SESSION_NOT_OPEN' THEN RAISE; END IF;
  END;
  FOREACH v_stmt IN ARRAY ARRAY[
    'UPDATE public.pos_payment_amount_corrections SET to_amount_cents = 1',
    'DELETE FROM public.pos_payment_amount_corrections',
    'TRUNCATE public.pos_payment_amount_corrections'] LOOP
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
