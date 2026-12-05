-- ============================================================
-- Leftover draft: fixed pick order
-- ============================================================
-- The leftover order used to be re-ranked every round (most money > fewest
-- mons > random), so it shuffled as mon counts changed and the random
-- tiebreak re-rolled. Now it's ranked once, when the leftover draft starts,
-- stored in auction.leftover_order, and every round repeats it — A -> B ->
-- A -> B... — skipping only players whose team is full.

-- One round of the leftover draft: the stored order, minus full teams. With
-- no stored order yet, ranks everyone with an open slot (used once, to set
-- the order at the start of the phase).
CREATE OR REPLACE FUNCTION private.auction_leftover_round(_code text, _a jsonb)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH r AS (SELECT picks, player_order FROM public.rooms WHERE code = _code),
  counts AS (
    SELECT x AS pid,
           (SELECT count(*) FROM r, jsonb_array_elements(r.picks) p WHERE p->>'playerId' = x) AS cnt
    FROM r, jsonb_array_elements_text(r.player_order) x
  )
  SELECT CASE
    WHEN jsonb_typeof(_a->'leftover_order') = 'array' AND jsonb_array_length(_a->'leftover_order') > 0 THEN
      (SELECT COALESCE(jsonb_agg(to_jsonb(o.pid) ORDER BY o.ord), '[]'::jsonb)
       FROM jsonb_array_elements_text(_a->'leftover_order') WITH ORDINALITY AS o(pid, ord)
       JOIN counts c ON c.pid = o.pid
       WHERE c.cnt < 6)
    ELSE
      (SELECT COALESCE(jsonb_agg(to_jsonb(c.pid) ORDER BY COALESCE((_a->'money'->>c.pid)::int, 0) DESC, c.cnt ASC, random()), '[]'::jsonb)
       FROM counts c
       WHERE c.cnt < 6)
  END;
$$;
REVOKE ALL ON FUNCTION private.auction_leftover_round(text, jsonb) FROM PUBLIC, anon, authenticated;

-- Same as before, except entering the leftover phase now fixes the order.
CREATE OR REPLACE FUNCTION private.auction_advance(_code text, _a jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r public.rooms%ROWTYPE;
  a jsonb := _a;
  q jsonb;
  slots int;
  buyers int;
  mode text;
  secs int;
  allow_od boolean;
BEGIN
  SELECT * INTO r FROM public.rooms WHERE code = _code;
  mode := COALESCE(r.config->>'draftMode', 'standard');
  allow_od := mode = 'auction' AND COALESCE((r.config->>'allowOverdraft')::boolean, false);

  a := a || jsonb_build_object(
    'current', NULL, 'bid', 0, 'bidder', NULL, 'folded', '[]'::jsonb,
    'submitted', '[]'::jsonb, 'round', 1, 'tied', NULL, 'sealed_min', 0, 'tie', NULL,
    'proxy_due', NULL
  );

  SELECT jsonb_array_length(r.player_order) * 6 - count(*) INTO slots
  FROM jsonb_array_elements(r.picks);
  IF slots <= 0 THEN
    UPDATE public.rooms SET status = 'finished', auction = a, auction_ends_at = NULL, updated_at = now()
    WHERE code = _code;
    RETURN;
  END IF;

  -- Anyone left who can actually buy (open slot, or overdraft on, and $1+)?
  -- If not, auctioning the rest is just dead clock: send it all to the pile.
  SELECT count(*) INTO buyers
  FROM jsonb_array_elements_text(r.player_order) x
  WHERE COALESCE((a->'money'->>x)::int, 0) >= 1
    AND (allow_od OR (SELECT count(*) FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = x) < 6);
  q := COALESCE(a->'queue', '[]'::jsonb);
  IF buyers = 0 AND jsonb_array_length(q) > 0 THEN
    a := a || jsonb_build_object('unsold', COALESCE(a->'unsold', '[]'::jsonb) || q, 'queue', '[]'::jsonb);
    q := '[]'::jsonb;
  END IF;

  IF jsonb_array_length(q) = 0 THEN
    IF jsonb_array_length(COALESCE(a->'unsold', '[]'::jsonb)) = 0 THEN
      UPDATE public.rooms SET status = 'finished', auction = a, auction_ends_at = NULL, updated_at = now()
      WHERE code = _code;
      RETURN;
    END IF;
    -- Rank once (no stored order yet), then the first round is that order.
    a := a || jsonb_build_object('phase', 'leftover', 'leftover_order', NULL);
    a := a || jsonb_build_object('leftover_order', private.auction_leftover_round(_code, a));
    a := a || jsonb_build_object('leftover_queue', a->'leftover_order');
    UPDATE public.rooms SET auction = a, auction_ends_at = NULL, updated_at = now() WHERE code = _code;
    RETURN;
  END IF;

  secs := CASE WHEN mode = 'sealed'
    THEN GREATEST(5, COALESCE((r.config->>'sealedTimerSeconds')::int, 15))
    ELSE 10 END;
  a := a || jsonb_build_object(
    'current', q->0,
    'queue', COALESCE((SELECT jsonb_agg(v ORDER BY ord) FROM jsonb_array_elements(q) WITH ORDINALITY AS x(v, ord) WHERE ord > 1), '[]'::jsonb)
  );
  UPDATE public.rooms SET auction = a, auction_ends_at = now() + secs * interval '1 second', updated_at = now()
  WHERE code = _code;
END;
$$;
REVOKE ALL ON FUNCTION private.auction_advance(text, jsonb) FROM PUBLIC, anon, authenticated;
