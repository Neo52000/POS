-- =============================================================================
-- POS NF525 — test SQL 26 (projet « Pos ») : signatures en échec, comptage et
-- remise en file (0.10.0)
-- -----------------------------------------------------------------------------
-- Tout se déroule dans un sous-bloc annulé à la fin (aucune trace en base).
-- Deux caisses éphémères T26-…-<horodatage> : A (3 tickets) et B (1 ticket).
-- Vérifie : comptage par caisse, motif obligatoire, filtre par caisse, ticket signé
-- jamais touché, retour dans pos_pending_signatures à 1 tentative, JET, hash intact.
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
  v_hash    text;
  v_got     text;
  v_txn     uuid;
  v_n       int;
  v_log     text[] := '{}';
BEGIN
  BEGIN
    INSERT INTO public.pos_registers (code, label, fiskaly_env)
    VALUES ('T26-A-' || v_ts, 'Caisse A éphémère test 26', 'test') RETURNING id INTO v_a;
    INSERT INTO public.pos_registers (code, label, fiskaly_env)
    VALUES ('T26-B-' || v_ts, 'Caisse B éphémère test 26', 'test') RETURNING id INTO v_b;
    FOREACH v_reg IN ARRAY ARRAY[v_a, v_b] LOOP
      v_sess := public.pos_open_session(v_reg, 0, v_cashier);
      FOR i IN 1..(CASE WHEN v_reg = v_a THEN 3 ELSE 1 END) LOOP
        PERFORM public.pos_finalize_sale(
          '{"kind":"sale","lines":[{"line_no":1,"label":"Stylo","qty":1,"unit_price_ttc_cents":250,"vat_rate":20}],"payments":[{"method":"cash","amount_cents":250}]}'::jsonb
          || jsonb_build_object('client_txn_id', gen_random_uuid(), 'register_id', v_reg,
               'session_id', v_sess.id, 'business_at', now(), 'cashier_id', v_cashier));
      END LOOP;
    END LOOP;
    -- A1 signé, A2 et B1 en échec, A3 en attente
    FOR v_txn, v_got IN
      SELECT t.id, CASE WHEN t.register_id = v_a AND t.ticket_number = 1 THEN 'signed' ELSE 'failed' END
      FROM public.pos_transactions t
      WHERE t.register_id = v_b OR (t.register_id = v_a AND t.ticket_number IN (1, 2))
    LOOP
      PERFORM public.pos_mark_signature(v_txn, v_got, CASE v_got WHEN 'signed' THEN 'rec' END,
        CASE v_got WHEN 'signed' THEN 'sig' END, NULL, CASE v_got WHEN 'failed' THEN 'HTTP 422' END);
    END LOOP;
    SELECT string_agg(t.hash, ',' ORDER BY t.id) INTO v_hash FROM public.pos_transactions t WHERE t.register_id IN (v_a, v_b);

    -- 1. comptage
    SELECT string_agg(b.pending_count || '/' || b.failed_count || '/' || coalesce(b.last_error, '-'), ' ' ORDER BY b.register_code)
      INTO v_got FROM public.pos_signature_backlog() b WHERE b.register_id IN (v_a, v_b);
    IF v_got IS DISTINCT FROM '1/1/HTTP 422 0/1/HTTP 422' THEN
      RAISE EXCEPTION 'TEST26 comptage inattendu : %', v_got;
    END IF;
    v_log := v_log || ('comptage par caisse|' || v_got);

    -- 2. motif obligatoire
    BEGIN
      PERFORM public.pos_requeue_failed_signatures('court', v_a);
      RAISE EXCEPTION 'TEST26 motif court accepté à tort';
    EXCEPTION WHEN OTHERS THEN
      IF SQLERRM <> 'VALIDATION' THEN RAISE; END IF;
    END;
    v_log := v_log || 'motif trop court refusé|VALIDATION'::text;

    -- 3. filtre par caisse : seule B repart, à 1 tentative, erreur gardée
    v_n := public.pos_requeue_failed_signatures('Fiskaly rétabli, nouvel essai', v_b);
    SELECT string_agg(CASE WHEN t.register_id = v_a THEN 'A' ELSE 'B' END || t.ticket_number || ':' || t.signature_status || ':' || t.signature_attempts, ' '
                      ORDER BY (t.register_id = v_a) DESC, t.ticket_number)
      INTO v_got FROM public.pos_transactions t WHERE t.register_id IN (v_a, v_b);
    IF v_n <> 1 OR v_got <> 'A1:signed:1 A2:failed:1 A3:pending_signature:0 B1:pending_signature:1' THEN
      RAISE EXCEPTION 'TEST26 filtre par caisse : % / %', v_n, v_got;
    END IF;
    v_log := v_log || ('une seule caisse remise en file|' || v_got);

    -- 4. retour dans la file de pos-sign-pending ; second appel sans effet
    v_n := public.pos_requeue_failed_signatures('Fiskaly rétabli, nouvel essai', v_a);
    IF v_n <> 1 OR public.pos_requeue_failed_signatures('Fiskaly rétabli, nouvel essai', v_a) <> 0 THEN
      RAISE EXCEPTION 'TEST26 nombre remis en file inattendu : %', v_n;
    END IF;
    IF (SELECT count(*) FROM public.pos_pending_signatures(500) p WHERE p.register_id IN (v_a, v_b)) <> 3 THEN
      RAISE EXCEPTION 'TEST26 tickets absents de la file';
    END IF;
    v_log := v_log || 'tickets de retour dans la file|3 tickets, second appel 0'::text;

    -- 5. un événement JET par caisse, motif et numéros
    SELECT string_agg((e.payload ->> 'count') || ':' || (e.payload ->> 'ticket_numbers') || ':' || (e.payload ->> 'reason'), ' ' ORDER BY e.payload ->> 'ticket_numbers')
      INTO v_got FROM public.pos_events e WHERE e.register_id IN (v_a, v_b) AND e.event_type = 'signature_requeued';
    IF v_got IS DISTINCT FROM '1:[1]:Fiskaly rétabli, nouvel essai 1:[2]:Fiskaly rétabli, nouvel essai' THEN
      RAISE EXCEPTION 'TEST26 JET inattendu : %', v_got;
    END IF;
    v_log := v_log || ('JET signature_requeued|' || v_got);

    -- 6. chaînage intact, droits
    SELECT string_agg(t.hash, ',' ORDER BY t.id) INTO v_got FROM public.pos_transactions t WHERE t.register_id IN (v_a, v_b);
    IF v_got <> v_hash THEN RAISE EXCEPTION 'TEST26 hash modifié'; END IF;
    IF has_function_privilege('anon', 'public.pos_requeue_failed_signatures(text, uuid)', 'EXECUTE')
       OR has_function_privilege('anon', 'public.pos_signature_backlog()', 'EXECUTE') THEN
      RAISE EXCEPTION 'TEST26 droit anon inattendu';
    END IF;
    v_log := v_log || 'hash inchangés, anon refusé|ok'::text;

    RAISE EXCEPTION 'T26_ROLLBACK';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'T26_ROLLBACK' THEN RAISE; END IF;
  END;

  INSERT INTO pos_test_results
  SELECT split_part(l, '|', 1), true, split_part(l, '|', 2) FROM unnest(v_log) l;
END;
$$;

SELECT * FROM pos_test_results;
