import { useEffect, useMemo, useState } from "react";
import { applyRoomAction, type RoomPlayerRow, type RoomRow } from "@/lib/room-client";
import type { DraftEntry } from "@/lib/draft-engine";
import { dealRandomBattle, fetchMyRandomTeam, tierOfPoints } from "@/lib/random-battle";
import { playShinyChime } from "@/lib/shiny-sound";
import { CalcSidebar } from "@/components/calc/CalcSidebar";
import { ResultsGrid } from "./ResultsGrid";
import { TeambuildingTimer } from "./TeambuildingTimer";
import { basicPaste, fullPaste } from "@/lib/showdown-paste";

// Random Battle, before the reveal: each player sees only their own dealt
// team (fetched from the server, never present in the shared room row).
// The host reveals every team once the battles are over, which finishes the
// room and hands off to the normal Final Teams screen.
export function RandomBattleRoom({
  room,
  players,
  selfId,
}: {
  room: RoomRow;
  players: RoomPlayerRow[];
  selfId: string;
}) {
  const isHost = room.host_id === selfId;
  const [team, setTeam] = useState<DraftEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [calcOpen, setCalcOpen] = useState(false);
  const points = room.auction?.random?.points ?? null;
  const seq = room.auction?.random?.seq ?? 0;

  // Refetch on every (re)deal.
  useEffect(() => {
    let alive = true;
    setTeam(null);
    fetchMyRandomTeam(room.code, selfId)
      .then((res) => {
        if (!alive) return;
        setTeam(res.team);
        if (res.team.some((e) => e.shiny)) playShinyChime();
      })
      .catch((e) => alive && setErr(String((e as Error)?.message ?? e)));
    return () => {
      alive = false;
    };
  }, [room.code, selfId, seq]);

  const orderedPlayers = useMemo(() => {
    const byId = new Map(players.map((p) => [p.player_id, p]));
    return (room.player_order ?? []).map((id) => byId.get(id)).filter(Boolean) as RoomPlayerRow[];
  }, [players, room.player_order]);
  const me = orderedPlayers.find((p) => p.player_id === selfId);
  const myLabel = me?.username?.trim() || "You";

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    } finally {
      setBusy(null);
    }
  }

  const reveal = () => {
    if (!confirm("Reveal every team to everyone? Do this once the battles are over.")) return;
    void run("reveal", () => applyRoomAction(room.code, selfId, { type: "rb_reveal" }));
  };
  const redeal = () => {
    if (!confirm("Deal everyone a brand new team? Current teams are discarded unseen.")) return;
    void run("deal", () =>
      dealRandomBattle(room.code, selfId, {
        ...room.config,
        players: Math.max(1, orderedPlayers.length),
      }),
    );
  };
  const backToSetup = () => {
    if (!confirm("Take everyone back to setup? Current teams are discarded unseen.")) return;
    void run("cancel", () => applyRoomAction(room.code, selfId, { type: "cancel" }));
  };
  const setTimer = (seconds: number | null) =>
    void run("timer", () => applyRoomAction(room.code, selfId, { type: "set_timer", seconds }));

  const megaCount = (team ?? []).filter((e) => e.isMega).length;

  return (
    <div className="relative space-y-4">
      <button
        onClick={() => setCalcOpen(true)}
        className="fixed bottom-4 right-4 z-30 rounded-full border border-accent/40 bg-accent/20 px-4 py-2 text-xs font-semibold text-accent shadow-lg hover:bg-accent/30"
      >
        🧮 Calculator
      </button>
      <CalcSidebar
        pool={team ?? []}
        regulationId={room.config.regulation}
        open={calcOpen}
        onClose={() => setCalcOpen(false)}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-xl font-bold">Random Battle</h2>
          <p className="text-xs text-muted-foreground">
            Every team is worth{" "}
            <span className="font-semibold text-foreground">{points ?? "?"} points</span>. Teams
            stay hidden until the host reveals them.
          </p>
        </div>
        {isHost && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={reveal}
              disabled={!!busy}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-bold text-primary-foreground hover:brightness-110 disabled:opacity-50"
            >
              {busy === "reveal" ? "Revealing…" : "Reveal all teams"}
            </button>
            <button
              onClick={redeal}
              disabled={!!busy}
              className="rounded-md border border-border bg-card px-3 py-1.5 text-sm font-semibold hover:bg-secondary disabled:opacity-50"
            >
              {busy === "deal" ? "Dealing…" : "Re-deal teams"}
            </button>
            <button
              onClick={backToSetup}
              disabled={!!busy}
              className="rounded-md border border-border bg-card px-3 py-1.5 text-sm font-semibold hover:bg-secondary disabled:opacity-50"
            >
              Back to setup
            </button>
          </div>
        )}
      </div>

      <TeambuildingTimer
        timerEndsAt={room.timer_ends_at}
        timerDurationSeconds={room.timer_duration_seconds}
        isHost={isHost}
        onSetTimer={setTimer}
      />

      {team === null ? (
        <div className="py-10 text-center text-sm text-muted-foreground">Fetching your team…</div>
      ) : team.length === 0 ? (
        <div className="rounded-xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">
          You weren't dealt a team this round (you may have joined after the deal). Ask the host to
          re-deal.
        </div>
      ) : (
        <>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Your team · {team.reduce((n, e) => n + (e.points ?? 0), 0)} points · {megaCount}{" "}
                Mega{megaCount === 1 ? "" : "s"}
              </div>
              <div className="flex items-center gap-1.5">
                <CopyButton
                  label="Paste"
                  title="Copy a Showdown paste of your team (species, Mega Stones, level)"
                  getText={async () => basicPaste(team)}
                />
                <CopyButton
                  label="Paste + top sets"
                  title="Copy a Showdown paste prefilled with each mon's most-used item, ability, nature, stat points and moves (Champions Doubles ladder data)"
                  getText={() => fullPaste(team)}
                />
              </div>
            </div>
            <ul className="flex flex-wrap gap-2 text-sm">
              {team.map((e) => (
                <li
                  key={e.id}
                  className="flex items-center gap-1.5 rounded-md border border-border bg-background/40 px-2 py-1"
                >
                  <TierBadge points={e.points} />
                  <span>{e.isMega ? (e.altNames?.[0] ?? e.name) : e.name}</span>
                </li>
              ))}
            </ul>
          </div>
          <ResultsGrid
            players={[{ id: selfId, label: myLabel, team }]}
            unpicked={[]}
            selfId={selfId}
          />
        </>
      )}

      <div className="rounded-xl border border-border bg-card/60 p-4">
        <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Players ({orderedPlayers.length})
        </div>
        <ul className="flex flex-wrap gap-2 text-sm">
          {orderedPlayers.map((p, i) => (
            <li
              key={p.player_id}
              className="rounded-md border border-border bg-background/40 px-2 py-1"
            >
              {p.username?.trim() || `Player ${i + 1}`}
              <span className="ml-1.5 text-[11px] text-muted-foreground">
                {p.player_id === selfId ? "you" : "🔒 hidden"}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {err && (
        <div className="rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-xs text-primary">
          {err}
        </div>
      )}
    </div>
  );
}

const TIER_STYLE: Record<string, string> = {
  S: "bg-[#ff7f7f] text-black",
  A: "bg-[#ffbf7f] text-black",
  B: "bg-[#ffdf7f] text-black",
  C: "bg-[#ffff7f] text-black",
  D: "bg-[#bfff7f] text-black",
};

export function TierBadge({ points }: { points?: number }) {
  const tier = tierOfPoints(points);
  if (!tier) return null;
  return (
    <span
      className={`inline-flex h-5 min-w-5 items-center justify-center rounded px-1 text-[11px] font-black ${TIER_STYLE[tier]}`}
      title={`${tier} tier · ${points} pt${points === 1 ? "" : "s"}`}
    >
      {tier}
    </span>
  );
}

// Copies text to the clipboard, with a brief ✓ (or ✕ on failure) after.
function CopyButton({
  label,
  title,
  getText,
}: {
  label: string;
  title: string;
  getText: () => Promise<string>;
}) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "fail">("idle");
  useEffect(() => {
    if (state !== "done" && state !== "fail") return;
    const id = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(id);
  }, [state]);
  const copy = async () => {
    setState("busy");
    try {
      await navigator.clipboard.writeText(await getText());
      setState("done");
    } catch {
      setState("fail");
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      disabled={state === "busy"}
      title={title}
      className="inline-flex items-center gap-1 rounded-md border border-border bg-background/40 px-2 py-1 text-[11px] font-semibold hover:bg-secondary disabled:opacity-50"
    >
      <span aria-hidden>
        {state === "done" ? "✓" : state === "fail" ? "✕" : state === "busy" ? "…" : "📋"}
      </span>
      {state === "done" ? "Copied" : label}
    </button>
  );
}
