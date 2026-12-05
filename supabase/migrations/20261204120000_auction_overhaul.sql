-- ============================================================
-- Auction overhaul
-- ============================================================
--  * Instant skip: when every player who could still bid folds, the mon
--    resolves on the spot (no bids -> unsold), instead of burning its clock.
--  * Max bids (proxy bidding): a player can set a hidden maximum; the server
--    bids for them, $1 over the next-highest maximum, up to that cap.
--  * Leftover draft: an unbid mon is no longer randomly handed to someone. It
--    goes to an "unsold" pile; when the queue runs dry with slots still open,
--    a free pick phase runs, ordered by most money > fewest mons > random,
--    re-ordered each round.
--  * Sealed Bid mode (draftMode = 'sealed'): each mon gets one hidden bid per
--    player within a short window; highest bid wins and pays its own bid. A
--    tie opens a second round between only the tied players (minimum = the
--    tied amount); a second tie is settled by the wheel.
--
-- Hidden amounts (max bids, sealed bids) can't live in rooms.auction: every
-- client reads that row. They live in private.room_bids, which only these
-- SECURITY DEFINER functions can touch.

CREATE TABLE IF NOT EXISTS private.room_bids (
  room_code text NOT NULL,
  player_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('max', 'sealed')),
  -- Which mon (and which pass of it, via the auction seq) the bid is for, so
  -- a bid can never leak onto a later mon — including the same mon coming
  -- back around after an overdraft swap.
  entry_id text NOT NULL,
  seq int NOT NULL,
  round int NOT NULL DEFAULT 1,
  amount int NOT NULL,
  placed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (room_code, player_id, kind)
);
ALTER TABLE private.room_bids ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.room_bids FROM PUBLIC, anon, authenticated;

-- Pruning stale rooms now also clears their bids.
CREATE OR REPLACE FUNCTION private.prune_stale_rooms()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM public.rooms WHERE updated_at < now() - interval '24 hours';
  DELETE FROM private.room_bids b WHERE NOT EXISTS (SELECT 1 FROM public.rooms r WHERE r.code = b.room_code);
$$;

-- ------------------------------------------------------------
-- Helper: leftover-draft order for one round. Every player with an open
-- slot picks once per round: most money first, then fewest mons, then random.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.auction_leftover_round(_code text, _a jsonb)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT COALESCE(jsonb_agg(to_jsonb(s.pid) ORDER BY s.money DESC, s.cnt ASC, s.rnd), '[]'::jsonb)
  FROM (
    SELECT x AS pid,
           COALESCE((_a->'money'->>x)::int, 0) AS money,
           (SELECT count(*) FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = x) AS cnt,
           random() AS rnd
    FROM public.rooms r, jsonb_array_elements_text(r.player_order) x
    WHERE r.code = _code
  ) s
  WHERE s.cnt < 6;
$$;

-- ------------------------------------------------------------
-- Helper: after a mon resolves, move on. Finishes the draft when every team
-- is full, starts the leftover draft when the queue is empty (or nobody left
-- can buy anything), otherwise puts the next mon on the block.
-- _a is the auction state with the resolution already applied.
-- ------------------------------------------------------------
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
    'submitted', '[]'::jsonb, 'round', 1, 'tied', NULL, 'sealed_min', 0, 'tie', NULL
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
    a := a || jsonb_build_object('phase', 'leftover', 'leftover_queue', private.auction_leftover_round(_code, a));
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

-- ------------------------------------------------------------
-- Helper: fresh auction state for a new draft (begin / redraft).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.auction_start(_code text, _pool jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r public.rooms%ROWTYPE;
  a jsonb;
BEGIN
  SELECT * INTO r FROM public.rooms WHERE code = _code;
  DELETE FROM private.room_bids WHERE room_code = _code;
  a := jsonb_build_object(
    'queue', (SELECT COALESCE(jsonb_agg(e->'id'), '[]'::jsonb) FROM jsonb_array_elements(_pool) e),
    'money', (SELECT COALESCE(jsonb_object_agg(x, COALESCE((r.config->>'startingBudget')::int, 100)), '{}'::jsonb)
              FROM jsonb_array_elements_text(r.player_order) x),
    'pending_swap', NULL, 'pending_reveal', NULL, 'last', NULL, 'seq', 0,
    'unsold', '[]'::jsonb, 'phase', NULL, 'leftover_queue', '[]'::jsonb
  );
  PERFORM private.auction_advance(_code, a);
END;
$$;

-- ------------------------------------------------------------
-- Helper: settle proxy bidding for the mon on the block. Every live max bid
-- is a contender (a manual bid also records itself as its bidder's max, so
-- the standing bid is always among them). The best one holds the top bid at
-- $1 over the runner-up, capped at its own max; equal maxes go to whoever
-- committed to that amount first.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.auction_settle_proxy(_code text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r public.rooms%ROWTYPE;
  a jsonb;
  cur_entry text;
  cur_bid int;
  holder text;
  allow_od boolean;
  top_pid text;
  top_amt int;
  second_amt int;
  new_bid int;
  auction_secs int;
BEGIN
  SELECT * INTO r FROM public.rooms WHERE code = _code;
  a := r.auction;
  cur_entry := a->>'current';
  IF cur_entry IS NULL THEN RETURN; END IF;
  cur_bid := COALESCE((a->>'bid')::int, 0);
  holder := a->>'bidder';
  allow_od := COALESCE((r.config->>'allowOverdraft')::boolean, false);

  WITH c AS (
    SELECT b.player_id::text AS pid,
           LEAST(b.amount, COALESCE((a->'money'->>b.player_id::text)::int, 0)) AS amt,
           b.placed_at
    FROM private.room_bids b
    WHERE b.room_code = _code AND b.kind = 'max'
      AND b.entry_id = cur_entry AND b.seq = COALESCE((a->>'seq')::int, 0)
      AND NOT (COALESCE(a->'folded', '[]'::jsonb) @> to_jsonb(b.player_id::text))
      AND (allow_od OR (SELECT count(*) FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = b.player_id::text) < 6)
  ), ranked AS (
    SELECT pid, amt, row_number() OVER (ORDER BY amt DESC, placed_at ASC) AS rk FROM c WHERE amt > 0
  )
  SELECT (SELECT pid FROM ranked WHERE rk = 1),
         (SELECT amt FROM ranked WHERE rk = 1),
         (SELECT amt FROM ranked WHERE rk = 2)
  INTO top_pid, top_amt, second_amt;

  IF top_pid IS NULL THEN RETURN; END IF;

  IF top_pid IS NOT DISTINCT FROM holder THEN
    new_bid := LEAST(top_amt, GREATEST(cur_bid, COALESCE(second_amt + 1, 0)));
  ELSE
    new_bid := LEAST(top_amt, GREATEST(cur_bid + 1, COALESCE(second_amt + 1, 1)));
  END IF;

  IF new_bid = cur_bid AND top_pid IS NOT DISTINCT FROM holder THEN RETURN; END IF;

  a := a || jsonb_build_object('bid', new_bid, 'bidder', top_pid);
  auction_secs := GREATEST(5, COALESCE((r.config->>'auctionTimerSeconds')::int, 30));
  IF cur_bid = 0 THEN
    UPDATE public.rooms SET auction = a, auction_ends_at = now() + auction_secs * interval '1 second', updated_at = now() WHERE code = _code;
  ELSIF r.auction_ends_at - now() < interval '10 seconds' THEN
    UPDATE public.rooms SET auction = a, auction_ends_at = now() + interval '10 seconds', updated_at = now() WHERE code = _code;
  ELSE
    UPDATE public.rooms SET auction = a, updated_at = now() WHERE code = _code;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.auction_leftover_round(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.auction_advance(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.auction_start(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.auction_settle_proxy(text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- The room action dispatcher.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.apply_room_action(_code text, _player_id uuid, _action jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r public.rooms%ROWTYPE;
  t text;
  mode text;
  is_bid_mode boolean;
  is_host boolean;
  is_player boolean;
  picks_count int;
  active_idx int;
  active_player uuid;
  n int;
  round_idx int;
  pos int;
  secs int;
  a jsonb;
  amount int;
  my_money int;
  my_picks int;
  allow_overdraft boolean;
  auction_secs int;
  cur_entry text;
  cur_bid int;
  cur_bidder text;
  cur_seq int;
  q jsonb;
  slots_needed int;
  winner text;
  is_random boolean;
  swap_entry text;
  team_size constant int := 6;
  folded jsonb;
  active_bidders int;
  income int;
  pid_txt text;
  pcount int;
  rnd int;
  sealed_min int;
  tied jsonb;
  submitted jsonb;
  eligible int;
  bids_json jsonb;
  top_amt int;
  top_set jsonb;
  lq jsonb;
  picker text;
  my_max int;
  my_sealed int;
BEGIN
  t := _action->>'type';

  IF t = 'create' THEN
    INSERT INTO public.rooms (code, host_id, config, player_order)
    VALUES (_code, _player_id, COALESCE(_action->'config', '{}'::jsonb), jsonb_build_array(_player_id::text));
    INSERT INTO public.room_players (room_code, player_id, username)
    VALUES (_code, _player_id, COALESCE(_action->>'username', ''));
    RETURN jsonb_build_object('ok', true);
  END IF;

  SELECT * INTO r FROM public.rooms WHERE code = _code FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'room not found'; END IF;

  is_host := r.host_id = _player_id;
  SELECT EXISTS(SELECT 1 FROM public.room_players WHERE room_code = _code AND player_id = _player_id) INTO is_player;
  mode := COALESCE(r.config->>'draftMode', 'standard');
  is_bid_mode := mode IN ('auction', 'sealed');

  IF t = 'join' THEN
    INSERT INTO public.room_players (room_code, player_id, username)
    VALUES (_code, _player_id, COALESCE(_action->>'username', ''))
    ON CONFLICT (room_code, player_id) DO UPDATE SET username = EXCLUDED.username;
    IF NOT (r.player_order @> to_jsonb(_player_id::text)) THEN
      UPDATE public.rooms SET player_order = player_order || to_jsonb(_player_id::text), updated_at = now()
      WHERE code = _code;
    END IF;
    RETURN jsonb_build_object('ok', true);
  END IF;

  IF t = 'leave' THEN
    DELETE FROM public.room_players WHERE room_code = _code AND player_id = _player_id;
    UPDATE public.rooms SET
      player_order = COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements_text(player_order) x WHERE x <> _player_id::text), '[]'::jsonb),
      updated_at = now()
    WHERE code = _code;
    RETURN jsonb_build_object('ok', true);
  END IF;

  IF t IN ('update_config','set_order','kick','toggle_override','begin','undo','redraft','cancel','set_timer') THEN
    IF NOT is_host THEN RAISE EXCEPTION 'host only'; END IF;

    IF t = 'update_config' THEN
      UPDATE public.rooms SET config = _action->'config', updated_at = now() WHERE code = _code;
    ELSIF t = 'set_order' THEN
      UPDATE public.rooms SET player_order = _action->'order', updated_at = now() WHERE code = _code;
    ELSIF t = 'kick' THEN
      DELETE FROM public.room_players WHERE room_code = _code AND player_id = (_action->>'player_id')::uuid;
      UPDATE public.rooms SET
        player_order = COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements_text(player_order) x WHERE x <> _action->>'player_id'), '[]'::jsonb),
        updated_at = now()
      WHERE code = _code;
    ELSIF t = 'toggle_override' THEN
      UPDATE public.rooms SET host_override = COALESCE((_action->>'value')::boolean, NOT r.host_override), updated_at = now() WHERE code = _code;
    ELSIF t IN ('begin', 'redraft') THEN
      UPDATE public.rooms SET pool = _action->'pool', picks = '[]'::jsonb, status = 'drafting',
        auction = '{}'::jsonb, auction_ends_at = NULL,
        timer_ends_at = CASE WHEN t = 'redraft' THEN NULL ELSE timer_ends_at END,
        timer_duration_seconds = CASE WHEN t = 'redraft' THEN NULL ELSE timer_duration_seconds END,
        updated_at = now()
      WHERE code = _code;
      IF is_bid_mode THEN
        PERFORM private.auction_start(_code, _action->'pool');
      END IF;
    ELSIF t = 'undo' THEN
      IF is_bid_mode THEN RAISE EXCEPTION 'undo not supported in bidding modes'; END IF;
      UPDATE public.rooms SET picks = COALESCE((SELECT jsonb_agg(p ORDER BY ord) FROM (SELECT p, ord FROM jsonb_array_elements(picks) WITH ORDINALITY AS x(p, ord)) s WHERE ord < jsonb_array_length(picks)), '[]'::jsonb), status = 'drafting', updated_at = now() WHERE code = _code;
    ELSIF t = 'cancel' THEN
      DELETE FROM private.room_bids WHERE room_code = _code;
      UPDATE public.rooms SET status = 'lobby', pool = '[]'::jsonb, picks = '[]'::jsonb,
        auction = '{}'::jsonb, auction_ends_at = NULL,
        timer_ends_at = NULL, timer_duration_seconds = NULL, updated_at = now() WHERE code = _code;
    ELSIF t = 'set_timer' THEN
      secs := NULLIF(_action->>'seconds', '')::int;
      IF secs IS NULL OR secs <= 0 THEN
        UPDATE public.rooms SET timer_ends_at = NULL, timer_duration_seconds = NULL, updated_at = now() WHERE code = _code;
      ELSE
        UPDATE public.rooms SET timer_ends_at = now() + (secs || ' seconds')::interval,
          timer_duration_seconds = secs, updated_at = now() WHERE code = _code;
      END IF;
    END IF;
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- ---------------- Shared lookups for the bidding modes ----------------
  a := r.auction;
  cur_entry := a->>'current';
  cur_bid := COALESCE((a->>'bid')::int, 0);
  cur_seq := COALESCE((a->>'seq')::int, 0);
  allow_overdraft := mode = 'auction' AND COALESCE((r.config->>'allowOverdraft')::boolean, false);
  SELECT count(*) INTO my_picks FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = _player_id::text;
  my_money := COALESCE((a->'money'->>(_player_id::text))::int, 0);

  -- ---------------- Your own hidden bids for the mon on the block ----------------
  IF t = 'my_bids' THEN
    SELECT b.amount INTO my_max FROM private.room_bids b
      WHERE b.room_code = _code AND b.player_id = _player_id AND b.kind = 'max' AND b.entry_id = cur_entry AND b.seq = cur_seq;
    SELECT b.amount INTO my_sealed FROM private.room_bids b
      WHERE b.room_code = _code AND b.player_id = _player_id AND b.kind = 'sealed' AND b.entry_id = cur_entry AND b.seq = cur_seq
        AND b.round = COALESCE((a->>'round')::int, 1);
    RETURN jsonb_build_object('ok', true, 'max', my_max, 'sealed', my_sealed);
  END IF;

  -- ---------------- Open auction: bid / set_max / fold ----------------
  IF t IN ('bid', 'set_max', 'fold') THEN
    IF r.status <> 'drafting' OR mode <> 'auction' THEN RAISE EXCEPTION 'no auction running'; END IF;
    IF NOT is_player THEN RAISE EXCEPTION 'not in room'; END IF;
    IF a->'pending_swap' <> 'null'::jsonb AND a->'pending_swap' IS NOT NULL THEN RAISE EXCEPTION 'waiting for swap'; END IF;
    IF a->'pending_reveal' <> 'null'::jsonb AND a->'pending_reveal' IS NOT NULL THEN RAISE EXCEPTION 'waiting for reveal'; END IF;
    IF cur_entry IS NULL THEN RAISE EXCEPTION 'nothing on the block'; END IF;
    IF r.auction_ends_at IS NULL OR now() >= r.auction_ends_at THEN RAISE EXCEPTION 'auction over'; END IF;
  END IF;

  IF t = 'bid' THEN
    IF COALESCE(a->'folded', '[]'::jsonb) @> to_jsonb(_player_id::text) THEN RAISE EXCEPTION 'you folded on this one'; END IF;
    amount := NULLIF(_action->>'amount','')::int;
    IF amount IS NULL OR amount < 1 THEN RAISE EXCEPTION 'minimum bid is 1'; END IF;
    IF amount <= cur_bid THEN RAISE EXCEPTION 'bid must be higher than %', cur_bid; END IF;
    IF amount > my_money THEN RAISE EXCEPTION 'not enough money (you have %)', my_money; END IF;
    IF my_picks >= team_size AND NOT allow_overdraft THEN RAISE EXCEPTION 'team is full'; END IF;

    -- A manual bid doubles as a max bid at that amount (keeping a higher max
    -- this player already set on this mon), so ties between a manual bid and
    -- an earlier max resolve to whoever committed first.
    INSERT INTO private.room_bids (room_code, player_id, kind, entry_id, seq, round, amount, placed_at)
    VALUES (_code, _player_id, 'max', cur_entry, cur_seq, 1, amount, clock_timestamp())
    ON CONFLICT (room_code, player_id, kind) DO UPDATE SET
      amount = CASE WHEN room_bids.entry_id = EXCLUDED.entry_id AND room_bids.seq = EXCLUDED.seq
                     AND room_bids.amount >= EXCLUDED.amount THEN room_bids.amount ELSE EXCLUDED.amount END,
      placed_at = CASE WHEN room_bids.entry_id = EXCLUDED.entry_id AND room_bids.seq = EXCLUDED.seq
                     AND room_bids.amount >= EXCLUDED.amount THEN room_bids.placed_at ELSE EXCLUDED.placed_at END,
      entry_id = EXCLUDED.entry_id, seq = EXCLUDED.seq, round = EXCLUDED.round;

    a := a || jsonb_build_object('bid', amount, 'bidder', _player_id::text);
    auction_secs := GREATEST(5, COALESCE((r.config->>'auctionTimerSeconds')::int, 30));
    IF cur_bid = 0 THEN
      UPDATE public.rooms SET auction = a, auction_ends_at = now() + auction_secs * interval '1 second', updated_at = now() WHERE code = _code;
    ELSIF r.auction_ends_at - now() < interval '10 seconds' THEN
      UPDATE public.rooms SET auction = a, auction_ends_at = now() + interval '10 seconds', updated_at = now() WHERE code = _code;
    ELSE
      UPDATE public.rooms SET auction = a, updated_at = now() WHERE code = _code;
    END IF;
    -- Someone's max bid may already beat this.
    PERFORM private.auction_settle_proxy(_code);
    RETURN jsonb_build_object('ok', true, 'bid', amount);
  END IF;

  IF t = 'set_max' THEN
    IF COALESCE(a->'folded', '[]'::jsonb) @> to_jsonb(_player_id::text) THEN RAISE EXCEPTION 'you folded on this one'; END IF;
    IF my_picks >= team_size AND NOT allow_overdraft THEN RAISE EXCEPTION 'team is full'; END IF;
    amount := NULLIF(_action->>'amount','')::int;
    IF amount IS NULL OR amount < 0 THEN RAISE EXCEPTION 'invalid max bid'; END IF;
    -- 0 clears your max — except for the top bidder, whose max can only
    -- drop back to the bid they already hold.
    IF amount = 0 AND (a->>'bidder') IS DISTINCT FROM _player_id::text THEN
      DELETE FROM private.room_bids WHERE room_code = _code AND player_id = _player_id AND kind = 'max';
      RETURN jsonb_build_object('ok', true, 'max', NULL);
    END IF;
    IF amount = 0 THEN amount := cur_bid; END IF;
    IF amount > my_money THEN RAISE EXCEPTION 'not enough money (you have %)', my_money; END IF;
    IF amount <= cur_bid AND (a->>'bidder') IS DISTINCT FROM _player_id::text THEN
      RAISE EXCEPTION 'max bid must be higher than the current bid (%)', cur_bid;
    END IF;
    -- The holder can lower their max, but never under the bid they hold.
    IF amount < cur_bid THEN RAISE EXCEPTION 'max bid can''t be below your standing bid (%)', cur_bid; END IF;
    INSERT INTO private.room_bids (room_code, player_id, kind, entry_id, seq, round, amount, placed_at)
    VALUES (_code, _player_id, 'max', cur_entry, cur_seq, 1, amount, clock_timestamp())
    ON CONFLICT (room_code, player_id, kind) DO UPDATE
      SET entry_id = EXCLUDED.entry_id, seq = EXCLUDED.seq, round = EXCLUDED.round,
          amount = EXCLUDED.amount, placed_at = EXCLUDED.placed_at;
    PERFORM private.auction_settle_proxy(_code);
    RETURN jsonb_build_object('ok', true, 'max', amount);
  END IF;

  IF t = 'fold' THEN
    cur_bidder := a->>'bidder';
    IF cur_bidder = _player_id::text THEN RAISE EXCEPTION 'you hold the top bid'; END IF;
    folded := COALESCE(a->'folded', '[]'::jsonb);
    IF NOT (folded @> to_jsonb(_player_id::text)) THEN
      folded := folded || to_jsonb(_player_id::text);
      a := jsonb_set(a, '{folded}', folded);
    END IF;

    -- Who could still raise? Not the holder, not folders, not full teams
    -- (unless overdraft), not anyone who can't top the current bid.
    active_bidders := 0;
    FOR pid_txt IN SELECT x FROM jsonb_array_elements_text(r.player_order) x LOOP
      IF pid_txt = cur_bidder THEN CONTINUE; END IF;
      IF folded @> to_jsonb(pid_txt) THEN CONTINUE; END IF;
      IF COALESCE((a->'money'->>pid_txt)::int, 0) <= cur_bid THEN CONTINUE; END IF;
      SELECT count(*) INTO pcount FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = pid_txt;
      IF pcount >= team_size AND NOT allow_overdraft THEN CONTINUE; END IF;
      active_bidders := active_bidders + 1;
    END LOOP;

    -- Nobody left to act: end now. With a bid it sells; with none it goes
    -- unsold (the instant skip) — no waiting out the clock either way.
    IF active_bidders = 0 THEN
      UPDATE public.rooms SET auction = a, auction_ends_at = now(), updated_at = now() WHERE code = _code;
    ELSE
      UPDATE public.rooms SET auction = a, updated_at = now() WHERE code = _code;
    END IF;
    RETURN jsonb_build_object('ok', true, 'active_bidders', active_bidders);
  END IF;

  -- ---------------- Sealed bid ----------------
  IF t = 'sealed_bid' THEN
    IF r.status <> 'drafting' OR mode <> 'sealed' THEN RAISE EXCEPTION 'no sealed auction running'; END IF;
    IF NOT is_player THEN RAISE EXCEPTION 'not in room'; END IF;
    IF a->'pending_reveal' <> 'null'::jsonb AND a->'pending_reveal' IS NOT NULL THEN RAISE EXCEPTION 'waiting for reveal'; END IF;
    IF cur_entry IS NULL THEN RAISE EXCEPTION 'nothing on the block'; END IF;
    IF r.auction_ends_at IS NULL OR now() >= r.auction_ends_at THEN RAISE EXCEPTION 'bidding is closed'; END IF;

    rnd := COALESCE((a->>'round')::int, 1);
    sealed_min := COALESCE((a->>'sealed_min')::int, 0);
    tied := COALESCE(a->'tied', '[]'::jsonb);
    amount := NULLIF(_action->>'amount','')::int;
    IF amount IS NULL OR amount < 0 THEN RAISE EXCEPTION 'invalid bid'; END IF;

    IF rnd = 1 THEN
      IF my_picks >= team_size THEN RAISE EXCEPTION 'team is full'; END IF;
    ELSE
      IF NOT (tied @> to_jsonb(_player_id::text)) THEN RAISE EXCEPTION 'only the tied players bid in the tiebreak'; END IF;
      -- Passing in the tiebreak means standing on your tied bid.
      IF amount = 0 THEN amount := sealed_min; END IF;
      IF amount < sealed_min THEN RAISE EXCEPTION 'tiebreak bids start at %', sealed_min; END IF;
    END IF;
    IF amount > my_money THEN RAISE EXCEPTION 'not enough money (you have %)', my_money; END IF;

    INSERT INTO private.room_bids (room_code, player_id, kind, entry_id, seq, round, amount, placed_at)
    VALUES (_code, _player_id, 'sealed', cur_entry, cur_seq, rnd, amount, clock_timestamp())
    ON CONFLICT (room_code, player_id, kind) DO UPDATE
      SET entry_id = EXCLUDED.entry_id, seq = EXCLUDED.seq, round = EXCLUDED.round,
          amount = EXCLUDED.amount, placed_at = EXCLUDED.placed_at;

    submitted := COALESCE(a->'submitted', '[]'::jsonb);
    IF NOT (submitted @> to_jsonb(_player_id::text)) THEN
      submitted := submitted || to_jsonb(_player_id::text);
      a := jsonb_set(a, '{submitted}', submitted);
    END IF;

    -- Close early once everyone who can bid has.
    IF rnd = 1 THEN
      SELECT count(*) INTO eligible
      FROM jsonb_array_elements_text(r.player_order) x
      WHERE COALESCE((a->'money'->>x)::int, 0) >= 1
        AND (SELECT count(*) FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = x) < team_size
        AND NOT (submitted @> to_jsonb(x));
    ELSE
      SELECT count(*) INTO eligible
      FROM jsonb_array_elements_text(tied) x
      WHERE NOT (submitted @> to_jsonb(x));
    END IF;

    IF eligible = 0 THEN
      UPDATE public.rooms SET auction = a, auction_ends_at = now(), updated_at = now() WHERE code = _code;
    ELSE
      UPDATE public.rooms SET auction = a, updated_at = now() WHERE code = _code;
    END IF;
    RETURN jsonb_build_object('ok', true, 'sealed', amount);
  END IF;

  -- ---------------- Reveal ack (after a wheel spin) ----------------
  IF t = 'ack_reveal' THEN
    IF r.status <> 'drafting' OR NOT is_bid_mode THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;
    IF a->'pending_reveal' IS NULL OR a->'pending_reveal' = 'null'::jsonb THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;
    a := jsonb_set(a, '{pending_reveal}', 'null'::jsonb);
    PERFORM private.auction_advance(_code, a);
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- ---------------- Resolve the mon on the block ----------------
  IF t = 'resolve_auction' THEN
    IF r.status <> 'drafting' OR NOT is_bid_mode THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;
    IF NOT is_player THEN RAISE EXCEPTION 'not in room'; END IF;
    IF a->'pending_swap' <> 'null'::jsonb AND a->'pending_swap' IS NOT NULL THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;
    IF a->'pending_reveal' <> 'null'::jsonb AND a->'pending_reveal' IS NOT NULL THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;
    IF cur_entry IS NULL THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;
    IF r.auction_ends_at IS NULL OR now() < r.auction_ends_at THEN RETURN jsonb_build_object('ok', true, 'noop', true); END IF;

    winner := NULL;
    is_random := false;

    IF mode = 'sealed' THEN
      rnd := COALESCE((a->>'round')::int, 1);
      sealed_min := COALESCE((a->>'sealed_min')::int, 0);
      tied := COALESCE(a->'tied', '[]'::jsonb);

      IF rnd = 1 THEN
        SELECT COALESCE(jsonb_object_agg(b.player_id::text, b.amount), '{}'::jsonb) INTO bids_json
        FROM private.room_bids b
        WHERE b.room_code = _code AND b.kind = 'sealed' AND b.entry_id = cur_entry AND b.seq = cur_seq AND b.round = 1;
      ELSE
        -- Tied players who didn't re-bid stand on their tied amount.
        SELECT COALESCE(jsonb_object_agg(x, GREATEST(sealed_min, COALESCE(b.amount, 0))), '{}'::jsonb) INTO bids_json
        FROM jsonb_array_elements_text(tied) x
        LEFT JOIN private.room_bids b
          ON b.room_code = _code AND b.player_id::text = x AND b.kind = 'sealed'
         AND b.entry_id = cur_entry AND b.seq = cur_seq AND b.round = 2;
      END IF;

      SELECT max(value::int) INTO top_amt FROM jsonb_each_text(bids_json);
      IF top_amt IS NULL OR top_amt <= 0 THEN
        a := a || jsonb_build_object(
          'unsold', COALESCE(a->'unsold', '[]'::jsonb) || to_jsonb(cur_entry),
          'last', jsonb_build_object('entry', cur_entry, 'player', NULL, 'price', 0, 'random', false, 'skipped', true, 'bids', bids_json, 'round', rnd)
        );
      ELSE
        SELECT jsonb_agg(to_jsonb(key)) INTO top_set FROM jsonb_each_text(bids_json) WHERE value::int = top_amt;
        IF jsonb_array_length(top_set) > 1 AND rnd = 1 THEN
          -- Tie: open the tiebreak round for just the tied players.
          secs := GREATEST(5, COALESCE((r.config->>'sealedTimerSeconds')::int, 15));
          a := a || jsonb_build_object(
            'round', 2, 'tied', top_set, 'sealed_min', top_amt, 'submitted', '[]'::jsonb,
            'tie', jsonb_build_object('entry', cur_entry, 'amount', top_amt, 'players', top_set, 'bids', bids_json)
          );
          UPDATE public.rooms SET auction = a, auction_ends_at = now() + secs * interval '1 second', updated_at = now() WHERE code = _code;
          RETURN jsonb_build_object('ok', true, 'tie', true);
        END IF;
        IF jsonb_array_length(top_set) > 1 THEN
          -- Tied again: the wheel decides.
          SELECT v INTO winner FROM jsonb_array_elements_text(top_set) v ORDER BY random() LIMIT 1;
          is_random := true;
        ELSE
          winner := top_set->>0;
        END IF;
        a := jsonb_set(a, ARRAY['money', winner], to_jsonb(GREATEST(0, COALESCE((a->'money'->>winner)::int, 0) - top_amt)));
        UPDATE public.rooms SET picks = picks || jsonb_build_array(jsonb_build_object('entryId', cur_entry, 'playerId', winner)), updated_at = now() WHERE code = _code;
        a := a || jsonb_build_object('last', jsonb_build_object(
          'entry', cur_entry, 'player', winner, 'price', top_amt, 'random', is_random, 'skipped', false,
          'bids', bids_json, 'round', rnd, 'candidates', CASE WHEN is_random THEN top_set ELSE NULL END
        ));
      END IF;
    ELSE
      cur_bidder := a->>'bidder';
      IF cur_bidder IS NOT NULL AND cur_bid > 0 THEN
        winner := cur_bidder;
        a := jsonb_set(a, ARRAY['money', cur_bidder],
          to_jsonb(GREATEST(0, COALESCE((a->'money'->>cur_bidder)::int, 0) - cur_bid)));
        SELECT count(*) INTO pcount FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = cur_bidder;
        IF pcount >= team_size THEN
          a := a || jsonb_build_object(
            'pending_swap', jsonb_build_object('player', cur_bidder, 'won', cur_entry),
            'current', NULL, 'bid', 0, 'bidder', NULL,
            'last', jsonb_build_object('entry', cur_entry, 'player', cur_bidder, 'price', cur_bid, 'random', false, 'skipped', false),
            'seq', cur_seq + 1
          );
          UPDATE public.rooms SET auction = a, auction_ends_at = NULL, updated_at = now() WHERE code = _code;
          RETURN jsonb_build_object('ok', true, 'sold', true, 'overdraft', true);
        END IF;
        UPDATE public.rooms SET picks = picks || jsonb_build_array(jsonb_build_object('entryId', cur_entry, 'playerId', cur_bidder)), updated_at = now() WHERE code = _code;
        a := a || jsonb_build_object('last', jsonb_build_object('entry', cur_entry, 'player', cur_bidder, 'price', cur_bid, 'random', false, 'skipped', false));
      ELSE
        -- No bids: onto the pile for the leftover draft.
        a := a || jsonb_build_object(
          'unsold', COALESCE(a->'unsold', '[]'::jsonb) || to_jsonb(cur_entry),
          'last', jsonb_build_object('entry', cur_entry, 'player', NULL, 'price', 0, 'random', false, 'skipped', true)
        );
      END IF;
    END IF;

    a := jsonb_set(a, '{seq}', to_jsonb(cur_seq + 1));

    income := GREATEST(0, COALESCE((r.config->>'auctionIncome')::int, 0));
    IF income > 0 THEN
      FOR pid_txt IN SELECT x FROM jsonb_array_elements_text(r.player_order) x LOOP
        IF winner IS NOT NULL AND pid_txt = winner THEN CONTINUE; END IF;
        SELECT count(*) INTO pcount FROM public.rooms rr, jsonb_array_elements(rr.picks) p
          WHERE rr.code = _code AND p->>'playerId' = pid_txt;
        IF pcount >= team_size THEN CONTINUE; END IF;
        a := jsonb_set(a, ARRAY['money', pid_txt], to_jsonb(COALESCE((a->'money'->>pid_txt)::int, 0) + income));
      END LOOP;
    END IF;

    IF is_random THEN
      -- Park until a client finishes the wheel animation and acks.
      a := a || jsonb_build_object('current', NULL, 'bid', 0, 'bidder', NULL, 'pending_reveal', true);
      UPDATE public.rooms SET auction = a, auction_ends_at = NULL, updated_at = now() WHERE code = _code;
      RETURN jsonb_build_object('ok', true, 'random', true);
    END IF;

    PERFORM private.auction_advance(_code, a);
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- ---------------- Overdraft swap ----------------
  IF t = 'swap_out' THEN
    IF r.status <> 'drafting' OR mode <> 'auction' THEN RAISE EXCEPTION 'no auction running'; END IF;
    IF a->'pending_swap' IS NULL OR a->'pending_swap' = 'null'::jsonb THEN RAISE EXCEPTION 'no swap pending'; END IF;
    IF a->'pending_swap'->>'player' <> _player_id::text THEN RAISE EXCEPTION 'not your swap'; END IF;
    swap_entry := _action->>'entryId';
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r.picks) p WHERE p->>'playerId' = _player_id::text AND p->>'entryId' = swap_entry) THEN
      RAISE EXCEPTION 'that pokemon is not on your team';
    END IF;
    cur_entry := a->'pending_swap'->>'won';
    UPDATE public.rooms SET picks = (
      SELECT COALESCE(jsonb_agg(p ORDER BY ord), '[]'::jsonb)
      FROM (SELECT p, ord FROM jsonb_array_elements(picks) WITH ORDINALITY AS x(p, ord)) s
      WHERE NOT (p->>'playerId' = _player_id::text AND p->>'entryId' = swap_entry)
    ) || jsonb_build_array(jsonb_build_object('entryId', cur_entry, 'playerId', _player_id::text)),
    updated_at = now() WHERE code = _code;

    a := a || jsonb_build_object(
      'queue', COALESCE(a->'queue', '[]'::jsonb) || to_jsonb(swap_entry),
      'pending_swap', NULL,
      'seq', cur_seq + 1
    );
    PERFORM private.auction_advance(_code, a);
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- ---------------- Leftover draft pick ----------------
  IF t = 'leftover_pick' THEN
    IF r.status <> 'drafting' OR NOT is_bid_mode THEN RAISE EXCEPTION 'no draft running'; END IF;
    IF (a->>'phase') IS DISTINCT FROM 'leftover' THEN RAISE EXCEPTION 'not in the leftover draft'; END IF;
    lq := COALESCE(a->'leftover_queue', '[]'::jsonb);
    picker := lq->>0;
    IF picker IS NULL THEN RAISE EXCEPTION 'nobody is up'; END IF;
    IF _player_id::text <> picker AND NOT is_host THEN RAISE EXCEPTION 'not your turn'; END IF;
    swap_entry := _action->>'entryId';
    IF NOT (COALESCE(a->'unsold', '[]'::jsonb) @> to_jsonb(swap_entry)) THEN RAISE EXCEPTION 'that pokemon is not available'; END IF;

    UPDATE public.rooms SET picks = picks || jsonb_build_array(jsonb_build_object('entryId', swap_entry, 'playerId', picker)), updated_at = now()
    WHERE code = _code;

    lq := COALESCE((SELECT jsonb_agg(v ORDER BY ord) FROM jsonb_array_elements(lq) WITH ORDINALITY AS x(v, ord) WHERE ord > 1), '[]'::jsonb);
    a := a || jsonb_build_object(
      'unsold', COALESCE((SELECT jsonb_agg(v ORDER BY ord) FROM jsonb_array_elements(a->'unsold') WITH ORDINALITY AS x(v, ord) WHERE v <> to_jsonb(swap_entry)), '[]'::jsonb),
      'last', jsonb_build_object('entry', swap_entry, 'player', picker, 'price', 0, 'random', false, 'skipped', false, 'leftover', true),
      'seq', cur_seq + 1
    );

    SELECT jsonb_array_length(r.player_order) * team_size - count(*) INTO slots_needed
    FROM public.rooms rr, jsonb_array_elements(rr.picks) p WHERE rr.code = _code;
    IF slots_needed <= 0 OR jsonb_array_length(a->'unsold') = 0 THEN
      UPDATE public.rooms SET status = 'finished', auction = a, auction_ends_at = NULL, updated_at = now() WHERE code = _code;
      RETURN jsonb_build_object('ok', true, 'finished', true);
    END IF;
    IF jsonb_array_length(lq) = 0 THEN
      lq := private.auction_leftover_round(_code, a);
    END IF;
    a := jsonb_set(a, '{leftover_queue}', lq);
    UPDATE public.rooms SET auction = a, updated_at = now() WHERE code = _code;
    RETURN jsonb_build_object('ok', true);
  END IF;

  -- ---------------- Standard turn-based pick ----------------
  IF t = 'pick' THEN
    IF r.status <> 'drafting' THEN RAISE EXCEPTION 'not drafting'; END IF;
    IF is_bid_mode THEN RAISE EXCEPTION 'use bids in this mode'; END IF;
    picks_count := jsonb_array_length(r.picks);
    n := jsonb_array_length(r.player_order);
    IF n = 0 THEN RAISE EXCEPTION 'no players'; END IF;
    IF (r.config->>'pickOrder') = 'snake' THEN
      round_idx := picks_count / n;
      pos := picks_count % n;
      active_idx := CASE WHEN round_idx % 2 = 0 THEN pos ELSE n - 1 - pos END;
    ELSE
      active_idx := picks_count % n;
    END IF;
    active_player := (r.player_order->>active_idx)::uuid;
    IF _player_id <> active_player AND NOT (is_host AND r.host_override) THEN
      RAISE EXCEPTION 'not your turn';
    END IF;
    UPDATE public.rooms SET picks = picks || jsonb_build_array(jsonb_build_object(
      'entryId', _action->>'entryId',
      'playerId', COALESCE(_action->>'forPlayer', active_player::text)
    )), updated_at = now() WHERE code = _code;
    SELECT * INTO r FROM public.rooms WHERE code = _code;
    IF jsonb_array_length(r.picks) >= n * 6 THEN
      UPDATE public.rooms SET status = 'finished', updated_at = now() WHERE code = _code;
    END IF;
    RETURN jsonb_build_object('ok', true);
  END IF;

  RAISE EXCEPTION 'unknown action %', t;
END;
$function$;
