// Regenerates src/lib/champions-moves.json: Champions movepools, from
// Pokémon Showdown, for the Pokémon whose Champions moves PokéAPI doesn't
// list yet. Run with: node scripts/update-champions-moves.mjs
import fs from "node:fs";

const POKEAPI = "https://pokeapi.co/api/v2";
const LEARNSETS =
  "https://raw.githubusercontent.com/smogon/pokemon-showdown/master/data/mods/champions/learnsets.ts";
const MEGA_RE = /-mega(-x|-y|-z)?$/;
const toId = (s) => s.replace(/[^a-z0-9]/g, "");

async function get(url) {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res;
}
const getJson = async (url) => (await get(url))?.json() ?? null;

const dir = new URL("../src/lib/", import.meta.url);
// slug -> base-form slug (itself, for non-Megas)
const slugs = new Map();
for (const f of fs.readdirSync(new URL("regulations/", dir)).filter((f) => f.endsWith(".json"))) {
  for (const sp of JSON.parse(fs.readFileSync(new URL(`regulations/${f}`, dir), "utf8")).pool) {
    for (const s of sp.forms?.length ? sp.forms.map((x) => x.slug) : [sp.slug]) slugs.set(s, s);
    for (const m of sp.mega ? [sp.mega, ...(sp.altMegas ?? [])] : []) slugs.set(m.slug, sp.slug);
  }
}

const [learnsetText, moveIndex] = await Promise.all([
  get(LEARNSETS).then((r) => r.text()),
  getJson(`${POKEAPI}/move?limit=5000`),
]);
const learnsets = new Map();
for (const m of learnsetText.matchAll(/^\t(\w+): \{\r?\n([\s\S]*?)^\t\},/gm)) {
  learnsets.set(
    m[1],
    [...m[2].matchAll(/^\t\t\t(\w+): \[/gm)].map((x) => x[1]),
  );
}
const moveSlug = new Map(moveIndex.results.map((m) => [toId(m.name), m.name]));

const pokeapiCount = new Map();
const queue = [...slugs.keys()];
async function countMoves(slug) {
  const data = await getJson(`${POKEAPI}/pokemon/${slug}`);
  const n = (data?.moves ?? []).filter((m) =>
    m.version_group_details.some((v) => v.version_group.name === "champions"),
  ).length;
  pokeapiCount.set(slug, n);
}
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (let s; (s = queue.pop()); ) await countMoves(s);
  }),
);

// Showdown files a form under its own id or, when it shares moves, a shorter one.
function learnsetFor(slug) {
  const parts = slug.replace(/-female$/, "-f").split("-");
  if (parts.at(-1) === "f") parts.splice(-2, 2, parts.at(-2) + "f");
  for (let n = parts.length; n > 0; n--) {
    const found = learnsets.get(parts.slice(0, n).join(""));
    if (found?.length) return found;
  }
  return null;
}

const out = {};
for (const [slug, base] of [...slugs].sort(([a], [b]) => a.localeCompare(b))) {
  // The app already falls back from a Mega to its plain base slug.
  const appBase = slug.replace(MEGA_RE, "");
  if (pokeapiCount.get(slug) || (MEGA_RE.test(slug) && pokeapiCount.get(appBase))) continue;
  const ids = learnsetFor(MEGA_RE.test(slug) ? (slugs.has(appBase) ? appBase : base) : slug);
  if (!ids) {
    console.warn(`no Showdown learnset: ${slug}`);
    continue;
  }
  const unknown = ids.filter((id) => !moveSlug.has(id));
  if (unknown.length) console.warn(`unknown moves for ${slug}: ${unknown.join(", ")}`);
  out[slug] = ids.flatMap((id) => moveSlug.get(id) ?? []).join(" ");
}
fs.writeFileSync(new URL("champions-moves.json", dir), JSON.stringify(out, null, 2) + "\n");
console.log(`${Object.keys(out).length} Pokémon written`);
