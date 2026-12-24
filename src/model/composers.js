// Composers as the catalogue holds them: which have works in the Library,
// those works, and which composer an Aurral artist is. Reads only.
import { groupRecordings, lazyValues, ownedRecordings, reissueState } from "../search/engine.js";
import { catalogueKeys, fold } from "../search/normalize.js";
import { formOf, isBroad } from "./forms.js";
import { withScoring } from "./scoring.js";
import { bareSurname, resolvedName, spellingsAgree } from "./matching/names.js";
import { DisplayValues } from "./presentation.js";
import { fromRoman } from "../text.js";

// "In your Library": a recording of the work is on an active, classical
// track, as the admin page counts them.
const OWNED = `EXISTS (SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id
  JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
  JOIN classification k ON k.target_id=t.id AND k.state='classical' WHERE r.work_id=w.id)`;
// Live works in the Library, by composer credit `x`.
export const OWNED_WORKS = `credit x JOIN entity w ON w.id=x.target_id AND w.kind='work' AND w.deleted_at IS NULL
  WHERE x.role='composer' AND x.state='active' AND ${OWNED}`;

export const hasOwnedWork = (c, composerId) =>
  Boolean(c.db.prepare(`SELECT 1 FROM ${OWNED_WORKS} AND x.contributor_id=? LIMIT 1`).get(composerId));

export const mbidOf = (c, id) =>
  c.db
    .prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active' LIMIT 1")
    .get(id)
    ?.record_id.toLowerCase() || "";

// { id, name, aliases, mbid, life }, or null for anyone not a composer in your Library.
export function readComposer(c, id) {
  const row = c.db.prepare("SELECT data FROM entity WHERE id=? AND kind IN ('person','ensemble') AND deleted_at IS NULL").get(id);
  if (!row || !hasOwnedWork(c, id)) return null;
  const name = resolvedName(c, id, "name");
  return {
    id,
    name: typeof name === "string" && name.trim() ? name.trim() : "Unknown composer",
    aliases: strings(resolvedName(c, id, "aliases")),
    mbid: mbidOf(c, id),
    life: JSON.parse(row.data).life || null,
  };
}

const strings = (value) => [].concat(value ?? []).filter((entry) => typeof entry === "string" && entry.trim());

// "op:10:3" as [[10, ""], [3, ""]], "s:241a" as [[241, "a"]], and
// "hob:xvi:52" as [[16, ""], [52, ""]], to compare number by number.
const numbersOf = (key) =>
  key
    .split(":")
    .slice(1)
    .map((part) => {
      const [, digits, roman, rest] = part.match(/^(?:(\d+)|([ivx]+))?(.*)$/);
      return [digits ? Number(digits) : roman ? fromRoman(roman) : Infinity, rest];
    });
function compareNumbers(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (!a[i] || !b[i]) return a[i] ? 1 : -1;
    if (a[i][0] !== b[i][0]) return a[i][0] < b[i][0] ? -1 : 1;
    if (a[i][1] !== b[i][1]) return a[i][1] < b[i][1] ? -1 : 1;
  }
  return 0;
}

// How a list names a work: "Symphony No. 9 in D minor", with "Op. 125 ·
// “Choral”" beneath. The catalogue number and nickname come off the end of
// the title; a title with anything else after its number stays whole.
export function listedAs({ title, catalogue = [], nickname = "" }) {
  const quoted = (name) => name && `“${name}”`;
  const keys = catalogueKeys(title);
  if (keys.length) {
    const [start, end] = [keys[0].start, keys.at(-1).end];
    const head = title.slice(0, start).replace(/[\s,;:(–-]+$/u, "");
    const between = keys.slice(1).map((key, i) => title.slice(keys[i].end, key.start)).join("");
    const tail = title.slice(end).match(/^[\s,)]*(?:["“„'‘](.+)["”“'’])?[\s)]*$/u);
    if (/\p{L}{3}/u.test(head) && tail && /^[\s,;/()]*$/.test(between))
      return { title: head, detail: [title.slice(start, end), quoted(nickname || tail[1])].filter(Boolean).join(" · ") };
  }
  const known = fold(title);
  const number = catalogue.find((entry) => !` ${known} `.includes(` ${fold(entry)} `));
  return { title, detail: [number, nickname && !known.includes(fold(nickname)) && quoted(nickname)].filter(Boolean).join(" · ") };
}

// Works in catalogue-number order. A work with two numbers (Schubert's
// "Op. 90, D 899") goes by the catalogue most of the composer's works are
// in; catalogues follow one another, largest first, and works with no
// number come last, by title.
export function byCatalogue(works) {
  const keyed = works.map((work) => ({ work, keys: [...work.catalogue, work.title].flatMap((text) => catalogueKeys(text)) }));
  const sizes = new Map();
  for (const { keys } of keyed) for (const system of new Set(keys.map((key) => key.system))) sizes.set(system, (sizes.get(system) || 0) + 1);
  const systems = [...sizes.keys()].sort((a, b) => sizes.get(b) - sizes.get(a) || (a < b ? -1 : 1));
  const place = ({ work, keys }) => {
    const system = systems.findIndex((name) => keys.some((key) => key.system === name));
    return { work, system: system < 0 ? Infinity : system, numbers: system < 0 ? [] : numbersOf(keys.find((key) => key.system === systems[system]).key) };
  };
  return keyed
    .map(place)
    .sort(
      (a, b) =>
        (a.system === b.system ? 0 : a.system - b.system) ||
        compareNumbers(a.numbers, b.numbers) ||
        fold(a.work.title).localeCompare(fold(b.work.title), "en", { numeric: true }) ||
        (a.work.id < b.work.id ? -1 : 1),
    )
    .map((entry) => entry.work);
}

// The composer's works in the Library, in catalogue-number order:
// { id, title, nickname, catalogue, form, favourite }.
export function ownedWorks(c, composerId, user) {
  const metadata = new DisplayValues(c);
  const one = (id, field) => strings(metadata.resolve(id, field).value)[0]?.trim() || "";
  const favourites = new Set(
    c.db
      .prepare("SELECT work_id FROM user_work_state WHERE user_id=? AND favourite=1")
      .all(user.id)
      .map((row) => row.work_id),
  );
  return withScoring(c, byCatalogue(
    c.db
      .prepare(`SELECT DISTINCT w.id FROM ${OWNED_WORKS} AND x.contributor_id=?`)
      .all(composerId)
      .map(({ id }) => ({
        id,
        title: one(id, "title") || "Untitled work",
        form: formOf(one(id, "title"), one(id, "form")),
        nickname: one(id, "nickname"),
        catalogue: strings(metadata.resolve(id, "catalogue").value),
        favourite: favourites.has(id),
      })),
  ));
}

// A list long enough to want it, by form: the forms with most works first,
// what is left last, each in the order it had. A form with a single work,
// or past the eighth, is with the rest. [] for a list that stays as it is.
const GROUPED_FROM = 10;
const MOST_FORMS = 8;
export function byForm(works) {
  const groups = Map.groupBy(works, (work) => work.form);
  const kept = [...groups].filter(([form, of]) => form && of.length > 1).sort((a, b) => b[1].length - a[1].length);
  // The broad groups ("Piano works") after the forms, whatever their size.
  const forms = [...kept.filter(([form]) => !isBroad(form)).slice(0, MOST_FORMS), ...kept.filter(([form]) => isBroad(form))];
  if (works.length < GROUPED_FROM || !forms.length) return [];
  const listed = new Set(forms.map(([form]) => form));
  const rest = works.filter((work) => !listed.has(work.form));
  return [...forms.map(([form, of]) => ({ form, works: of })), ...(rest.length ? [{ form: "", works: rest }] : [])];
}

// Each work with its number of recordings, as its own page counts them (one
// recording on two releases is one), and the albums they are on: { id,
// title, year, live, performers }, newest first, those with no year last. The
// year is the album's own, as its files say, or a recording's when they don't:
// a box set's recordings each have another.
export function withRecordings(c, works) {
  const values = lazyValues(c);
  const state = reissueState(c);
  const albums = new Map();
  const counted = works.map((work) => {
    const recordings = ownedRecordings(c, undefined, values, { workId: work.id });
    for (const recording of recordings)
      for (const id of recording.albums) {
        const album = albums.get(id) || { id, title: recording.album, year: null, live: false, performers: new Set() };
        album.year ??= recording.year;
        album.live ||= recording.live;
        for (const name of recording.performerNames) album.performers.add(name);
        albums.set(id, album);
      }
    return { ...work, recordings: groupRecordings(recordings, state).length };
  });
  const years = albumYears(c, [...albums.keys()]);
  for (const [id, album] of albums) album.year = years.get(id) ?? album.year;
  return {
    works: counted,
    albums: [...albums.values()]
      .map((album) => ({ ...album, performers: [...album.performers] }))
      .sort((a, b) => (b.year || 0) - (a.year || 0) || a.title.localeCompare(b.title, "en") || Number(a.id) - Number(b.id)),
  };
}
// The year most of an album's files have, by album.
function albumYears(c, ids) {
  const rows = c.db
    .prepare(
      `SELECT CAST(json_extract(evidence,'$.albumId') AS TEXT) AS album,json_extract(evidence,'$.hints.year') AS year,count(*) AS n FROM track_link
       WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT) IN (SELECT value FROM json_each(?)) AND json_extract(evidence,'$.hints.year')>0
       GROUP BY 1,2 ORDER BY n,year DESC`,
    )
    .all(JSON.stringify(ids.map(String)));
  // The last of an album is its most common, the earlier of two.
  return new Map(rows.map((row) => [row.album, row.year]));
}

// "Daniil Trifonov, Franz Liszt" in one tag is two people; "Trifonov,
// Daniil" is one.
const eachName = (name) => {
  const parts = name.split(/\s*[,;]\s+/).filter(Boolean);
  return parts.every((part) => part.includes(" ")) ? parts : [name];
};

// Those albums without their composers among the performers: many files
// list the composer as an artist ("Frédéric Chopin; Yunchan Lim").
export function withoutComposers(c, albums) {
  const composers = new Map();
  for (const { album, id } of c.db
    .prepare(
      `SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album,k.contributor_id AS id
       FROM track_link t JOIN segment s ON s.track_link_id=t.id JOIN realization_item i ON i.segment_id=s.id JOIN realization r ON r.id=i.realization_id
       JOIN credit k ON k.target_id=r.work_id AND k.role='composer' AND k.state='active'
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT) IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(albums.map((album) => String(album.id)))))
    composers.set(album, [...(composers.get(album) || []), resolvedName(c, id, "name")].filter((name) => typeof name === "string"));
  return albums.map((album) => {
    const names = composers.get(String(album.id)) || [];
    return { ...album, performers: [...new Set(album.performers.flatMap(eachName))].filter((name) => !names.some((composer) => fold(composer) === fold(name) || spellingsAgree(composer, name))) };
  });
}

// A work in the Library: { id, title, composers, recordings }, or null.
export function readOwnedWork(c, id) {
  if (!c.db.prepare(`SELECT 1 FROM entity w WHERE w.id=? AND w.kind='work' AND w.deleted_at IS NULL AND ${OWNED}`).get(id)) return null;
  const title = resolvedName(c, id, "title");
  const [{ recordings }] = withRecordings(c, [{ id }]).works;
  return {
    id,
    title: typeof title === "string" && title.trim() ? title.trim() : "Untitled work",
    composers: c.db
      .prepare("SELECT DISTINCT contributor_id AS id FROM credit WHERE target_id=? AND role='composer' AND state='active' ORDER BY position,id")
      .all(id)
      .map((row) => resolvedName(c, row.id, "name"))
      .filter((name) => typeof name === "string" && name),
    recordings,
  };
}

export const mostRecorded = (works) =>
  works.map((work, index) => ({ work, index })).sort((a, b) => b.work.recordings - a.work.recordings || a.index - b.index).map(({ work }) => work);

// "Dmitri Shostakovich; I Musici de Montréal, …" credits several.
const LIST_OF_NAMES = /[;,&/+]|\s(?:and|und|et|with|feat\.?)\s/i;

// The composer an Aurral artist is, with a work in the Library, or null.
// Their MusicBrainz ID decides first. Without a match there, the name does,
// when one composer alone has it: written the same way, else as another
// spelling of it by the rules that join a composer's spellings. An artist
// with another MusicBrainz ID than the composer's, or whom the catalogue
// holds as someone else (Karl Böhm, beside the composer Carl Bohm), isn't
// them, and a surname alone ("Glass") or a list of names is no spelling.
//
// The same rules find a performer (performers.js): `roles` are the credits
// that make someone one, `owns` whether the Library has theirs, and
// `spelled` whose name may be another spelling.
export function artistFinder(c, { roles, owns, spelled = () => true }) {
  let people = null;
  const everyone = () => {
    const aliases = c.db.prepare("SELECT text FROM alias WHERE entity_id=?");
    return (people ??= c.db
      .prepare(
        `SELECT e.id,e.kind,EXISTS(SELECT 1 FROM credit k WHERE k.contributor_id=e.id AND k.role IN (${roles}) AND k.state='active') AS credited
         FROM entity e WHERE e.kind IN ('person','ensemble') AND e.deleted_at IS NULL`,
      )
      .all()
      .map((person) => {
        const names = strings([resolvedName(c, person.id, "name"), ...strings(resolvedName(c, person.id, "aliases")), ...aliases.all(person.id).map((row) => row.text)]);
        return { ...person, names, keys: names.map(fold) };
      }));
  };
  const known = c.db.prepare(
    `SELECT x.entity_id AS id FROM external_identity x JOIN entity e ON e.id=x.entity_id AND e.deleted_at IS NULL
     WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.state='active' AND x.record_id=?`,
  );
  const owned = (id) => (owns(c, id) ? id : null);
  return (artist) => {
    const mbid = String(artist?.mbid || "").toLowerCase();
    const identified = mbid && known.get(mbid);
    if (identified) return owned(identified.id);
    const name = String(artist?.name || "").trim();
    const key = fold(name);
    if (!key) return null;
    let found = everyone().filter((person) => person.keys.includes(key));
    if (found.length) found = found.filter((person) => person.credited);
    else if (!LIST_OF_NAMES.test(name) && !bareSurname(name))
      found = everyone().filter((person) => person.credited && spelled(person) && person.names.some((other) => !bareSurname(other) && spellingsAgree(other, name)));
    if (found.length !== 1) return null;
    const other = mbidOf(c, found[0].id);
    return mbid && other && other !== mbid ? null : owned(found[0].id);
  };
}
export const composerFinder = (c) => artistFinder(c, { roles: "'composer'", owns: hasOwnedWork });
export const composerOfArtist = (c, artist) => composerFinder(c)(artist);
