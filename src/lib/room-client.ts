import { supabase } from "@/integrations/supabase/client";
import type { Config, DraftEntry } from "@/lib/draft-engine";

const DEVICE_KEY = "draft:deviceId";

export function getDeviceId(): string {
  if (typeof window === "undefined") return crypto.randomUUID();
  let id = window.localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = crypto.randomUUID();
    window.localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

export function generateRoomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no confusing chars
  let s = "";
  for (let i = 0; i < 5; i++) {
    s += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return s;
}

export type AuctionState = {
  /** Random Battle: the shared point total every hidden team was dealt to;
   * seq bumps on every (re)deal so clients refetch their own team. */
  random?: { points: number; seq: number } | null;
  /** Entry ids still waiting to be auctioned, in order. */
  queue?: string[];
  /** Entry id currently on the block, or null between auctions. */
  current?: string | null;
  /** Highest bid so far; 0 = no bids yet. */
  bid?: number;
  /** Player holding the highest bid. */
  bidder?: string | null;
  /** Remaining budget per player id. */
  money?: Record<string, number>;
  /** Set when an overdraft win is waiting for the winner to release a mon. */
  pending_swap?: { player: string; won: string } | null;
  /** True while a wheel-spin reveal plays (a sealed-bid double tie); the
   * next mon won't open until any client acks it. */
  pending_reveal?: boolean | null;
  /** Players who have folded on the current mon (cleared each new mon). */
  folded?: string[];
  /** How the previous mon left the block — drives client animations. */
  last?: {
    entry: string;
    player: string | null;
    price: number;
    /** Won on the wheel (sealed-bid double tie). */
    random: boolean;
    /** Nobody bid: it went to the unsold pile. */
    skipped: boolean;
    /** Taken for free in the leftover draft. */
    leftover?: boolean;
    /** Sealed mode: every bid in the deciding round, revealed (0 = pass). */
    bids?: Record<string, number> | null;
    /** Sealed mode: 1, or 2 when it went to a tiebreak. */
    round?: number;
    /** Wheel spins: the tied players the wheel chose between. */
    candidates?: string[] | null;
  } | null;
  /** Bumps on every resolution so clients can detect state transitions. */
  seq?: number;
  /** When a rival's max bid will answer the current bid (ISO time). The
   * answer is deliberately delayed a beat so the overruled bid is seen;
   * clients call settle_proxy once it's due. */
  proxy_due?: string | null;
  /** Mons nobody bid on; drafted for free in the leftover phase. */
  unsold?: string[];
  /** "leftover" once the queue is done and slots remain; null while bidding. */
  phase?: "leftover" | null;
  /** Leftover draft: the pick order, fixed when the phase starts (most money
   * > fewest mons > random); each round repeats it minus full teams. */
  leftover_order?: string[];
  /** Leftover draft: who picks next, in order, for the current round. */
  leftover_queue?: string[];
  /** Sealed mode: players who have submitted a bid this round (amounts hidden). */
  submitted?: string[];
  /** Sealed mode: 1 normally, 2 during a tiebreak. */
  round?: number;
  /** Sealed tiebreak: the only players allowed to bid. */
  tied?: string[] | null;
  /** Sealed tiebreak: the tied amount, i.e. the minimum tiebreak bid. */
  sealed_min?: number;
  /** Sealed tiebreak: what the first round looked like. */
  tie?: {
    entry: string;
    amount: number;
    players: string[];
    bids: Record<string, number>;
  } | null;
};

export type RoomRow = {
  code: string;
  host_id: string;
  config: Config;
  status: "lobby" | "drafting" | "finished";
  pool: DraftEntry[];
  picks: { entryId: string; playerId: string }[];
  player_order: string[];
  host_override: boolean;
  /** Absolute server-time deadline for the host's teambuilding timer, or
   * null if no timer is running. Every client derives its own countdown
   * from this shared anchor (see useRoom's realtime subscription), rather
   * than trusting each client's own clock for anything but rendering. */
  timer_ends_at: string | null;
  /** Original length of the current timer, for a progress bar. Null when
   * no timer is running. */
  timer_duration_seconds: number | null;
  /** Auction-mode state (empty object outside auction mode). */
  auction: AuctionState;
  /** Deadline of the auction currently on the block, or null. */
  auction_ends_at: string | null;
};

export type RoomPlayerRow = {
  room_code: string;
  player_id: string;
  username: string;
  joined_at: string;
};

export type RoomAction =
  | { type: "create"; config: Config; username: string }
  | { type: "join"; username: string }
  | { type: "leave" }
  | { type: "update_config"; config: Config }
  | { type: "set_order"; order: string[] }
  | { type: "kick"; player_id: string }
  | { type: "toggle_override"; value?: boolean }
  | { type: "begin"; pool: DraftEntry[] }
  | { type: "undo" }
  | { type: "redraft"; pool: DraftEntry[] }
  | { type: "cancel" }
  | { type: "set_timer"; seconds: number | null }
  | { type: "bid"; amount: number }
  /** Hidden max bid (proxy bidding); 0 clears it. */
  | { type: "set_max"; amount: number }
  /** Sealed mode: your one hidden bid for this round; 0 = pass. */
  | { type: "sealed_bid"; amount: number }
  /** Your own hidden max / sealed bid for the mon on the block. */
  | { type: "my_bids" }
  /** Apply a pending max-bid answer once auction.proxy_due has passed. */
  | { type: "settle_proxy" }
  | { type: "leftover_pick"; entryId: string }
  | { type: "fold" }
  | { type: "resolve_auction" }
  | { type: "ack_reveal" }
  | { type: "swap_out"; entryId: string }
  | { type: "pick"; entryId: string; forPlayer?: string }
  /** Random Battle (host): deal hidden teams from these candidates. */
  | {
      type: "rb_deal";
      candidates: {
        entry: DraftEntry;
        points: number;
        types: string[];
        weak: string[];
        dweak: string[];
      }[];
    }
  /** Random Battle: your own hidden team. */
  | { type: "rb_my_team" }
  /** Random Battle (host): show every team to everyone. */
  | { type: "rb_reveal" };

export async function applyRoomAction(code: string, playerId: string, action: RoomAction) {
  const { data, error } = await supabase.rpc("apply_room_action", {
    _code: code.toUpperCase(),
    _player_id: playerId,
    _action: action as never,
  });
  if (error) throw error;
  return data;
}

export async function fetchRoom(code: string): Promise<RoomRow | null> {
  const { data, error } = await supabase.rpc("get_room", { _code: code.toUpperCase() });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  return row ? (row as unknown as RoomRow) : null;
}

export async function fetchRoomPlayers(code: string): Promise<RoomPlayerRow[]> {
  const { data, error } = await supabase.rpc("get_room_players", { _code: code.toUpperCase() });
  if (error) throw error;
  return (data ?? []) as RoomPlayerRow[];
}
