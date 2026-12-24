// Classical works, composers and performers in Aurral's own search. Results come from the
// index the model worker keeps (src/search/engine.js), so they can be a
// little old; what a result says is read from the catalogue, and one whose
// work was deleted, merged or left the Library is dropped. A search has 2.5
// seconds and only reads.
import { openForPage } from "./album-groups.js";
import { modelFolder } from "./album-scan.js";
import { OWNED_WORKS, readComposer, readOwnedWork } from "./composers.js";
import { readTransaction } from "./database.js";
import { ENSEMBLE } from "./credits.js";
import { composerPageKey, hostHas, personPageKey, workPageKey } from "./page-keys.js";
import { partsOf } from "./people-pages.js";
import { performerFound } from "./performers.js";
import { SIZE, compact, fit } from "./work-pages.js";
import { editDistance, searchCatalogue, slipsIn } from "../search/engine.js";
import { fold, parseQuery, skeleton, words } from "../search/normalize.js";
import { plural } from "../text.js";

const RESULTS = 5;
const LONGEST = 200;
// Enough that a few dropped ones still leave five.
const LOOKED_AT = 20;
// Many share a first name or a city, and those who play most go first.
const PERFORMERS_LOOKED_AT = 60;
const PEOPLE = 3;

// How a query names a composer: "whole" when all of it is their name,
// "start" when it is the beginning of it, "part" when a word of it is their
// surname ("beethoven 5"), else "". Another spelling counts, and a slip.
function namedBy(query, names) {
  const asked = words(query);
  const people = names.map(words).filter((name) => name.length);
  const same = (a, b) => a === b || (skeleton(a) && skeleton(a) === skeleton(b)) || (slipsIn(a) > 0 && a[0] === b[0] && editDistance(a, b, slipsIn(a)) <= slipsIn(a));
  if (people.some((name) => asked.every((word) => name.some((other) => same(word, other))))) return "whole";
  if (people.some((name) => asked.every((word) => name.some((other) => other.startsWith(word))))) return "start";
  const surname = people[0]?.at(-1) || "";
  return surname.length > 2 && asked.some((word) => same(word, surname)) ? "part" : "";
}

export function searchLibrary(c, query) {
  const text = String(query ?? "").trim().slice(0, LONGEST);
  if (fold(text).length < 2 || !c.db.prepare("SELECT 1 FROM search_state WHERE id=1").get()) return [];
  const { words: named } = parseQuery(text);
  const find = (q, kinds, filters = {}, limit = LOOKED_AT) => {
    const { sections } = searchCatalogue(c, { q, kinds, filters, limit, ensure: false, countFacets: false });
    return Object.fromEntries(sections.map((section) => [section.id, section.items]));
  };
  const count = c.db.prepare(`SELECT count(DISTINCT w.id) AS n FROM ${OWNED_WORKS} AND x.contributor_id=?`);
  const composers = [];
  const seen = new Set();
  // The whole query, then each of its words: "beethoven 5" names Beethoven.
  for (const q of new Set([text, ...named.filter((word) => word.length > 2)]))
    for (const item of find(q, ["composer"]).composer || []) {
      if (seen.has(item.ref)) continue;
      seen.add(item.ref);
      const composer = readComposer(c, item.ref);
      const how = composer && namedBy(text, [composer.name, ...composer.aliases]);
      if (composer) composers.push({ ...composer, how, works: count.get(item.ref).n });
    }
  composers.sort((a, b) => b.works - a.works || a.name.localeCompare(b.name, "en"));
  const whole = composers.filter((composer) => composer.how === "whole").slice(0, 3);
  // Works by name, or through a recording or movement that matches ("beethoven
  // levit", "clair de lune"). Under a composer's own name: theirs, most
  // recordings first.
  const owned = { owned: ["owned"] };
  const matched = find(text, ["work", "recording", "movement"], owned).work || [];
  const theirs = whole.length ? find("", ["work"], { ...owned, composer: whole.map((composer) => composer.id) }).work || [] : [];
  const titles = matched.filter((item) => fold(item.title) === fold(text));
  const works = [];
  for (const { ref } of whole.length ? [...titles, ...theirs, ...matched] : matched) {
    if (works.length === RESULTS) break;
    const work = !works.some((other) => other.id === ref) && readOwnedWork(c, ref);
    if (work) works.push(work);
  }
  // Performers by their own name, or its beginning. "Symphony" or "baroque"
  // names no ensemble. When a work's title has the words too ("goldberg"),
  // they come after the works, and one whose name only starts so is left out.
  const asked = words(text);
  const inTitle = works.some((work) => asked.every((word) => words(work.title).some((other) => other.startsWith(word))));
  const performers = find(text, ["performer"], {}, PERFORMERS_LOOKED_AT)
    .performer?.map((item) => performerFound(c, item.ref))
    .filter((performer) => performer && !(performer.ensemble && asked.every((word) => ENSEMBLE.test(word))))
    .map((performer) => ({ ...performer, how: namedBy(text, [performer.name, ...performer.aliases]) }))
    .sort((a, b) => b.works - a.works || a.name.localeCompare(b.name, "en")) ?? [];
  const playing = performers.filter((performer) => performer.how === "whole");
  if (!playing.length && !whole.length && !inTitle) playing.push(...performers.filter((performer) => performer.how === "start").slice(0, 2));
  const asWork = (work) => ({ type: "page", id: `work-${work.id}`, title: work.title, detail: [work.composers.join(", "), plural(work.recordings, "recording")].filter(Boolean).join(" · "), page: workPageKey(work.id) });
  const asComposer = (composer) => ({ type: "page", id: `composer-${composer.id}`, title: composer.name, detail: `Composer · ${plural(composer.works, "work")}`, page: composerPageKey(composer.id) });
  const asPerformer = (performer) => ({ type: "page", id: `performer-${performer.id}`, title: performer.name, detail: [partsOf(performer), plural(performer.works, "work")].filter(Boolean).join(" · "), page: personPageKey(performer.id) });
  // A query that is a composer's name has them first, unless it is also a
  // work's whole title; one that starts a name has them above works that
  // only share the composer. A composer named beside something else
  // ("beethoven 5") comes last.
  const titled = works[0] && fold(works[0].title) === fold(text);
  const start = whole.length ? [] : composers.filter((composer) => composer.how === "start").slice(0, 2);
  const theirName = new Set(start.flatMap((composer) => words(composer.name)));
  const above = start.length && !works.some((work) => words(work.title).some((word) => word.startsWith(words(text).at(-1)) && ![...theirName].some((name) => word.startsWith(name))));
  const first = [...whole, ...(above ? start : [])];
  const last = first.length ? [] : [...(above ? [] : start), ...composers.filter((composer) => composer.how === "part")].slice(0, 1);
  const [before, after] = inTitle ? [[], playing.slice(0, 1)] : [playing.slice(0, PEOPLE - first.length), []];
  const lead = [...first.map(asComposer), ...before.map(asPerformer)];
  const tail = [...last.map(asComposer), ...after.map(asPerformer)];
  const listed = works.slice(0, RESULTS - lead.length - tail.length).map(asWork);
  return [...(titled ? [...listed.slice(0, 1), ...lead, ...listed.slice(1)] : [...lead, ...listed]), ...tail].map((result) =>
    compact({ ...result, title: fit(result.title, SIZE.itemTitle), detail: fit(result.detail, SIZE.itemDetail) }),
  );
}

// search({ query }): page results, for a host that opens plugin pages.
export async function searchResults(input) {
  if (!hostHas(input, "pages")) return [];
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }), { busyTimeoutMs: 500 });
  if (!c) return [];
  try {
    return readTransaction(c.db, () => searchLibrary(c, input.query));
  } finally {
    c.close();
  }
}
