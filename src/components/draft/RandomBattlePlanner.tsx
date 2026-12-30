import { useEffect, useMemo, useState } from "react";
import { getFormOptions, type Config, type DraftEntry } from "@/lib/draft-engine";
import { calcSpecies, dealtForm, speedTiersFor } from "@/lib/random-battle";
import { fetchPokemonIds, smallSpriteUrl } from "@/lib/pokeapi";
import { topSet, type PasteSet } from "@/lib/showdown-paste";
import { matchAbilitySlug, matchMoveSlug } from "@/lib/champions-data";
import {
  computeStatAtL50,
  natureMultiplier,
  slugToMoveName,
  SP_MAX_PER_STAT,
} from "@/lib/calc-adapter";
import { ALL_TYPES, defenseMatchup, prettyAbilityName, typeEffectiveness } from "@/lib/type-chart";
import { TierBadge } from "./TierBadge";
import { TypeBadge } from "./TypeBadge";
import type { ResultsPlayer } from "./ResultsGrid";
import {
  attackTypesFor,
  cellColorClass,
  cellLabel,
  sortedByDisplay,
  useMoveInfos,
  useTeamInfo,
  type MonInfo,
} from "./planner-shared";

// Team planner for Random Battle. Nobody chose these mons, so it answers
// "what did I get and how do I play it" from the first render: sets start
// from ladder data, and every view covers the whole team at once. It works
// with a single (still hidden) team; matchups appear after the reveal.

type Tab = "defense" | "offense" | "speed" | "matchup";

type Mon = {
  entry: DraftEntry;
  name: string;
  sprite: string | null;
  types: string[];
  baseSpeed: number;
  abilities: string[];
  ability: string;
  learnable: string[];
  moves: string[];
  /** Types this mon attacks with, after Pixilate-style abilities. */
  attackTypes: string[];
  /** Ladder set, when there is one. */
  set: PasteSet | null;
};

const EMPTY_MOVES = ["", "", "", ""];

// Abilities that turn Normal moves into another type.
const NORMAL_CONVERTERS: Record<string, string> = {
  pixilate: "fairy",
  aerilate: "flying",
  refrigerate: "ice",
  galvanize: "electric",
  dragonize: "dragon",
};

// Ladder sets for every entry in view. Missing key = still loading.
function useLadderSets(entries: DraftEntry[]): Map<string, PasteSet> {
  const [sets, setSets] = useState<Map<string, PasteSet>>(() => new Map());
  const key = entries.map((e) => e.id).join(",");
  useEffect(() => {
    let alive = true;
    void Promise.all(
      entries.map(async (e) => [e.id, await topSet(e).catch((): PasteSet => ({}))] as const),
    ).then((pairs) => {
      if (alive) setSets((prev) => new Map([...prev, ...pairs]));
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return sets;
}

/** Damage multiplier a mon takes from a type, with its chosen ability. */
function taken(attackType: string, mon: Mon): number {
  const { base, adjustments } = defenseMatchup(attackType, mon.types, [mon.ability]);
  return adjustments[0]?.multiplier ?? base;
}

function speedOf(mon: Mon): { ladder: number | null; max: number } {
  const { sp, nature } = mon.set ?? {};
  return {
    ladder: sp
      ? computeStatAtL50(mon.baseSpeed, sp.spe, false, natureMultiplier(nature ?? undefined, "spe"))
      : null,
    max: computeStatAtL50(mon.baseSpeed, SP_MAX_PER_STAT, false, 1.1),
  };
}

export function RandomBattlePlanner({
  players,
  selfId,
  formIndex,
  config,
}: {
  players: ResultsPlayer[];
  selfId: string | null;
  formIndex: Map<string, number>;
  config: Config;
}) {
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<Tab>("defense");
  const teams = players.filter((p) => p.team.length > 0);
  const [viewedId, setViewedId] = useState<string | null>(null);
  const [rivalId, setRivalId] = useState<string | null>(null);
  // The user's own edits; anything untouched follows the ladder set.
  const [moveEdits, setMoveEdits] = useState<Map<string, string[]>>(() => new Map());
  const [abilityEdits, setAbilityEdits] = useState<Map<string, string>>(() => new Map());

  const viewed =
    teams.find((p) => p.id === viewedId) ?? teams.find((p) => p.id === selfId) ?? teams[0];
  const rivals = teams.filter((p) => p.id !== viewed?.id);
  const rival = rivals.find((p) => p.id === rivalId) ?? rivals[0];

  const entries = [...(viewed?.team ?? []), ...(rival?.team ?? [])];
  const infos = useTeamInfo(entries, formIndex);
  const sets = useLadderSets(entries);

  const slots = new Map(
    infos.map(({ entry, data }) => {
      const ladder = (sets.get(entry.id)?.moves ?? [])
        .map((m) => matchMoveSlug(m, data?.moves ?? []))
        .filter((m): m is string => !!m);
      return [
        entry.id,
        moveEdits.get(entry.id) ?? EMPTY_MOVES.map((_, i) => ladder[i] ?? ""),
      ] as const;
    }),
  );
  const moveInfos = useMoveInfos(slots, entries);

  function toMon(info: MonInfo): Mon {
    const { entry, data } = info;
    const form = getFormOptions(entry)[formIndex.get(entry.id) ?? 0];
    const slug = form?.slug ?? entry.slug;
    const calc = calcSpecies(slug);
    const types = data?.types ?? (calc?.types ?? []).map((t) => t.toLowerCase());
    const abilities = data?.abilities ?? [];
    const set = sets.get(entry.id) ?? null;
    // Edits are kept per form: a Mega's ability isn't its base form's.
    const edited = abilityEdits.get(slug + entry.id);
    const ability =
      edited ??
      (set?.ability ? matchAbilitySlug(set.ability, abilities) : null) ??
      abilities[0] ??
      "";
    const withTypes: MonInfo = data ? info : { entry, data: null };
    const own = attackTypesFor(withTypes, slots, moveInfos);
    const raw = own.length > 0 || data ? own : types;
    const convertTo = NORMAL_CONVERTERS[ability];
    return {
      entry,
      name: form?.name ?? entry.name,
      sprite: (entry.shiny ? data?.shinySprite : null) ?? data?.sprite ?? null,
      types,
      baseSpeed: data?.stats.speed ?? calc?.speed ?? 0,
      abilities,
      ability,
      learnable: data?.moves ?? [],
      moves: slots.get(entry.id) ?? EMPTY_MOVES,
      attackTypes: Array.from(
        new Set(raw.map((t) => (convertTo && t === "normal" ? convertTo : t))),
      ),
      set,
    };
  }

  if (!viewed) return null;

  const mons = infos.slice(0, viewed.team.length).map(toMon);
  const rivalMons = infos.slice(viewed.team.length).map(toMon);
  const setsLoading = viewed.team.some((e) => !sets.has(e.id));

  const setMove = (mon: Mon, i: number, slug: string) =>
    setMoveEdits((m) =>
      new Map(m).set(
        mon.entry.id,
        mon.moves.map((v, j) => (j === i ? slug : v)),
      ),
    );
  const setAbility = (mon: Mon, ability: string) => {
    const slug = getFormOptions(mon.entry)[formIndex.get(mon.entry.id) ?? 0]?.slug;
    setAbilityEdits((m) => new Map(m).set((slug ?? mon.entry.slug) + mon.entry.id, ability));
  };

  const tabs: { id: Tab; label: string }[] = [
    { id: "defense", label: "Defense" },
    { id: "offense", label: "Offense" },
    { id: "speed", label: "Speed" },
    { id: "matchup", label: "Matchup" },
  ];

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left hover:bg-secondary/40"
      >
        <span>
          <span className="block text-base font-bold">Team planner</span>
          <span className="block text-xs text-muted-foreground">
            Weaknesses, coverage and speed for the team you were dealt
          </span>
        </span>
        <span className={`text-accent transition-transform ${open ? "rotate-180" : ""}`}>▾</span>
      </button>

      {open && (
        <div className="space-y-5 border-t border-border p-4">
          {teams.length > 1 && (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Team to plan">
              {teams.map((p) => (
                <Pill key={p.id} active={p.id === viewed.id} onClick={() => setViewedId(p.id)}>
                  {p.label}
                  {p.id === selfId && p.label !== "You" ? " (you)" : ""}
                </Pill>
              ))}
            </div>
          )}

          <div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {mons.map((m) => (
                <SetCard key={m.entry.id} mon={m} setMove={setMove} setAbility={setAbility} />
              ))}
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">
              {setsLoading
                ? "Loading ladder sets…"
                : "Moves and abilities start from the most-used Champions Doubles set where one exists. Change them and everything below updates."}
            </p>
          </div>

          <Summary mons={mons} />

          <div>
            <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="Planner view">
              {tabs.map((t) => (
                <Pill key={t.id} active={tab === t.id} onClick={() => setTab(t.id)}>
                  {t.label}
                </Pill>
              ))}
            </div>
            {tab === "defense" && <DefenseTable mons={mons} />}
            {tab === "offense" && <OffenseView mons={mons} />}
            {tab === "speed" && <SpeedView mons={mons} config={config} />}
            {tab === "matchup" &&
              (rival ? (
                <div className="space-y-4">
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    {viewed.label} against
                    <select
                      value={rival.id}
                      onChange={(e) => setRivalId(e.target.value)}
                      className="rounded-md border border-border bg-input px-2 py-1 text-xs text-foreground"
                    >
                      {rivals.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="grid gap-6 lg:grid-cols-2">
                    <MatchupTable
                      title={`${viewed.label} attacking`}
                      attackers={mons}
                      defenders={rivalMons}
                    />
                    <MatchupTable
                      title={`${rival.label} attacking`}
                      attackers={rivalMons}
                      defenders={mons}
                    />
                  </div>
                </div>
              ) : (
                <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                  There is no other team to compare yet. Matchups open up once the host reveals
                  every team.
                </p>
              ))}
          </div>
        </div>
      )}
    </section>
  );
}

function Pill({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-md border px-3 py-1.5 text-xs font-semibold ${
        active
          ? "border-accent bg-accent text-accent-foreground"
          : "border-border bg-background/40 hover:bg-secondary"
      }`}
    >
      {children}
    </button>
  );
}

function Sprite({ mon, className = "h-9 w-9" }: { mon: Mon; className?: string }) {
  return mon.sprite ? (
    <img
      src={mon.sprite}
      alt={mon.name}
      title={mon.name}
      className={`${className} object-contain`}
    />
  ) : (
    <span
      title={mon.name}
      className={`${className} flex items-center justify-center overflow-hidden text-[9px]`}
    >
      {mon.name.slice(0, 6)}
    </span>
  );
}

function SetCard({
  mon,
  setMove,
  setAbility,
}: {
  mon: Mon;
  setMove: (mon: Mon, i: number, slug: string) => void;
  setAbility: (mon: Mon, ability: string) => void;
}) {
  const options = useMemo(() => sortedByDisplay(mon.learnable, slugToMoveName), [mon.learnable]);
  const field = "w-full min-w-0 rounded-md border border-border bg-input px-1.5 py-1 text-[11px]";
  return (
    <div className="rounded-lg border border-border bg-background/40 p-2.5">
      <div className="flex items-center gap-2">
        <Sprite mon={mon} className="h-12 w-12 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <TierBadge points={mon.entry.points} />
            <span className="truncate text-sm font-bold" title={mon.name}>
              {mon.name}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap gap-1">
            {mon.types.map((t) => (
              <TypeBadge key={t} type={t} />
            ))}
          </div>
        </div>
      </div>
      <select
        aria-label={`${mon.name} ability`}
        value={mon.ability}
        onChange={(e) => setAbility(mon, e.target.value)}
        disabled={mon.abilities.length < 2}
        className={`${field} mt-2`}
      >
        {mon.abilities.length === 0 && <option value="">Ability unknown</option>}
        {mon.abilities.map((a) => (
          <option key={a} value={a}>
            {prettyAbilityName(a)}
          </option>
        ))}
      </select>
      <div className="mt-1 grid grid-cols-2 gap-1">
        {mon.moves.map((mv, i) => (
          <select
            key={i}
            aria-label={`${mon.name} move ${i + 1}`}
            value={mv}
            onChange={(e) => setMove(mon, i, e.target.value)}
            className={field}
          >
            <option value="">No move</option>
            {options.map((s) => (
              <option key={s} value={s}>
                {slugToMoveName(s)}
              </option>
            ))}
          </select>
        ))}
      </div>
    </div>
  );
}

function defenseRows(mons: Mon[]) {
  return ALL_TYPES.map((type) => {
    const mults = mons.map((m) => taken(type, m));
    return {
      type,
      mults,
      weak: mults.filter((x) => x > 1).length,
      resist: mults.filter((x) => x < 1).length,
    };
  });
}

function offenseRows(mons: Mon[]) {
  return ALL_TYPES.map((type) => ({
    type,
    hitters: mons.filter((m) => m.attackTypes.some((a) => typeEffectiveness(a, [type]) > 1)),
  }));
}

// The two things worth knowing before reading any table.
function Summary({ mons }: { mons: Mon[] }) {
  const threats = defenseRows(mons)
    .filter((r) => r.weak >= 2 && r.weak > r.resist)
    .sort((a, b) => b.weak - b.resist - (a.weak - a.resist));
  const gaps = offenseRows(mons).filter((r) => r.hitters.length === 0);
  return (
    <dl className="grid gap-3 rounded-lg bg-background/40 p-3 sm:grid-cols-2">
      <div>
        <dt className="mb-1.5 text-xs font-semibold">Weak to</dt>
        <dd className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
          {threats.length === 0
            ? "No type threatens more of the team than resists it."
            : threats.map((r) => (
                <span key={r.type} className="inline-flex items-center gap-1">
                  <TypeBadge type={r.type.toLowerCase()} />
                  {r.weak} weak, {r.resist} resist
                </span>
              ))}
        </dd>
      </div>
      <div>
        <dt className="mb-1.5 text-xs font-semibold">Can't hit super effectively</dt>
        <dd className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
          {gaps.length === 0
            ? "Every type is covered."
            : gaps.map((r) => <TypeBadge key={r.type} type={r.type.toLowerCase()} />)}
        </dd>
      </div>
    </dl>
  );
}

function DefenseTable({ mons }: { mons: Mon[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full max-w-3xl border-separate border-spacing-0.5 text-center text-xs tabular-nums">
        <thead>
          <tr>
            <th className="text-left text-[11px] font-semibold text-muted-foreground">
              Attacking type
            </th>
            {mons.map((m) => (
              <th key={m.entry.id}>
                <Sprite mon={m} className="mx-auto h-9 w-9" />
              </th>
            ))}
            <th className="px-1 text-[11px] font-semibold text-muted-foreground">Weak</th>
            <th className="px-1 text-[11px] font-semibold text-muted-foreground">Resist</th>
          </tr>
        </thead>
        <tbody>
          {defenseRows(mons).map((r) => (
            <tr key={r.type}>
              <th className="text-left">
                <TypeBadge type={r.type.toLowerCase()} />
              </th>
              {r.mults.map((x, i) => (
                <td
                  key={mons[i].entry.id}
                  title={`${r.type} on ${mons[i].name}: ${x}x`}
                  className={`h-7 min-w-9 rounded font-bold ${
                    x >= 4
                      ? "bg-primary text-white"
                      : x > 1
                        ? "bg-primary/50"
                        : x === 0
                          ? "bg-chart-2 text-white"
                          : x < 1
                            ? "bg-chart-2/50"
                            : "bg-muted/40 text-muted-foreground"
                  }`}
                >
                  {x === 1 ? "" : cellLabel(x)}
                </td>
              ))}
              <td className={r.weak > r.resist ? "font-bold text-primary" : ""}>{r.weak}</td>
              <td>{r.resist}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OffenseView({ mons }: { mons: Mon[] }) {
  return (
    <>
      <ul className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
        {offenseRows(mons).map((r) => (
          <li
            key={r.type}
            className="flex min-h-11 items-center gap-2 rounded-md bg-background/40 px-2 py-1"
          >
            <span className="w-20 shrink-0">
              <TypeBadge type={r.type.toLowerCase()} />
            </span>
            {r.hitters.length === 0 ? (
              <span className="text-xs text-primary">Nobody</span>
            ) : (
              <span className="flex flex-wrap">
                {r.hitters.map((m) => (
                  <Sprite key={m.entry.id} mon={m} className="h-8 w-8" />
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-muted-foreground">
        Who hits each type super effectively. Status moves don't count, and a Pokémon with an empty
        move slot is assumed to have moves of its own types.
      </p>
    </>
  );
}

function SpeedView({ mons, config }: { mons: Mon[]; config: Config }) {
  const [all, setAll] = useState(false);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Speed list">
        <Pill active={!all} onClick={() => setAll(false)}>
          This team
        </Pill>
        <Pill active={all} onClick={() => setAll(true)}>
          All Pokémon
        </Pill>
      </div>
      {all ? <AllSpeeds mons={mons} config={config} /> : <TeamSpeeds mons={mons} />}
    </div>
  );
}

// Every mon that could be dealt, by base Speed, with this team marked.
function AllSpeeds({ mons, config }: { mons: Mon[]; config: Config }) {
  const [query, setQuery] = useState("");
  const [ids, setIds] = useState<Record<string, number>>({});
  useEffect(() => {
    let alive = true;
    void fetchPokemonIds().then((r) => alive && setIds(r));
    return () => {
      alive = false;
    };
  }, []);
  const tiers = useMemo(() => speedTiersFor(config), [config]);
  const mine = new Set(mons.map((m) => dealtForm(m.entry).slug));
  const q = query.trim().toLowerCase();
  const shown = tiers
    .map((t) => ({ ...t, mons: t.mons.filter((m) => m.name.toLowerCase().includes(q)) }))
    .filter((t) => t.mons.length > 0);
  const head = "sticky top-0 z-10 bg-card px-2 py-1.5 font-semibold";
  return (
    <div>
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search Pokémon"
        aria-label="Search Pokémon"
        className="mb-2 w-full rounded-md border border-border bg-input px-3 py-1.5 text-sm sm:w-64"
      />
      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          No Pokémon match that name.
        </p>
      ) : (
        <div className="max-h-[70vh] overflow-auto rounded-lg border border-border">
          <table className="w-full text-right text-xs tabular-nums">
            <thead className="text-[11px] text-muted-foreground">
              <tr>
                <th className={head}>Base</th>
                <th className={head}>Max</th>
                <th className={head}>Neutral</th>
                <th className={head}>None</th>
                <th className={`${head} w-full text-left`}>Pokémon</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((t) => (
                <tr key={t.speed} className="border-t border-border">
                  <td className="px-2 text-sm font-bold">{t.speed}</td>
                  <td className="px-2">{computeStatAtL50(t.speed, SP_MAX_PER_STAT, false, 1.1)}</td>
                  <td className="px-2">{computeStatAtL50(t.speed, SP_MAX_PER_STAT, false)}</td>
                  <td className="px-2">{computeStatAtL50(t.speed, 0, false)}</td>
                  <td className="p-1.5">
                    <ul className="flex flex-wrap gap-1 text-left">
                      {t.mons.map((m) => (
                        <li
                          key={m.slug}
                          className={`flex items-center gap-1 rounded-md pr-2 ${
                            mine.has(m.slug)
                              ? "bg-accent font-bold text-accent-foreground"
                              : "bg-background/40"
                          }`}
                        >
                          <span className="h-8 w-8 shrink-0">
                            {ids[m.slug] && (
                              <img
                                src={smallSpriteUrl(ids[m.slug])}
                                alt=""
                                loading="lazy"
                                className="h-full w-full object-contain"
                              />
                            )}
                          </span>
                          {m.name}
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-[11px] text-muted-foreground">
        Level 50 Speed. Max is full investment with a Speed-raising nature, Neutral is full
        investment without one, None is no investment. This team is highlighted.
      </p>
    </div>
  );
}

function TeamSpeeds({ mons }: { mons: Mon[] }) {
  const rows = mons
    .map((mon) => ({ mon, ...speedOf(mon) }))
    .sort((a, b) => (b.ladder ?? b.max) - (a.ladder ?? a.max));
  return (
    <div className="overflow-x-auto">
      <table className="w-full max-w-3xl text-right text-xs tabular-nums">
        <thead className="text-[11px] text-muted-foreground">
          <tr>
            <th className="py-1 text-left font-semibold">Pokémon</th>
            <th className="px-2 font-semibold">Base</th>
            <th className="px-2 font-semibold">Ladder set</th>
            <th className="px-2 font-semibold">In Tailwind</th>
            <th className="px-2 font-semibold">Maximum</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ mon, ladder, max }) => (
            <tr key={mon.entry.id} className="border-t border-border">
              <td className="py-1">
                <span className="flex items-center gap-2 text-left text-sm">
                  <Sprite mon={mon} className="h-8 w-8 shrink-0" />
                  {mon.name}
                </span>
              </td>
              <td className="px-2">{mon.baseSpeed}</td>
              <td className="px-2 text-sm font-bold">{ladder ?? "–"}</td>
              <td className="px-2">{(ladder ?? max) * 2}</td>
              <td className="px-2">{max}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-[11px] text-muted-foreground">
        Level 50. Ladder set uses the most common stat points and nature; Maximum is full Speed
        investment with a Speed-raising nature. Tailwind doubles the ladder value, or the maximum
        when there is no ladder set. In Trick Room, read the list from the bottom up.
      </p>
    </div>
  );
}

function MatchupTable({
  title,
  attackers,
  defenders,
}: {
  title: string;
  attackers: Mon[];
  defenders: Mon[];
}) {
  return (
    <div className="overflow-x-auto">
      <h4 className="mb-1 text-sm font-bold">{title}</h4>
      <table className="border-separate border-spacing-1 text-center text-xs font-bold tabular-nums">
        <thead>
          <tr>
            <th />
            {defenders.map((d) => (
              <th key={d.entry.id}>
                <Sprite mon={d} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {attackers.map((a) => (
            <tr key={a.entry.id}>
              <th>
                <Sprite mon={a} />
              </th>
              {defenders.map((d) => {
                if (a.attackTypes.length === 0) {
                  return (
                    <td
                      key={d.entry.id}
                      title={`${a.name} has no attacking moves`}
                      className="h-10 w-10 rounded bg-muted/40 text-muted-foreground"
                    >
                      –
                    </td>
                  );
                }
                const best = Math.max(...a.attackTypes.map((t) => taken(t, d)));
                return (
                  <td
                    key={d.entry.id}
                    title={`${a.name} into ${d.name}: ${best}x`}
                    className={`h-10 w-10 rounded ${cellColorClass(best)}`}
                  >
                    {cellLabel(best)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
