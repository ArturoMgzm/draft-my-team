// Showdown / PokéPaste export for a team.
//
// Champions on Showdown: Level 50, no Tera, and the "EVs:" line carries
// Stat Points (0-32 each) rather than real EVs — Showdown stores Champions
// SP in the evs field (see pokemon-showdown sim/teams.ts).
//
// Megas are written as the Mega itself holding its stone ("Charizard-Mega-Y
// @ Charizardite Y"). Showdown accepts that and starts the battle in the base
// form, so the ability listed is the base form's. A Mega entry always gets its own stone; a non-Mega entry never
// gets a stone, even when its ladder data's top item is one.

import type { DraftEntry } from "@/lib/draft-engine";
import { isStatusMove, slugToSpeciesName, type SpAlloc } from "@/lib/calc-adapter";
import {
  fetchBattleData,
  isMegaStone,
  showdownIdCandidates,
  type BattleData,
} from "@/lib/champions-data";

// Mega slug -> its Mega Stone, as Showdown names it.
export const MEGA_STONES: Record<string, string> = {
  "abomasnow-mega": "Abomasite",
  "absol-mega": "Absolite",
  "absol-mega-z": "Absolite Z",
  "aerodactyl-mega": "Aerodactylite",
  "aggron-mega": "Aggronite",
  "alakazam-mega": "Alakazite",
  "altaria-mega": "Altarianite",
  "ampharos-mega": "Ampharosite",
  "audino-mega": "Audinite",
  "banette-mega": "Banettite",
  "barbaracle-mega": "Barbaracite",
  "baxcalibur-mega": "Baxcalibrite",
  "beedrill-mega": "Beedrillite",
  "blastoise-mega": "Blastoisinite",
  "blaziken-mega": "Blazikenite",
  "camerupt-mega": "Cameruptite",
  "chandelure-mega": "Chandelurite",
  "charizard-mega-x": "Charizardite X",
  "charizard-mega-y": "Charizardite Y",
  "chesnaught-mega": "Chesnaughtite",
  "chimecho-mega": "Chimechite",
  "clefable-mega": "Clefablite",
  "crabominable-mega": "Crabominite",
  "delphox-mega": "Delphoxite",
  "dragalge-mega": "Dragalgite",
  "dragonite-mega": "Dragoninite",
  "drampa-mega": "Drampanite",
  "eelektross-mega": "Eelektrossite",
  "emboar-mega": "Emboarite",
  "excadrill-mega": "Excadrite",
  "falinks-mega": "Falinksite",
  "feraligatr-mega": "Feraligite",
  "floette-mega": "Floettite",
  "froslass-mega": "Froslassite",
  "gallade-mega": "Galladite",
  "garchomp-mega": "Garchompite",
  "garchomp-mega-z": "Garchompite Z",
  "gardevoir-mega": "Gardevoirite",
  "gengar-mega": "Gengarite",
  "glalie-mega": "Glalitite",
  "glimmora-mega": "Glimmoranite",
  "golisopod-mega": "Golisopite",
  "golurk-mega": "Golurkite",
  "greninja-mega": "Greninjite",
  "gyarados-mega": "Gyaradosite",
  "hawlucha-mega": "Hawluchanite",
  "heatran-mega": "Heatranite",
  "heracross-mega": "Heracronite",
  "houndoom-mega": "Houndoominite",
  "kangaskhan-mega": "Kangaskhanite",
  "latias-mega": "Latiasite",
  "latios-mega": "Latiosite",
  "lopunny-mega": "Lopunnite",
  "lucario-mega": "Lucarionite",
  "lucario-mega-z": "Lucarionite Z",
  "malamar-mega": "Malamarite",
  "manectric-mega": "Manectite",
  "mawile-mega": "Mawilite",
  "medicham-mega": "Medichamite",
  "meganium-mega": "Meganiumite",
  "meowstic-female-mega": "Meowsticite",
  "meowstic-male-mega": "Meowsticite",
  "metagross-mega": "Metagrossite",
  "pidgeot-mega": "Pidgeotite",
  "pinsir-mega": "Pinsirite",
  "pyroar-mega": "Pyroarite",
  "raichu-mega-x": "Raichunite X",
  "raichu-mega-y": "Raichunite Y",
  "sableye-mega": "Sablenite",
  "salamence-mega": "Salamencite",
  "sceptile-mega": "Sceptilite",
  "scizor-mega": "Scizorite",
  "scolipede-mega": "Scolipite",
  "scovillain-mega": "Scovillainite",
  "scrafty-mega": "Scraftinite",
  "sharpedo-mega": "Sharpedonite",
  "skarmory-mega": "Skarmorite",
  "slowbro-mega": "Slowbronite",
  "staraptor-mega": "Staraptite",
  "starmie-mega": "Starminite",
  "steelix-mega": "Steelixite",
  "swampert-mega": "Swampertite",
  "tatsugiri-curly-mega": "Tatsugirinite",
  "tyranitar-mega": "Tyranitarite",
  "venusaur-mega": "Venusaurite",
  "victreebel-mega": "Victreebelite",
};

// Pool slugs whose generic name doesn't import cleanly into Showdown.
const PASTE_SPECIES_OVERRIDES: Record<string, string> = {
  "aegislash-shield": "Aegislash",
};

/** The Mega slug an entry was dealt as, or null for a non-Mega entry. */
export function megaSlugOf(entry: DraftEntry): string | null {
  return entry.isMega ? (entry.altSlugs?.[0] ?? null) : null;
}

function speciesLine(entry: DraftEntry): string {
  const mega = megaSlugOf(entry);
  if (mega) return slugToSpeciesName(mega);
  return PASTE_SPECIES_OVERRIDES[entry.slug] ?? slugToSpeciesName(entry.slug);
}

function megaStoneFor(entry: DraftEntry): string | null {
  const mega = megaSlugOf(entry);
  return mega ? (MEGA_STONES[mega] ?? null) : null;
}

export type PasteSet = {
  item?: string | null;
  /** Every non-stone item it runs, most used first. */
  items?: string[];
  ability?: string | null;
  nature?: string | null;
  sp?: SpAlloc | null;
  moves?: string[];
};

const STAT_LABELS: [keyof SpAlloc, string][] = [
  ["hp", "HP"],
  ["atk", "Atk"],
  ["def", "Def"],
  ["spa", "SpA"],
  ["spd", "SpD"],
  ["spe", "Spe"],
];

function formatMon(entry: DraftEntry, set: PasteSet = {}): string {
  // The stone rule is enforced here, whatever the set says.
  const stone = megaStoneFor(entry);
  const item = stone ?? (set.item && !isMegaStone(set.item) ? set.item : null);
  const lines = [item ? `${speciesLine(entry)} @ ${item}` : speciesLine(entry)];
  if (set.ability) lines.push(`Ability: ${set.ability}`);
  lines.push("Level: 50");
  if (entry.shiny) lines.push("Shiny: Yes");
  const sp = set.sp
    ? STAT_LABELS.filter(([k]) => set.sp![k] > 0).map(([k, label]) => `${set.sp![k]} ${label}`)
    : [];
  if (sp.length) lines.push(`EVs: ${sp.join(" / ")}`);
  if (set.nature) lines.push(`${set.nature} Nature`);
  for (const m of (set.moves ?? []).slice(0, 4)) lines.push(`- ${m}`);
  return lines.join("\n");
}

/** Bare paste: species (Megas as the Mega), Mega Stone where assigned, level. */
export function basicPaste(team: DraftEntry[]): string {
  return team.map((e) => formatMon(e)).join("\n\n") + "\n";
}

function baseFormSlug(entry: DraftEntry): string {
  const mega = megaSlugOf(entry);
  if (mega === "meowstic-female-mega") return "meowstic-female";
  return entry.slug;
}

// The most-used set from the Champions ladder data (Doubles). Megas read
// their own data where the dataset has it (falling back to the base
// species), but the ability always comes from the base form — that's what
// the paste lists; the Mega ability applies on evolving.
export async function topSet(entry: DraftEntry): Promise<PasteSet> {
  const mega = megaSlugOf(entry);
  const base = baseFormSlug(entry);
  const [data, baseData]: (BattleData | null)[] = await Promise.all([
    fetchBattleData(mega ?? base, "Doubles"),
    mega ? fetchBattleData(base, "Doubles") : Promise.resolve(null),
  ]);
  const abilitySource = mega ? (baseData ?? data) : data;
  // A Mega without its own dataset entry reads its base species, whose sets
  // belong to whichever Mega that species mostly runs. When that's a
  // different Mega (Charizard data is ~all Mega Y), its moves/nature/spread
  // would be wrong for this one, so only the stone and ability are filled.
  if (mega && data && data.showdownId !== showdownIdCandidates(mega)[0]) {
    const topStone = data.items.find((i) => isMegaStone(i.name))?.name;
    if (topStone && topStone !== MEGA_STONES[mega]) {
      return { ability: abilitySource?.abilities[0]?.name ?? null };
    }
  }
  const items = (data?.items ?? []).filter((i) => !isMegaStone(i.name)).map((i) => i.name);
  return {
    item: items[0] ?? null,
    items,
    ability: abilitySource?.abilities[0]?.name ?? null,
    nature: data?.natures[0]?.name ?? null,
    sp: data?.spreads[0]?.sp ?? null,
    moves: (data?.moves ?? []).slice(0, 4).map((m) => m.name),
  };
}

// Items and moves are ranked separately, so the top of each may not work
// together: Assault Vest blocks status moves, Choice items lock into them.
function itemFitsMoves(item: string, moves: string[]): boolean {
  if (item !== "Assault Vest" && !item.startsWith("Choice ")) return true;
  const swaps = item === "Assault Vest" ? [] : ["Trick", "Switcheroo", "Transform"];
  return !moves.some((m) => isStatusMove(m) && !swaps.includes(m));
}

// A team can't hold the same item twice, so later mons take their next pick.
function withoutRepeatedItems(team: DraftEntry[], sets: PasteSet[]): PasteSet[] {
  const used = new Set<string>();
  return sets.map((set, i) => {
    if (megaStoneFor(team[i])) return set;
    const item =
      set.items?.find((name) => !used.has(name) && itemFitsMoves(name, set.moves ?? [])) ?? null;
    if (item) used.add(item);
    return { ...set, item };
  });
}

/** Paste prefilled with each mon's top item, ability, nature, SP and moves. */
export async function fullPaste(team: DraftEntry[]): Promise<string> {
  const sets = await Promise.all(team.map((e) => topSet(e).catch(() => ({}) as PasteSet)));
  const legal = withoutRepeatedItems(team, sets);
  return team.map((e, i) => formatMon(e, legal[i])).join("\n\n") + "\n";
}
