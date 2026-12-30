// Hooks and helpers shared by the two team planners (TeamPlanner for drafts,
// RandomBattlePlanner for Random Battle).

import { useEffect, useState } from "react";
import { fetchMoveInfo, fetchPokemon, type MoveInfo, type PokemonData } from "@/lib/pokeapi";
import { getFormSlugs, type DraftEntry } from "@/lib/draft-engine";

export type MonInfo = { entry: DraftEntry; data: PokemonData | null };

function activeSlugFor(entry: DraftEntry, formIndex: Map<string, number>): string {
  const forms = getFormSlugs(entry);
  const idx = formIndex.get(entry.id) ?? 0;
  return forms[Math.min(idx, forms.length - 1)] ?? entry.slug;
}

export function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Sorts a list of slugs alphabetically by their *displayed* name (not the
// raw slug), so the move dropdown reads in the order actually shown.
export function sortedByDisplay(slugs: string[], toDisplay: (slug: string) => string): string[] {
  return slugs.slice().sort((a, b) => toDisplay(a).localeCompare(toDisplay(b)));
}

// Fetches PokemonData for whichever form of each entry is currently active
// per the shared formIndex map, so toggling a card's Mega badge updates the
// analysis even while the planner is open.
export function useTeamInfo(team: DraftEntry[], formIndex: Map<string, number>): MonInfo[] {
  const [dataMap, setDataMap] = useState<Map<string, PokemonData | null>>(() => new Map());
  const slugs = team.map((e) => activeSlugFor(e, formIndex));
  const slugsKey = slugs.join(",");

  useEffect(() => {
    let alive = true;
    const uniqueSlugs = Array.from(new Set(slugs));
    Promise.all(uniqueSlugs.map(async (s) => [s, await fetchPokemon(s)] as const)).then((pairs) => {
      if (!alive) return;
      setDataMap(new Map(pairs));
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slugsKey]);

  return team.map((entry, i) => ({ entry, data: dataMap.get(slugs[i]) ?? null }));
}

// Fetches type + damage-class info for every currently-filled move slug
// across the given entries, deduped. Moves are shared across many species,
// so this caches well over the course of a session.
export function useMoveInfos(moveSlots: Map<string, string[]>, entries: DraftEntry[]) {
  const [infoMap, setInfoMap] = useState<Map<string, MoveInfo | null>>(() => new Map());
  const allSlugs = Array.from(
    new Set(entries.flatMap((e) => (moveSlots.get(e.id) ?? []).filter(Boolean))),
  );
  const key = allSlugs.slice().sort().join(",");

  useEffect(() => {
    let alive = true;
    Promise.all(allSlugs.map(async (s) => [s, await fetchMoveInfo(s)] as const)).then((pairs) => {
      if (!alive) return;
      setInfoMap(new Map(pairs));
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return infoMap;
}

// The attacking types actually used in the checks for one Pokémon: the
// types of whichever move slots are filled in with a *damaging* move
// (status moves like Swords Dance or Toxic don't attack, so they're
// excluded even though PokéAPI still reports a type for them), plus — only
// if at least one slot is still empty — its own type(s) as a generic
// stand-in, so the planner stays useful before you've filled in real
// coverage moves. Once all 4 slots are set, only the chosen damaging
// moves' types count.
export function attackTypesFor(
  info: MonInfo,
  moveSlots: Map<string, string[]>,
  moveInfos: Map<string, MoveInfo | null>,
): string[] {
  const slots = moveSlots.get(info.entry.id) ?? ["", "", "", ""];
  const filled = slots.filter(Boolean);
  const filledTypes = filled
    .map((slug) => moveInfos.get(slug))
    .filter((m): m is MoveInfo => !!m && m.isDamaging)
    .map((m) => m.type);
  const anyEmpty = slots.some((s) => !s);
  const ownTypes = info.data?.types ?? [];
  const combined = anyEmpty ? [...filledTypes, ...ownTypes] : filledTypes;
  return Array.from(new Set(combined));
}

export function cellColorClass(mult: number): string {
  // "good" always means good for the attacker here (super effective);
  // callers relabel the axes, but the color always reads offense-first.
  const goodness = Math.log2(Math.max(mult, 0.0001));
  if (mult === 0) return "bg-primary text-white";
  if (goodness >= 2) return "bg-chart-2 text-white";
  if (goodness >= 1) return "bg-chart-2/50";
  if (goodness <= -2) return "bg-primary text-white";
  if (goodness <= -1) return "bg-primary/50";
  return "bg-muted";
}

export function cellLabel(mult: number): string {
  if (mult === 0) return "0";
  if (mult === 0.25) return "¼";
  if (mult === 0.5) return "½";
  if (mult === 1) return "1";
  if (mult === 2) return "2";
  if (mult === 4) return "4";
  return String(mult);
}
