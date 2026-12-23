-- =============================================================================
-- POS NF525 — test SQL 22 (projet « Pos ») : signatures en attente, page partagée
-- entre les caisses
-- -----------------------------------------------------------------------------
-- Tout se déroule dans un sous-bloc annulé à la fin (aucune trace en base).
-- Deux caisses éphémères T22-…-<horodatage> : A (3 tickets) et B (1 ticket).
-- Vérifie : le premier ticket de chaque caisse passe avant le deuxième d'une autre ;
-- ticket_number croissant dans chaque caisse ; p_limit respecté ; un ticket signé sort.
-- =============================================================================
CREATE TEMP TABLE IF NOT EXISTS pos_test_results (step text, ok boolean, detail text);
TRUNCATE pos_test_results;

DO $$
DECLARE
  v_ts      text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS');
  v_a       uuid;
  v_b       uuid;
  v_reg     uuid;
  v_cashier uuid := gen_random_uuid();
  v_sess    public.pos_sessions;
  v_got     text;
  v_first   uuid;
  v_log     text[] := '{}';
BEGIN
  BEGIN
    INSERT INTO public.pos_registers (code, label, fiskaly_env)
    VALUES ('T22-A-' || v_ts, 'Caisse A éphémère test 22', 'test') RETURNING id INTO v_a;
    INSERT INTO public.pos_registers (code, label, fiskaly_env)
    VALUES ('T22-B-' || v_ts, 'Caisse B éphémère test 22', 'test') RETURNING id INTO v_b;

    -- La caisse la plus chargée a le plus petit identifiant : le tri par caisse la mettait en tête.
    IF v_a > v_b THEN
      v_reg := v_a; v_a := v_b; v_b := v_reg;
    END IF;

    FOREACH v_reg IN ARRAY ARRAY[v_a, v_b] LOOP
      v_sess := public.pos_open_session(v_reg, 0, v_cashier);
      FOR i IN 1..(CASE WHEN v_reg = v_a THEN 3 ELSE 1 END) LOOP
        PERFORM public.pos_finalize_sale(
          '{"kind":"sale","lines":[{"line_no":1,"label":"Stylo","qty":1,"unit_price_ttc_cents":250,"vat_rate":20}],"payments":[{"method":"cash","amount_cents":250}]}'::jsonb
          || jsonb_build_object('client_txn_id', gen_random_uuid(), 'register_id', v_reg,
               'session_id', v_sess.id, 'business_at', now(), 'cashier_id', v_cashier));
      END LOOP;
    END LOOP;

    -- 1. le ticket unique de B passe avant le deuxième de A, et A reste dans l'ordre
    SELECT string_agg(CASE WHEN p.register_id = v_a THEN 'A' ELSE 'B' END || p.ticket_number, ',' ORDER BY p.ordinality)
      INTO v_got
      FROM public.pos_pending_signatures(500) WITH ORDINALITY AS p
     WHERE p.register_id IN (v_a, v_b);
    IF v_got IS DISTINCT FROM 'A1,B1,A2,A3' THEN
      RAISE EXCEPTION 'TEST22 ordre inattendu : %', v_got;
    END IF;
    v_log := v_log || ('page partagée entre les caisses, ordre gardé|' || v_got);

    -- 2. p_limit respecté
    IF (SELECT count(*) FROM public.pos_pending_signatures(2)) <> 2 THEN
      RAISE EXCEPTION 'TEST22 p_limit non respecté';
    END IF;
    v_log := v_log || 'p_limit respecté|2 lignes'::text;

    -- 3. un ticket signé sort de la liste
    SELECT id INTO v_first FROM public.pos_transactions WHERE register_id = v_a AND ticket_number = 1;
    PERFORM public.pos_mark_signature(v_first, 'signed', 'rec', 'sig', '{}'::jsonb, NULL);
    IF EXISTS (SELECT 1 FROM public.pos_pending_signatures(500) p WHERE p.id = v_first) THEN
      RAISE EXCEPTION 'TEST22 ticket signé encore listé';
    END IF;
    v_log := v_log || 'ticket signé retiré|A1'::text;

    RAISE EXCEPTION 'T22_ROLLBACK';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'T22_ROLLBACK' THEN RAISE; END IF;
  END;

  INSERT INTO pos_test_results
  SELECT split_part(l, '|', 1), true, split_part(l, '|', 2) FROM unnest(v_log) l;
END;
$$;

SELECT * FROM pos_test_results;
