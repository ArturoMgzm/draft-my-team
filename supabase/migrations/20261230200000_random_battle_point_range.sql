-- ============================================================
-- Random Battle: host-chosen point range
-- ============================================================
-- The shared team total is rolled between config.rbMinPoints and
-- config.rbMaxPoints (6-30) instead of always 15-20. Everything else in
-- this function is unchanged from 20261222120000_random_battle.sql.

CREATE OR REPLACE FUNCTION private.random_battle_action(_code text, _player_id uuid, _action jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r public.rooms%ROWTYPE;
  t text := _action->>'type';
  is_host boolean;
  is_player boolean;
  cands jsonb;
  allow_repeats boolean;
  target int;
  lo int;
  hi int;
  started timestamptz := clock_timestamp();
  deal int;
  attempt int;
  pid text;
  v_team jsonb;
  taken text[];
  dealt jsonb;
  ok boolean;
  my_team jsonb;
  v_pool jsonb;
  v_picks jsonb;
BEGIN
  IF t = 'cancel' THEN
    -- Host check happens in the main dispatcher.
    PERFORM private.apply_room_action(_code, _player_id, _action);
    DELETE FROM private.room_teams WHERE room_code = _code;
    RETURN jsonb_build_object('ok', true);
  END IF;

  SELECT * INTO r FROM public.rooms WHERE code = _code FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'room not found'; END IF;
  is_host := r.host_id = _player_id;
  SELECT EXISTS(SELECT 1 FROM public.room_players WHERE room_code = _code AND player_id = _player_id)
    INTO is_player;
  IF COALESCE(r.config->>'draftMode', 'standard') <> 'random' THEN
    RAISE EXCEPTION 'not a random battle room';
  END IF;

  IF t = 'rb_deal' THEN
    IF NOT is_host THEN RAISE EXCEPTION 'host only'; END IF;
    cands := COALESCE(_action->'candidates', '[]'::jsonb);
    IF jsonb_typeof(cands) <> 'array' OR jsonb_array_length(cands) = 0 THEN
      RAISE EXCEPTION 'no candidates';
    END IF;
    IF jsonb_array_length(r.player_order) < 1 THEN RAISE EXCEPTION 'no players'; END IF;
    allow_repeats := COALESCE((r.config->>'rbAllowRepeats')::boolean, false);

    -- The host's range, held to what six mons can add up to. Rooms without
    -- one (or with something unreadable) use 15-20.
    lo := CASE WHEN r.config->>'rbMinPoints' ~ '^[0-9]{1,2}$' THEN (r.config->>'rbMinPoints')::int ELSE 15 END;
    hi := CASE WHEN r.config->>'rbMaxPoints' ~ '^[0-9]{1,2}$' THEN (r.config->>'rbMaxPoints')::int ELSE 20 END;
    lo := LEAST(GREATEST(lo, 6), 30);
    hi := GREATEST(LEAST(GREATEST(hi, 6), 30), lo);

    -- Pick one shared total, then deal every team to it. If a later team
    -- can't be completed (species already used up, say), start over with a
    -- fresh total.
    ok := false;
    FOR deal IN 1..25 LOOP
      target := lo + floor(random() * (hi - lo + 1))::int;
      dealt := '{}'::jsonb;
      taken := ARRAY[]::text[];
      ok := true;
      FOR pid IN SELECT x FROM jsonb_array_elements_text(r.player_order) x LOOP
        v_team := NULL;
        FOR attempt IN 1..60 LOOP
          -- An impossible range must end in a clear message, not a timeout.
          EXIT WHEN clock_timestamp() - started > interval '2 seconds';
          v_team := private.rb_try_team(
            cands, target, 1 + floor(random() * 2)::int,
            CASE WHEN allow_repeats THEN ARRAY[]::text[] ELSE taken END
          );
          EXIT WHEN v_team IS NOT NULL;
        END LOOP;
        IF v_team IS NULL THEN ok := false; EXIT; END IF;
        dealt := dealt || jsonb_build_object(pid, v_team);
        IF NOT allow_repeats THEN
          taken := taken || ARRAY(SELECT e->'entry'->>'speciesKey' FROM jsonb_array_elements(v_team) e);
        END IF;
      END LOOP;
      EXIT WHEN ok OR clock_timestamp() - started > interval '2 seconds';
    END LOOP;
    IF NOT ok THEN RAISE EXCEPTION 'Not enough Pokémon for that point range with this many players. Widen the range or turn on repeats across teams.'; END IF;

    DELETE FROM private.room_teams WHERE room_code = _code;
    INSERT INTO private.room_teams (room_code, player_id, team)
    SELECT _code, k::uuid, v FROM jsonb_each(dealt) AS d(k, v);

    UPDATE public.rooms SET
      status = 'drafting', pool = '[]'::jsonb, picks = '[]'::jsonb,
      auction = jsonb_build_object('random', jsonb_build_object(
        'points', target,
        'seq', COALESCE((r.auction->'random'->>'seq')::int, 0) + 1)),
      auction_ends_at = NULL,
      updated_at = now()
    WHERE code = _code;
    RETURN jsonb_build_object('ok', true);
  END IF;

  IF t = 'rb_my_team' THEN
    IF NOT is_player THEN RAISE EXCEPTION 'not in this room'; END IF;
    SELECT rt.team INTO my_team FROM private.room_teams rt WHERE rt.room_code = _code AND rt.player_id = _player_id;
    RETURN jsonb_build_object('ok', true, 'team', my_team,
      'points', (r.auction->'random'->>'points')::int);
  END IF;

  IF t = 'rb_reveal' THEN
    IF NOT is_host THEN RAISE EXCEPTION 'host only'; END IF;
    IF r.status <> 'drafting' THEN RAISE EXCEPTION 'nothing to reveal'; END IF;
    -- Pool: each dealt entry once (with repeats on, two teams can share one).
    SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb) INTO v_pool FROM (
      SELECT DISTINCT ON (e->'entry'->>'id') (e->'entry') || jsonb_build_object('points', (e->>'points')::int) AS entry
      FROM private.room_teams rt, jsonb_array_elements(rt.team) e
      WHERE rt.room_code = _code
    ) s;
    -- Picks in seat order, so the results grid lists teams the usual way.
    SELECT COALESCE(jsonb_agg(jsonb_build_object('entryId', e->'entry'->>'id', 'playerId', rt.player_id::text)
             ORDER BY o.ord, e_ord), '[]'::jsonb) INTO v_picks
    FROM private.room_teams rt
    JOIN jsonb_array_elements_text(r.player_order) WITH ORDINALITY AS o(seat_pid, ord) ON o.seat_pid = rt.player_id::text
    CROSS JOIN LATERAL jsonb_array_elements(rt.team) WITH ORDINALITY AS x(e, e_ord)
    WHERE rt.room_code = _code;

    UPDATE public.rooms SET pool = v_pool, picks = v_picks, status = 'finished', updated_at = now()
    WHERE code = _code;
    RETURN jsonb_build_object('ok', true);
  END IF;

  RAISE EXCEPTION 'unknown action %', t;
END;
$$;
REVOKE ALL ON FUNCTION private.random_battle_action(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.random_battle_action(text, uuid, jsonb) TO anon, authenticated, service_role;
