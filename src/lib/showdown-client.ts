// Talks to the private Showdown battle server (the separate showdown-host
// project). Off unless a server address is configured: in development it
// looks for one on this computer; the live site shows nothing.

const URL_FROM_ENV = import.meta.env.VITE_SHOWDOWN_URL as string | undefined;
export const SHOWDOWN_URL: string | null =
  URL_FROM_ENV?.replace(/\/$/, "") || (import.meta.env.DEV ? "http://127.0.0.1:8787" : null);

export type BattleMode = "pick4" | "blind6";
export type BattleMatch = {
  id: number;
  round: number;
  a: { id: string; name: string };
  b: { id: string; name: string };
  status: "waiting" | "playing" | "done" | "skipped";
  winner: string | null;
  mine: boolean;
  /** Only sent when you're allowed into the battle. */
  roomid: string | null;
  canWatch: boolean;
  canReplay: boolean;
};
export type BattleState = {
  drafting: boolean;
  draftNo: number;
  draftKey: string | null;
  mode: BattleMode;
  isHost: boolean;
  inDraft: boolean;
  ready: boolean;
  hasTeam: boolean;
  error: string | null;
  name: string;
  connected: boolean;
  teamFormat: string;
  paste: string | null;
  players: { id: string; name: string; ready: boolean; playing: boolean }[];
  matches: BattleMatch[];
  scores: { id: string; name: string; wins: number }[];
};

export class ShowdownError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function showdownOnline(): Promise<boolean> {
  if (!SHOWDOWN_URL) return false;
  try {
    const res = await fetch(`${SHOWDOWN_URL}/api/ping`, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function showdownCall<T = BattleState>(
  route: string,
  body: Record<string, unknown> = {},
  token?: string | null,
): Promise<T> {
  const res = await fetch(`${SHOWDOWN_URL}/api/${route}`, {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string | null };
  if (!res.ok) throw new ShowdownError(json.error ?? "Showdown isn't responding.", res.status);
  return json;
}

const passKey = (code: string) => `showdown:pass:${code}`;
export const loadPass = (code: string) => sessionStorage.getItem(passKey(code));
export function savePass(code: string, token: string | null) {
  if (token) sessionStorage.setItem(passKey(code), token);
  else sessionStorage.removeItem(passKey(code));
}

/** Proves it's the same browser when a player reloads and re-enters. */
export function seatSecret(): string {
  const key = "showdown:seat";
  let s = localStorage.getItem(key);
  if (!s) {
    s = crypto.randomUUID();
    localStorage.setItem(key, s);
  }
  return s;
}

/** Sends a request to the embedded Showdown page and waits for its answer. */
export function askShowdown<T = { ok: true }>(
  frame: HTMLIFrameElement | null,
  message: Record<string, unknown>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const target = frame?.contentWindow;
    if (!target || !SHOWDOWN_URL) return reject(new Error("Showdown isn't open."));
    const id = crypto.randomUUID();
    const origin = new URL(SHOWDOWN_URL).origin;
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error("Showdown is still loading. Try again in a moment."));
    }, 4000);
    const onMessage = (e: MessageEvent) => {
      if (e.source !== target || e.origin !== origin || e.data?.draft !== id) return;
      done();
      if (e.data.error) reject(new Error(e.data.error));
      else resolve(e.data as T);
    };
    window.addEventListener("message", onMessage);
    target.postMessage({ ...message, draft: id }, origin);
  });
}
