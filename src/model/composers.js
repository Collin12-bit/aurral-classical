// Composers as the catalogue holds them: which have works in the Library,
// those works, and which composer an Aurral artist is. Reads only.
import { groupRecordings, lazyValues, ownedRecordings, reissueState } from "../search/engine.js";
import { catalogueKeys, fold } from "../search/normalize.js";
import { bareSurname, resolvedName, spellingsAgree } from "./auto-match.js";
import { DisplayValues } from "./presentation.js";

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

const artistId = (c, id) =>
  c.db
    .prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active' LIMIT 1")
    .get(id)
    ?.record_id.toLowerCase() || "";

// { id, name, mbid, life }, or null for anyone not a composer in your Library.
export function readComposer(c, id) {
  const row = c.db.prepare("SELECT data FROM entity WHERE id=? AND kind IN ('person','ensemble') AND deleted_at IS NULL").get(id);
  if (!row || !hasOwnedWork(c, id)) return null;
  const name = resolvedName(c, id, "name");
  return {
    id,
    name: typeof name === "string" && name.trim() ? name.trim() : "Unknown composer",
    mbid: artistId(c, id),
    life: JSON.parse(row.data).life || null,
  };
}

const strings = (value) => [].concat(value ?? []).filter((entry) => typeof entry === "string" && entry.trim());

const ROMAN = { i: 1, v: 5, x: 10 };
const romanValue = (text) =>
  [...text].reduce((sum, letter, at) => sum + (ROMAN[letter] < (ROMAN[text[at + 1]] || 0) ? -ROMAN[letter] : ROMAN[letter]), 0);
// "op:10:3" as [[10, ""], [3, ""]], "s:241a" as [[241, "a"]], and
// "hob:xvi:52" as [[16, ""], [52, ""]], to compare number by number.
const numbersOf = (key) =>
  key
    .split(":")
    .slice(1)
    .map((part) => {
      const [, digits, roman, rest] = part.match(/^(?:(\d+)|([ivx]+))?(.*)$/);
      return [digits ? Number(digits) : roman ? romanValue(roman) : Infinity, rest];
    });
function compareNumbers(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (!a[i] || !b[i]) return a[i] ? 1 : -1;
    if (a[i][0] !== b[i][0]) return a[i][0] < b[i][0] ? -1 : 1;
    if (a[i][1] !== b[i][1]) return a[i][1] < b[i][1] ? -1 : 1;
  }
  return 0;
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
// { id, title, nickname, catalogue, favourite }.
export function ownedWorks(c, composerId, user) {
  const metadata = new DisplayValues(c);
  const one = (id, field) => strings(metadata.resolve(id, field).value)[0]?.trim() || "";
  const favourites = new Set(
    c.db
      .prepare("SELECT work_id FROM user_work_state WHERE user_id=? AND favourite=1")
      .all(user.id)
      .map((row) => row.work_id),
  );
  return byCatalogue(
    c.db
      .prepare(`SELECT DISTINCT w.id FROM ${OWNED_WORKS} AND x.contributor_id=?`)
      .all(composerId)
      .map(({ id }) => ({
        id,
        title: one(id, "title") || "Untitled work",
        nickname: one(id, "nickname"),
        catalogue: strings(metadata.resolve(id, "catalogue").value),
        favourite: favourites.has(id),
      })),
  );
}

// Adds each work's number of recordings, as its own page counts them (one
// recording on two releases is one), and the album whose cover stands for
// it: the first of its fullest recordings.
export function withRecordings(c, works) {
  const values = lazyValues(c);
  const state = reissueState(c);
  return works.map((work) => {
    const groups = groupRecordings(ownedRecordings(c, undefined, values, { workId: work.id }), state);
    const fullest = Math.max(0, ...groups.map((group) => group.realizations[0].parts.size));
    const lead = groups.find((group) => group.realizations[0].parts.size === fullest);
    return { ...work, recordings: groups.length, albumId: lead?.realizations[0].albums[0] ?? null };
  });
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
export function composerOfArtist(c, artist) {
  const mbid = String(artist?.mbid || "").toLowerCase();
  const owned = (id) => (hasOwnedWork(c, id) ? id : null);
  if (mbid) {
    const known = c.db
      .prepare(
        `SELECT x.entity_id AS id FROM external_identity x JOIN entity e ON e.id=x.entity_id AND e.deleted_at IS NULL
         WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.state='active' AND x.record_id=?`,
      )
      .get(mbid);
    if (known) return owned(known.id);
  }
  const name = String(artist?.name || "").trim();
  const key = fold(name);
  if (!key) return null;
  const people = c.db
    .prepare(
      `SELECT e.id,EXISTS(SELECT 1 FROM credit k WHERE k.contributor_id=e.id AND k.role='composer' AND k.state='active') AS composer
       FROM entity e WHERE e.kind IN ('person','ensemble') AND e.deleted_at IS NULL`,
    )
    .all();
  const aliases = c.db.prepare("SELECT text FROM alias WHERE entity_id=?");
  const named = people.map((person) => ({
    ...person,
    names: strings([resolvedName(c, person.id, "name"), ...strings(resolvedName(c, person.id, "aliases")), ...aliases.all(person.id).map((row) => row.text)]),
  }));
  let found = named.filter((person) => person.names.some((other) => fold(other) === key));
  if (found.length) found = found.filter((person) => person.composer);
  else if (!LIST_OF_NAMES.test(name) && !bareSurname(name)) found = named.filter((person) => person.composer && person.names.some((other) => !bareSurname(other) && spellingsAgree(other, name)));
  if (found.length !== 1) return null;
  const other = artistId(c, found[0].id);
  return mbid && other && other !== mbid ? null : owned(found[0].id);
}
