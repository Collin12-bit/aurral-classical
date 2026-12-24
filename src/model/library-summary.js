// The Library's works, composers and performers as the home page and its lists
// show them. Working that out reads the whole catalogue, seconds in a large
// Library on a small server, where a page has 5 in all. So the background
// worker keeps it in `library_summary` after the catalogue changes, and pages
// read that.
import { OWNED_WORKS } from "./composers.js";
import { contributorKey } from "./contributors.js";
import { readTransaction, transaction } from "./database.js";
import { formOf } from "./forms.js";
import { instrumentsOf } from "./instruments.js";
import { performersByPart } from "./performers.js";
import { withScoring } from "./scoring.js";
import { catalogueStamp } from "../search/engine.js";
import { fold } from "../search/normalize.js";

// The shape of what is kept: raise it when that or its rules change.
const VERSION = 1;
const stampOf = (c) => `${VERSION}|${catalogueStamp(c)}|${Object.values(c.db.prepare("SELECT count(added_at),max(added_at) FROM album_source").get()).join("|")}`;
// Worked out again on the spot where that took no longer than this, so a small
// Library's pages are always up to date.
const QUICK_MS = 250;

const texts = (values = []) => values.filter((entry) => typeof entry === "string");
const parsed = (value) => {
  const text = [].concat(JSON.parse(value) ?? []).find((entry) => typeof entry === "string" && entry.trim());
  return text ? text.trim() : "";
};

// "beethoven ludwig van beethoven": a composer's place in A to Z. "II" and
// "Jr." come after the surname, what follows "von" or "of" a place is no
// surname on a ruler's name ("Ernst II von Sachsen-Coburg und Gotha"), and
// "[traditional]" goes by its word. A hyphenated surname is one, whichever
// hyphen it is written with (Rimsky‐Korsakov).
const RULER = /^(\p{Lu}\p{L}+)\s+(?=[IVX]+\s+(?:von|of|de|di|van)\s)/u;
export function sortName(name) {
  const ruler = String(name).match(RULER)?.[1];
  const parts = String(name).split(/\s+/).map((part) => fold(part).replaceAll(" ", "")).filter(Boolean);
  if (ruler) return `${fold(ruler)} ${parts.join(" ")}`;
  const surname = parts.findLast((part) => !/^(?:i{1,3}|iv|jr|sr|junior|senior)$/.test(part));
  return `${surname ?? ""} ${parts.join(" ")}`;
}

// The newest album each work is on: { album, added }. An album Aurral gave no
// date for comes last.
function newestAlbums(c) {
  const newest = new Map();
  for (const { work, album, added } of c.db
    .prepare(
      `SELECT DISTINCT r.work_id AS work,CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album,coalesce(s2.added_at,0) AS added
       FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id AND t.state='active' JOIN classification k ON k.target_id=t.id AND k.state='classical'
       LEFT JOIN album_source s2 ON s2.album_id=CAST(json_extract(t.evidence,'$.albumId') AS TEXT)`,
    )
    .iterate()) {
    if (!album) continue;
    const held = newest.get(work);
    if (!held || added > held.added || (added === held.added && Number(album) > Number(held.album))) newest.set(work, { album, added });
  }
  return newest;
}

// { works, composers, performers }, all of it plain data: a work's `composers`
// are their IDs, and `works` of a composer or performer how many they have.
export function readSummary(c) {
  const fields = c.db.prepare(
    `SELECT f.target_id AS id,f.field,a.value FROM json_each(?) j JOIN field_resolution f ON f.target_id=j.value JOIN assertion a ON a.id=f.assertion_id
     WHERE f.field IN ('title','name','form','nickname','catalogue','instrumentation')`,
  );
  const valuesOf = (ids) => {
    const values = new Map(ids.map((id) => [id, {}]));
    for (const { id, field, value } of fields.iterate(JSON.stringify(ids))) values.get(id)[field] = ["catalogue", "instrumentation"].includes(field) ? [].concat(JSON.parse(value) ?? []) : parsed(value);
    return values;
  };
  const credits = c.db.prepare(`SELECT w.id AS work,x.contributor_id AS composer FROM ${OWNED_WORKS} ORDER BY x.position,x.id`).all();
  const composers = [...valuesOf([...new Set(credits.map((row) => row.composer))])].map(([id, { name }]) => ({ id, name: name || "Unknown composer", sort: sortName(name || "Unknown composer") }));
  const wrote = Map.groupBy(credits, (row) => row.work);
  const titled = [...valuesOf([...wrote.keys()])].map(([id, values]) => ({
    id,
    title: values.title || "Untitled work",
    nickname: values.nickname || "",
    catalogue: texts(values.catalogue),
    instrumentation: texts(values.instrumentation),
    form: formOf(values.title, values.form),
    composers: [...new Set(wrote.get(id).map((row) => row.composer))],
  }));
  const played = instrumentsOf(c, titled);
  const albums = newestAlbums(c);
  const works = withScoring(c, titled).map(({ instrumentation, ...work }) => ({ ...work, instruments: [...played.get(work.id)], ...albums.get(work.id) }));
  // An ensemble goes by its name without "The", a person by surname.
  const performers = Object.fromEntries(
    Object.entries(performersByPart(c)).map(([list, people]) => [list, people.map((person) => ({ ...person, works: person.works.size, sort: list === "orchestras" ? contributorKey(person.name) : sortName(person.name) }))]),
  );
  return { works, composers, performers };
}

// Keeps the summary up to date: { rebuilt, ms }.
export function ensureSummary(c) {
  const started = performance.now();
  const { stamp, data } = readTransaction(c.db, () => {
    const now = stampOf(c);
    return { stamp: now, data: c.db.prepare("SELECT stamp FROM library_summary WHERE id=1").get()?.stamp === now ? null : readSummary(c) };
  });
  const ms = Math.round(performance.now() - started);
  if (!data) return { rebuilt: false, ms };
  transaction(c.db, () =>
    c.db
      .prepare("INSERT INTO library_summary VALUES (1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp,built_at=excluded.built_at,ms=excluded.ms,data=excluded.data")
      .run(stamp, Date.now(), ms, JSON.stringify(data)),
  );
  return { rebuilt: true, ms };
}

// { works, composers, performers } for a page: `works` a Map by ID, each with
// its composers, and each composer with `works`, how many they have. What is
// kept can be a few minutes behind while the Library is read, so what has left
// the catalogue since is left out.
export function librarySummary(c) {
  const kept = c.db.prepare("SELECT stamp,ms,data FROM library_summary WHERE id=1").get();
  const usable = kept?.stamp.startsWith(`${VERSION}|`) && (kept.ms > QUICK_MS || kept.stamp === stampOf(c));
  const summary = usable ? JSON.parse(kept.data) : readSummary(c);
  const live = new Set(c.db.prepare("SELECT id FROM entity WHERE kind IN ('work','person','ensemble') AND deleted_at IS NULL").all().map((row) => row.id));
  const composers = new Map(summary.composers.filter(({ id }) => live.has(id)).map((composer) => [composer.id, { ...composer, works: 0 }]));
  const works = new Map();
  for (const work of summary.works) {
    const by = work.composers.map((id) => composers.get(id)).filter(Boolean);
    if (!live.has(work.id) || !by.length) continue;
    for (const composer of by) composer.works++;
    works.set(work.id, { ...work, composers: by });
  }
  return {
    works,
    composers: [...composers.values()].filter((composer) => composer.works),
    performers: Object.fromEntries(Object.entries(summary.performers).map(([list, people]) => [list, people.filter(({ id }) => live.has(id))])),
  };
}
