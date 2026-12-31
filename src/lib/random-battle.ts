// ============================================================
// Random Battle mode
// ============================================================
//
// Online-only mode: the server deals every player a hidden 6-mon team.
// Every mon has a tier (S..D = 5..1 points); all teams share one random
// point total from the host's range (15-20 by default), carry 1–2 Megas, and never repeat a
// species within a team. Whether a species may appear on more than one
// team is a host toggle (config.rbAllowRepeats).
//
// The client only supplies the candidate list (every tiered entry of the
// chosen regulation, with its points). The actual roll happens in SQL
// (private.random_battle_action, action "rb_deal") so no player — not
// even the host — ever receives the other teams before the reveal.

import { DEFAULT_CONFIG, type Config, type DraftEntry } from "@/lib/draft-engine";
import { getRegulation } from "@/lib/regulations/registry";
import { applyRoomAction } from "@/lib/room-client";
import { Generations } from "@smogon/calc";
import { slugToSpeciesName } from "@/lib/calc-adapter";
import { ALL_TYPES, typeEffectiveness } from "@/lib/type-chart";

export type Tier = "S" | "A" | "B" | "C" | "D";

export const TIER_POINTS: Record<Tier, number> = { S: 5, A: 4, B: 3, C: 2, D: 1 };

// Six D-tier mons are worth 6 and six S-tier mons 30, so nothing outside
// that can be dealt. The server applies the same limits and defaults.
export const RB_LOWEST_POINTS = 6;
export const RB_HIGHEST_POINTS = 30;
export const RB_DEFAULT_MIN = 15;
export const RB_DEFAULT_MAX = 20;

/** The range a team's point total is rolled from. */
export function rbPointRange(cfg: Config): { min: number; max: number } {
  return { min: cfg.rbMinPoints ?? RB_DEFAULT_MIN, max: cfg.rbMaxPoints ?? RB_DEFAULT_MAX };
}

// Tier per PokéAPI slug: base species, regional/alt forms and each Mega
// variant are tiered separately. Anything in a regulation's pool that is
// missing here can't be dealt in Random Battle.
const TIER_LIST: Record<Tier, string[]> = {
  S: [
    "charizard-mega-y",
    "raichu-mega-y",
    "gengar-mega",
    "sylveon",
    "dragonite-mega",
    "tyranitar",
    "gardevoir-mega",
    "mawile-mega",
    "froslass-mega",
    "salamence-mega",
    "metagross-mega",
    "staraptor-mega",
    "garchomp-mega-z",
    "garchomp",
    "heatran-mega",
    "heatran",
    "whimsicott",
    "terrakion",
    "floette-mega",
    "incineroar",
    "rillaboom",
    "indeedee-female",
    "regidrago",
    "sneasler",
    "farigiraf",
    "kingambit",
    "gholdengo",
    "sinistcha",
    "archaludon",
  ],
  A: [
    "blastoise-mega",
    "venusaur-mega",
    "ninetales-alola",
    "arcanine-hisui",
    "arcanine",
    "kangaskhan",
    "kangaskhan-mega",
    "aerodactyl",
    "aerodactyl-mega",
    "dragonite",
    "meganium-mega",
    "typhlosion-hisui",
    "scizor",
    "scizor-mega",
    "tyranitar-mega",
    "swampert-mega",
    "pelipper",
    "sableye",
    "camerupt-mega",
    "torkoal",
    "milotic",
    "salamence",
    "metagross",
    "latios",
    "latios-mega",
    "latias",
    "latias-mega",
    "lopunny-mega",
    "garchomp-mega",
    "lucario-mega-z",
    "mamoswine",
    "rotom-wash",
    "zoroark-hisui",
    "delphox-mega",
    "aegislash-shield",
    "goodra-hisui",
    "primarina",
    "golisopod-mega",
    "kommo-o",
    "corviknight",
    "grimmsnarl",
    "indeedee-male",
    "regieleki",
    "ceruledge",
    "palafin-zero",
    "glimmora-mega",
    "annihilape",
    "baxcalibur-mega",
    "baxcalibur",
    "toxapex",
    "volcarona",
  ],
  B: [
    "venusaur",
    "charizard-mega-x",
    "blastoise",
    "raichu-mega-x",
    "raichu",
    "beedrill-mega",
    "clefable",
    "clefable-mega",
    "ninetales",
    "starmie-mega",
    "slowbro",
    "slowking-galar",
    "tauros-paldea-blaze-breed",
    "tauros-paldea-aqua-breed",
    "gyarados",
    "gyarados-mega",
    "ditto",
    "jolteon",
    "umbreon",
    "snorlax",
    "typhlosion",
    "feraligatr",
    "feraligatr-mega",
    "politoed",
    "azumarill",
    "skarmory-mega",
    "blaziken-mega",
    "swampert",
    "sableye-mega",
    "gallade",
    "gallade-mega",
    "aggron-mega",
    "medicham-mega",
    "altaria-mega",
    "absol-mega-z",
    "registeel",
    "regirock",
    "empoleon",
    "lucario",
    "lucario-mega",
    "abomasnow-mega",
    "weavile",
    "gliscor",
    "zangoose",
    "rotom-heat",
    "serperior",
    "samurott-hisui",
    "liepard",
    "excadrill",
    "excadrill-mega",
    "scrafty",
    "cofagrigus",
    "eelektross-mega",
    "chandelure-mega",
    "cobalion",
    "chesnaught-mega",
    "greninja-mega",
    "greninja",
    "talonflame",
    "vivillon",
    "pyroar-mega",
    "floette-eternal",
    "meowstic-male",
    "meowstic-male-mega",
    "meowstic-female-mega",
    "barbaracle-mega",
    "dragalge-mega",
    "hawlucha",
    "hawlucha-mega",
    "klefki",
    "noivern",
    "crabominable-mega",
    "lycanroc-dusk",
    "mudsdale",
    "araquanid",
    "tsareena",
    "oranguru",
    "mimikyu-disguised",
    "drampa-mega",
    "hatterene",
    "grapploct",
    "dragapult",
    "wyrdeer",
    "basculegion-male",
    "meowscarada",
    "skeledirge",
    "quaquaval",
    "pawmot",
    "maushold-family-of-four",
    "garganacl",
    "armarouge",
    "grafaiai",
    "overqwil",
    "scovillain-mega",
    "espathra",
    "glimmora",
    "houndstone",
    "dondozo",
    "tatsugiri-curly",
    "tatsugiri-curly-mega",
    "conkeldurr",
    "hydreigon",
    "orthworm",
    "spiritomb",
    "basculegion-female",
    "greninja-battle-bond",
  ],
  C: [
    "charizard",
    "pidgeot-mega",
    "victreebel-mega",
    "raichu-alola",
    "vileplume",
    "alakazam",
    "alakazam-mega",
    "machamp",
    "slowbro-mega",
    "slowbro-galar",
    "slowking",
    "gengar",
    "starmie",
    "mr-mime",
    "pinsir-mega",
    "tauros-paldea-combat-breed",
    "vaporeon",
    "flareon",
    "espeon",
    "leafeon",
    "glaceon",
    "ampharos-mega",
    "medicham",
    "steelix-mega",
    "heracross",
    "heracross-mega",
    "skarmory",
    "houndoom-mega",
    "sceptile-mega",
    "blaziken",
    "manectric-mega",
    "sharpedo-mega",
    "grumpig",
    "altaria",
    "banette-mega",
    "chimecho-mega",
    "glalie-mega",
    "regice",
    "torterra",
    "infernape",
    "staraptor",
    "luxray",
    "roserade",
    "rotom-frost",
    "bastiodon",
    "lopunny",
    "hippowdon",
    "toxicroak",
    "porygon-z",
    "emboar-mega",
    "samurott",
    "zoroark",
    "scolipede-mega",
    "scrafty-mega",
    "scolipede",
    "audino",
    "krookodile",
    "vanilluxe",
    "eelektross",
    "chandelure",
    "virizion",
    "chesnaught",
    "delphox",
    "diggersby",
    "florges",
    "meowstic-female",
    "aromatisse",
    "malamar-mega",
    "dragalge",
    "clawitzer",
    "tyrantrum",
    "aurorus",
    "goodra",
    "toucannon",
    "lycanroc-midnight",
    "salazzle",
    "cinderace",
    "inteleon",
    "flapple",
    "sandaconda",
    "toxtricity-amped",
    "toxtricity-low-key",
    "sirfetchd",
    "mr-rime",
    "runerigus",
    "pincurchin",
    "arboliva",
    "squawkabilly-green-plumage",
    "squawkabilly-yellow-plumage",
    "bellibolt",
    "tinkaton",
    "flamigo",
    "hydrapple",
    "regigigas",
    "beartic",
    "golurk",
    "golurk-mega",
    "morpeko-full-belly",
    "musharna",
    "reuniclus",
    "rhyperior",
  ],
  D: [
    "beedrill",
    "pidgeot",
    "arbok",
    "pikachu",
    "wigglytuff",
    "persian",
    "persian-alola",
    "victreebel",
    "farfetchd",
    "pinsir",
    "tauros",
    "meganium",
    "ariados",
    "ampharos",
    "steelix",
    "houndoom",
    "sceptile",
    "gardevoir",
    "mawile",
    "aggron",
    "manectric",
    "swalot",
    "sharpedo",
    "camerupt",
    "flygon",
    "seviper",
    "castform",
    "kecleon",
    "banette",
    "chimecho",
    "absol",
    "absol-mega",
    "glalie",
    "froslass",
    "rampardos",
    "abomasnow",
    "rotom",
    "rotom-mow",
    "rotom-fan",
    "emboar",
    "watchog",
    "simisage",
    "simisear",
    "simipour",
    "audino-mega",
    "garbodor",
    "emolga",
    "cryogonal",
    "pyroar-male",
    "pangoro",
    "furfrou",
    "slurpuff",
    "malamar",
    "barbaracle",
    "heliolisk",
    "dedenne",
    "decidueye",
    "decidueye-hisui",
    "crabominable",
    "lycanroc-midday",
    "passimian",
    "golisopod",
    "drampa",
    "appletun",
    "polteageist",
    "perrserker",
    "alcremie",
    "falinks",
    "falinks-mega",
    "kleavor",
    "mabosstiff",
    "scovillain",
    "forretress",
    "gogoat",
    "gourgeist-average",
    "qwilfish",
    "thievul",
    "trevenant",
    "avalugg",
    "avalugg-hisui",
    "stunfisk",
    "stunfisk-galar",
  ],
};

export const TIER_BY_SLUG: Map<string, Tier> = new Map(
  (Object.keys(TIER_LIST) as Tier[]).flatMap((t) => TIER_LIST[t].map((s) => [s, t] as const)),
);

export function tierOfPoints(points: number | undefined): Tier | null {
  const t = (Object.keys(TIER_POINTS) as Tier[]).find((k) => TIER_POINTS[k] === points);
  return t ?? null;
}

/** A dealable entry plus its point value and typing profile, as sent to
 * the server. The server uses the profile to keep teams balanced. */
export type RbCandidate = {
  entry: DraftEntry;
  points: number;
  /** Its own typing (a Mega's typing for Mega entries). */
  types: string[];
  /** Attacking types that hit it super-effectively. */
  weak: string[];
  /** Attacking types that hit it for 4x. */
  dweak: string[];
};

// Team balance, the same limits Showdown's own Random Battle generator uses
// per team (data/random-battles/gen9/teams.ts): at most 2 sharing a type,
// at most 3 weak to any one attacking type, at most 1 with a 4x weakness to
// it. Enforced server-side in private.rb_try_team.
export const RB_MAX_PER_TYPE = 2;
export const RB_MAX_WEAK = 3;
export const RB_MAX_DOUBLE_WEAK = 1;

const CALC_GEN = Generations.get(9);
const toId = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Pure typing, with type immunities counted (a Flying type isn't weak to
// Ground). Abilities are ignored, as in Showdown's checks.
function typeProfile(slug: string): Pick<RbCandidate, "types" | "weak" | "dweak"> {
  const sp = CALC_GEN.species.get(toId(slugToSpeciesName(slug)) as never);
  const types = sp ? [...sp.types].map(String) : [];
  if (types.length === 0) return { types, weak: [], dweak: [] };
  const weak: string[] = [];
  const dweak: string[] = [];
  for (const atk of ALL_TYPES) {
    const m = typeEffectiveness(atk, types);
    if (m > 1) weak.push(atk);
    if (m >= 4) dweak.push(atk);
  }
  return { types, weak, dweak };
}

// Every tiered entry of the config's regulation. Each Mega variant is its
// own entry (Mega Charizard X and Y are tiered differently); like the
// regular draft's mega entries it shows the base form, with the Mega one
// flip away, so the calculator and planner treat it the same way.
export function buildRandomBattleCandidates(cfg: Config): RbCandidate[] {
  const out: RbCandidate[] = [];
  const add = (entry: DraftEntry, slug: string) => {
    const tier = TIER_BY_SLUG.get(slug);
    if (tier) out.push({ entry, points: TIER_POINTS[tier], ...typeProfile(slug) });
  };
  for (const sp of getRegulation(cfg.regulation).pool) {
    if (cfg.excludeLegendaries && sp.legendary) continue;
    const forms = sp.forms && sp.forms.length > 0 ? sp.forms : [{ name: sp.name, slug: sp.slug }];
    for (const f of forms) {
      add({ id: `rb:${f.slug}`, name: f.name, slug: f.slug, speciesKey: sp.slug }, f.slug);
    }
    for (const m of sp.mega ? [sp.mega, ...(sp.altMegas ?? [])] : []) {
      add(
        {
          id: `rb:${m.slug}`,
          name: m.name,
          slug: sp.slug,
          speciesKey: sp.slug,
          isMega: true,
          altSlugs: [m.slug],
          altNames: [m.name],
        },
        m.slug,
      );
    }
  }
  return out;
}

/** The exact form an entry stands for: its Mega when dealt as one. */
export function dealtForm(entry: DraftEntry): { slug: string; name: string } {
  return {
    slug: (entry.isMega && entry.altSlugs?.[0]) || entry.slug,
    name: (entry.isMega && entry.altNames?.[0]) || entry.name,
  };
}

export type TierListMon = { slug: string; name: string; types: string[] };

/** The whole tier list for a regulation, best tier first, in list order. */
export function tierListFor(regulation: string): { tier: Tier; mons: TierListMon[] }[] {
  const bySlug = new Map(
    buildRandomBattleCandidates({ ...DEFAULT_CONFIG, regulation, excludeLegendaries: false }).map(
      (c) => [dealtForm(c.entry).slug, { ...dealtForm(c.entry), types: c.types }] as const,
    ),
  );
  return (Object.keys(TIER_LIST) as Tier[]).map((tier) => ({
    tier,
    mons: TIER_LIST[tier].flatMap((slug) => bySlug.get(slug) ?? []),
  }));
}

/** Typing and base Speed from the calc data, available without a fetch. */
export function calcSpecies(slug: string): { types: string[]; speed: number } | null {
  const sp = CALC_GEN.species.get(toId(slugToSpeciesName(slug)) as never);
  return sp ? { types: [...sp.types].map(String), speed: sp.baseStats.spe } : null;
}

export type SpeedTier = { speed: number; mons: { slug: string; name: string }[] };

/** Everything the config can deal, grouped by base Speed, fastest first.
 * Reads bundled calc data, so it costs no requests. */
export function speedTiersFor(cfg: Config): SpeedTier[] {
  const bySpeed = new Map<number, SpeedTier["mons"]>();
  for (const { entry } of buildRandomBattleCandidates(cfg)) {
    const form = dealtForm(entry);
    const speed = calcSpecies(form.slug)?.speed;
    if (speed == null) continue;
    bySpeed.set(speed, [...(bySpeed.get(speed) ?? []), form]);
  }
  return [...bySpeed]
    .sort(([a], [b]) => b - a)
    .map(([speed, mons]) => ({
      speed,
      mons: mons.sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

/** Pool species/forms/megas the tier list doesn't cover (never dealt). */
export function untieredSlugs(cfg: Config): string[] {
  const missing: string[] = [];
  for (const sp of getRegulation(cfg.regulation).pool) {
    const forms = sp.forms && sp.forms.length > 0 ? sp.forms.map((f) => f.slug) : [sp.slug];
    const megas = sp.mega ? [sp.mega, ...(sp.altMegas ?? [])].map((m) => m.slug) : [];
    for (const s of [...forms, ...megas]) if (!TIER_BY_SLUG.has(s)) missing.push(s);
  }
  return missing;
}

/** Host action: (re)deal hidden teams to everyone in the room. */
export function dealRandomBattle(code: string, selfId: string, cfg: Config) {
  const candidates = buildRandomBattleCandidates(cfg).map((c) => ({
    ...c,
    entry: { ...c.entry, shiny: Math.random() < 1 / 4096 },
  }));
  return applyRoomAction(code, selfId, { type: "rb_deal", candidates });
}

export type RbMyTeam = { team: DraftEntry[]; points: number | null };

export async function fetchMyRandomTeam(code: string, selfId: string): Promise<RbMyTeam> {
  const res = (await applyRoomAction(code, selfId, { type: "rb_my_team" })) as {
    team?: { entry: DraftEntry; points: number }[] | null;
    points?: number | null;
  } | null;
  const team = (res?.team ?? []).map((c) => ({ ...c.entry, points: c.points }));
  return { team, points: res?.points ?? null };
}
