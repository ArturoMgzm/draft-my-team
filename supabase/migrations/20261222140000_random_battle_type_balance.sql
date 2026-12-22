-- ============================================================
-- Random Battle: type balance
-- ============================================================
-- Same per-team limits as Showdown's own Random Battle generator
-- (data/random-battles/gen9/teams.ts):
--   * at most 2 Pokémon sharing a type
--   * at most 3 Pokémon weak to any one attacking type
--   * at most 1 Pokémon 4x weak to any one attacking type
-- Each candidate now carries its typing profile from the client
-- ({types, weak, dweak}); candidates without one (an older client) are
-- simply unconstrained.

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
  k text;
  tcount jsonb := '{}'::jsonb;
  wcount jsonb := '{}'::jsonb;
  dcount jsonb := '{}'::jsonb;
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
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(COALESCE(c->'types', '[]'::jsonb)) x
        WHERE COALESCE((tcount->>x)::int, 0) >= 2)
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(COALESCE(c->'weak', '[]'::jsonb)) x
        WHERE COALESCE((wcount->>x)::int, 0) >= 3)
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(COALESCE(c->'dweak', '[]'::jsonb)) x
        WHERE COALESCE((dcount->>x)::int, 0) >= 1)
    ORDER BY random()
    LIMIT 1;
    IF pick IS NULL THEN RETURN NULL; END IF;
    pts := (pick->>'points')::int;
    remaining := remaining - pts;
    IF COALESCE((pick->'entry'->>'isMega')::boolean, false) THEN mcount := mcount + 1; END IF;
    species := species || (pick->'entry'->>'speciesKey');
    FOR k IN SELECT jsonb_array_elements_text(COALESCE(pick->'types', '[]'::jsonb)) LOOP
      tcount := tcount || jsonb_build_object(k, COALESCE((tcount->>k)::int, 0) + 1);
    END LOOP;
    FOR k IN SELECT jsonb_array_elements_text(COALESCE(pick->'weak', '[]'::jsonb)) LOOP
      wcount := wcount || jsonb_build_object(k, COALESCE((wcount->>k)::int, 0) + 1);
    END LOOP;
    FOR k IN SELECT jsonb_array_elements_text(COALESCE(pick->'dweak', '[]'::jsonb)) LOOP
      dcount := dcount || jsonb_build_object(k, COALESCE((dcount->>k)::int, 0) + 1);
    END LOOP;
    -- Only the entry and points are stored on the dealt team.
    team := team || jsonb_build_array(jsonb_build_object('entry', pick->'entry', 'points', pick->'points'));
  END LOOP;
  IF remaining <> 0 OR mcount <> _megas THEN RETURN NULL; END IF;
  RETURN team;
END;
$$;
REVOKE ALL ON FUNCTION private.rb_try_team(jsonb, int, int, text[]) FROM PUBLIC, anon, authenticated;
