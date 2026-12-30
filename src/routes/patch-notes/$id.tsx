import { createFileRoute, Link, notFound } from "@tanstack/react-router";

// Patch notes, one entry per update. Unlisted: nothing links here, you reach
// a page by its id (/patch-notes/<id>). Add a new key to publish another.

type Section = { title: string; lines: string[] };
type Notes = { title: string; date: string; sections: Section[] };

const NOTES: Record<string, Notes> = {
  "2026-12-30": {
    title: "Tier list and planner update",
    date: "12-30-2026",
    sections: [
      {
        title: "Tier List",
        lines: [
          "Added a Tier list page with every tiered Pokémon, form and Mega. Search by name and filter by type or regulation",
          "Mega Scrafty: B tier to C tier",
        ],
      },
      {
        title: "Random Battle Team Planner",
        lines: [
          "Rebuilt the team planner for Random Battle",
          "Moves and abilities are prefilled from Champions ladder data where available, and can be changed",
          "Mega Charizard X, Mega Raichu X, Mega Absol, Mega Garchomp and Mega Lucario start without moves, since the ladder set for those species belongs to their other Mega",
          "Defense: every attacking type against your whole team, with weak and resist totals",
          "Offense: which of your Pokémon hit each type super effectively, and the types nobody covers",
          "Speed: your team sorted by Speed at Level 50, with maximum and Tailwind values",
          "Speed also has an All Pokémon list: everything in the regulation by Speed, with search and your team highlighted",
          "Matchup: compare any two teams once the host reveals them",
        ],
      },
      {
        title: "Showdown Export",
        lines: ["Megas are now exported as the Mega itself, holding its Mega Stone"],
      },
      {
        title: "Bug Fixes",
        lines: [
          "Fixed 58 Pokémon and Megas, such as Zangoose, having no moves to choose from in the planner, calculator, auction and move filter",
          "Fixed Maushold and yellow Squawkabilly not showing ladder data",
          "Fixed team cards running off the side of the screen on phones",
        ],
      },
    ],
  },
  "2026-12-22": {
    title: "Random Battle update",
    date: "12-22-2026",
    sections: [
      {
        title: "New Mode: Random Battle",
        lines: [
          "New online room mode. Every player is dealt a random team of 6 Pokémon, no drafting required",
          "Every Pokémon, form and Mega has a tier: S = 5 points, A = 4, B = 3, C = 2, D = 1",
          "All teams in a room are worth the same total, rolled at random between 15 and 20 points",
          "Every team has 1 or 2 Megas and never repeats a species",
          "Teams are type balanced: at most 2 Pokémon share a type, at most 3 share a weakness, and at most 1 has a 4x weakness to any type",
          "Added a Repeats across teams option. When off, each species appears on at most one team",
          "Teams are hidden. Each player only sees their own team until the host reveals all teams",
          "Host can re-deal new teams or return to setup at any time",
          "Revealed teams show each Pokémon's tier in the corner of its card",
          "Megas and forms always show exactly which one was dealt (Mega X, Mega Y, Mega Z, gender, regional form)",
          "Calculator, team planner and teambuilding timer are available during Random Battle",
        ],
      },
      {
        title: "Showdown Export",
        lines: [
          "Added a Copy button to your Random Battle team. Copies a Showdown-ready paste with each Pokémon, its Mega Stone and Level 50",
          "Added a Copy + top sets button. Fills each Pokémon with its most used item, ability, nature, stat points and moves from Champions ladder data",
          "Assigned Megas always hold their own Mega Stone. Pokémon not dealt as a Mega never hold one",
          "Stat points are exported in the format Showdown uses for Champions",
        ],
      },
      {
        title: "General",
        lines: [
          "Mega badges now name the exact Mega when a Pokémon has only one option, including Mega X, Y, Z and gendered Megas",
          "Hovering over a Pokémon's name on its card shows the full name",
        ],
      },
      {
        title: "All Regulations",
        lines: [
          "Goodra: Hisuian form added",
          "Meowstic: Female Mega added. Mega Meowstic is now listed as Male and Female",
        ],
      },
    ],
  },
  "2026-12-04": {
    title: "Minor update",
    date: "12-04-2026",
    sections: [
      {
        title: "General",
        lines: [
          "Added Regulation M-D. It is now the default regulation",
          "Regulation M-C moved to Legacy",
          "Added a Legendaries option to the main settings. When off, all Legendary and Mythical Pokémon are removed from the pool",
          "Player count in a room is now set from the number of players who have joined and can no longer be edited",
          "Host can now take everyone back to draft setup at any point during a draft",
          "Removed emojis from Draft Configuration",
        ],
      },
      {
        title: "Regulation M-D",
        lines: [
          "Latias: Added to the pool. Mega Latias available",
          "Latios: Added to the pool. Mega Latios available",
          "Heatran: Added to the pool. Mega Heatran available",
          "Regirock, Regice, Registeel, Regieleki, Regidrago, Regigigas: Added to the pool",
          "Cobalion, Terrakion, Virizion: Added to the pool",
          "Grumpig, Flygon, Zangoose, Seviper, Kecleon, Porygon-Z, Cryogonal, Grafaiai, Flamigo, Dondozo: Added to the pool",
          "Tatsugiri: Added to the pool. All three forms are now a single entry. Mega Tatsugiri available",
          "Greninja: Battle Bond form added",
          "Added items: Choice Band, Choice Specs, Assault Vest, Weakness Policy, Adrenaline Orb, Mirror Herb, Toxic Orb, Flame Orb",
        ],
      },
      {
        title: "Auction",
        lines: [
          "If every player folds, the mon now resolves immediately instead of waiting out the timer",
          "Added Max bids. Set a hidden maximum and the game will bid for you, one dollar at a time, up to that amount",
          "Max bid responses are now delayed by 0.3 to 1 seconds so the outbid is visible",
          "Lowering your max bid below the current price is no longer allowed",
          "Pokémon nobody bids on are no longer randomly assigned to a player",
          "Unsold Pokémon now go to a leftover pile",
          "Added Leftover draft: once the auction ends, players with open slots pick from the leftover pile for free",
          "Leftover draft order is set once when it starts (most money, then fewest Pokémon, then random) and repeats A, B, A, B. Players drop out as their team fills",
          "If no remaining player can afford a bid or has an open slot, the rest of the queue goes straight to the leftover pile",
          "Added the Usage stats button to the auction and leftover draft screens",
        ],
      },
      {
        title: "New Mode: Sealed Bid",
        lines: [
          "Every player submits one hidden bid per Pokémon. Highest bid wins",
          "Winner pays their own bid",
          "Ties go to a second round between the tied players. Minimum bid is the tied amount",
          "If the second round also ties, the wheel decides",
          "All bids are revealed after each Pokémon",
          "Bid timer is configurable in draft setup (default 15 seconds)",
        ],
      },
      {
        title: "Bug Fixes",
        lines: [
          "Fixed config changes being lost when clicking quickly",
          "Fixed hidden guaranteed Pokémon counting toward the Curated pool limit",
          "Fixed the Forms toggle dropping guarantees and bans",
          "Fixed the leftover draft screen layout",
          "Fixed sprite sizing on the overdraft swap screen",
          "Fixed the wheel cutting off player names",
        ],
      },
    ],
  },
};

export const Route = createFileRoute("/patch-notes/$id")({
  loader: ({ params }) => {
    const notes = NOTES[params.id];
    if (!notes) throw notFound();
    return notes;
  },
  head: ({ loaderData }) => ({
    meta: [
      { title: `${loaderData?.title ?? "Patch notes"} — Pokémon Champions Draft` },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: PatchNotesPage,
});

function PatchNotesPage() {
  const notes = Route.useLoaderData();
  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border bg-card/40">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-6 py-4">
          <Link to="/" className="text-sm font-semibold text-muted-foreground hover:text-accent">
            ← Back to draft
          </Link>
          <span className="text-xs uppercase tracking-widest text-muted-foreground">
            Patch notes
          </span>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-6 py-10">
        <article className="rounded-lg border border-border bg-card/60 px-6 py-8 sm:px-10">
          <div className="text-xs uppercase tracking-widest text-muted-foreground">
            {notes.date}
          </div>
          <h1 className="mt-1 text-3xl font-black tracking-tight">{notes.title}</h1>
          <div className="mt-8 space-y-8 text-[15px] leading-relaxed">
            {notes.sections.map((s) => (
              <section key={s.title}>
                <h2 className="mb-2 font-bold text-accent">[ {s.title} ]</h2>
                <ul className="space-y-0.5">
                  {s.lines.map((line) => (
                    <li key={line} className="flex gap-2">
                      <span className="select-none text-muted-foreground">-</span>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </article>
      </main>
    </div>
  );
}
