// Who plays and conducts the recordings in the Library. Reads only.
import { groupRecordings, lazyValues, ownedRecordings, reissueState } from "../search/engine.js";
import { artistFinder, byCatalogue, mbidOf } from "./composers.js";
import { resolvedName } from "./matching/names.js";
import { FIRST_RECORDS, NO_ARTIST, PERFORMING_ROLES } from "./contributors.js";
import { DisplayValues } from "./presentation.js";

const ROLES = [...PERFORMING_ROLES].map((role) => `'${role}'`).join(",");
const WROTE_IT = "EXISTS (SELECT 1 FROM credit o WHERE o.target_id=r.work_id AND o.role='composer' AND o.state='active' AND o.contributor_id=k.contributor_id)";
const ALONE = `NOT EXISTS (SELECT 1 FROM credit z WHERE z.target_id=k.target_id AND z.role IN (${ROLES}) AND z.state='active' AND z.contributor_id!=k.contributor_id)`;
// The credits on recordings in the Library, a recording `r` of a live work
// `w` on an active, classical track; and one person's. CROSS JOIN reads the
// credits first: SQLite would otherwise read every recording for each person.
const CREDITED = `credit k CROSS JOIN relation pw ON pw.source_id=k.target_id AND pw.kind='performance_work'
  CROSS JOIN realization r ON r.performance_work_id=pw.id CROSS JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
  WHERE k.state='active' AND k.role IN (${ROLES})
  AND EXISTS (SELECT 1 FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
    JOIN classification c ON c.target_id=t.id AND c.state='classical' WHERE i.realization_id=r.id)`;
const PERFORMED = `${CREDITED} AND k.contributor_id=?`;

// Many files list a work's composer as an artist, and the credits read from
// tags then have them playing it ("Franz Liszt; Leslie Howard"). So nobody
// who died before there were records performs, and a tag that credits someone
// with their own work counts only when it names nobody else and they aren't
// known to have died (Trifonov playing Trifonov). MusicBrainz and an admin
// are believed: Rachmaninoff at the piano in his own concerto.
const TRUSTED = `(NOT ${WROTE_IT} OR k.source!='derived')`;

const diedIn = (c, id) => Number(c.db.prepare("SELECT json_extract(data,'$.life.died') AS died FROM entity WHERE id=?").get(id)?.died) || null;
const neverRecorded = (died) => died !== null && died < FIRST_RECORDS;

export const isPerformer = (c, id) =>
  !neverRecorded(diedIn(c, id)) &&
  Boolean(c.db.prepare("SELECT 1 FROM entity WHERE id=? AND kind IN ('person','ensemble') AND deleted_at IS NULL").get(id)) &&
  Boolean(c.db.prepare(`SELECT 1 FROM ${PERFORMED} AND ${TRUSTED} LIMIT 1`).get(id));

// The performer an Aurral artist is, or null.
export const performerOfArtist = (c, artist) =>
  artistFinder(c, { roles: ROLES, owns: isPerformer, spelled: (person) => person.kind === "person" })(artist);

const nameOf = (c, id, unnamed) => {
  const name = resolvedName(c, id, "name");
  return typeof name === "string" && name.trim() ? name.trim() : unnamed;
};

// The parts they take, the commonest first, and their recordings of each work.
function playedBy(c, id) {
  const parts = new Map();
  const byWork = new Map();
  for (const row of c.db.prepare(`SELECT r.id,r.work_id,k.role,k.instrument FROM ${PERFORMED} AND (${TRUSTED}${diedIn(c, id) ? "" : ` OR ${ALONE}`}) ORDER BY r.id,k.position,k.id`).all(id)) {
    const part = parts.get(`${row.role}|${row.instrument || ""}`) || { role: row.role, instrument: row.instrument, count: 0 };
    part.count++;
    parts.set(`${row.role}|${row.instrument || ""}`, part);
    byWork.set(row.work_id, (byWork.get(row.work_id) || new Set()).add(row.id));
  }
  return { credits: [...parts.values()].sort((a, b) => b.count - a.count), byWork };
}

// What a search says of a performer: { id, name, aliases, ensemble, credits,
// works }, or null for no performer.
export function performerFound(c, id) {
  if (!isPerformer(c, id)) return null;
  const name = nameOf(c, id, "");
  if (!name || NO_ARTIST.test(name)) return null;
  const { credits, byWork } = playedBy(c, id);
  return {
    id,
    name,
    aliases: [].concat(resolvedName(c, id, "aliases") ?? []).filter((alias) => typeof alias === "string" && alias.trim()),
    ensemble: c.db.prepare("SELECT kind FROM entity WHERE id=?").get(id).kind === "ensemble",
    credits,
    works: byWork.size,
  };
}

// Everyone who performs in the Library, by what they do: { conductors,
// orchestras, soloists }, each a list of { id, name, works }, `works` a set
// of those they conduct or play. Someone who does both is in both. A credit
// that says only "performer" goes with what their others say, and otherwise
// makes them a soloist. Ensembles of every kind are with the orchestras.
export function performersByPart(c) {
  const people = new Map();
  for (const row of c.db
    .prepare(
      `SELECT k.contributor_id AS id,k.role,k.instrument,r.work_id AS work,e.kind,json_extract(e.data,'$.life.died') AS died,${TRUSTED} AS trusted,${ALONE} AS alone
       FROM (SELECT id,kind,data FROM entity WHERE kind IN ('person','ensemble') AND deleted_at IS NULL) e JOIN ${CREDITED} AND k.contributor_id=e.id`,
    )
    .iterate()) {
    const died = Number(row.died) || null;
    if (neverRecorded(died) || !(row.trusted || (row.alone && !died))) continue;
    if (!people.has(row.id)) people.set(row.id, { trusted: false, conductors: new Set(), orchestras: new Set(), soloists: new Set(), unsaid: new Set() });
    const person = people.get(row.id);
    // As isPerformer: someone only alone on their own works is none.
    person.trusted ||= Boolean(row.trusted);
    const ensemble = row.kind === "ensemble" || ["orchestra", "ensemble", "choir"].includes(row.role);
    person[ensemble ? "orchestras" : row.role === "conductor" ? "conductors" : row.role === "performer" && !row.instrument ? "unsaid" : "soloists"].add(row.work);
  }
  const lists = { conductors: [], orchestras: [], soloists: [] };
  for (const [id, { trusted, unsaid, ...parts }] of people) {
    const name = trusted ? nameOf(c, id, "") : "";
    if (!name || NO_ARTIST.test(name)) continue;
    const most = parts.orchestras.size ? "orchestras" : parts.conductors.size > parts.soloists.size ? "conductors" : "soloists";
    for (const work of unsaid) parts[most].add(work);
    for (const [part, works] of Object.entries(parts)) if (works.size) lists[part].push({ id, name, works });
  }
  return lists;
}

// { id, name, mbid, credits, works, composers }, or null for no performer.
// `credits` are the parts they take, the commonest first, and `composers`
// whose works they play, with most recordings first: { id, name, recordings,
// works }, each work with `recordings`, those they are on. One recording on
// several releases is one.
export function readPerformer(c, id) {
  if (!isPerformer(c, id)) return null;
  const { credits, byWork } = playedBy(c, id);
  const values = lazyValues(c);
  const state = reissueState(c);
  const composerOf = c.db.prepare("SELECT contributor_id AS id FROM credit WHERE target_id=? AND role='composer' AND state='active' ORDER BY position,id LIMIT 1");
  const composers = new Map();
  for (const [work, realizations] of byWork) {
    // Only a work with several can hold one recording twice.
    const recordings =
      realizations.size === 1
        ? [...realizations]
        : groupRecordings(ownedRecordings(c, undefined, values, { workId: work }).filter((recording) => realizations.has(recording.id)), state).map((group) => group.key);
    const composer = composerOf.get(work)?.id ?? "";
    if (!composers.has(composer)) composers.set(composer, { id: composer, name: composer ? nameOf(c, composer, "Unknown composer") : "Unknown composer", recordings: 0, works: [] });
    composers.get(composer).recordings += recordings.length;
    composers.get(composer).works.push({ id: work, recordings });
  }
  return {
    id,
    name: nameOf(c, id, "Unknown performer"),
    mbid: mbidOf(c, id),
    credits,
    works: byWork.size,
    recordings: [...composers.values()].reduce((sum, composer) => sum + composer.recordings, 0),
    composers: [...composers.values()].sort((a, b) => b.recordings - a.recordings || a.name.localeCompare(b.name, "en") || (a.id < b.id ? -1 : 1)),
  };
}

// Recordings `from` to `to` of one composer's works, by catalogue number:
// { id, title, nickname, catalogue, workId, year, album, others }, with who
// else is on each.
export function recordingsOf(c, performer, composer, from, to) {
  const metadata = new DisplayValues(c);
  const strings = (id, field) => [].concat(metadata.resolve(id, field).value ?? []).filter((entry) => typeof entry === "string" && entry.trim());
  const works = byCatalogue(
    composer.works.map((work) => ({ ...work, title: strings(work.id, "title")[0]?.trim() || "Untitled work", nickname: strings(work.id, "nickname")[0]?.trim() || "", catalogue: strings(work.id, "catalogue") })),
  );
  const values = lazyValues(c);
  const facts = new Map();
  const died = new Map();
  const plays = (person) => {
    if (!died.has(person.id)) died.set(person.id, diedIn(c, person.id));
    return person.id !== performer.id && person.id !== composer.id && !neverRecorded(died.get(person.id));
  };
  return works
    .flatMap(({ recordings, id: workId, ...work }) => recordings.map((id) => ({ ...work, workId, id })))
    .slice(from, to)
    .map((row) => {
      if (!facts.has(row.workId)) facts.set(row.workId, new Map(ownedRecordings(c, undefined, values, { workId: row.workId }).map((recording) => [recording.id, recording])));
      const recording = facts.get(row.workId).get(row.id);
      return {
        ...row,
        year: recording?.year ?? null,
        album: recording?.albums[0] ?? "",
        tracks: new Set(recording?.items.map((item) => item.track.id)).size,
        others: [...new Set((recording?.people ?? []).filter(plays).map((person) => person.name))],
      };
    });
}
