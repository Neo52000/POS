-- =============================================================================
-- POS NF525 — test SQL 25 (projet « Pos ») : cartes et chèques sans ticket ajoutés
-- au contrôle de clôture (0.10.0)
-- -----------------------------------------------------------------------------
-- Caisse TEST-01 uniquement, jamais une caisse réelle. Clôture une session de test.
-- La partie « session périmée » tourne sur une caisse éphémère, annulée à la fin.
-- Vérifie : validations, idempotence, annulation, natures selon la session, X = Z,
-- CA et ventilation inchangés, JET, session fermée, immutabilité.
-- =============================================================================
CREATE TEMP TABLE IF NOT EXISTS pos_test_results (step text, ok boolean, detail text);
TRUNCATE pos_test_results;

DO $$
DECLARE
  v_reg     uuid;
  v_cashier uuid := gen_random_uuid();
  v_open    uuid;
  v_session public.pos_sessions;
  v_client  uuid := gen_random_uuid();
  v_a1      jsonb;
  v_a2      jsonb;
  v_add     uuid;
  v_keep    uuid;
  v_x       jsonb;
  v_res     jsonb;
  v_code    text;
  v_stmt    text;
  v_day     timestamptz;
  v_num     bigint;
  v_old     uuid;
BEGIN
  INSERT INTO public.pos_registers (code, label, is_test)
  VALUES ('TEST-01', 'Caisse de test SQL', true) ON CONFLICT (code) DO NOTHING;
  SELECT id INTO v_reg FROM public.pos_registers WHERE code = 'TEST-01';
  SELECT id INTO v_open FROM public.pos_sessions WHERE register_id = v_reg AND status = 'open';
  IF v_open IS NOT NULL THEN
    PERFORM public.pos_close_session(v_open, 0, 'fermeture préalable (test 25)', v_cashier);
  END IF;
  v_session := public.pos_open_session(v_reg, 5000, v_cashier);
  PERFORM public.pos_finalize_sale(jsonb_build_object(
    'client_txn_id', gen_random_uuid(), 'register_id', v_reg, 'session_id', v_session.id, 'kind', 'sale',
    'business_at', now(), 'cashier_id', v_cashier,
    'lines', jsonb_build_array(jsonb_build_object('line_no', 1, 'label', 'Cahier', 'qty', 1, 'unit_price_ttc_cents', 700, 'vat_rate', 20)),
    'payments', '[{"method":"cb","amount_cents":700,"manual_fallback":true,"tpe_response":{"reason":"Pont KO"}}]'::jsonb,
    'change_cents', 0));

  -- ----------------------------------------------------------- 1. validations
  FOREACH v_code IN ARRAY ARRAY['method', 'nature', 'zero', 'reason', 'long', 'reference', 'cheque', 'client', 'same_day', 'regul_pos'] LOOP
    BEGIN
      PERFORM public.pos_add_settlement_operation(
        v_session.id,
        CASE v_code WHEN 'method' THEN 'cash' WHEN 'cheque' THEN 'cheque' ELSE 'cb' END,
        CASE v_code WHEN 'nature' THEN 'autre' WHEN 'same_day' THEN 'vente_sans_ticket' WHEN 'regul_pos' THEN 'regularisation' ELSE 'hors_vente' END,
        CASE v_code WHEN 'zero' THEN 0 ELSE 1500 END,
        CASE v_code WHEN 'reason' THEN '   ' WHEN 'long' THEN repeat('x', 201) ELSE 'test' END,
        CASE v_code WHEN 'reference' THEN repeat('9', 61) END,
        CASE WHEN v_code = 'client' THEN NULL ELSE gen_random_uuid() END);
      RAISE EXCEPTION 'validation % acceptée à tort', v_code;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
  END LOOP;
  INSERT INTO pos_test_results VALUES ('validation', true, 'moyen, nature, montant, motif, référence, chèque sans n°, clé client, vente du jour sans ticket, régularisation positive refusés');

  -- --------------------------------------------------- 2. idempotence et JET
  v_a1 := public.pos_add_settlement_operation(v_session.id, 'cb', 'hors_vente', 1500, ' Encaissement facture ', NULL, v_client);
  v_a2 := public.pos_add_settlement_operation(v_session.id, 'cb', 'hors_vente', 1500, 'Encaissement facture', NULL, v_client);
  IF (v_a1 ->> 'idempotent_replay')::boolean OR NOT (v_a2 ->> 'idempotent_replay')::boolean
     OR v_a1 #>> '{addition,id}' <> v_a2 #>> '{addition,id}'
     OR v_a1 #>> '{addition,reason}' <> 'Encaissement facture'
     OR (v_a1 #>> '{addition,amount_cents}')::bigint <> 1500 THEN
    RAISE EXCEPTION 'ajout / idempotence : % / %', v_a1, v_a2;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e WHERE e.id = (v_a1 #>> '{addition,event_id}')::bigint
                 AND e.event_type = 'settlement_addition' AND (e.payload ->> 'amount_cents')::bigint = 1500) THEN
    RAISE EXCEPTION 'JET settlement_addition absent ou non lié';
  END IF;
  v_a2 := public.pos_add_settlement_operation(v_session.id, 'cheque', 'hors_vente', 4200, 'Règlement en compte', '0001234', gen_random_uuid());
  IF v_a2 #>> '{addition,reference}' <> '0001234' THEN RAISE EXCEPTION 'chèque : %', v_a2; END IF;
  v_keep := (v_a2 #>> '{addition,id}')::uuid;
  INSERT INTO pos_test_results VALUES ('ajout', true, 'carte 15,00 et chèque 42,00, rejeu idempotent, JET lié');

  -- ------------------------------------------------------------ 3. annulation
  v_add := (v_a1 #>> '{addition,id}')::uuid;
  v_a1 := public.pos_cancel_settlement_addition(v_add, 'saisi deux fois', gen_random_uuid());
  v_a2 := public.pos_cancel_settlement_addition(v_add, 'saisi deux fois', gen_random_uuid());
  IF (v_a1 #>> '{addition,amount_cents}')::bigint <> -1500 OR v_a1 #>> '{addition,cancels_addition_id}' <> v_add::text
     OR (v_a1 ->> 'idempotent_replay')::boolean OR NOT (v_a2 ->> 'idempotent_replay')::boolean
     OR v_a1 #>> '{addition,id}' <> v_a2 #>> '{addition,id}' THEN
    RAISE EXCEPTION 'annulation : % / %', v_a1, v_a2;
  END IF;
  FOREACH v_code IN ARRAY ARRAY[v_a1 #>> '{addition,id}', gen_random_uuid()::text] LOOP
    BEGIN
      PERFORM public.pos_cancel_settlement_addition(v_code::uuid, 'test', gen_random_uuid());
      RAISE EXCEPTION 'annulation acceptée à tort';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
  END LOOP;
  INSERT INTO pos_test_results VALUES ('annulation', true, 'ligne inverse unique, annulation d''annulation et ajout inconnu refusés');

  -- ------------------------------------------------- 4. X = Z, ventes inchangées
  PERFORM public.pos_add_settlement_operation(v_session.id, 'cb', 'regularisation', -300, 'comptée la veille', NULL, gen_random_uuid());
  v_x := public.pos_x_report(v_session.id);
  IF (v_x #>> '{figures,cash,expected_cash_cents}')::bigint <> 5000
     OR jsonb_array_length(v_x #> '{figures,payment_corrections,additions}') <> 4
     OR (v_x #>> '{figures,payment_corrections,addition_net_cents}')::bigint <> 3900 THEN
    RAISE EXCEPTION 'X : %', v_x -> 'figures';
  END IF;
  v_res := public.pos_close_session(v_session.id, 5000, NULL, v_cashier);
  IF (v_res #>> '{session,expected_cash_cents}')::bigint <> 5000 OR (v_res #>> '{session,variance_cents}')::bigint <> 0
     OR (v_res #>> '{closing,total_ttc_cents}')::bigint <> 700
     OR (SELECT sum((b ->> 'amount_cents')::bigint) FROM jsonb_array_elements(v_res #> '{closing,payments_breakdown}') b) <> 700 THEN
    RAISE EXCEPTION 'Z : %', v_res;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pos_events e WHERE e.event_type = 'session_close' AND e.session_id = v_session.id
                 AND e.payload #> '{payment_corrections,additions}' = v_x #> '{figures,payment_corrections,additions}') THEN
    RAISE EXCEPTION 'JET session_close sans les ajouts du X';
  END IF;
  INSERT INTO pos_test_results VALUES ('X = Z', true, 'ajouts au X et au JET, espèces, CA et ventilation inchangés');

  -- --------------------------------------------- 5. session fermée, immutabilité
  FOREACH v_code IN ARRAY ARRAY['add', 'cancel'] LOOP
    BEGIN
      IF v_code = 'add' THEN
        PERFORM public.pos_add_settlement_operation(v_session.id, 'cb', 'hors_vente', 100, 'trop tard', NULL, gen_random_uuid());
      ELSE
        PERFORM public.pos_cancel_settlement_addition(v_keep, 'trop tard', gen_random_uuid());
      END IF;
      RAISE EXCEPTION 'session fermée acceptée à tort (%)', v_code;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'SESSION_NOT_OPEN' THEN RAISE; END IF;
    END;
  END LOOP;
  FOREACH v_stmt IN ARRAY ARRAY[
    'UPDATE public.pos_settlement_additions SET amount_cents = 1',
    'DELETE FROM public.pos_settlement_additions',
    'TRUNCATE public.pos_settlement_additions'] LOOP
    BEGIN
      EXECUTE v_stmt;
      RAISE EXCEPTION 'accepté à tort : %', v_stmt;
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM NOT LIKE 'NF525:%' THEN RAISE; END IF;
    END;
  END LOOP;
  INSERT INTO pos_test_results VALUES ('immutabilité', true, 'session fermée, UPDATE, DELETE, TRUNCATE refusés');

  -- ------------------------------- 6. session de la veille restée ouverte (annulé)
  BEGIN
    SELECT period_start INTO v_day FROM public.pos_period_bounds('daily', now());
    INSERT INTO public.pos_registers (code, label, is_test)
    VALUES ('T25-' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS'), 'Caisse éphémère test 25', true) RETURNING id INTO v_reg;
    INSERT INTO public.pos_counters (register_id, kind, value) VALUES (v_reg, 'session', 1)
    ON CONFLICT (register_id, kind) DO UPDATE SET value = public.pos_counters.value + 1 RETURNING value INTO v_num;
    INSERT INTO public.pos_sessions (register_id, session_number, opened_by, opened_at, opening_float_cents, status)
    VALUES (v_reg, v_num, v_cashier, v_day - interval '2 hours', 0, 'open') RETURNING id INTO v_old;
    v_a1 := public.pos_add_settlement_operation(v_old, 'cb', 'vente_sans_ticket', 1200, 'ticket oublié', NULL, gen_random_uuid());
    IF v_a1 #>> '{addition,nature}' <> 'vente_sans_ticket' THEN RAISE EXCEPTION 'session périmée : %', v_a1; END IF;
    BEGIN
      PERFORM public.pos_add_settlement_operation(v_old, 'cb', 'vente_sans_ticket', -1200, 'négatif', NULL, gen_random_uuid());
      RAISE EXCEPTION 'vente sans ticket négative acceptée à tort';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
    RAISE EXCEPTION 'T25_ROLLBACK';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'T25_ROLLBACK' THEN RAISE; END IF;
  END;
  INSERT INTO pos_test_results VALUES ('session périmée', true, 'vente sans ticket acceptée, montant négatif refusé');
END $$;

SELECT * FROM pos_test_results;
