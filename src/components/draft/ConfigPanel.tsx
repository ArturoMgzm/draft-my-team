import { PoolPicker } from "./PoolPicker";
import { DEFAULT_REGULATION_ID, REGULATIONS } from "@/lib/regulations/registry";
import {
  type Config,
  type DraftMode,
  type MegaMode,
  type PickOrder,
  type RevealMode,
  DEFAULT_CONFIG,
  computeMegaMax,
  computeOverCapacity,
  remapPoolIdsForForms,
} from "@/lib/draft-engine";
import {
  RB_DEFAULT_MAX,
  RB_DEFAULT_MIN,
  RB_HIGHEST_POINTS,
  RB_LOWEST_POINTS,
  rbPointRange,
} from "@/lib/random-battle";
import { useEffect, useState } from "react";

export { DEFAULT_CONFIG };

export function ConfigPanel({
  cfg,
  setCfg,
  onStart,
  startLabel = "Roll Pool & Start Draft",
  readonly = false,
  hideStart = false,
  startDisabledReason,
  multiplayer = false,
}: {
  cfg: Config;
  setCfg: (updater: (c: Config) => Config) => void;
  onStart?: () => void;
  startLabel?: string;
  readonly?: boolean;
  hideStart?: boolean;
  startDisabledReason?: string | null;
  /** Auction mode is only meaningful with multiple live players, so its
   * settings only render in multiplayer lobbies. */
  multiplayer?: boolean;
}) {
  const totalNeeded = cfg.players * 6 + cfg.extras;
  const megaMax = computeMegaMax(cfg, totalNeeded);
  const mode = multiplayer ? (cfg.draftMode ?? "standard") : "standard";
  const isRandom = mode === "random";
  const points = rbPointRange(cfg);
  // Random Battle deals from the tier list, not a rolled pool.
  const overCapacity = !isRandom && computeOverCapacity(cfg);
  const isAuction = mode === "auction";
  const isSealed = mode === "sealed";
  const isBidding = isAuction || isSealed;

  useEffect(() => {
    if (!readonly && cfg.megas > megaMax) setCfg((c) => ({ ...c, megas: megaMax }));
  }, [cfg.megas, megaMax, readonly, setCfg]);

  return (
    <section className="space-y-4 rounded-2xl border border-border bg-card p-6 shadow-lg">
      <div>
        <h2 className="text-lg font-bold">Draft Configuration</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          {isRandom
            ? `A hidden team of 6 for each of the ${cfg.players} players.`
            : `Shared pool of ${totalNeeded} Pokémon (${cfg.players * 6} slots + ${cfg.extras} extras).`}
        </p>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Regulation
        </span>
        <select
          disabled={readonly}
          value={cfg.regulation ?? DEFAULT_REGULATION_ID}
          onChange={(e) => {
            const regulation = e.target.value;
            setCfg((c) => ({
              // A custom pool holds entry ids from the old regulation, which
              // may not exist in the new one — clear it so the picker starts
              // fresh rather than silently carrying invalid selections.
              ...c,
              regulation,
              customPool: c.regulation === regulation ? c.customPool : [],
            }));
          }}
          className="h-11 rounded-xl border border-border bg-input px-3 text-sm font-semibold outline-none"
        >
          <optgroup label="Current">
            {REGULATIONS.filter((r) => r.status === "current").map((r) => (
              <option key={r.id} value={r.id}>
                {r.longName}
              </option>
            ))}
          </optgroup>
          {REGULATIONS.some((r) => r.status === "legacy") && (
            <optgroup label="Past regulations">
              {REGULATIONS.filter((r) => r.status === "legacy").map((r) => (
                <option key={r.id} value={r.id}>
                  {r.longName}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <span className="text-[11px] text-muted-foreground">
          Past regulations stay available to replay anytime.
        </span>
      </label>

      <fieldset disabled={readonly} className="grid gap-4 sm:grid-cols-2">
        {multiplayer ? (
          // In a room the count is whoever has joined — not something to type.
          <div className="flex flex-col gap-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Players
            </span>
            <div className="flex h-12 items-center justify-center rounded-xl border border-border bg-input/50 text-lg font-bold tabular-nums">
              {cfg.players}
            </div>
            <span className="text-[11px] text-muted-foreground">
              Everyone in the room · 6 picks each
            </span>
          </div>
        ) : (
          <NumberField
            label="Players"
            value={cfg.players}
            min={1}
            max={8}
            emptyFallback={2}
            onChange={(v) => setCfg((c) => ({ ...c, players: v }))}
            hint="6 Picks per player"
          />
        )}
        {!isRandom && (
          <>
            <NumberField
              label="Extra options"
              value={cfg.extras}
              min={0}
              max={50}
              onChange={(v) => setCfg((c) => ({ ...c, extras: v }))}
              hint="Bonus picks in shared pool"
            />
            <NumberField
              label="Megas in pool"
              value={cfg.megas}
              min={0}
              max={megaMax}
              onChange={(v) => setCfg((c) => ({ ...c, megas: v }))}
              hint={`Max ${megaMax}`}
            />
            <ToggleField
              label="Mega count"
              value={cfg.megaMode}
              options={[
                { value: "exact", label: "Exactly", hint: "Always X megas in pool" },
                { value: "atleast", label: "At least", hint: "X guaranteed, more may roll" },
              ]}
              onChange={(v) => setCfg((c) => ({ ...c, megaMode: v as MegaMode }))}
            />
          </>
        )}
        {multiplayer && (
          <div className="sm:col-span-2">
            <ToggleField
              label="Draft mode"
              value={cfg.draftMode ?? "standard"}
              options={[
                { value: "standard", label: "Standard", hint: "Take turns picking" },
                { value: "auction", label: "Auction", hint: "Open bidding on every mon" },
                {
                  value: "sealed",
                  label: "Sealed bid",
                  hint: "One hidden bid each, highest wins",
                },
                {
                  value: "random",
                  label: "Random battle",
                  hint: "Hidden random teams, equal points",
                },
              ]}
              onChange={(v) => setCfg((c) => ({ ...c, draftMode: v as DraftMode }))}
            />
          </div>
        )}
        {isRandom && (
          <div className="space-y-3 sm:col-span-2">
            <div className="rounded-lg border border-border bg-input/40 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
              Everyone is dealt a hidden team of 6. Tiers are worth S=5, A=4, B=3, C=2, D=1; every
              team adds up to the same random total (
              {points.min === points.max ? points.min : `${points.min}–${points.max}`}), with 1–2
              Megas and no species twice. Players only see their own team until the host reveals
              them all.{" "}
              <a
                href={`/tier-list?reg=${encodeURIComponent(cfg.regulation ?? "")}`}
                target="_blank"
                className="text-accent hover:underline"
              >
                View tier list ↗
              </a>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <NumberField
                label="Lowest total"
                value={points.min}
                min={RB_LOWEST_POINTS}
                max={RB_HIGHEST_POINTS}
                emptyFallback={RB_DEFAULT_MIN}
                onChange={(v) =>
                  setCfg((c) => ({
                    ...c,
                    rbMinPoints: v,
                    rbMaxPoints: Math.max(v, rbPointRange(c).max),
                  }))
                }
              />
              <NumberField
                label="Highest total"
                value={points.max}
                min={RB_LOWEST_POINTS}
                max={RB_HIGHEST_POINTS}
                emptyFallback={RB_DEFAULT_MAX}
                onChange={(v) =>
                  setCfg((c) => ({
                    ...c,
                    rbMinPoints: Math.min(v, rbPointRange(c).min),
                    rbMaxPoints: v,
                  }))
                }
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              From {RB_LOWEST_POINTS} (all D tier) to {RB_HIGHEST_POINTS} (all S tier). Use the same
              number twice for an exact total.
              {!cfg.rbAllowRepeats &&
                (points.min >= 24 || points.max === RB_LOWEST_POINTS) &&
                " This range can run out of Pokémon with more players. If it does, widen it or turn on repeats."}
            </p>
            <ToggleField
              label="Repeats across teams"
              value={cfg.rbAllowRepeats ? "yes" : "no"}
              options={[
                { value: "no", label: "Off", hint: "Each species on one team at most" },
                { value: "yes", label: "On", hint: "Different players may get the same species" },
              ]}
              onChange={(v) => setCfg((c) => ({ ...c, rbAllowRepeats: v === "yes" }))}
            />
          </div>
        )}
        {!isBidding && !isRandom && (
          <div className="sm:col-span-2">
            <ToggleField
              label="Pick order"
              value={cfg.pickOrder}
              options={[
                { value: "sequential", label: "Sequential", hint: "1,2,3,1,2,3…" },
                { value: "snake", label: "Snake", hint: "1,2,3,3,2,1…" },
              ]}
              onChange={(v) => setCfg((c) => ({ ...c, pickOrder: v as PickOrder }))}
            />
          </div>
        )}
        {isBidding && (
          <>
            {isAuction ? (
              <NumberField
                label="Auction timer (s)"
                value={cfg.auctionTimerSeconds ?? 30}
                min={5}
                max={120}
                emptyFallback={30}
                onChange={(v) => setCfg((c) => ({ ...c, auctionTimerSeconds: v }))}
                hint="Clock per mon, started by the first bid. Bids under 10s left reset it to 10s."
              />
            ) : (
              <NumberField
                label="Bid window (s)"
                value={cfg.sealedTimerSeconds ?? 15}
                min={5}
                max={60}
                emptyFallback={15}
                onChange={(v) => setCfg((c) => ({ ...c, sealedTimerSeconds: v }))}
                hint="Time to submit a hidden bid on each mon. Closes early once everyone has bid."
              />
            )}
            <NumberField
              label="Starting budget"
              value={cfg.startingBudget ?? 100}
              min={10}
              max={1000}
              emptyFallback={100}
              onChange={(v) => setCfg((c) => ({ ...c, startingBudget: v }))}
              hint="Money per player. Bids start at $1."
            />
            <NumberField
              label="Income per auction"
              value={cfg.auctionIncome ?? 0}
              min={0}
              max={100}
              onChange={(v) => setCfg((c) => ({ ...c, auctionIncome: v }))}
              hint="Paid to each non-winning player with an unfilled team after every mon. 0 = off."
            />
            <div className="sm:col-span-2">
              <ToggleField
                label="Reveal"
                value={cfg.revealMode ?? "auction"}
                options={[
                  {
                    value: "auction",
                    label: "On auction",
                    hint: "Each mon revealed as it hits the block",
                  },
                  {
                    value: "roll",
                    label: "On roll",
                    hint: "Whole pool visible up front, auctioned one at a time",
                  },
                ]}
                onChange={(v) => setCfg((c) => ({ ...c, revealMode: v as RevealMode }))}
              />
            </div>
          </>
        )}
        {isAuction && (
          <>
            <div className="sm:col-span-2">
              <ToggleField
                label="Overdrafting"
                value={cfg.allowOverdraft ? "yes" : "no"}
                options={[
                  {
                    value: "no",
                    label: "Off",
                    hint: "Full teams can't bid",
                  },
                  {
                    value: "yes",
                    label: "On",
                    hint: "Full teams may bid; winning forces a swap, released mon requeued",
                  },
                ]}
                onChange={(v) => setCfg((c) => ({ ...c, allowOverdraft: v === "yes" }))}
              />
            </div>
          </>
        )}
        {!isRandom && (
          <div className="sm:col-span-2">
            <ToggleField
              label="Forms"
              value={cfg.splitForms ? "split" : "unified"}
              options={[
                {
                  value: "split",
                  label: "Split forms",
                  hint: "Each variant is its own pick · one per species per player",
                },
                { value: "unified", label: "Unified", hint: "All variants under one entry" },
              ]}
              onChange={(v) =>
                setCfg((c) => {
                  const split = v === "split";
                  if (c.splitForms === split) return c;
                  // Carry guarantees/bans across — their ids change shape.
                  return { ...c, splitForms: split, ...remapPoolIdsForForms(c, split) };
                })
              }
            />
          </div>
        )}
        <div className="sm:col-span-2">
          <ToggleField
            label="Legendaries"
            value={cfg.excludeLegendaries ? "exclude" : "include"}
            options={[
              { value: "include", label: "Allowed", hint: "Legendary & Mythical mons can roll" },
              {
                value: "exclude",
                label: "Excluded",
                hint: "Drop every Legendary & Mythical from the pool",
              },
            ]}
            onChange={(v) => setCfg((c) => ({ ...c, excludeLegendaries: v === "exclude" }))}
          />
        </div>
      </fieldset>

      {overCapacity && (
        <div className="rounded-md border border-primary/50 bg-primary/10 px-3 py-2 text-sm text-primary">
          Pool too large — not enough eligible Pokémon for the selected split.
        </div>
      )}

      {/* Curated pool: ban mons out of the roll, guarantee others in, and
          let the rest roll randomly. Order is always shuffled at draft
          start. Available in all modes. */}
      {!isRandom && (
        <div className="rounded-xl border border-border bg-card/50 p-3">
          <ToggleField
            label="Pool selection"
            value={cfg.useCustomPool ? "custom" : "random"}
            options={[
              { value: "random", label: "Random roll", hint: "Auto-pick the pool for you" },
              {
                value: "custom",
                label: "Curated",
                hint: "Ban or guarantee mons, randomize the rest",
              },
            ]}
            onChange={(v) => setCfg((c) => ({ ...c, useCustomPool: v === "custom" }))}
          />
          {cfg.useCustomPool && (
            <div className="mt-3">
              <PoolPicker cfg={cfg} setCfg={setCfg} readonly={readonly} />
            </div>
          )}
        </div>
      )}

      {!hideStart && onStart && (
        <button
          onClick={onStart}
          disabled={overCapacity || !!startDisabledReason}
          title={startDisabledReason ?? undefined}
          className="h-12 w-full rounded-xl bg-primary px-6 text-sm font-bold uppercase tracking-wider text-primary-foreground shadow-md transition hover:brightness-110 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {startDisabledReason ?? startLabel}
        </button>
      )}
    </section>
  );
}

export function NumberField({
  label,
  value,
  min,
  max,
  onChange,
  hint,
  emptyFallback,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  hint?: string;
  /** Value committed when the field is left empty. Defaults to `min`. Lets
   * callers say e.g. "Players left empty → 2" or "budget left empty → 100". */
  emptyFallback?: number;
}) {
  // While the input is focused it holds its own raw text, so the person can
  // freely clear it and retype (including intermediate states below `min`,
  // like deleting the "5" in "5" on the way to typing "10"). We only commit
  // and clamp on blur. When not focused, it mirrors the real value.
  const [text, setText] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(value));
  }, [value, focused]);

  const fallback = emptyFallback ?? min;

  function commit(raw: string) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      onChange(fallback);
      return;
    }
    const v = parseInt(trimmed, 10);
    if (Number.isNaN(v)) {
      onChange(fallback);
      return;
    }
    onChange(Math.min(max, Math.max(min, v)));
  }

  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <div className="flex h-12 items-stretch overflow-hidden rounded-xl border border-border bg-input">
        <button
          type="button"
          onClick={() => onChange(Math.max(min, value - 1))}
          className="px-4 text-lg font-bold text-muted-foreground hover:bg-secondary hover:text-foreground"
          aria-label={`Decrease ${label}`}
        >
          −
        </button>
        <input
          type="number"
          min={min}
          max={max}
          value={focused ? text : String(value)}
          onFocus={(e) => {
            setFocused(true);
            setText(e.target.value);
          }}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => {
            setFocused(false);
            commit(e.target.value);
          }}
          className="w-full bg-transparent text-center text-lg font-bold tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <button
          type="button"
          onClick={() => onChange(Math.min(max, value + 1))}
          className="px-4 text-lg font-bold text-muted-foreground hover:bg-secondary hover:text-foreground"
          aria-label={`Increase ${label}`}
        >
          +
        </button>
      </div>
      {hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function ToggleField({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { value: string; label: string; hint?: string }[];
  onChange: (v: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      <div className={`grid gap-2 ${options.length === 3 ? "grid-cols-3" : "grid-cols-2"}`}>
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChange(opt.value)}
              className={`rounded-lg border px-3 py-2 text-left text-sm transition ${
                active
                  ? "border-accent bg-accent/10 text-foreground"
                  : "border-border bg-input text-muted-foreground hover:border-accent/50"
              }`}
            >
              <div className="font-semibold">{opt.label}</div>
              {opt.hint && <div className="text-[11px] text-muted-foreground">{opt.hint}</div>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
