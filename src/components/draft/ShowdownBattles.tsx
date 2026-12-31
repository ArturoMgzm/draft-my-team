import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { DraftEntry } from "@/lib/draft-engine";
import { basicPaste, fullPaste } from "@/lib/showdown-paste";
import {
  askShowdown,
  loadPass,
  savePass,
  seatSecret,
  showdownCall,
  ShowdownError,
  showdownOnline,
  SHOWDOWN_URL,
  type BattleMatch,
  type BattleMode,
  type BattleState,
} from "@/lib/showdown-client";

const MODES: { id: BattleMode; name: string; text: string }[] = [
  {
    id: "pick4",
    name: "See 6, pick 4",
    text: "See all six of each other's Pokémon, then pick four.",
  },
  {
    id: "blind6",
    name: "Blind 6",
    text: "Play with all six. The opponent stays hidden until sent out.",
  },
];

const smallButton =
  "rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-semibold hover:bg-secondary disabled:opacity-50";
const goldButton =
  "rounded-md bg-accent px-3 py-1.5 text-sm font-bold text-accent-foreground hover:brightness-110 disabled:opacity-50";

// Round-robin battles on the private Showdown server, for the current
// room's teams. Renders nothing while that server is off.
export function ShowdownBattles({
  code,
  selfId,
  team,
}: {
  code: string;
  selfId: string;
  /** The viewer's own six, for prefilling movesets. */
  team: DraftEntry[] | null;
}) {
  const [online, setOnline] = useState(false);
  const [pass, setPass] = useState<string | null>(() => loadPass(code));
  const [state, setState] = useState<BattleState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  // Mounted on first open, then kept so closing the panel never drops a battle.
  const [mounted, setMounted] = useState(false);
  const [replay, setReplay] = useState<BattleMatch | null>(null);
  // Changing this loads Showdown again from scratch.
  const [loads, setLoads] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const section = useRef<HTMLElement>(null);
  // The team waiting to be put in Showdown's teambuilder once it has loaded.
  const [pending, setPending] = useState<Record<string, unknown> | null>(null);
  const [startedTeam, setStartedTeam] = useState<string | null>(() =>
    localStorage.getItem(STARTED_KEY),
  );

  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof ShowdownError && e.status === 401) {
        savePass(code, null);
        setPass(null);
        setState(null);
      }
      setErr(String((e as Error)?.message ?? e));
    },
    [code],
  );

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let up = true;
      try {
        if (pass) {
          const next = await showdownCall("state", {}, pass);
          if (alive) setState(next);
        } else up = await showdownOnline();
      } catch (e) {
        if (e instanceof ShowdownError) {
          if (alive && e.status === 401) fail(e);
        } else up = false;
      }
      if (!alive) return;
      setOnline(up);
      timer = setTimeout(() => void tick(), up ? (pass ? 2000 : 8000) : 15000);
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [pass, fail]);

  const teamName = state ? `${code} draft ${state.draftNo} (${state.draftKey?.slice(0, 4)})` : "";

  const openSidebar = () => {
    setMounted(true);
    setOpen(true);
  };

  const connected = state?.connected;
  useEffect(() => {
    if (!pending || !mounted || !connected) return;
    let alive = true;
    const go = async () => {
      for (let i = 0; alive; i++) {
        try {
          await askShowdown(frame.current, pending);
          if (!alive) return;
          localStorage.setItem(STARTED_KEY, String(pending.name));
          setStartedTeam(String(pending.name));
          setPending(null);
          return;
        } catch (e) {
          if (alive && i >= 10) {
            setErr(String((e as Error)?.message ?? e));
            setPending(null);
            return;
          }
          await new Promise((r) => setTimeout(r, 700));
        }
      }
    };
    void go();
    return () => {
      alive = false;
    };
  }, [pending, mounted, connected]);

  // Showdown reconnects by itself; the button is for when that isn't enough.
  const [lost, setLost] = useState(false);
  useEffect(() => {
    setLost(false);
    if (!mounted || connected) return;
    const timer = setTimeout(() => setLost(true), 6000);
    return () => clearTimeout(timer);
  }, [mounted, connected, loads]);

  // Bring a battle forward as soon as it starts.
  const live = state?.matches.find((m) => m.mine && m.status === "playing");
  const liveRoom = live?.roomid;
  useEffect(() => {
    if (!liveRoom) return;
    setMounted(true);
    setOpen(true);
    setReplay(null);
    let alive = true;
    const go = async () => {
      for (let i = 0; alive && i < 10; i++) {
        try {
          await askShowdown(frame.current, { action: "open", roomid: liveRoom });
          return;
        } catch {
          // Still loading.
        }
      }
    };
    void go();
    return () => {
      alive = false;
    };
  }, [liveRoom, loads]);

  if (!SHOWDOWN_URL || (!online && !state)) return null;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const call = (route: string, body: Record<string, unknown> = {}) =>
    act(async () => setState(await showdownCall(route, body, pass)));

  const ready = () =>
    act(async () => {
      const { packed } = await askShowdown<{ packed: string | null }>(frame.current, {
        action: "read",
        name: teamName,
      });
      setState(await showdownCall("ready", packed ? { packed } : {}, pass));
    });
  const hasStarted = startedTeam === teamName;
  const startTeam = (full: boolean) => {
    if (
      hasStarted &&
      !confirm(
        `Start over with ${full ? "full movesets" : "just the Pokémon"}? Your changes to this team in Showdown will be lost.`,
      )
    )
      return;
    void act(async () => {
      const paste = state?.paste;
      if (!paste) return;
      let packed: string | undefined;
      if (full) {
        // Showdown fills whatever the ladder data can't.
        const known = team && basicPaste(team) === paste ? await fullPaste(team) : paste;
        packed = (await showdownCall<{ packed: string }>("sets", { paste: known }, pass)).packed;
      }
      setReplay(null);
      openSidebar();
      setPending({
        action: "team",
        name: teamName,
        format: state.teamFormat,
        paste,
        packed,
        replace: true,
        open: true,
      });
    });
  };
  const showShowdown = () => {
    setErr(null);
    setReplay(null);
    openSidebar();
    if (!liveRoom)
      setPending({
        action: "team",
        name: teamName,
        format: state?.teamFormat,
        paste: state?.paste,
        open: true,
      });
  };
  const watch = (m: BattleMatch) =>
    act(async () => {
      const { roomid } = await showdownCall<{ roomid: string }>("watch", { matchId: m.id }, pass);
      setReplay(null);
      openSidebar();
      await askShowdown(frame.current, { action: "open", roomid });
    });

  if (!pass || !state) {
    return pass ? null : (
      <JoinForm
        busy={busy}
        err={err}
        onJoin={(password) =>
          act(async () => {
            const res = await showdownCall<{ token: string }>("join", {
              password,
              code,
              playerId: selfId,
              secret: seatSecret(),
            });
            savePass(code, res.token);
            setPass(res.token);
          })
        }
      />
    );
  }

  const next = state.matches.find((m) => m.mine && m.status === "waiting");
  const started = state.matches.some((m) => m.status !== "waiting");
  const allDone =
    state.matches.length > 0 &&
    state.matches.every((m) => m.status === "done" || m.status === "skipped");
  const message = err ?? state.error;
  const nameOf = (m: BattleMatch) => (m.a.id === selfId ? m.b.name : m.a.name);

  return (
    <section
      ref={section}
      className="rounded-xl border border-accent/40 bg-card p-4"
      aria-label="Showdown battles"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-bold">Showdown battles</h3>
          <p className="text-xs text-muted-foreground">
            {!online
              ? "Showdown is off right now."
              : live
                ? `Playing ${nameOf(live)} now.`
                : next
                  ? `Your next match: ${nameOf(next)}, round ${next.round}.`
                  : allDone
                    ? "All matches are finished."
                    : "You have no matches left in this draft."}
          </p>
        </div>
        {state.inDraft && online && (
          <div className="flex flex-wrap items-center gap-2">
            {(hasStarted || live) && (
              <button onClick={showShowdown} disabled={busy || !!pending} className={goldButton}>
                {live ? "Show my battle" : "Open my team"}
              </button>
            )}
            {!live && (
              <>
                <span className="text-xs text-muted-foreground">
                  {hasStarted ? "Start over with:" : "Build my team in Showdown from:"}
                </span>
                <button
                  onClick={() => startTeam(false)}
                  disabled={busy || !!pending}
                  title="Your six Pokémon, with moves and items left for you to choose"
                  className={hasStarted ? smallButton : goldButton}
                >
                  Just the Pokémon
                </button>
                <button
                  onClick={() => startTeam(true)}
                  disabled={busy || !!pending}
                  title="Popular moves, item, ability, nature and Stat Points already filled in"
                  className={hasStarted ? smallButton : goldButton}
                >
                  Full movesets
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {message && (
        <p
          role="alert"
          className="mt-3 whitespace-pre-line rounded-md border border-primary/40 bg-primary/10 px-2 py-1 text-xs"
        >
          {message}
        </p>
      )}

      <div className="mt-4 grid gap-4 md:grid-cols-[1fr_260px]">
        <ul className="space-y-1.5">
          {state.matches.map((m) => (
            <li
              key={m.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/40 px-3 py-2 text-sm"
            >
              <span>
                <span className="mr-2 text-xs text-muted-foreground">Round {m.round}</span>
                {m.a.name} vs {m.b.name}
              </span>
              <span className="flex items-center gap-2 text-xs">
                <MatchNote m={m} />
                {m.canWatch && (
                  <button className={smallButton} disabled={busy} onClick={() => void watch(m)}>
                    Watch
                  </button>
                )}
                {m.canReplay && (
                  <button
                    className={smallButton}
                    onClick={() => {
                      setReplay(m);
                      openSidebar();
                    }}
                  >
                    Replay
                  </button>
                )}
                {state.isHost && m.status === "waiting" && (
                  <button
                    className={smallButton}
                    disabled={busy}
                    onClick={() => {
                      if (confirm(`Skip ${m.a.name} vs ${m.b.name}?`))
                        void call("skip", { matchId: m.id });
                    }}
                  >
                    Skip
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>

        <div className="space-y-4">
          <div>
            <h4 className="mb-1.5 text-xs font-semibold text-muted-foreground">
              Wins this session
            </h4>
            <ol className="space-y-1 text-sm">
              {state.scores.map((s) => (
                <li key={s.id} className="flex justify-between">
                  <span>{s.name}</span>
                  <span className="font-bold tabular-nums">{s.wins}</span>
                </li>
              ))}
            </ol>
          </div>
          <fieldset disabled={!state.isHost || started || busy} className="space-y-1.5">
            <legend className="mb-1.5 text-xs font-semibold text-muted-foreground">
              Battle mode{state.isHost ? "" : " (host chooses)"}
            </legend>
            {MODES.map((o) => (
              <label
                key={o.id}
                className={`block rounded-md border px-2.5 py-1.5 text-xs ${state.mode === o.id ? "border-accent bg-accent/10" : "border-border"}`}
              >
                <input
                  type="radio"
                  name="battle-mode"
                  className="mr-2"
                  checked={state.mode === o.id}
                  onChange={() => void call("mode", { mode: o.id })}
                />
                <span className="font-semibold">{o.name}</span>
                <span className="block text-muted-foreground">{o.text}</span>
              </label>
            ))}
          </fieldset>
          {state.isHost && allDone && (
            <button className={smallButton} disabled={busy} onClick={() => void call("rematch")}>
              Rematch with these teams
            </button>
          )}
        </div>
      </div>

      {mounted && (
        <Sidebar
          open={open}
          anchor={section}
          onClose={() => setOpen(false)}
          title={replay ? `Replay: ${replay.a.name} vs ${replay.b.name}` : "Showdown"}
          actions={
            replay ? (
              <button className={smallButton} onClick={() => setReplay(null)}>
                Back to Showdown
              </button>
            ) : (
              next &&
              !live &&
              (state.ready ? (
                <button
                  className={smallButton}
                  disabled={busy}
                  onClick={() => void call("ready", { ready: false })}
                >
                  Waiting for {nameOf(next)}. Cancel
                </button>
              ) : (
                <button
                  className={goldButton}
                  disabled={busy || !state.connected}
                  onClick={() => void ready()}
                >
                  {busy ? "Checking team…" : `Ready to play ${nameOf(next)}`}
                </button>
              ))
            )
          }
          message={message}
          notice={
            lost && online ? (
              <>
                Showdown isn't connected.
                <button className={smallButton} onClick={() => setLoads((n) => n + 1)}>
                  Reconnect
                </button>
              </>
            ) : null
          }
        >
          <iframe
            key={loads}
            ref={frame}
            title="Pokémon Showdown"
            src={`${SHOWDOWN_URL}/draft.html#${pass}`}
            className={`h-full w-full border-0 bg-background ${replay ? "hidden" : ""}`}
          />
          {replay && (
            <iframe
              title="Battle replay"
              src={`${SHOWDOWN_URL}/replay?m=${replay.id}&t=${pass}`}
              className="h-full w-full border-0 bg-background"
            />
          )}
        </Sidebar>
      )}
    </section>
  );
}

function MatchNote({ m }: { m: BattleMatch }) {
  if (m.status === "done") {
    const winner = m.winner === m.a.id ? m.a.name : m.winner === m.b.id ? m.b.name : null;
    return <span className="text-accent">{winner ? `${winner} won` : "Tie"}</span>;
  }
  if (m.status === "skipped") return <span className="text-muted-foreground">Skipped</span>;
  if (m.status === "waiting") return <span className="text-muted-foreground">Not started</span>;
  return (
    <span className="text-muted-foreground">
      {m.mine || m.canWatch ? "Playing now" : "Playing now. Watch once you've faced both"}
    </span>
  );
}

function JoinForm({
  busy,
  err,
  onJoin,
}: {
  busy: boolean;
  err: string | null;
  onJoin: (password: string) => void;
}) {
  const [password, setPassword] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password.trim()) onJoin(password.trim());
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-wrap items-center gap-3 rounded-xl border border-accent/40 bg-card p-4"
    >
      <div className="mr-auto">
        <h3 className="text-base font-bold">Showdown is on</h3>
        <label htmlFor="showdown-password" className="text-xs text-muted-foreground">
          Enter tonight's password from the host to battle with these teams.
        </label>
        {err && (
          <p role="alert" className="text-xs text-primary">
            {err}
          </p>
        )}
      </div>
      <input
        id="showdown-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete="off"
        className="w-64 max-w-full rounded-md border border-border bg-input px-2.5 py-1.5 text-sm"
      />
      <button type="submit" disabled={busy || !password.trim()} className={goldButton}>
        {busy ? "Joining…" : "Join"}
      </button>
    </form>
  );
}

const STARTED_KEY = "showdown:team";
const WIDTH_KEY = "showdown:width";
const MIN_SITE = 360;
const DEFAULT_SHARE = 0.6;

// Leaves the site a usable strip, or covers it completely.
function fitWidth(wanted: number, windowWidth: number): number {
  if (windowWidth < MIN_SITE * 2) return windowWidth;
  const site = windowWidth - Math.max(MIN_SITE, wanted);
  if (site < MIN_SITE / 2) return windowWidth;
  return Math.round(windowWidth - Math.max(MIN_SITE, site));
}

// Resizable from its left edge, up to the full window. The site shrinks to
// the space beside it (see #site in styles.css).
function Sidebar({
  open,
  anchor,
  onClose,
  title,
  actions,
  message,
  notice,
  children,
}: {
  open: boolean;
  /** Kept at the same height on screen when the site changes width. */
  anchor: { current: HTMLElement | null };
  onClose: () => void;
  title: string;
  actions: ReactNode;
  message: string | null;
  notice: ReactNode;
  children: ReactNode;
}) {
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const [wanted, setWanted] = useState(
    () => Number(localStorage.getItem(WIDTH_KEY)) || window.innerWidth * DEFAULT_SHARE,
  );
  const [dragging, setDragging] = useState(false);
  const width = fitWidth(wanted, windowWidth);
  const full = width >= windowWidth;
  const docked = open && !full;
  const resize = (w: number) => {
    setWanted(w);
    localStorage.setItem(WIDTH_KEY, String(Math.round(w)));
  };

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--dock-width", `${width}px`);
  }, [width]);

  useLayoutEffect(() => {
    if (!docked) return;
    const root = document.documentElement;
    const keepPlace = (change: () => void) => {
      const top = anchor.current?.getBoundingClientRect().top;
      change();
      if (top === undefined || !anchor.current) return;
      const moved = anchor.current.getBoundingClientRect().top - top;
      const scroller = root.dataset.docked ? document.getElementById("site-scroll") : window;
      scroller?.scrollBy({ top: moved, behavior: "instant" });
    };
    keepPlace(() => {
      root.dataset.docked = "true";
    });
    return () =>
      keepPlace(() => {
        delete root.dataset.docked;
      });
  }, [docked, anchor]);

  return createPortal(
    <aside
      aria-hidden={!open}
      inert={!open}
      style={{ width }}
      className={`fixed inset-y-0 right-0 z-50 flex max-w-full border-l border-border bg-background shadow-2xl transition-transform ${open ? "translate-x-0" : "translate-x-full"}`}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Showdown"
        aria-valuenow={width}
        aria-valuemin={MIN_SITE}
        aria-valuemax={windowWidth}
        tabIndex={0}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => dragging && resize(window.innerWidth - e.clientX)}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") resize(width + 40);
          if (e.key === "ArrowRight") resize(width - 40);
        }}
        className="flex w-2.5 shrink-0 cursor-col-resize touch-none items-center justify-center bg-secondary hover:bg-accent/40"
      >
        <span className="h-12 w-1 rounded-full bg-muted-foreground" aria-hidden />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-2 border-b border-border bg-card px-3 py-2">
          <h2 className="mr-auto text-sm font-bold">{title}</h2>
          {actions}
          <button
            className={smallButton}
            onClick={() => resize(full ? windowWidth * DEFAULT_SHARE : windowWidth)}
          >
            {full ? "Shrink" : "Fill screen"}
          </button>
          <button className={smallButton} onClick={onClose}>
            Hide
          </button>
        </header>
        {message && (
          <p role="alert" className="whitespace-pre-line bg-primary/15 px-3 py-1.5 text-xs">
            {message}
          </p>
        )}
        {notice && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 bg-accent/15 px-3 py-1.5 text-xs"
          >
            {notice}
          </div>
        )}
        {/* An iframe would swallow the pointer mid-drag. */}
        <div className={`min-h-0 flex-1 ${dragging ? "pointer-events-none" : ""}`}>{children}</div>
      </div>
    </aside>,
    document.body,
  );
}
