import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { TIER_STYLE } from "@/components/draft/TierBadge";
import { fetchPokemonIds, smallSpriteUrl } from "@/lib/pokeapi";
import { TIER_POINTS, tierListFor, type TierListMon } from "@/lib/random-battle";
import { getRegulation, REGULATIONS } from "@/lib/regulations/registry";
import { ALL_TYPES } from "@/lib/type-chart";

export const Route = createFileRoute("/tier-list")({
  validateSearch: (search: Record<string, unknown>): { reg?: string } =>
    typeof search.reg === "string" && search.reg ? { reg: search.reg } : {},
  head: () => ({
    meta: [
      { title: "Tier List — Pokémon Champions Draft" },
      {
        name: "description",
        content: "Every Pokémon, form and Mega in Random Battle, by tier and point value.",
      },
    ],
  }),
  component: TierListPage,
});

function TierListPage() {
  const { reg } = Route.useSearch();
  const navigate = Route.useNavigate();
  const regulation = getRegulation(reg);
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [ids, setIds] = useState<Record<string, number>>({});
  useEffect(() => {
    let alive = true;
    void fetchPokemonIds().then((r) => alive && setIds(r));
    return () => {
      alive = false;
    };
  }, []);

  const tiers = useMemo(() => tierListFor(regulation.id), [regulation.id]);
  const q = query.trim().toLowerCase();
  const shown = tiers.map((t) => ({
    ...t,
    mons: t.mons.filter(
      (m) => m.name.toLowerCase().includes(q) && (!type || m.types.includes(type)),
    ),
  }));
  const total = shown.reduce((n, t) => n + t.mons.length, 0);
  const field = "rounded-md border border-border bg-input px-3 py-2 text-sm";

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border bg-card/40">
        <div className="mx-auto max-w-7xl px-4 py-4 sm:px-6">
          <Link to="/" className="text-sm font-semibold text-muted-foreground hover:text-accent">
            ← Back to draft
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-7xl space-y-4 px-4 py-6 sm:px-6">
        <div>
          <h1 className="text-2xl font-black tracking-tight sm:text-3xl">Tier list</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Used by Random Battle to deal teams worth the same points. Forms and Megas are tiered
            separately.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search Pokémon"
            aria-label="Search Pokémon"
            className={`${field} w-full sm:w-64`}
          />
          <select
            value={type}
            onChange={(e) => setType(e.target.value)}
            aria-label="Type"
            className={field}
          >
            <option value="">All types</option>
            {ALL_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          <select
            value={regulation.id}
            onChange={(e) => void navigate({ search: { reg: e.target.value }, replace: true })}
            aria-label="Regulation"
            className={field}
          >
            {REGULATIONS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.longName}
              </option>
            ))}
          </select>
          <span className="text-xs text-muted-foreground">{total} Pokémon</span>
        </div>

        {total === 0 && (
          <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            No Pokémon match. Try another name or type.
          </p>
        )}
        <div className="space-y-2">
          {shown
            .filter((t) => t.mons.length > 0)
            .map(({ tier, mons }) => (
              <section
                key={tier}
                aria-label={`${tier} tier`}
                className="flex overflow-hidden rounded-lg border border-border bg-card"
              >
                <div
                  className={`flex w-14 shrink-0 flex-col items-center justify-center sm:w-24 ${TIER_STYLE[tier]}`}
                >
                  <h2 className="text-2xl font-black sm:text-3xl">{tier}</h2>
                  <span className="text-[11px]">
                    {TIER_POINTS[tier]} pt{TIER_POINTS[tier] === 1 ? "" : "s"}
                  </span>
                </div>
                <ul className="grid flex-1 grid-cols-[repeat(auto-fill,minmax(76px,1fr))] gap-1 p-2">
                  {mons.map((m) => (
                    <TierMon key={m.slug} mon={m} id={ids[m.slug]} />
                  ))}
                </ul>
              </section>
            ))}
        </div>
      </main>
    </div>
  );
}

function TierMon({ mon, id }: { mon: TierListMon; id: number | undefined }) {
  return (
    <li title={`${mon.name} · ${mon.types.join(" / ")}`} className="text-center">
      <div className="mx-auto h-16 w-16">
        {id && (
          <img
            src={smallSpriteUrl(id)}
            alt=""
            loading="lazy"
            className="h-full w-full object-contain"
          />
        )}
      </div>
      <div className="text-[10px] leading-tight text-muted-foreground">{mon.name}</div>
    </li>
  );
}
