import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DraftEntry } from "@/lib/draft-engine";
import { getFormOptions } from "@/lib/draft-engine";
import { applyRoomAction, type RoomPlayerRow, type RoomRow } from "@/lib/room-client";
import { fetchPokemon, type PokemonData } from "@/lib/pokeapi";
import { slugToMoveName } from "@/lib/calc-adapter";
import { TypeBadge } from "./PoolCard";
import { HoverSprite } from "./HoverSprite";
import { BattleDataModal } from "@/components/battle-data/BattleDataModal";
import {
  playBidBlip,
  playCountdownTick,
  playReveal,
  playRouletteTick,
  playRouletteWin,
  playSkip,
  playSold,
  startAuctionMusic,
  stopAuctionMusic,
} from "@/lib/auction-sounds";

// ---------------------------------------------------------------------------
// Resolve scheduling: every client schedules a resolve_auction call at the
// deadline (host slightly early at +150ms, others staggered later as backup
// so the flow survives a host disconnect). The server call is idempotent —
// SELECT ... FOR UPDATE serializes concurrent resolvers and everyone after
// the first no-ops — so duplicate calls are harmless by design.
// ---------------------------------------------------------------------------

// Up to 8 distinct player colors, all pulled from existing design tokens
// (no new colors introduced). Keyed by seat index in player_order so each
// player keeps a stable identity color across the whole auction UI.
const PLAYER_COLORS = [
  "var(--primary)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--accent)",
  "var(--chart-1)",
  "var(--ring)",
];

function usePokemonData(slug: string | undefined): PokemonData | null {
  const [data, setData] = useState<PokemonData | null>(null);
  useEffect(() => {
    if (!slug) {
      setData(null);
      return;
    }
    let alive = true;
    void fetchPokemon(slug).then((d) => {
      if (alive) setData(d);
    });
    return () => {
      alive = false;
    };
  }, [slug]);
  return data;
}

function useCountdown(endsAt: string | null): number {
  const endsMs = endsAt ? new Date(endsAt).getTime() : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (endsMs === null) return;
    const id = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(id);
  }, [endsMs]);
  if (endsMs === null) return 0;
  return Math.max(0, (endsMs - now) / 1000);
}

export function AuctionDraft({
  room,
  players,
  selfId,
}: {
  room: RoomRow;
  players: RoomPlayerRow[];
  selfId: string;
}) {
  const isHost = room.host_id === selfId;
  const auction = room.auction ?? {};
  const money = auction.money ?? {};
  const queue = auction.queue ?? [];
  const currentId = auction.current ?? null;
  const bid = auction.bid ?? 0;
  const bidder = auction.bidder ?? null;
  const pendingSwap = auction.pending_swap ?? null;
  const last = auction.last ?? null;
  const seq = auction.seq ?? 0;

  const byEntryId = useMemo(() => new Map((room.pool ?? []).map((e) => [e.id, e])), [room.pool]);
  const nameOf = (pid: string | null | undefined) =>
    players.find((p) => p.player_id === pid)?.username?.trim() || "Player";
  const orderedIds = useMemo(() => (room.player_order ?? []).filter(Boolean), [room.player_order]);
  const colorOf = (pid: string | null | undefined) => {
    const idx = pid ? orderedIds.indexOf(pid) : -1;
    return idx >= 0 ? PLAYER_COLORS[idx % PLAYER_COLORS.length] : "var(--muted-foreground)";
  };

  const current = currentId ? (byEntryId.get(currentId) ?? null) : null;
  const secondsLeft = useCountdown(room.auction_ends_at);
  const noBidsYet = bid === 0;
  const revealAll = (room.config.revealMode ?? "auction") === "roll";

  // Mode + phase. Sealed mode shares this whole screen (players, queue,
  // teams, leftover draft) and only swaps out the bidding controls.
  const sealed = room.config.draftMode === "sealed";
  const inLeftover = auction.phase === "leftover";
  const unsold = auction.unsold ?? [];
  const leftoverQueue = auction.leftover_queue ?? [];
  const submitted = auction.submitted ?? [];
  const sealedRound = auction.round ?? 1;
  const tied = auction.tied ?? null;
  const sealedMin = auction.sealed_min ?? 0;

  // Roulette overlay for random assignments. Declared up here (not with the
  // rest of the animation logic below) because the just-assigned pick must
  // be hidden from the team displays WHILE the wheel spins — otherwise the
  // winner's team visibly gains the mon before the animation lands, spoiling
  // it. The server adds the pick immediately (it has to, to stay
  // authoritative), so the client hides that specific pick locally until the
  // reveal is acked.
  const [roulette, setRoulette] = useState<{
    entry: DraftEntry;
    winner: string;
    display: string;
  } | null>(null);

  // Picks with the actively-revealing random assignment filtered out, so
  // "Teams so far" and the per-player counts don't spoil the roulette.
  // Uses the authoritative server flag (auction.pending_reveal) rather than
  // the client `roulette` state, so the pick is hidden from the very first
  // render after it lands — the client effect that starts the wheel runs
  // after paint, so keying off `roulette` alone could flash one spoiled
  // frame. pending_reveal is true for exactly the window between the random
  // assignment and the ack_reveal that ends the animation.
  const pendingReveal = !!auction.pending_reveal;
  const hideEntry = pendingReveal && last?.random && last.player ? last.entry : null;
  const hidePlayer = pendingReveal && last?.random && last.player ? last.player : null;
  const visiblePicks = useMemo(() => {
    const all = room.picks ?? [];
    if (!hideEntry || !hidePlayer) return all;
    let removed = false;
    return all.filter((pk) => {
      if (!removed && pk.entryId === hideEntry && pk.playerId === hidePlayer) {
        removed = true;
        return false;
      }
      return true;
    });
  }, [room.picks, hideEntry, hidePlayer]);

  const teamCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const pk of visiblePicks) {
      counts.set(pk.playerId, (counts.get(pk.playerId) ?? 0) + 1);
    }
    return counts;
  }, [visiblePicks]);

  const myCount = teamCounts.get(selfId) ?? 0;
  const myMoney = money[selfId] ?? 0;
  const allowOverdraft = !!room.config.allowOverdraft;
  const folded = auction.folded ?? [];
  const iHaveFolded = folded.includes(selfId);
  const amTopBidder = bidder === selfId && bid > 0;
  const pendingSwapOpen = !!pendingSwap;

  // How many players could still raise this bid — folded, broke and
  // full-team seats don't count. Without it you can't tell a one-horse race
  // from a room that's about to jump on you at 0:02.
  // (Plain filter over at most 8 seats — memoizing it would cost more than
  // it saves, and `money`/`folded` are fresh objects on every render.)
  const contenders = orderedIds.filter((pid) => {
    if (bid > 0 && pid === bidder) return false;
    if (folded.includes(pid)) return false;
    if ((teamCounts.get(pid) ?? 0) >= 6 && !allowOverdraft) return false;
    return (money[pid] ?? 0) > bid;
  }).length;

  const [err, setErr] = useState<string | null>(null);
  const [customBid, setCustomBid] = useState("");
  const [maxInput, setMaxInput] = useState("");
  const [sealedInput, setSealedInput] = useState("");

  // ---- Your own hidden bids ----
  // Max bids and sealed bids are stored server-side where no client can read
  // them (the room row is visible to everyone), so each player asks for just
  // their own whenever the mon, round or resolution changes.
  const [myHidden, setMyHidden] = useState<{ max: number | null; sealed: number | null }>({
    max: null,
    sealed: null,
  });
  const refreshMyBids = useCallback(async () => {
    try {
      const d = (await applyRoomAction(room.code, selfId, { type: "my_bids" })) as {
        max?: number | null;
        sealed?: number | null;
      } | null;
      setMyHidden({ max: d?.max ?? null, sealed: d?.sealed ?? null });
    } catch {
      // Display-only; the next state change retries.
    }
  }, [room.code, selfId]);
  useEffect(() => {
    setMyHidden({ max: null, sealed: null });
    setMaxInput("");
    setSealedInput("");
    if (currentId) void refreshMyBids();
  }, [currentId, seq, sealedRound, refreshMyBids]);
  // A rival's max can move the top bid without your max changing, but a
  // manual bid of yours can raise it — refetch when the bid moves.
  useEffect(() => {
    if (currentId && !sealed) void refreshMyBids();
  }, [bid, currentId, sealed, refreshMyBids]);

  // ---- Music lifecycle ----
  useEffect(() => {
    startAuctionMusic();
    return () => stopAuctionMusic();
  }, []);

  // ---- Bid history (reconstructed client-side) ----
  // The server only stores the *current* top bid, not the sequence — so
  // each client accumulates its own history by watching bid/bidder change
  // via realtime, and wipes it whenever a new mon hits the block. (A burst
  // of near-simultaneous bids could occasionally coalesce into one realtime
  // reload and skip an intermediate entry locally; harmless for a display.)
  const [history, setHistory] = useState<{ pid: string; amount: number; key: number }[]>([]);
  const histKeyRef = useRef(0);
  const prevBidForHist = useRef(0);
  useEffect(() => {
    // Wipe when the mon changes.
    setHistory([]);
    prevBidForHist.current = 0;
  }, [currentId]);
  useEffect(() => {
    if (bid > 0 && bidder && bid !== prevBidForHist.current) {
      histKeyRef.current += 1;
      const key = histKeyRef.current;
      setHistory((h) => [{ pid: bidder, amount: bid, key }, ...h].slice(0, 30));
    }
    prevBidForHist.current = bid;
  }, [bid, bidder]);

  // ---- Sounds & animations driven by state transitions ----
  const prevBid = useRef(bid);
  useEffect(() => {
    if (bid > 0 && bid !== prevBid.current) playBidBlip(bid);
    prevBid.current = bid;
  }, [bid]);

  const prevCurrent = useRef<string | null>(currentId);
  const [revealKey, setRevealKey] = useState(0);
  useEffect(() => {
    if (currentId && currentId !== prevCurrent.current) {
      setRevealKey((k) => k + 1);
      playReveal();
    }
    prevCurrent.current = currentId;
  }, [currentId]);

  // Countdown ticks for the last 5 seconds.
  const lastTickRef = useRef(-1);
  useEffect(() => {
    const whole = Math.ceil(secondsLeft);
    if (secondsLeft > 0 && whole <= 5 && whole !== lastTickRef.current) {
      lastTickRef.current = whole;
      playCountdownTick();
    }
    if (secondsLeft <= 0) lastTickRef.current = -1;
  }, [secondsLeft]);

  // ---- Roulette overlay for random assignments ----
  const canBid =
    !!current &&
    !pendingSwap &&
    !roulette &&
    !iHaveFolded &&
    secondsLeft > 0 &&
    (myCount < 6 || allowOverdraft) &&
    myMoney > bid;
  // Fold is available to anyone who could otherwise act but isn't the one
  // currently holding the top bid.
  const canFold =
    !!current && !pendingSwap && !roulette && !iHaveFolded && !amTopBidder && secondsLeft > 0;
  const rouletteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevSeq = useRef(seq);
  useEffect(() => {
    if (seq === prevSeq.current) return;
    prevSeq.current = seq;
    if (!last) return;
    if (last.random && last.player) {
      // Client-side roulette animation toward the server-decided winner.
      // Only players with an unfilled team could have received it, so the
      // cycling names are drawn from exactly that set (computed from the
      // picks snapshot BEFORE this assignment — the winner's slot count at
      // decision time was < 6). The server has parked in pending_reveal and
      // will not open the next mon until we ack_reveal below.
      const entry = byEntryId.get(last.entry);
      if (!entry) {
        void applyRoomAction(room.code, selfId, { type: "ack_reveal" }).catch(() => {});
        return;
      }
      // Sealed double ties name exactly who the wheel chose between. (The
      // open-slot fallback covers any older state without that list.)
      let candidates: string[];
      if (last.candidates && last.candidates.length > 0) {
        candidates = last.candidates;
      } else {
        const counts = new Map<string, number>();
        for (const pk of room.picks ?? []) {
          // Exclude the just-assigned mon so the winner's pre-assignment count is used.
          if (pk.entryId === last.entry && pk.playerId === last.player) continue;
          counts.set(pk.playerId, (counts.get(pk.playerId) ?? 0) + 1);
        }
        candidates = (room.player_order ?? [])
          .filter(Boolean)
          .filter((pid) => (counts.get(pid) ?? 0) < 6);
      }
      // Acking opens the next mon *and* starts its 10s window for the whole
      // room, so whoever acks first decides when everyone else's clock
      // starts. Let the host's wheel drive that — other clients ack only as
      // a fallback a beat later, in case the host dropped mid-reveal — and
      // pair it with the overlay teardown below so no one is ever still
      // watching the wheel while a live auction burns down.
      const ackReveal = () => {
        const wait = isHost ? 0 : 1500 + Math.random() * 700;
        ackTimerRef.current = setTimeout(() => {
          void applyRoomAction(room.code, selfId, { type: "ack_reveal" }).catch(() => {});
        }, wait);
      };

      // Only one possible recipient → no suspense to build, skip the spin.
      if (candidates.length <= 1) {
        setRoulette({ entry, winner: last.player, display: nameOf(last.player) });
        playRouletteWin();
        rouletteTimerRef.current = setTimeout(() => {
          setRoulette(null);
          ackReveal();
        }, 1200);
        return;
      }

      let hop = 0;
      const totalHops = 14 + Math.floor(Math.random() * 4);
      const step = () => {
        hop += 1;
        const pid = hop >= totalHops ? last.player! : candidates[hop % candidates.length];
        setRoulette({ entry, winner: last.player!, display: nameOf(pid) });
        playRouletteTick();
        if (hop < totalHops) {
          rouletteTimerRef.current = setTimeout(step, 60 + hop * 22);
        } else {
          playRouletteWin();
          rouletteTimerRef.current = setTimeout(() => {
            setRoulette(null);
            ackReveal();
          }, 2200);
        }
      };
      step();
    } else if (last.skipped) {
      playSkip();
    } else if (last.player) {
      playSold();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seq]);
  useEffect(
    () => () => {
      if (rouletteTimerRef.current) clearTimeout(rouletteTimerRef.current);
      if (ackTimerRef.current) clearTimeout(ackTimerRef.current);
    },
    [],
  );

  // The server opens the next mon the instant the reveal is acked, so the
  // moment pending_reveal clears the wheel has to go — a leftover overlay
  // blocks bidding (canBid checks `roulette`) and would quietly eat the new
  // mon's clock on any client whose animation ran a little behind.
  useEffect(() => {
    if (pendingReveal) return;
    if (rouletteTimerRef.current) {
      clearTimeout(rouletteTimerRef.current);
      rouletteTimerRef.current = null;
    }
    if (ackTimerRef.current) {
      clearTimeout(ackTimerRef.current);
      ackTimerRef.current = null;
    }
    setRoulette((r) => (r ? null : r));
  }, [pendingReveal]);

  // Safety net: the auction parks in pending_reveal until someone acks, so
  // if every client that saw the wheel closed its tab (or had its timers
  // throttled into oblivion) the draft would sit there forever.
  useEffect(() => {
    if (!pendingReveal) return;
    const id = setTimeout(() => {
      void applyRoomAction(room.code, selfId, { type: "ack_reveal" }).catch(() => {});
    }, 12000);
    return () => clearTimeout(id);
  }, [pendingReveal, room.code, selfId]);

  // ---- Auto-fold when you can't afford to stay in ----
  // A player who can't reach bid + 1 has no move left, but the server still
  // counts them as live, so a dead auction burns its whole clock waiting on
  // someone who can't act. Each client folds *itself* (the same action the
  // Fold button sends), so once the last player with money bows out the
  // server sees active_bidders = 0 and ends the auction on the spot.
  const cantAfford = !sealed && !!current && !iHaveFolded && !amTopBidder && myMoney <= bid;
  const autoFoldRef = useRef<string | null>(null);
  useEffect(() => {
    if (!cantAfford || !currentId || pendingSwapOpen || pendingReveal) return;
    if (autoFoldRef.current === currentId) return;
    // Small delay so we act on a settled state — a new mon's money and bid
    // reset can arrive in separate realtime updates, and folding off the
    // in-between frame would drop someone who can still afford to play.
    const id = setTimeout(() => {
      autoFoldRef.current = currentId;
      void applyRoomAction(room.code, selfId, { type: "fold" }).catch(() => {
        // Let a later render retry (e.g. we briefly held the top bid).
        autoFoldRef.current = null;
      });
    }, 600);
    return () => clearTimeout(id);
  }, [cantAfford, currentId, pendingSwapOpen, pendingReveal, room.code, selfId]);

  // ---- Delayed max-bid answers (idempotent server-side) ----
  // A rival's max bid answers a beat after the bid it beats, so that bid is
  // actually seen. The server only records when the answer is due; like
  // resolves, the host applies it on time and everyone else is a backup.
  const proxyDue = auction.proxy_due ?? null;
  useEffect(() => {
    if (!proxyDue) return;
    const due = new Date(proxyDue).getTime();
    const delay = isHost ? 30 : 500 + Math.random() * 400;
    const id = setTimeout(
      () => {
        void applyRoomAction(room.code, selfId, { type: "settle_proxy" }).catch(() => {});
      },
      Math.max(0, due - Date.now()) + delay,
    );
    return () => clearTimeout(id);
  }, [proxyDue, isHost, room.code, selfId]);

  // ---- Resolve scheduling (idempotent server-side) ----
  useEffect(() => {
    if (!room.auction_ends_at || !currentId) return;
    const deadline = new Date(room.auction_ends_at).getTime();
    const delay = isHost ? 150 : 1200 + Math.random() * 800;
    const wait = Math.max(0, deadline - Date.now()) + delay;
    const id = setTimeout(() => {
      void applyRoomAction(room.code, selfId, { type: "resolve_auction" }).catch(() => {});
    }, wait);
    return () => clearTimeout(id);
  }, [room.auction_ends_at, currentId, isHost, room.code, selfId]);

  // A sealed tie reopens the same mon for a tiebreak — no seq bump, so give
  // it its own cue.
  const prevRound = useRef(sealedRound);
  useEffect(() => {
    if (sealedRound === 2 && prevRound.current !== 2) playReveal();
    prevRound.current = sealedRound;
  }, [sealedRound]);

  async function placeBid(amount: number) {
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "bid", amount });
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
  }

  async function setMax(amount: number) {
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "set_max", amount });
      setMaxInput("");
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
    void refreshMyBids();
  }

  async function submitSealed(amount: number) {
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "sealed_bid", amount });
      setSealedInput("");
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
    void refreshMyBids();
  }

  async function leftoverPick(entryId: string) {
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "leftover_pick", entryId });
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
  }

  async function fold() {
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "fold" });
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
  }

  async function swapOut(entryId: string) {
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "swap_out", entryId });
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
  }

  // Host escape hatch: abandon the auction mid-way and return everyone to
  // the lobby's config screen. Players, order and config are kept; pool,
  // picks, money and timers are cleared server-side by "cancel".
  async function hostBackToConfig() {
    if (!isHost) return;
    if (
      !confirm("Take everyone back to draft setup? This clears the current pool, picks and money.")
    ) {
      return;
    }
    setErr(null);
    try {
      await applyRoomAction(room.code, selfId, { type: "cancel" });
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
  }

  const clockLength = sealed
    ? (room.config.sealedTimerSeconds ?? 15)
    : noBidsYet
      ? 10
      : (room.config.auctionTimerSeconds ?? 30);
  const timerPct =
    secondsLeft > 0 && room.auction_ends_at ? Math.min(100, (secondsLeft / clockLength) * 100) : 0;
  const urgent = secondsLeft > 0 && secondsLeft <= 5;

  // ---- Max bid (open auction) ----
  const maxAmt = Number(maxInput);
  const canSetMax =
    !sealed &&
    !!current &&
    !pendingSwap &&
    !roulette &&
    !iHaveFolded &&
    secondsLeft > 0 &&
    (myCount < 6 || allowOverdraft);
  const validMax =
    maxInput !== "" &&
    Number.isInteger(maxAmt) &&
    maxAmt <= myMoney &&
    (amTopBidder ? maxAmt >= bid : maxAmt > bid);

  // ---- Sealed bid ----
  const iAmTied = !!tied?.includes(selfId);
  const sealedEligible =
    sealedRound === 2 && tied
      ? tied
      : orderedIds.filter((pid) => (teamCounts.get(pid) ?? 0) < 6 && (money[pid] ?? 0) >= 1);
  const canSealed =
    sealed &&
    !!current &&
    !pendingReveal &&
    !roulette &&
    secondsLeft > 0 &&
    (sealedRound === 2 ? iAmTied : myCount < 6);
  const sealedAmt = Number(sealedInput);
  const validSealed =
    sealedInput !== "" &&
    Number.isInteger(sealedAmt) &&
    sealedAmt >= (sealedRound === 2 ? sealedMin : 1) &&
    sealedAmt <= myMoney;
  const sealedStatus =
    sealedRound === 2 && !iAmTied
      ? "You're not in this tiebreak."
      : myCount >= 6
        ? "Your team is full."
        : myHidden.sealed === null
          ? "Hidden from everyone until the window closes."
          : "Locked in. You can change it until time's up.";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-bold">{sealed ? "Sealed Bid Draft" : "💰 Auction Draft"}</h2>
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">
            {inLeftover
              ? `Leftover draft · ${unsold.length} in the pile`
              : `${queue.length} left in queue · ${unsold.length} unsold · ${
                  revealAll ? "pool revealed" : "revealed as auctioned"
                }`}
          </span>
          {isHost && (
            <button
              onClick={hostBackToConfig}
              className="rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-xs text-primary hover:bg-primary/20"
            >
              Back to setup
            </button>
          )}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        {/* ---------------- Spotlight ---------------- */}
        <section
          className={`relative overflow-hidden rounded-2xl border-2 border-accent/50 bg-card p-5 ${
            // While the wheel spins nothing is on the block, so the panel
            // would shrink to its "waiting" height and clip the overlay.
            roulette ? "min-h-[28rem]" : ""
          }`}
        >
          {inLeftover ? (
            <LeftoverPanel
              unsold={unsold.map((id) => byEntryId.get(id)).filter(Boolean) as DraftEntry[]}
              leftoverQueue={leftoverQueue}
              selfId={selfId}
              isHost={isHost}
              nameOf={nameOf}
              colorOf={colorOf}
              onPick={(id) => void leftoverPick(id)}
            />
          ) : pendingSwap ? (
            <SwapPanel
              pendingSwap={pendingSwap}
              selfId={selfId}
              byEntryId={byEntryId}
              picks={room.picks ?? []}
              nameOf={nameOf}
              onSwap={swapOut}
            />
          ) : current ? (
            <div key={revealKey} className="auction-reveal">
              <SpotlightMon entry={current} />
              {sealed ? (
                <div className="mt-4 space-y-3">
                  {sealedRound === 2 && tied && (
                    <div className="rounded-xl border-2 border-accent bg-accent/10 p-3">
                      <div className="text-sm font-black text-accent">Tie at ${sealedMin}!</div>
                      <div className="text-[12px] text-muted-foreground">
                        {tied.map((pid) => nameOf(pid)).join(" vs ")} —{" "}
                        {iAmTied
                          ? `bid $${sealedMin} or more. Standing keeps your $${sealedMin}; tie again and the wheel decides.`
                          : "tiebreak round, only they can bid."}
                      </div>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background/50 p-3">
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                        Your sealed bid
                      </div>
                      <div className="text-2xl font-black tabular-nums text-accent">
                        {myHidden.sealed === null
                          ? "—"
                          : myHidden.sealed === 0
                            ? "Pass"
                            : `$${myHidden.sealed}`}
                      </div>
                      <div className="text-[11px] text-muted-foreground">{sealedStatus}</div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={sealedRound === 2 ? sealedMin : 1}
                        max={myMoney}
                        value={sealedInput}
                        onChange={(e) => setSealedInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && canSealed && validSealed) {
                            void submitSealed(sealedAmt);
                          }
                        }}
                        placeholder="$"
                        className="w-20 rounded-lg border border-border bg-input px-2 py-2 text-center text-sm tabular-nums"
                      />
                      <button
                        type="button"
                        disabled={!canSealed || !validSealed}
                        onClick={() => void submitSealed(sealedAmt)}
                        className="rounded-lg bg-accent px-3 py-2 text-sm font-bold text-accent-foreground transition hover:brightness-110 active:scale-95 disabled:opacity-35"
                      >
                        {myHidden.sealed === null ? "Submit" : "Change"}
                      </button>
                      <button
                        type="button"
                        disabled={!canSealed}
                        onClick={() => void submitSealed(0)}
                        className="rounded-lg border border-primary/50 bg-primary/10 px-3 py-2 text-sm font-bold text-primary transition hover:bg-primary/20 active:scale-95 disabled:opacity-35"
                      >
                        {sealedRound === 2 ? `Stand on $${sealedMin}` : "Pass"}
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-muted-foreground">Bids in:</span>
                    {sealedEligible.map((pid) => {
                      const done = submitted.includes(pid);
                      return (
                        <span
                          key={pid}
                          className={`rounded-full border px-2 py-0.5 ${
                            done
                              ? "border-accent/60 bg-accent/10 text-foreground"
                              : "border-border text-muted-foreground"
                          }`}
                        >
                          <span style={{ color: colorOf(pid) }}>●</span> {nameOf(pid)}{" "}
                          {done ? "✓" : "…"}
                        </span>
                      );
                    })}
                  </div>
                  <div>
                    <div className="mb-1 flex items-baseline justify-between text-[11px]">
                      <span className="uppercase tracking-wider text-muted-foreground">
                        {sealedRound === 2 ? "Tiebreak window" : "Bid window"}
                      </span>
                      <span
                        className={`text-lg font-black tabular-nums ${urgent ? "animate-pulse text-primary" : ""}`}
                      >
                        {secondsLeft.toFixed(1)}s
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                      <div
                        className={`h-full transition-[width] duration-200 ${urgent ? "bg-primary" : "bg-accent"}`}
                        style={{ width: `${timerPct}%` }}
                      />
                    </div>
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      Highest bid wins and pays what they bid. All bids are revealed when the window
                      closes. No bids → the leftover pile.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Bid bar */}
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background/50 p-3">
                    <div>
                      <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                        {noBidsYet ? "Opening price" : "Current bid"}
                      </div>
                      <div className="text-2xl font-black tabular-nums text-accent">
                        ${noBidsYet ? 1 : bid}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {noBidsYet ? (
                          "No bids yet — goes to the leftover pile at 0:00"
                        ) : (
                          <>
                            Held by{" "}
                            <span className="font-semibold" style={{ color: colorOf(bidder) }}>
                              {nameOf(bidder)}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {[1, 5, 10].map((inc) => {
                        const next = (noBidsYet ? 0 : bid) + inc;
                        return (
                          <button
                            key={inc}
                            type="button"
                            disabled={!canBid || next > myMoney}
                            onClick={() => placeBid(next)}
                            className="rounded-lg border border-accent/50 bg-accent/10 px-3 py-2 text-sm font-bold text-accent transition hover:bg-accent/25 active:scale-95 disabled:opacity-35"
                          >
                            +${inc}
                          </button>
                        );
                      })}
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={bid + 1}
                          max={myMoney}
                          value={customBid}
                          onChange={(e) => setCustomBid(e.target.value)}
                          placeholder="$"
                          className="w-16 rounded-lg border border-border bg-input px-2 py-2 text-center text-sm tabular-nums"
                        />
                        <button
                          type="button"
                          disabled={
                            !canBid ||
                            !customBid ||
                            Number(customBid) <= bid ||
                            Number(customBid) > myMoney
                          }
                          onClick={() => {
                            void placeBid(Number(customBid));
                            setCustomBid("");
                          }}
                          className="rounded-lg bg-accent px-3 py-2 text-sm font-bold text-accent-foreground transition hover:brightness-110 active:scale-95 disabled:opacity-35"
                        >
                          Bid
                        </button>
                      </div>
                    </div>
                  </div>
                  {/* Max bid row */}
                  <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-background/30 px-3 py-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Max bid
                    </span>
                    <input
                      type="number"
                      min={amTopBidder ? bid : bid + 1}
                      max={myMoney}
                      value={maxInput}
                      onChange={(e) => setMaxInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && canSetMax && validMax) void setMax(maxAmt);
                      }}
                      placeholder="$"
                      className="w-16 rounded-lg border border-border bg-input px-2 py-1.5 text-center text-sm tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={!canSetMax || !validMax}
                      onClick={() => void setMax(maxAmt)}
                      className="rounded-lg border border-accent/50 bg-accent/10 px-3 py-1.5 text-xs font-bold text-accent transition hover:bg-accent/25 active:scale-95 disabled:opacity-35"
                    >
                      Set max
                    </button>
                    {myHidden.max !== null && (
                      <span className="text-[11px]">
                        Yours:{" "}
                        <span className="font-bold tabular-nums text-accent">${myHidden.max}</span>
                        {!amTopBidder && canSetMax && (
                          <button
                            type="button"
                            onClick={() => void setMax(0)}
                            className="ml-1 text-muted-foreground underline hover:text-foreground"
                          >
                            clear
                          </button>
                        )}
                      </span>
                    )}
                    <span className="ml-auto text-[10px] text-muted-foreground">
                      Auto-bids $1 over anyone else, up to your max. Hidden from others.
                    </span>
                  </div>
                  {/* Fold row */}
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-[10px] text-muted-foreground">
                      {iHaveFolded
                        ? myMoney <= bid
                          ? "Out of money for this one — folded automatically."
                          : "You folded — out until the next mon."
                        : amTopBidder
                          ? "You hold the top bid."
                          : "Not interested? Fold. If everyone folds, it ends right away."}
                    </span>
                    <span className="ml-auto whitespace-nowrap text-[10px] text-muted-foreground">
                      {contenders === 0 ? "nobody else can bid" : `${contenders} still able to bid`}
                    </span>
                    <button
                      type="button"
                      disabled={!canFold}
                      onClick={() => void fold()}
                      className="rounded-lg border border-primary/50 bg-primary/10 px-3 py-1.5 text-xs font-bold text-primary transition hover:bg-primary/20 active:scale-95 disabled:opacity-35"
                    >
                      {iHaveFolded ? "Folded" : "Fold"}
                    </button>
                  </div>
                  {/* Countdown */}
                  <div className="mt-3">
                    <div className="mb-1 flex items-baseline justify-between text-[11px]">
                      <span className="uppercase tracking-wider text-muted-foreground">
                        {noBidsYet ? "No-bid window" : "Auction clock"}
                      </span>
                      <span
                        className={`text-lg font-black tabular-nums ${urgent ? "animate-pulse text-primary" : ""}`}
                      >
                        {secondsLeft.toFixed(1)}s
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-secondary">
                      <div
                        className={`h-full transition-[width] duration-200 ${urgent ? "bg-primary" : "bg-accent"}`}
                        style={{ width: `${timerPct}%` }}
                      />
                    </div>
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      Any bid with under 10s left resets the clock to 10s.
                      {myCount >= 6 &&
                        allowOverdraft &&
                        " Your team is full — winning forces a swap."}
                    </p>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="py-10 text-center text-sm text-muted-foreground">
              Waiting for the next auction…
            </div>
          )}

          {/* Roulette overlay — the mon is the centerpiece */}
          {roulette && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 overflow-y-auto px-4 py-4 bg-background/92 backdrop-blur-sm">
              <div className="text-xs font-bold uppercase tracking-[0.3em] text-muted-foreground">
                {last?.candidates ? "Tied again — the wheel decides!" : "Fate decides!"}
              </div>
              <div className="relative flex items-center justify-center">
                <div
                  className="auction-roulette-halo absolute h-44 w-44 rounded-full"
                  aria-hidden
                />
                <div
                  className={`relative flex h-40 w-40 items-center justify-center rounded-2xl border-2 border-accent/40 bg-background/70 p-2 ${
                    roulette.entry.shiny ? "shiny-frame !border-transparent" : ""
                  }`}
                >
                  <HoverSprite
                    entry={roulette.entry}
                    className="h-full w-full object-contain drop-shadow-[0_6px_16px_rgba(0,0,0,0.55)]"
                  />
                </div>
              </div>
              <div className="max-w-full truncate text-lg font-black">{roulette.entry.name}</div>
              <div className="text-[11px] uppercase tracking-widest text-muted-foreground">
                goes to…
              </div>
              <div
                key={roulette.display}
                className={`max-w-full break-words rounded-xl border-2 px-6 py-2.5 text-center text-2xl font-black sm:text-3xl ${
                  roulette.display === nameOf(roulette.winner)
                    ? "auction-roulette-final border-accent text-accent"
                    : "border-border text-foreground"
                }`}
                style={{
                  color:
                    roulette.display === nameOf(roulette.winner)
                      ? colorOf(roulette.winner)
                      : undefined,
                }}
              >
                {roulette.display}
              </div>
            </div>
          )}
        </section>

        {/* ---------------- Side column ---------------- */}
        <div className="space-y-3">
          <section className="rounded-2xl border border-border bg-card p-3">
            <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              Players
            </div>
            <ul className="space-y-1.5">
              {(room.player_order ?? []).filter(Boolean).map((pid) => {
                const isMe = pid === selfId;
                const isTop = bidder === pid && bid > 0;
                const cash = money[pid] ?? 0;
                const count = teamCounts.get(pid) ?? 0;
                return (
                  <li
                    key={pid}
                    className={`flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm transition ${
                      isTop ? "border-accent bg-accent/10" : "border-border bg-background/40"
                    } ${isMe ? "ring-1 ring-accent/40" : ""}`}
                  >
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: colorOf(pid) }}
                      aria-hidden
                    />
                    <span className="truncate">
                      {nameOf(pid)}
                      {isMe && <span className="ml-1 text-[10px] text-muted-foreground">you</span>}
                      {!sealed && isTop && (
                        <span className="ml-1 text-[10px] text-accent">top bid</span>
                      )}
                      {!sealed && folded.includes(pid) && !isTop && (
                        <span className="ml-1 text-[10px] text-muted-foreground">folded</span>
                      )}
                      {sealed && !inLeftover && submitted.includes(pid) && (
                        <span className="ml-1 text-[10px] text-accent">bid in ✓</span>
                      )}
                      {inLeftover && leftoverQueue[0] === pid && (
                        <span className="ml-1 text-[10px] text-accent">picking</span>
                      )}
                    </span>
                    <span className="ml-auto whitespace-nowrap text-[11px] tabular-nums text-muted-foreground">
                      {count}/6
                    </span>
                    <span className="whitespace-nowrap font-bold tabular-nums text-accent">
                      ${cash}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>

          {!sealed && !inLeftover && (
            <section className="rounded-2xl border border-border bg-card p-3">
              <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                Bid history
              </div>
              {history.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  No bids yet on this mon. Newest bids show at the top.
                </p>
              ) : (
                <ul className="max-h-40 space-y-1 overflow-y-auto">
                  {history.map((h, i) => (
                    <li
                      key={h.key}
                      className={`flex items-center gap-2 text-[12px] ${
                        i === 0 ? "font-bold" : "text-muted-foreground"
                      }`}
                    >
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: colorOf(h.pid) }}
                        aria-hidden
                      />
                      <span className="truncate">{nameOf(h.pid)}</span>
                      <span className="ml-auto whitespace-nowrap tabular-nums text-accent">
                        ${h.amount}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {last && !roulette && (
            <section className="rounded-2xl border border-border bg-card p-3 text-[12px]">
              <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                Last result
              </div>
              {last.skipped ? (
                <span className="text-muted-foreground">
                  {byEntryId.get(last.entry)?.name ?? "?"} got no bids — to the leftover pile.
                </span>
              ) : (
                <span>
                  <span className="font-semibold">{byEntryId.get(last.entry)?.name ?? "?"}</span> →{" "}
                  <span className="font-semibold">{nameOf(last.player)}</span>{" "}
                  {last.leftover ? (
                    <span className="text-accent">(leftover pick)</span>
                  ) : last.random ? (
                    <span className="tabular-nums text-accent">
                      for ${last.price} (won on the wheel)
                    </span>
                  ) : (
                    <span className="tabular-nums text-accent">for ${last.price}</span>
                  )}
                </span>
              )}
              {/* Sealed mode: the reveal of every bid in the deciding round. */}
              {last.bids && Object.keys(last.bids).length > 0 && (
                <ul className="mt-2 space-y-0.5">
                  {last.round === 2 && (
                    <li className="text-[10px] uppercase tracking-wider text-muted-foreground">
                      Tiebreak bids
                    </li>
                  )}
                  {Object.entries(last.bids)
                    .sort((x, y) => y[1] - x[1])
                    .map(([pid, amt]) => (
                      <li key={pid} className="flex items-center gap-2">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: colorOf(pid) }}
                          aria-hidden
                        />
                        <span className="truncate">{nameOf(pid)}</span>
                        <span
                          className={`ml-auto tabular-nums ${
                            pid === last.player ? "font-bold text-accent" : "text-muted-foreground"
                          }`}
                        >
                          {amt > 0 ? `$${amt}` : "pass"}
                        </span>
                      </li>
                    ))}
                </ul>
              )}
            </section>
          )}

          <section className="rounded-2xl border border-border bg-card p-3">
            <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              {revealAll ? `Up next (${queue.length})` : `Queue (${queue.length} hidden)`}
            </div>
            {revealAll ? (
              <div className="grid max-h-56 grid-cols-5 gap-1 overflow-y-auto">
                {queue.map((id) => {
                  const e = byEntryId.get(id);
                  if (!e) return null;
                  const extraForms = getFormOptions(e).length > 1;
                  const badge = e.isMega ? "M" : extraForms ? "⧉" : null;
                  return (
                    <div
                      key={id}
                      title={
                        e.isMega
                          ? `${e.name} (Mega)`
                          : extraForms
                            ? `${e.name} (multiple forms)`
                            : e.name
                      }
                      className={`relative aspect-square rounded-md border border-border/40 bg-background/40 p-0.5 ${
                        e.shiny ? "shiny-frame !border-transparent" : ""
                      }`}
                    >
                      <HoverSprite entry={e} className="h-full w-full object-contain" />
                      {badge && (
                        <span
                          className="absolute right-0 top-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-bl rounded-tr bg-accent px-0.5 text-[8px] font-black leading-none text-accent-foreground"
                          aria-hidden
                        >
                          {badge}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                Mons are revealed one at a time as they hit the auction block.
              </p>
            )}
          </section>
        </div>
      </div>

      {err && (
        <div className="rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-xs text-primary">
          {err}
        </div>
      )}

      {/* Teams so far */}
      <section className="rounded-2xl border border-border bg-card p-4">
        <div className="mb-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
          Teams so far
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {(room.player_order ?? []).filter(Boolean).map((pid) => {
            const team = visiblePicks
              .filter((pk) => pk.playerId === pid)
              .map((pk) => byEntryId.get(pk.entryId))
              .filter(Boolean) as DraftEntry[];
            return (
              <div key={pid} className="rounded-lg border border-border bg-background/40 p-2">
                <div className="mb-1 truncate text-xs font-semibold">
                  {nameOf(pid)} <span className="text-muted-foreground">({team.length}/6)</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {team.map((e) => (
                    <div
                      key={e.id}
                      title={e.name}
                      className={`h-9 w-9 rounded border border-border/40 bg-card p-0.5 ${
                        e.shiny ? "shiny-frame !border-transparent" : ""
                      }`}
                    >
                      <HoverSprite entry={e} className="h-full w-full object-contain" />
                    </div>
                  ))}
                  {team.length === 0 && (
                    <span className="text-[10px] text-muted-foreground">No picks yet</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

// ---------------- Spotlight mon card ----------------
// Information density is the point: a bidder has seconds to decide, so
// stats, abilities, typing, and the moveset count are all right here.

function SpotlightMon({ entry }: { entry: DraftEntry }) {
  const forms = getFormOptions(entry);
  const [formIdx, setFormIdx] = useState(0);
  useEffect(() => setFormIdx(0), [entry.id]);
  const active = forms[Math.min(formIdx, forms.length - 1)] ?? forms[0];
  const data = usePokemonData(active?.slug);
  const [showMoves, setShowMoves] = useState(false);
  useEffect(() => setShowMoves(false), [entry.id]);
  const [dataOpen, setDataOpen] = useState(false);
  // A new mon on the block shouldn't inherit an open stats sheet.
  useEffect(() => setDataOpen(false), [entry.id]);

  const statRows: { label: string; value: number | undefined }[] = [
    { label: "HP", value: data?.stats.hp },
    { label: "Atk", value: data?.stats.attack },
    { label: "Def", value: data?.stats.defense },
    { label: "SpA", value: data?.stats.specialAttack },
    { label: "SpD", value: data?.stats.specialDefense },
    { label: "Spe", value: data?.stats.speed },
  ];

  return (
    <div className="flex flex-col gap-4 sm:flex-row">
      <div className="flex flex-col items-center gap-2">
        <div
          className={`auction-spotlight flex h-40 w-40 items-center justify-center rounded-2xl border border-accent/30 bg-background/60 p-2 ${
            entry.shiny ? "shiny-frame !border-transparent" : ""
          }`}
        >
          {data?.sprite ? (
            <img
              src={data.sprite}
              alt=""
              className="h-full w-full object-contain drop-shadow-[0_4px_12px_rgba(0,0,0,0.5)]"
            />
          ) : (
            <span className="text-xs text-muted-foreground">…</span>
          )}
        </div>
        {forms.length > 1 && (
          <div className="flex flex-wrap justify-center gap-1">
            {forms.map((f, i) => (
              <button
                key={f.slug}
                type="button"
                onClick={() => setFormIdx(i)}
                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold transition ${
                  i === formIdx
                    ? "border-accent bg-accent/15 text-accent"
                    : "border-border bg-background/40 text-muted-foreground hover:text-foreground"
                }`}
              >
                {f.name}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-2xl font-black">{entry.name}</h3>
          {entry.shiny && <span title="Shiny!">✨</span>}
          {data?.types.map((t) => (
            <TypeBadge key={t} type={t} />
          ))}
        </div>
        <div className="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-6">
          {statRows.map((s) => (
            <div
              key={s.label}
              className="rounded-md border border-border bg-background/40 p-1.5 text-center"
            >
              <div className="text-[9px] uppercase tracking-wider text-muted-foreground">
                {s.label}
              </div>
              <div className="text-sm font-bold tabular-nums">{s.value ?? "…"}</div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>
            BST <span className="font-bold text-foreground">{data?.bst ?? "…"}</span>
          </span>
          <span>
            Abilities:{" "}
            <span className="text-foreground">
              {data?.abilities
                .map((a) =>
                  a
                    .split("-")
                    .map((w) => w[0]?.toUpperCase() + w.slice(1))
                    .join(" "),
                )
                .join(" · ") ?? "…"}
            </span>
          </span>
          {data && data.moves.length > 0 && (
            <button
              type="button"
              onClick={() => setShowMoves((v) => !v)}
              className="font-semibold text-accent hover:underline"
            >
              {showMoves ? "Hide" : "Show"} {data.moves.length} moves
            </button>
          )}
          {/* Same ladder/usage insights the standard draft's pool cards offer,
              for whichever form is being viewed. */}
          {active && (
            <button
              type="button"
              onClick={() => setDataOpen(true)}
              title={`Champions ladder data for ${active.name}`}
              className="rounded-full border border-border bg-card/80 px-2 py-0.5 font-semibold text-foreground transition hover:border-accent hover:text-accent"
            >
              📊 Usage stats
            </button>
          )}
        </div>
        {active && (
          <BattleDataModal
            open={dataOpen}
            onClose={() => setDataOpen(false)}
            slug={active.slug}
            name={active.name}
          />
        )}
        {showMoves && data && (
          <div className="mt-2 flex max-h-24 flex-wrap gap-1 overflow-y-auto rounded-md border border-border bg-background/40 p-1.5">
            {data.moves
              .slice()
              .sort((a, b) => slugToMoveName(a).localeCompare(slugToMoveName(b)))
              .map((m) => (
                <span
                  key={m}
                  className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-foreground"
                >
                  {slugToMoveName(m)}
                </span>
              ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------- Leftover draft panel ----------------
// Once the queue is done, mons nobody bid on are drafted for free, one pick
// per player per round (most money, then fewest mons, then random). The host
// can pick on behalf of whoever is up so an AFK player can't stall the room.

function LeftoverPanel({
  unsold,
  leftoverQueue,
  selfId,
  isHost,
  nameOf,
  colorOf,
  onPick,
}: {
  unsold: DraftEntry[];
  leftoverQueue: string[];
  selfId: string;
  isHost: boolean;
  nameOf: (pid: string | null | undefined) => string;
  colorOf: (pid: string | null | undefined) => string;
  onPick: (entryId: string) => void;
}) {
  const picker = leftoverQueue[0] ?? null;
  const myTurn = picker === selfId;
  const canPick = !!picker && (myTurn || isHost);

  return (
    <div>
      <div className="text-[11px] uppercase tracking-widest text-accent">Leftover draft</div>
      {/* Pick order for this round; the player picking now is highlighted. */}
      <ol className="mt-2 flex flex-wrap items-center gap-1.5">
        {leftoverQueue.map((pid, i) => {
          const up = i === 0;
          return (
            <li key={pid} className="flex items-center gap-1.5">
              {i > 0 && (
                <span className="text-xs text-muted-foreground" aria-hidden>
                  →
                </span>
              )}
              <span
                className={`rounded-full border px-3 py-1 text-sm ${
                  up
                    ? "border-accent bg-accent/15 font-bold text-foreground ring-1 ring-accent"
                    : "border-border text-muted-foreground"
                }`}
              >
                <span style={{ color: colorOf(pid) }}>●</span> {nameOf(pid)}
                {pid === selfId && <span className="ml-1 text-[10px] opacity-70">you</span>}
              </span>
            </li>
          );
        })}
      </ol>
      <div className="mt-3 grid max-h-96 grid-cols-3 gap-2 overflow-y-auto pr-1 sm:grid-cols-4 xl:grid-cols-5">
        {unsold.map((e) => (
          <LeftoverTile key={e.id} entry={e} canPick={canPick} onPick={onPick} />
        ))}
      </div>
    </div>
  );
}

// One pickable mon in the leftover grid. The stats button sits beside the
// pick button (not inside it), so opening the sheet can never draft the mon.
function LeftoverTile({
  entry,
  canPick,
  onPick,
}: {
  entry: DraftEntry;
  canPick: boolean;
  onPick: (entryId: string) => void;
}) {
  const [dataOpen, setDataOpen] = useState(false);
  return (
    <div className="relative min-w-0">
      <button
        type="button"
        disabled={!canPick}
        onClick={() => onPick(entry.id)}
        title={entry.isMega ? `${entry.name} (Mega)` : entry.name}
        className={`flex w-full min-w-0 flex-col items-center rounded-lg border border-border bg-background/40 p-2 transition enabled:hover:border-accent enabled:hover:bg-accent/10 disabled:cursor-default ${
          entry.shiny ? "shiny-frame !border-transparent" : ""
        }`}
      >
        {/* HoverSprite fills its parent, so the parent sets the size. */}
        <div className="h-16 w-16 shrink-0">
          <HoverSprite entry={entry} className="h-full w-full object-contain" />
        </div>
        <span className="mt-1 w-full truncate text-center text-[11px]">
          {entry.name}
          {entry.isMega && <span className="ml-0.5 font-bold text-accent">M</span>}
        </span>
      </button>
      <button
        type="button"
        onClick={() => setDataOpen(true)}
        title={`Champions ladder data for ${entry.name}`}
        aria-label={`Champions ladder data for ${entry.name}`}
        className="absolute left-1 top-1 rounded-full border border-border bg-card/80 px-1.5 py-0.5 text-[10px] leading-none opacity-50 transition hover:border-accent hover:opacity-100 focus:opacity-100"
      >
        📊
      </button>
      <BattleDataModal
        open={dataOpen}
        onClose={() => setDataOpen(false)}
        slug={entry.slug}
        name={entry.name}
      />
    </div>
  );
}

// ---------------- Overdraft swap panel ----------------

function SwapPanel({
  pendingSwap,
  selfId,
  byEntryId,
  picks,
  nameOf,
  onSwap,
}: {
  pendingSwap: { player: string; won: string };
  selfId: string;
  byEntryId: Map<string, DraftEntry>;
  picks: { entryId: string; playerId: string }[];
  nameOf: (pid: string | null | undefined) => string;
  onSwap: (entryId: string) => void;
}) {
  const won = byEntryId.get(pendingSwap.won);
  const mine = pendingSwap.player === selfId;
  const team = picks
    .filter((pk) => pk.playerId === pendingSwap.player)
    .map((pk) => byEntryId.get(pk.entryId))
    .filter(Boolean) as DraftEntry[];

  return (
    <div className="text-center">
      <div className="text-[11px] uppercase tracking-widest text-accent">Overdraft!</div>
      <div className="mt-1 text-lg font-bold">
        {nameOf(pendingSwap.player)} won {won?.name ?? "?"}
      </div>
      {won && (
        <div className="mx-auto mt-2 h-24 w-24">
          <HoverSprite entry={won} className="h-full w-full object-contain" />
        </div>
      )}
      {mine ? (
        <>
          <p className="mt-2 text-sm text-muted-foreground">
            Pick a team member to release — it goes to the back of the auction queue.
          </p>
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            {team.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => onSwap(e.id)}
                className="group flex w-20 flex-col items-center rounded-lg border border-border bg-background/40 p-2 transition hover:border-primary hover:bg-primary/10"
                title={`Release ${e.name}`}
              >
                <div className="h-12 w-12 shrink-0">
                  <HoverSprite entry={e} className="h-full w-full object-contain" />
                </div>
                <span className="mt-1 w-full truncate text-[10px] group-hover:text-primary">
                  {e.name}
                </span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">
          Waiting for {nameOf(pendingSwap.player)} to choose who to release…
        </p>
      )}
    </div>
  );
}
