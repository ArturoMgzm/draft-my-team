-- ============================================================
-- Random Battle mode (draftMode = 'random')
-- ============================================================
-- The server deals every player a hidden 6-mon team. All teams share one
-- random point total (15-20; S=5 .. D=1), carry 1-2 Megas and never repeat
-- a species within a team. config.rbAllowRepeats lets the same species
-- appear on different teams.
--
-- Teams can't live in rooms.picks while hidden: every client reads that
-- row. They live in private.room_teams, which only these SECURITY DEFINER
-- functions touch. Each player fetches their own team (rb_my_team); the
-- host's rb_reveal copies every team into rooms.pool/picks and finishes the
-- room, at which point the normal results screen shows everything.
--
-- Actions (routed here by public.apply_room_action):
--   rb_deal     host  {candidates: [{entry, points}]}  (re)deal all teams
--   rb_my_team  any   -> {team: [{entry, points}], points}
--   rb_reveal   host  show every team
--   cancel      host  as before, plus drops hidden teams

CREATE TABLE IF NOT EXISTS private.room_teams (
  room_code text NOT NULL,
  player_id uuid NOT NULL,
  team jsonb NOT NULL,
  PRIMARY KEY (room_code, player_id)
);
ALTER TABLE private.room_teams ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.room_teams FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.prune_stale_rooms()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM public.rooms WHERE updated_at < now() - interval '24 hours';
  DELETE FROM private.room_bids b WHERE NOT EXISTS (SELECT 1 FROM public.rooms r WHERE r.code = b.room_code);
  DELETE FROM private.room_teams t WHERE NOT EXISTS (SELECT 1 FROM public.rooms r WHERE r.code = t.room_code);
$$;

-- ------------------------------------------------------------
-- Deal one team summing to exactly _target points with exactly _megas
-- Megas, avoiding the species in _taken. Returns NULL when this random
-- attempt paints itself into a corner (the caller retries).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.rb_try_team(_cands jsonb, _target int, _megas int, _taken text[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = public
AS $$
DECLARE
  team jsonb := '[]'::jsonb;
  species text[] := _taken;
  remaining int := _target;
  mcount int := 0;
  slot int;
  left_after int;
  must_mega boolean;
  may_mega boolean;
  pick jsonb;
  pts int;
BEGIN
  FOR slot IN 1..6 LOOP
    left_after := 6 - slot;
    must_mega := (_megas - mcount) > left_after;
    may_mega := mcount < _megas;
    SELECT c INTO pick
    FROM jsonb_array_elements(_cands) c
    WHERE NOT ((c->'entry'->>'speciesKey') = ANY (species))
      AND (c->>'points')::int BETWEEN remaining - left_after * 5 AND remaining - left_after
      AND CASE
            WHEN must_mega THEN COALESCE((c->'entry'->>'isMega')::boolean, false)
            WHEN NOT may_mega THEN NOT COALESCE((c->'entry'->>'isMega')::boolean, false)
            ELSE true
          END
    ORDER BY random()
    LIMIT 1;
    IF pick IS NULL THEN RETURN NULL; END IF;
    pts := (pick->>'points')::int;
    remaining := remaining - pts;
    IF COALESCE((pick->'entry'->>'isMega')::boolean, false) THEN mcount := mcount + 1; END IF;
    species := species || (pick->'entry'->>'speciesKey');
    team := team || jsonb_build_array(pick);
  END LOOP;
  IF remaining <> 0 OR mcount <> _megas THEN RETURN NULL; END IF;
  RETURN team;
END;
$$;
REVOKE ALL ON FUNCTION private.rb_try_team(jsonb, int, int, text[]) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- Random Battle action handler (plus 'cancel', which it forwards).
-- ------------------------------------------------------------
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

    -- Pick one shared total, then deal every team to it. If a later team
    -- can't be completed (species already used up, say), start over with a
    -- fresh total.
    ok := false;
    FOR deal IN 1..25 LOOP
      target := 15 + floor(random() * 6)::int;
      dealt := '{}'::jsonb;
      taken := ARRAY[]::text[];
      ok := true;
      FOR pid IN SELECT x FROM jsonb_array_elements_text(r.player_order) x LOOP
        v_team := NULL;
        FOR attempt IN 1..60 LOOP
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
      EXIT WHEN ok;
    END LOOP;
    IF NOT ok THEN RAISE EXCEPTION 'could not deal teams, try again'; END IF;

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

-- Route Random Battle actions (and cancel, which must also clear hidden
-- teams) to the handler above; everything else goes to the main dispatcher.
CREATE OR REPLACE FUNCTION public.apply_room_action(_code text, _player_id uuid, _action jsonb)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT CASE
    WHEN _action->>'type' IN ('rb_deal', 'rb_my_team', 'rb_reveal', 'cancel')
      THEN private.random_battle_action(_code, _player_id, _action)
    ELSE private.apply_room_action(_code, _player_id, _action)
  END;
$$;
