// The names kept in the catalogue, and which spellings are one composer.
import { prepared as prepareOnce, untilChanged } from "../database.js";
import { skeleton } from "../../search/normalize.js";
import { words, workKey } from "./titles.js";

export function knownComposerNames(catalogue) {
  const names = new Set();
  for (const { id } of catalogue.db
    .prepare(
      `SELECT DISTINCT c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id
       WHERE c.role='composer' AND c.state='active' AND e.deleted_at IS NULL`,
    )
    .all()) {
    const name = resolvedName(catalogue, id, "name");
    if (typeof name === "string" && words(name)) names.add(words(name));
  }
  return names;
}

export function resolvedName(catalogue, id, field) {
  const row = prepareOnce(
    catalogue.db,
    `SELECT a.value FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id
     WHERE f.target_id=? AND f.field=?`,
  ).get(id, field);
  return row ? JSON.parse(row.value) : null;
}
export function composerNames(catalogue, work) {
  return prepareOnce(
    catalogue.db,
    `SELECT c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id
     WHERE c.target_id=? AND c.role='composer' AND c.state='active' AND e.deleted_at IS NULL ORDER BY c.position`,
  )
    .all(work)
    .map((row) => resolvedName(catalogue, row.id, "name"))
    .filter((name) => typeof name === "string" && name.trim());
}

// One field of every live entity of a kind, by ID.
export const namesOfAll = (catalogue, kind, field) =>
  untilChanged(
    catalogue.db,
    `${kind} ${field}`,
    () =>
      new Map(
        prepareOnce(
          catalogue.db,
          `SELECT e.id,a.value FROM entity e JOIN field_resolution f ON f.target_id=e.id AND f.field=? JOIN assertion a ON a.id=f.assertion_id
           WHERE e.kind=? AND e.deleted_at IS NULL`,
        )
          .all(field, kind)
          .map((row) => [row.id, JSON.parse(row.value)]),
      ),
  );

// Index existing works and composers once per pass, so manual works the admin
// created also absorb matching albums.
export function catalogueIndex(catalogue) {
  const works = new Map(),
    aliases = new Map();
  const titles = namesOfAll(catalogue, "work", "title");
  const otherTitles = namesOfAll(catalogue, "work", "aliases");
  const names = new Map([...namesOfAll(catalogue, "person", "name"), ...namesOfAll(catalogue, "ensemble", "name")]);
  const wrote = Map.groupBy(
    prepareOnce(
      catalogue.db,
      `SELECT c.target_id AS work,c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id
       WHERE c.role='composer' AND c.state='active' AND e.deleted_at IS NULL ORDER BY c.position`,
    ).all(),
    (row) => row.work,
  );
  for (const { id } of prepareOnce(catalogue.db, "SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all()) {
    const title = titles.get(id);
    const composers = (wrote.get(id) || []).map((row) => names.get(row.id)).filter((name) => typeof name === "string" && name.trim());
    if (typeof title !== "string" || !composers.length) continue;
    const key = workKey(title, composers);
    works.set(key, [...(works.get(key) || []), id]);
    // Other names of the work (MusicBrainz aliases), for lookups only.
    const other = otherTitles.get(id);
    for (const alias of Array.isArray(other) ? other : []) {
      const aliasKey = workKey(String(alias), composers);
      if (aliasKey !== key) aliases.set(aliasKey, [...new Set([...(aliases.get(aliasKey) || []), id])]);
    }
  }
  return { works, aliases, people: composerPeople(catalogue) };
}

// Every person by name and alias. A composer and a performer of the same
// name, with no conflicting ID, are one person: Rachmaninoff at the piano is
// Rachmaninoff the composer.
export function composerPeople(catalogue) {
  const people = new Map();
  const named = namesOfAll(catalogue, "person", "name");
  const others = namesOfAll(catalogue, "person", "aliases");
  for (const { id } of prepareOnce(catalogue.db, "SELECT id FROM entity WHERE kind='person' AND deleted_at IS NULL ORDER BY created_at,id").all()) {
    const name = named.get(id);
    if (typeof name !== "string" || !words(name)) continue;
    const other = others.get(id);
    const names = [name, ...(Array.isArray(other) ? other : []),
      ...prepareOnce(catalogue.db, "SELECT text FROM alias WHERE entity_id=?").all(id).map((a) => a.text)];
    for (const spelling of names) {
      const key = words(String(spelling));
      if (key) people.set(key, [...new Set([...(people.get(key) || []), id])]);
    }
  }
  return people;
}

export const artistIdOf = (catalogue, person) =>
  catalogue.db
    .prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active'")
    .get(person)?.record_id;
// Only an unambiguous spelling may redirect a composer. Provider IDs take priority.
export function canonicalComposers(catalogue, index, names, ids = {}) {
  return names.map((name) => {
    const mbid = ids?.[name];
    const known = mbid && catalogue.db.prepare(`SELECT x.entity_id FROM external_identity x
      JOIN entity e ON e.id=x.entity_id WHERE x.provider='musicbrainz' AND x.record_kind='artist'
      AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL`).get(mbid)?.entity_id;
    const matches = index.people.get(words(name)) || [];
    const named = matches.length === 1 ? matches[0] : null;
    const held = named && artistIdOf(catalogue, named);
    const spelled = !known && !matches.length ? composerSpelledAs(catalogue, name) : null;
    const person = known || (named && (!mbid || !held || held === mbid) ? named : null) || (spelled && (!mbid || !artistIdOf(catalogue, spelled) || artistIdOf(catalogue, spelled) === mbid) ? spelled : null);
    return person ? resolvedName(catalogue, person, "name") || name : name;
  });
}

// Two spellings of one composer's name: the same surname as transliterations
// write it (Rachmaninov and Rachmaninoff, Tchaikovsky and Tschaikowsky), no
// generation that differs ("Johann Strauss II"), and given names that agree
// letter by letter where both have one (Pyotr and Peter Ilyich agree; Johann
// Sebastian and Johann Christian don't). A bare surname ("Chopin") agrees
// with any; callers take it only where it fits one composer.
const GENERATION = /^(?:i{1,3}|iv|jr|sr|junior|senior)$/;
export function nameParts(name) {
  const parts = words(name).split(" ").filter(Boolean);
  const generation = parts.length > 1 && GENERATION.test(parts.at(-1)) ? parts.pop() : "";
  const surname = parts.pop() || "";
  return { surname: skeleton(surname) || surname, generation, given: parts };
}
// Transliterations too far apart to spell alike.
const GIVEN_ALIASES = [["peter", "pyotr", "piotr", "petr"]];
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// Two given names that may be one name: a close spelling (Ilyich, Ilich;
// Frédéric, Fryderyk) or a known transliteration. An initial is never
// enough: J.S. could be any Bach.
function givenAgree(u, v) {
  if (u === v) return true;
  if (u.length === 1 || v.length === 1) return false;
  if (GIVEN_ALIASES.some((names) => names.includes(u) && names.includes(v))) return true;
  const a = skeleton(u) || u,
    b = skeleton(v) || v;
  return a[0] === b[0] && distance(a, b) <= Math.min(2, Math.floor(Math.min(a.length, b.length) / 3));
}
export function spellingsAgree(a, b) {
  const x = nameParts(a),
    y = nameParts(b);
  if (!x.surname || x.surname !== y.surname || x.generation !== y.generation) return false;
  if (!x.given.length || !y.given.length) return true;
  // One given name against several is set against the first (Pyotr, Peter
  // Ilich); otherwise every given name both spell must agree, so Johann
  // Christoph Friedrich is not Johann Christian.
  const shorter = Math.min(x.given.length, y.given.length);
  return x.given.slice(0, shorter).every((word, i) => givenAgree(word, y.given[i]));
}
export const bareSurname = (name) => !nameParts(name).given.length;

// The one composer another spelling of `name` names, or null.
function composerSpelledAs(catalogue, name) {
  const found = catalogue.db
    .prepare(
      `SELECT DISTINCT e.id FROM entity e JOIN credit k ON k.contributor_id=e.id AND k.role='composer' AND k.state='active'
       WHERE e.kind='person' AND e.deleted_at IS NULL`,
    )
    .all()
    .map((row) => row.id)
    .filter((id) => {
      const other = resolvedName(catalogue, id, "name");
      return typeof other === "string" && words(other) !== words(name) && spellingsAgree(other, name);
    });
  return found.length === 1 ? found[0] : null;
}

export function composerEntity(catalogue, metadata, index, name, mbid = null) {
  const key = words(name);
  if (mbid) {
    // A verified MusicBrainz composer wins over any name match.
    const known = catalogue.db
      .prepare(
        `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
         WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL`,
      )
      .get(mbid)?.entity_id;
    if (known) return known;
    // The one person with this name gains the ID, unless they carry another.
    const sameName = index.people.get(key) || [];
    const named = sameName.filter((id) => !artistIdOf(catalogue, id));
    const person = named.length === 1 ? named[0] : catalogue.createEntity("person", { roles: ["composer"] });
    if (person !== named[0]) {
      metadata.derived(person, "name", name);
      index.people.set(key, [...sameName, person]);
    }
    catalogue.externalIdentity(person, "musicbrainz", "artist", mbid, { evidence: { source: "work-composer" } });
    return person;
  }
  const existing = index.people.get(key) || [];
  // Reuse a composer only when exactly one person has this name. When
  // several share it, nobody is chosen and nobody new is made (review L12:
  // each match used to add another); the caller asks an admin.
  if (existing.length === 1) return existing[0];
  if (existing.length > 1) return null;
  // Another spelling of one composer the catalogue has: that composer, who
  // keeps this spelling as an alias.
  const spelled = composerSpelledAs(catalogue, name);
  if (spelled) {
    catalogue.alias(spelled, name);
    index.people.set(key, [spelled]);
    return spelled;
  }
  const person = catalogue.createEntity("person", { roles: ["composer"] });
  metadata.derived(person, "name", name);
  index.people.set(key, [...existing, person]);
  return person;
}

// Merge composers that earlier auto-match passes created once per album.
// Composers only: same-named performers are never merged automatically.
export const isComposer = (catalogue, id) =>
  catalogue.db
    .prepare(
      `SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL AND (json_extract(data,'$.roles') LIKE '%composer%'
         OR EXISTS(SELECT 1 FROM credit WHERE contributor_id=entity.id AND role='composer' AND state='active'))`,
    )
    .get(id);
