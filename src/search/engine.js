// Classical library search over the plugin's own catalogue.
//
// The index (search_doc, search_term, search_key, search_facet) is derived:
// rebuilt from the catalogue whenever its stamp changes, never edited by hand.
// One document per work, movement, owned recording, contributor and album.
import { transaction } from "../model/database.js";
import { PERFORMING_ROLES, performerNames, whoPlays } from "../model/contributors.js";
import { workFacts } from "../model/work-facts.js";
import { catalogueKeys, fold, keyMatches, parseQuery, skeleton, words } from "./normalize.js";

// skeleton: another spelling of a document's own name; composerSkeleton: of
// its work's composer.
const FIELD = { primary: 0, secondary: 1, skeleton: 2, composerSkeleton: 3 };
const KIND_BOOST = { work: 12, recording: 6, composer: 7, performer: 5, release: 3, movement: 1 };
export const SECTIONS = [
  ["work", "Works"],
  ["recording", "Recordings"],
  ["composer", "Composers"],
  ["performer", "Performers"],
  ["release", "Albums"],
  ["movement", "Movements"],
];
export const FACETS = [
  ["composer", "Composer"],
  ["performer", "Performer"],
  ["conductor", "Conductor"],
  ["ensemble", "Ensemble"],
  ["role", "Role"],
  ["period", "Period"],
  ["form", "Form"],
  ["instrument", "Instrument"],
  ["type", "Recording type"],
  ["year", "Year"],
  ["owned", "Library"],
];
const FACET_KEYS = new Set(FACETS.map(([key]) => key));
const PERFORMER_ROLES = PERFORMING_ROLES;
const ENSEMBLE_ROLES = new Set(["orchestra", "ensemble", "choir"]);
const ROLE_LABEL = { soloist: "Soloist", performer: "Performer", accompanist: "Accompanist", conductor: "Conductor", orchestra: "Orchestra", ensemble: "Ensemble", choir: "Choir", composer: "Composer", arranger: "Arranger", lyricist: "Lyricist" };
const ROLE_RANK = Object.keys(ROLE_LABEL);
const roleRank = (role) => ROLE_RANK.indexOf(role) + 1 || ROLE_RANK.length + 1;
const LIVE = /\b(live|concert|recital|broadcast|in concert|konzert)\b/i;

const text = (value) => (typeof value === "string" ? value.trim() : Array.isArray(value) ? value.filter((v) => typeof v === "string").join("; ") : "");
const list = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim()) : typeof value === "string" && value.trim() ? [value.trim()] : []);
const parse = (value, fallback) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

// What the index was built from. Cheap: maxima and counts over rowids.
export function catalogueStamp(c) {
  const row = c.db
    .prepare(
      `SELECT (SELECT coalesce(max(id),0) FROM audit_event) AS a,
        (SELECT coalesce(max(rowid),0) FROM assertion) AS b,
        (SELECT count(*) FROM entity WHERE deleted_at IS NULL) AS c,
        (SELECT coalesce(max(updated_at),0) FROM entity) AS d,
        (SELECT count(*)||':'||coalesce(max(rowid),0) FROM realization_item) AS e,
        (SELECT coalesce(max(updated_at),0)||':'||count(*) FROM classification WHERE state='classical') AS f,
        (SELECT coalesce(max(updated_at),0)||':'||count(*) FROM track_link WHERE state='active') AS g,
        (SELECT count(*)||':'||coalesce(max(rowid),0)||':'||coalesce(sum(state='active'),0) FROM credit) AS h,
        (SELECT count(*)||':'||coalesce(max(rowid),0) FROM relation) AS i`,
    )
    .get();
  // v3: contributor roles, credit instruments and sort keys; v4: whether a
  // contributor is a person or an ensemble; v5: what entity pages read
  // (a work's form, catalogue number and recordings; a recording's
  // performance, composers, people and movements held); v6: works by their
  // composer's other spellings; v7: what a work's title says of it.
  return `v7|${Object.values(row).join("|")}`;
}

// Every resolved display value, read once.
export function resolvedValues(c) {
  const values = new Map();
  for (const row of c.db
    .prepare(
      `SELECT f.target_id,f.field,a.value FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id
       WHERE f.field IN ('title','name','sortName','nickname','aliases','catalogue','key','form','period','instrumentation','date')`,
    )
    .iterate()) {
    if (!values.has(row.target_id)) values.set(row.target_id, {});
    values.get(row.target_id)[row.field] = parse(row.value, null);
  }
  return values;
}

// Every classical track, or with `workId` only the tracks that play part of
// that work (a work page must not read the whole Library).
export function classicalTracks(c, { workId = null } = {}) {
  const tracks = new Map();
  for (const row of c.db
    .prepare(
      workId
        ? `SELECT DISTINCT t.id,t.core_id,t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id
           JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id JOIN classification k ON k.target_id=t.id
           WHERE r.work_id=? AND t.state='active' AND k.state='classical'`
        : `SELECT t.id,t.core_id,t.evidence FROM track_link t JOIN classification k ON k.target_id=t.id
           WHERE t.state='active' AND k.state='classical'`,
    )
    .iterate(...(workId ? [workId] : []))) {
    const evidence = parse(row.evidence, {});
    tracks.set(row.id, { id: row.id, coreId: String(row.core_id), albumId: evidence.albumId == null ? null : String(evidence.albumId), durationMs: Number(evidence.durationMs) || 0, hints: evidence.hints || {} });
  }
  return tracks;
}

const earliest = (values) => values.map(yearOf).filter(Boolean).sort()[0] ?? null;
const yearOf = (value) => {
  const match = String(value || "").match(/\b(1[5-9]\d\d|20\d\d)\b/);
  return match ? Number(match[1]) : null;
};

// Owned recordings, one per realization, with what identifies the
// performance across releases: MusicBrainz recording IDs, else the same
// performers and work with every part within two seconds.
// Resolved names, read one entity at a time and kept: a work page needs only
// its performers', where resolvedValues would read the whole catalogue.
export function lazyValues(c) {
  const statement = c.db.prepare(
    `SELECT f.field,a.value FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id
     WHERE f.target_id=? AND f.field IN ('title','name','aliases')`,
  );
  const seen = new Map();
  return {
    get(id) {
      if (!seen.has(id)) seen.set(id, Object.fromEntries(statement.all(id).map((row) => [row.field, parse(row.value, null)])));
      return seen.get(id);
    },
  };
}

export function ownedRecordings(c, tracks = undefined, values = undefined, { workId = null } = {}) {
  tracks ??= classicalTracks(c, { workId });
  values ??= workId ? lazyValues(c) : resolvedValues(c);
  const rows = c.db
    .prepare(
      `SELECT r.id AS realization,r.work_id,r.performance_work_id,pw.source_id AS performance_id,p.data AS performance_data,r.label,i.movement_id,i.sequence,s.track_link_id,s.start_ms,s.end_ms
       FROM realization r JOIN relation pw ON pw.id=r.performance_work_id JOIN entity p ON p.id=pw.source_id
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
       JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       ${workId ? "WHERE r.work_id=?" : ""}
       ORDER BY r.id,i.sequence,i.occurrence,i.id`,
    )
    .all(...(workId ? [workId] : []));
  const credits = c.db.prepare(
    `SELECT k.role,k.instrument,k.contributor_id,k.source FROM relation pw JOIN credit k ON k.target_id=pw.source_id
     JOIN entity e ON e.id=k.contributor_id AND e.deleted_at IS NULL WHERE pw.id=? AND k.state='active' ORDER BY k.position,k.id`,
  );
  const byRealization = new Map();
  for (const row of rows) {
    const track = tracks.get(row.track_link_id);
    if (!track) continue;
    if (!byRealization.has(row.realization)) byRealization.set(row.realization, { id: row.realization, workId: row.work_id, performanceWorkId: row.performance_work_id, performanceId: row.performance_id, label: row.label, firstReleased: parse(row.performance_data, {}).firstReleased, items: [] });
    byRealization.get(row.realization).items.push({ movementId: row.movement_id, sequence: row.sequence, track, startMs: row.start_ms, endMs: row.end_ms });
  }
  const recordings = [];
  for (const recording of byRealization.values()) {
    const first = recording.items[0].track;
    const people = credits.all(recording.performanceWorkId).map((row) => ({ id: row.contributor_id, role: row.role, instrument: row.instrument, source: row.source, name: text(values.get(row.contributor_id)?.name) || "Unknown" }));
    const performers = whoPlays(c, recording.workId, people.filter((p) => PERFORMER_ROLES.has(p.role)));
    // Without credits, the track's own artist names who plays.
    const tagged = performers.length ? [] : performerNames(first.hints, list(first.hints.composer), fold);
    const albums = [...new Set(recording.items.map((item) => item.track.albumId).filter(Boolean))];
    const mbids = [...new Set(recording.items.map((item) => item.track.hints.recordingMbid).filter(Boolean))].sort();
    const parts = new Map();
    for (const item of recording.items) {
      const ms = item.endMs != null ? item.endMs - item.startMs : Math.max(0, item.track.durationMs - (item.startMs || 0));
      const key = item.movementId || `seq:${item.sequence}`;
      parts.set(key, (parts.get(key) || 0) + ms);
    }
    const trackMs = [];
    for (const item of recording.items) {
      const last = trackMs.at(-1);
      const ms = item.endMs != null ? item.endMs - item.startMs : Math.max(0, item.track.durationMs - (item.startMs || 0));
      if (last && last.track === item.track.id && last.start === item.startMs) continue;
      trackMs.push({ track: item.track.id, start: item.startMs, ms });
    }
    recordings.push({
      ...recording,
      trackMs: trackMs.map((entry) => entry.ms),
      people: performers,
      taggedPerformers: tagged,
      performerNames: performers.length ? [...new Set(performers.map((p) => p.name))] : tagged,
      albums,
      album: text(recording.label) || text(first.hints.album),
      label: text(first.hints.label),
      // A reissue's own year says nothing of when this was played: the year
      // MusicBrainz has it first released goes first, when it is earlier.
      year: earliest([recording.firstReleased, yearOf(first.hints.date) ?? first.hints.year]),
      mbids,
      parts,
      // A track holding several movements plays once.
      durationMs: trackMs.reduce((sum, entry) => sum + entry.ms, 0),
      live: LIVE.test(`${first.hints.album || ""} ${recording.label || ""}`),
    });
  }
  return recordings;
}

// Two realizations are one recording on two releases when their tracks
// carry the same MusicBrainz recordings (all of them, or all that one release
// has of it), or the same performers play the same parts on the same number
// of tracks, each within two seconds or so. Never across
// works, never when both sit on one album, never on names alone.
export function sameRecording(a, b) {
  if (a.workId !== b.workId || a.id === b.id) return false;
  if (a.albums.some((album) => b.albums.includes(album))) return false;
  const shared = a.mbids.filter((id) => b.mbids.includes(id)).length;
  // All of one release's tracks among the other's: the same recording, or
  // some of its movements on a compilation.
  if (shared && [a, b].some((r) => shared === r.mbids.length && r.mbids.length === r.trackMs.length)) return true;
  if (a.mbids.length && b.mbids.length && !shared) return false;
  const names = (r) => new Set(r.performerNames.map(fold).filter(Boolean));
  const [fewer, more] = [names(a), names(b)].sort((x, y) => x.size - y.size);
  if (!fewer.size || ![...fewer].every((name) => more.has(name))) return false;
  if (a.parts.size !== b.parts.size) return excerptOf(...(a.parts.size < b.parts.size ? [a, b] : [b, a]));
  if (a.parts.size === 0) return false;
  // One release naming only the soloist, where the other names everyone:
  // three timings or more have to agree. So many leave room for a second or
  // two more of silence on a long movement.
  const many = a.parts.size > 2 && a.trackMs.length > 2;
  if (fewer.size !== more.size && !many) return false;
  const close = (ms, other) => other != null && Math.abs(other - ms) <= (many ? Math.max(2000, ms * 0.004) : 2000);
  // One variation of 26 cut elsewhere doesn't make it another performance.
  const off = [...a.parts].filter(([key, ms]) => !close(ms, b.parts.get(key)));
  if (off.length > Math.floor(a.parts.size / 12) || off.some(([key, ms]) => !(Math.abs(ms - b.parts.get(key)) <= 5000))) return false;
  // The same tracks, too: one release's single track holding three
  // movements is a different cut from another's three tracks.
  return a.trackMs.length === b.trackMs.length && a.trackMs.filter((ms, i) => !close(ms, b.trackMs[i])).length <= off.length;
}

// Some movements of a recording on another release, by the same people: two
// timings that agree to a second or so, or one of four minutes or more. A
// shorter piece alone can take as long twice.
function excerptOf(part, whole) {
  const timings = [...part.parts];
  if (!timings.length || part.trackMs.length !== timings.length || whole.trackMs.length !== whole.parts.size) return false;
  if (timings.length === 1 && timings[0][1] < 240000) return false;
  return timings.every(([key, ms]) => !key.startsWith("seq:") && whole.parts.has(key) && Math.abs(whole.parts.get(key) - ms) <= (timings.length > 2 ? 2500 : 1500));
}

const performancePair = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
// Stored reissue decisions: { linked, unlinked } sets of performance pairs.
// Matching links what the rule joins (`same_recording`); an admin's latest
// link or unlink of a pair holds.
export function reissueState(c) {
  const linked = new Set(c.db.prepare("SELECT source_id,target_id FROM relation WHERE kind='same_recording'").all().map((row) => performancePair(row.source_id, row.target_id)));
  const unlinked = new Set();
  for (const row of c.db.prepare("SELECT action,data FROM audit_event WHERE action IN ('reissue.link','reissue.unlink') ORDER BY id").iterate()) {
    const { a, b } = JSON.parse(row.data);
    if (row.action === "reissue.unlink") unlinked.add(performancePair(a, b));
    else unlinked.delete(performancePair(a, b));
  }
  return { linked, unlinked };
}

// Realizations grouped into recordings, each of one work: [{ key,
// realizations: [...] }]. With the stored `state`, a link joins and an admin's
// unlink keeps apart; the rule decides only pairs with neither.
export function groupRecordings(recordings, state = null) {
  const same = (a, b) => {
    if (state && a.performanceId && b.performanceId && a.performanceId !== b.performanceId) {
      const key = performancePair(a.performanceId, b.performanceId);
      if (state.linked.has(key)) return true;
      if (state.unlinked.has(key)) return false;
    }
    return sameRecording(a, b);
  };
  const groups = [];
  const ofWork = new Map();
  for (const recording of recordings) {
    if (!ofWork.has(recording.workId)) ofWork.set(recording.workId, []);
    const group = ofWork.get(recording.workId).find((g) => g.realizations.some((other) => same(recording, other)));
    if (group) group.realizations.push(recording);
    else {
      const alone = { key: recording.id, realizations: [recording] };
      groups.push(alone);
      ofWork.get(recording.workId).push(alone);
    }
  }
  // The release with most of it speaks for the recording, not an excerpt.
  for (const group of groups) {
    group.realizations.sort((a, b) => b.parts.size - a.parts.size);
    group.key = group.realizations[0].id;
  }
  return groups;
}

function addTerms(terms, doc, value, field) {
  for (const word of words(value)) {
    if (field !== FIELD.composerSkeleton) terms.add(`${word}\u0000${doc}\u0000${field}`);
    const skeletonField = { [FIELD.primary]: FIELD.skeleton, [FIELD.composerSkeleton]: FIELD.composerSkeleton }[field];
    const skel = skeletonField ? skeleton(word) : "";
    if (skel) terms.add(`${skel}\u0000${doc}\u0000${skeletonField}`);
  }
}

// The index's tables. A rebuild fills a second set a few documents at a
// time and swaps it in whole, so no writer waits long and a search always
// has a full index.
const TABLES = {
  search_doc: `id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, work_id TEXT, title TEXT NOT NULL,
    subtitle TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', owned INTEGER NOT NULL DEFAULT 0,
    boost REAL NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(data)),
    sort_title TEXT NOT NULL DEFAULT '', sort_key TEXT NOT NULL DEFAULT '', sort_date TEXT NOT NULL DEFAULT '', UNIQUE(kind,ref)`,
  search_term: "term TEXT NOT NULL, doc INTEGER NOT NULL, field INTEGER NOT NULL, PRIMARY KEY(term,doc,field)",
  search_key: "key TEXT NOT NULL, doc INTEGER NOT NULL, PRIMARY KEY(key,doc)",
  search_facet: "facet TEXT NOT NULL, value TEXT NOT NULL, doc INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY(facet,value,doc)",
};
const NEXT = "_next";
const DOCS_A_WRITE = 250;

// Rebuilds the index when the catalogue changed since it was built. Returns
// { rebuilt, docs, ms, lockMs }, lockMs being the longest any other writer
// waited. A busy database leaves the previous index in place.
export function ensureSearchIndex(c, { force = false } = {}) {
  const started = performance.now();
  const stamp = catalogueStamp(c);
  const state = c.db.prepare("SELECT stamp,docs FROM search_state WHERE id=1").get();
  if (!force && state?.stamp === stamp) return { rebuilt: false, docs: state.docs, ms: performance.now() - started, lockMs: 0 };
  const docs = buildDocuments(c);
  let lockMs = 0;
  const write = (work) => {
    let locked;
    transaction(c.db, () => {
      locked = performance.now();
      work();
    });
    lockMs = Math.max(lockMs, performance.now() - locked);
  };
  write(() => {
    for (const [table, columns] of Object.entries(TABLES)) {
      c.db.exec(`DROP TABLE IF EXISTS ${table}${NEXT}`);
      c.db.exec(`CREATE TABLE ${table}${NEXT} (${columns})${table === "search_doc" ? "" : " WITHOUT ROWID"}`);
    }
  });
  const insertDoc = c.db.prepare(`INSERT INTO search_doc${NEXT}(id,kind,ref,work_id,title,subtitle,detail,owned,boost,data,sort_title,sort_key,sort_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertTerm = c.db.prepare(`INSERT OR IGNORE INTO search_term${NEXT} VALUES (?,?,?)`);
  const insertKey = c.db.prepare(`INSERT OR IGNORE INTO search_key${NEXT} VALUES (?,?)`);
  const insertFacet = c.db.prepare(`INSERT OR IGNORE INTO search_facet${NEXT} VALUES (?,?,?,?)`);
  for (let from = 0; from < docs.length; from += DOCS_A_WRITE) {
    // Worked out before the write, which then only inserts.
    const rows = docs.slice(from, from + DOCS_A_WRITE).map((doc, index) => {
      const id = from + index + 1;
      const sort = doc.sort || {};
      const terms = new Set();
      for (const value of doc.primary) addTerms(terms, id, value, FIELD.primary);
      for (const value of doc.secondary) addTerms(terms, id, value, FIELD.secondary);
      for (const value of doc.composers || []) addTerms(terms, id, value, FIELD.composerSkeleton);
      return {
        id,
        doc: [id, doc.kind, doc.ref, doc.workId ?? null, doc.title.slice(0, 500), doc.subtitle.slice(0, 500), doc.detail.slice(0, 500), doc.owned ? 1 : 0, doc.boost || 0, JSON.stringify(doc.data || {}), String(sort.title || "").slice(0, 200), String(sort.key || "").slice(0, 200), String(sort.date || "").slice(0, 20)],
        terms: [...terms].map((entry) => entry.split("\u0000")),
        keys: doc.keys,
        facets: doc.facets,
      };
    });
    write(() => {
      for (const { id, doc, terms, keys, facets } of rows) {
        insertDoc.run(...doc);
        for (const [term, , field] of terms) insertTerm.run(term, id, Number(field));
        for (const key of keys) insertKey.run(key, id);
        for (const [facet, value, label] of facets) insertFacet.run(facet, String(value).slice(0, 200), id, String(label).slice(0, 200));
      }
    });
  }
  write(() => {
    for (const table of Object.keys(TABLES)) {
      c.db.exec(`DROP TABLE ${table}`);
      c.db.exec(`ALTER TABLE ${table}${NEXT} RENAME TO ${table}`);
    }
    c.db.exec("CREATE INDEX search_facet_doc ON search_facet(doc); CREATE INDEX search_doc_sort_title ON search_doc(kind,sort_title)");
    c.db.prepare("INSERT INTO search_state VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp,built_at=excluded.built_at,docs=excluded.docs").run(stamp, Date.now(), docs.length);
  });
  return { rebuilt: true, docs: docs.length, ms: performance.now() - started, lockMs };
}

const keysOf = (...sources) => [...new Set(sources.flat().flatMap((value) => catalogueKeys(value).map((item) => item.key)))];

export function buildDocuments(c) {
  const values = resolvedValues(c);
  const tracks = classicalTracks(c);
  const name = (id) => text(values.get(id)?.name) || text(values.get(id)?.title) || "";
  const entities = c.db.prepare("SELECT id,kind FROM entity WHERE deleted_at IS NULL AND kind IN ('work','movement','person','ensemble','collection')").all();
  const kindOf = new Map(entities.map((e) => [e.id, e.kind]));
  const creditsOf = new Map();
  for (const row of c.db.prepare("SELECT target_id,contributor_id,role,instrument FROM credit WHERE state='active' ORDER BY position,id").iterate()) {
    if (!kindOf.has(row.contributor_id)) continue;
    if (!creditsOf.has(row.target_id)) creditsOf.set(row.target_id, []);
    creditsOf.get(row.target_id).push({ id: row.contributor_id, role: row.role, instrument: row.instrument });
  }
  const movementsOf = new Map();
  const workOfMovement = new Map();
  for (const row of c.db.prepare("SELECT source_id,target_id FROM relation WHERE kind='movement' ORDER BY position,occurrence,id").iterate()) {
    if (kindOf.get(row.source_id) !== "work" || !kindOf.has(row.target_id)) continue;
    if (!movementsOf.has(row.source_id)) movementsOf.set(row.source_id, []);
    movementsOf.get(row.source_id).push(row.target_id);
    workOfMovement.set(row.target_id, row.source_id);
  }
  const collectionsOf = new Map();
  for (const row of c.db.prepare("SELECT source_id,target_id FROM relation WHERE kind='collection_member'").iterate()) {
    if (!collectionsOf.has(row.target_id)) collectionsOf.set(row.target_id, []);
    collectionsOf.get(row.target_id).push(row.source_id);
  }
  const recordings = ownedRecordings(c, tracks, values);
  const groups = groupRecordings(recordings, reissueState(c));
  const recordingsOf = new Map();
  for (const group of groups) {
    const workId = group.realizations[0].workId;
    if (!recordingsOf.has(workId)) recordingsOf.set(workId, []);
    recordingsOf.get(workId).push(group);
  }
  const composersOf = (workId) => (creditsOf.get(workId) || []).filter((k) => k.role === "composer");
  const workTitle = (workId) => text(values.get(workId)?.title) || "Untitled work";
  const docs = [];

  // Works, with what their recordings add to filters.
  const workFacets = new Map();
  const workKeys = new Map();
  for (const { id } of entities.filter((e) => e.kind === "work")) {
    const v = values.get(id) || {};
    const title = workTitle(id);
    const composers = composersOf(id);
    const facts = workFacts(title, { catalogue: list(v.catalogue), key: text(v.key), nickname: text(v.nickname), form: text(v.form) });
    const facets = [];
    for (const k of composers) facets.push(["composer", k.id, name(k.id)]);
    if (text(v.period)) facets.push(["period", fold(v.period), text(v.period)]);
    if (facts.form) facets.push(["form", fold(facts.form), facts.form]);
    for (const instrument of list(v.instrumentation)) facets.push(["instrument", fold(instrument), instrument]);
    workFacets.set(id, facets);
    const groupsHere = recordingsOf.get(id) || [];
    const recordingFacets = groupsHere.flatMap((group) => recordingGroupFacets(group, name));
    const owned = groupsHere.length > 0;
    docs.push({
      kind: "work",
      ref: id,
      workId: id,
      title,
      subtitle: composers.map((k) => name(k.id)).filter(Boolean).join(", "),
      detail: [text(v.nickname) && !fold(title).includes(fold(v.nickname)) && `“${text(v.nickname)}”`, owned ? `${groupsHere.length} recording${groupsHere.length === 1 ? "" : "s"}` : "Not in your library"].filter(Boolean).join(" · "),
      owned,
      boost: KIND_BOOST.work,
      primary: [title, text(v.nickname), ...list(v.aliases), ...list(v.catalogue)],
      secondary: [...composers.map((k) => name(k.id)), ...composers.flatMap((k) => list(values.get(k.id)?.aliases)), text(v.key), text(v.form), ...(collectionsOf.get(id) || []).map(name)],
      composers: composers.map((k) => name(k.id)),
      keys: workKeys.set(id, keysOf(title, list(v.catalogue), list(v.aliases), text(v.nickname))).get(id),
      facets: [...facets, ...dedupeFacets(recordingFacets.filter(([facet]) => facet !== "year" && facet !== "type")), ["owned", owned ? "owned" : "missing", owned ? "In your library" : "Not in your library"]],
      data: { nickname: facts.nickname, form: facts.form, catalogue: facts.catalogue[0] || "", date: text(v.date), recordings: groupsHere.length },
      sort: { title: sortTitle(v, title), key: sortKey(workKeys.get(id)), date: sortDate(v.date) },
    });
  }

  // Movements, under their work.
  for (const [workId, movements] of movementsOf) {
    const title = workTitle(workId);
    const composers = composersOf(workId).map((k) => name(k.id));
    const owned = (recordingsOf.get(workId) || []).length > 0;
    movements.forEach((movement, index) => {
      const v = values.get(movement) || {};
      const movementTitle = text(v.title) || `Movement ${index + 1}`;
      docs.push({
        kind: "movement",
        ref: movement,
        workId,
        title: movementTitle,
        subtitle: [title, composers.join(", ")].filter(Boolean).join(" · "),
        detail: "",
        owned,
        boost: KIND_BOOST.movement,
        primary: [movementTitle, ...list(v.aliases)],
        secondary: [title, text(values.get(workId)?.nickname), ...composers],
        keys: keysOf(title),
        facets: [...(workFacets.get(workId) || []), ["owned", owned ? "owned" : "missing", owned ? "In your library" : "Not in your library"]],
        data: { position: index + 1 },
        sort: { title: fold(movementTitle), key: String(index + 1).padStart(6, "0"), date: "" },
      });
    });
  }

  // Owned recordings, one per performance however many albums carry it.
  for (const group of groups) {
    const lead = group.realizations[0];
    const work = values.get(lead.workId) || {};
    const title = workTitle(lead.workId);
    const composers = composersOf(lead.workId).map((k) => name(k.id));
    const albums = [...new Set(group.realizations.map((r) => r.album).filter(Boolean))];
    const years = group.realizations.map((r) => r.year).filter(Boolean);
    const movements = movementsOf.get(lead.workId) || [];
    const have = movements.filter((m) => group.realizations.some((r) => r.parts.has(m))).length;
    const complete = have === movements.length;
    // Everyone credited on any release of it, once each.
    const people = group.realizations
      .flatMap((r) => r.people)
      .filter((p, at, all) => all.findIndex((other) => other.id === p.id) === at)
      .slice(0, 40)
      .map((p) => ({ id: p.id, role: p.role, instrument: p.instrument || null }));
    docs.push({
      kind: "recording",
      ref: group.key,
      workId: lead.workId,
      title: lead.performerNames.join(", ") || albums[0] || "Recording",
      subtitle: [title, composers.join(", ")].filter(Boolean).join(" · "),
      detail: [albums.join(" / "), years.length ? Math.min(...years) : null, group.realizations.length > 1 ? `${group.realizations.length} releases` : null].filter(Boolean).join(" · "),
      owned: true,
      boost: KIND_BOOST.recording,
      primary: [...lead.performerNames, ...lead.people.flatMap((p) => list(values.get(p.id)?.aliases))],
      secondary: [title, text(work.nickname), ...list(work.aliases), ...composers, ...albums],
      keys: keysOf(title, list(work.catalogue), list(work.aliases)),
      facets: [...(workFacets.get(lead.workId) || []), ...recordingGroupFacets(group, name), ...creditFacets(group.realizations.flatMap((r) => r.people)), ["type", complete ? "complete" : "partial", complete ? "Complete work" : "Excerpt or incomplete"], ["owned", "owned", "In your library"]],
      sort: { title: fold(title), key: sortKey(workKeys.get(lead.workId)), date: years.length ? String(Math.min(...years)) : "" },
      data: {
        realizations: group.realizations.map((r) => r.id),
        albums: [...new Set(group.realizations.flatMap((r) => r.albums))],
        roles: Object.fromEntries(lead.people.map((p) => [p.id, p.role])),
        performance: lead.performanceId,
        work: title,
        composers: composersOf(lead.workId).map((k) => [k.id, name(k.id)]),
        people,
        have,
        of: movements.length,
        year: years.length ? Math.min(...years) : null,
      },
    });
  }

  // Contributors, by the roles the catalogue gives them.
  const roles = new Map();
  for (const [target, list_] of creditsOf)
    for (const k of list_) {
      if (!roles.has(k.id)) roles.set(k.id, { roles: new Set(), credits: [], works: 0, recordings: 0 });
      const entry = roles.get(k.id);
      entry.roles.add(k.role);
      entry.credits.push(k);
      if (kindOf.get(target) === "work") entry.works++;
      else entry.recordings++;
    }
  for (const [id, entry] of roles) {
    const v = values.get(id) || {};
    const display = name(id);
    if (!display) continue;
    const isComposer = entry.roles.has("composer");
    const performerRoles = [...entry.roles].filter((role) => PERFORMER_ROLES.has(role));
    const facets = [];
    if (isComposer) facets.push(["composer", id, display]);
    for (const role of performerRoles) {
      facets.push(["performer", id, display]);
      if (role === "conductor") facets.push(["conductor", id, display]);
      if (ENSEMBLE_ROLES.has(role)) facets.push(["ensemble", id, display]);
    }
    if (performerRoles.length) facets.push(...creditFacets(entry.credits.filter((k) => PERFORMER_ROLES.has(k.role))));
    const common = { ref: id, title: display, owned: true, primary: [display, ...list(v.aliases)], secondary: [], keys: [], facets: dedupeFacets(facets), sort: { title: sortTitle(v, display), key: "", date: sortDate(v.date) } };
    // A fixed order: credits can share a position, and their ids are random.
    const label = [...entry.roles].sort((a, b) => roleRank(a) - roleRank(b) || (a < b ? -1 : 1)).map((role) => ROLE_LABEL[role] || role).join(" · ");
    const entity = kindOf.get(id);
    if (isComposer) docs.push({ ...common, kind: "composer", subtitle: "Composer", detail: `${entry.works} work${entry.works === 1 ? "" : "s"}`, boost: KIND_BOOST.composer, data: { roles: [...entry.roles], entity } });
    if (performerRoles.length) docs.push({ ...common, kind: "performer", subtitle: label, detail: "", boost: KIND_BOOST.performer, data: { roles: performerRoles, entity } });
  }

  // Albums holding classical tracks.
  const albums = new Map();
  for (const track of tracks.values()) {
    if (!track.albumId) continue;
    if (!albums.has(track.albumId)) albums.set(track.albumId, { title: text(track.hints.album) || "Unknown album", artist: text(track.hints.albumArtist || track.hints.artist), year: yearOf(track.hints.date) ?? yearOf(track.hints.year), tracks: 0, works: new Set() });
    albums.get(track.albumId).tracks++;
  }
  for (const recording of recordings) for (const album of recording.albums) albums.get(album)?.works.add(recording.workId);
  for (const [albumId, album] of albums) {
    const works = [...album.works];
    docs.push({
      kind: "release",
      ref: albumId,
      title: album.title,
      subtitle: album.artist,
      detail: [album.year, `${album.tracks} track${album.tracks === 1 ? "" : "s"}`].filter(Boolean).join(" · "),
      owned: true,
      boost: KIND_BOOST.release,
      primary: [album.title],
      secondary: [album.artist, ...works.map(workTitle)],
      keys: [...new Set([...keysOf(album.title), ...works.flatMap((w) => workKeys.get(w) || [])])],
      facets: dedupeFacets([...works.flatMap((w) => workFacets.get(w) || []), ...(album.year ? [["year", String(album.year), String(album.year)]] : []), ["owned", "owned", "In your library"]]),
      data: { works },
      sort: { title: fold(album.title), key: "", date: album.year ? String(album.year) : "" },
    });
  }
  return docs;
}

function recordingGroupFacets(group, name) {
  const facets = [];
  // Tag names stand in for performers only while no release has credits.
  const credited = group.realizations.some((recording) => recording.people.length);
  for (const recording of group.realizations) {
    for (const person of recording.people) {
      facets.push(["performer", person.id, person.name || name(person.id)]);
      if (person.role === "conductor") facets.push(["conductor", person.id, person.name]);
      if (ENSEMBLE_ROLES.has(person.role)) facets.push(["ensemble", person.id, person.name]);
    }
    if (!credited) for (const performer of recording.taggedPerformers) facets.push(["performer", `name:${fold(performer)}`, performer]);
    if (recording.year) facets.push(["year", String(recording.year), String(recording.year)]);
    if (recording.live) facets.push(["type", "live", "Live"]);
  }
  return dedupeFacets(facets);
}

// What performers' credits add: their roles, and the instruments they play.
function creditFacets(credits) {
  const facets = [];
  for (const credit of credits) {
    if (!PERFORMER_ROLES.has(credit.role)) continue;
    facets.push(["role", credit.role, ROLE_LABEL[credit.role] || credit.role]);
    if (text(credit.instrument)) facets.push(["instrument", fold(credit.instrument), text(credit.instrument)]);
  }
  return facets;
}

// Sort keys stored beside each document, so lists sort without reading
// every one: a folded title (a person's sort name when set), the first
// catalogue number with its numbers padded ("op:000027:000002" sorts after
// "op:000009"), and a year or date.
const sortTitle = (values, title) => fold(text(values.sortName) || title);
const sortKey = (keys = []) => (keys[0] ? keys[0].replace(/\d+/g, (digits) => digits.padStart(6, "0")) : "");
const sortDate = (value) => (typeof value === "string" && /^\d{4}/.test(value.trim()) ? value.trim().slice(0, 10) : "");

function dedupeFacets(facets) {
  const seen = new Set();
  return facets.filter(([facet, value]) => !seen.has(`${facet}\u0000${value}`) && seen.add(`${facet}\u0000${value}`));
}

// -- querying ---------------------------------------------------------------

const PREFIX_END = "\u{10ffff}";

// Documents matching `word`: Map(doc -> best weight).
function wordMatches(c, word) {
  const out = new Map();
  const better = (doc, weight) => out.set(doc, Math.max(out.get(doc) || 0, weight));
  const rows =
    word.length >= 2
      ? c.db.prepare("SELECT term,doc,field FROM search_term WHERE term>=? AND term<? AND field<2").all(word, word + PREFIX_END)
      : c.db.prepare("SELECT term,doc,field FROM search_term WHERE term=? AND field<2").all(word);
  for (const row of rows) {
    const exact = row.term === word;
    better(row.doc, row.field === FIELD.primary ? (exact ? 10 : 6) : exact ? 4 : 2.5);
  }
  const skel = skeleton(word);
  if (skel) for (const row of c.db.prepare("SELECT doc,field FROM search_term WHERE term=? AND field>=2").all(skel)) better(row.doc, row.field === FIELD.skeleton ? 5 : 3);
  if (!out.size) for (const term of misspelled(c, word)) for (const row of c.db.prepare("SELECT doc,field FROM search_term WHERE term=? AND field<2").all(term)) better(row.doc, row.field === FIELD.primary ? 3 : 2);
  return out;
}

// For a word nothing has: the indexed words one slip away ("beethovn",
// "golberg", "pathetqiue"), or two in a word of eight letters or more. The
// first letter is taken as right.
function misspelled(c, word) {
  if (word.length < 5 || /\d/.test(word)) return [];
  const slips = slipsIn(word);
  let best = slips + 1;
  let found = [];
  for (const { term } of c.db
    .prepare("SELECT DISTINCT term FROM search_term WHERE term>=? AND term<? AND field<2 AND length(term) BETWEEN ? AND ?")
    .iterate(word[0], word[0] + PREFIX_END, word.length - slips, word.length + slips)) {
    const distance = editDistance(word, term, slips);
    if (distance < best) [best, found] = [distance, []];
    if (distance === best && distance <= slips) found.push(term);
  }
  return found;
}

export const slipsIn = (word) => (word.length < 5 ? 0 : word.length < 8 ? 1 : 2);
// Letters missed, added, changed or swapped with the next, up to `most`.
export function editDistance(a, b, most) {
  let before = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    if (Math.min(...row) > most) return most + 1;
    [before, previous] = [previous, row];
  }
  return previous[b.length];
}

function keyMatchesDocs(c, key) {
  const out = new Map();
  for (const row of c.db.prepare("SELECT key,doc FROM search_key WHERE key>=? AND key<?").all(key, key + PREFIX_END)) {
    if (!keyMatches(key, row.key)) continue;
    out.set(row.doc, Math.max(out.get(row.doc) || 0, row.key === key ? 40 : 18));
  }
  return out;
}

const intersect = (a, b) => {
  const out = new Map();
  for (const [doc, weight] of a) if (b.has(doc)) out.set(doc, weight + b.get(doc));
  return out;
};

export function normalizeFilters(raw) {
  const filters = {};
  for (const [key, value] of Object.entries(raw || {})) {
    if (!FACET_KEYS.has(key)) continue;
    const values = [].concat(value).filter((v) => typeof v === "string" && v && v.length <= 200).slice(0, 10);
    if (values.length) filters[key] = values;
  }
  return filters;
}

// Searches the index. `q` may be empty when filters are set, or with
// `browse` and `kinds` to list every document of those kinds. Results come in
// typed sections, works first; facets count what the current results hold.
// `accept(doc, data)` keeps only some documents (a list of conductors);
// `sort` orders each section by relevance (the default), "title",
// "catalogue", "date" or "date-desc", from the sort keys stored beside each
// document. Among equals, the one with more recordings leads.
// `countFacets: false` leaves the facets out.
export function searchCatalogue(c, { q = "", filters = {}, kinds = null, limit = 8, offset = 0, ensure = true, browse = false, accept = null, sort = "relevance", countFacets = true } = {}) {
  const started = performance.now();
  // `ensure: false` inside a read-only snapshot: the caller brought the index
  // up to date first.
  const index = ensure ? ensureSearchIndex(c) : { rebuilt: false, docs: c.db.prepare("SELECT docs FROM search_state WHERE id=1").get()?.docs ?? 0, ms: 0 };
  const query = parseQuery(String(q).slice(0, 200));
  const wanted = normalizeFilters(filters);
  let scores = null;
  for (const key of query.keys) scores = scores ? intersect(scores, keyMatchesDocs(c, key)) : keyMatchesDocs(c, key);
  for (const word of query.words) {
    if (scores && !scores.size) break;
    const found = wordMatches(c, word);
    scores = scores ? intersect(scores, found) : found;
  }
  if (scores) for (const word of query.optional) for (const [doc, weight] of wordMatches(c, word)) if (scores.has(doc)) scores.set(doc, scores.get(doc) + weight * 0.1);
  if (!scores) {
    // Filters alone browse everything they allow; a list browses its kinds.
    const listing = browse && kinds?.length;
    if (!Object.keys(wanted).length && !listing) return emptyResult(q, index, started);
    scores = new Map(
      (listing
        ? c.db.prepare(`SELECT id FROM search_doc WHERE kind IN (${kinds.map(() => "?").join(",")})`).all(...kinds)
        : c.db.prepare("SELECT id FROM search_doc").all()
      ).map((row) => [row.id, 0]),
    );
  }
  // Filters: a document must carry every chosen facet (any of its values).
  for (const [facet, values] of Object.entries(wanted)) {
    const allowed = new Set(
      c.db
        .prepare(`SELECT doc FROM search_facet WHERE facet=? AND value IN (${values.map(() => "?").join(",")})`)
        .all(facet, ...values)
        .map((row) => row.doc),
    );
    for (const doc of [...scores.keys()]) if (!allowed.has(doc)) scores.delete(doc);
  }
  const ids = [...scores.keys()];
  const docs = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const row of c.db.prepare(`SELECT * FROM search_doc WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk)) docs.set(row.id, row);
  }
  const folded = fold(q);
  const numbers = query.words.filter((word) => /^\d{1,2}$/.test(word));
  const ranked = [];
  for (const [id, weight] of scores) {
    const doc = docs.get(id);
    if (!doc || (kinds && !kinds.includes(doc.kind))) continue;
    const data = parse(doc.data, {});
    if (accept && !accept(doc, data)) continue;
    // "Beethoven 5" is his Symphony No. 5 before his Op. 5, and before his
    // other No. 5s.
    const numbered = numbers.some((number) => new RegExp(`\\b(?:no|nr) ${number}\\b`).test(fold(doc.title))) ? (/\b(?:symphon|sinfon)/.test(fold(doc.title)) ? 4 : 2) : 0;
    // A movement called just "Symphony" (Messiah's) is no reason to put its
    // work above symphonies.
    const exact = (doc.kind !== "movement" || folded.includes(" ")) && folded && (fold(doc.title) === folded || fold(data.nickname) === folded) ? 25 : 0;
    ranked.push({ doc, data, score: weight + doc.boost + exact + numbered + (doc.owned ? 2 : 0) });
  }
  // A recording or movement that matched every word lifts its work:
  // "Beethoven Levit" finds the sonatas Levit plays, and "Clair de lune" the
  // Suite bergamasque.
  const workDocs = new Set(ranked.filter((r) => r.doc.kind === "work").map((r) => r.doc.ref));
  const lifted = new Map();
  for (const r of ranked) {
    if (!["recording", "movement"].includes(r.doc.kind) || workDocs.has(r.doc.work_id)) continue;
    const score = r.score - KIND_BOOST[r.doc.kind] + KIND_BOOST.work - 4;
    if (!(lifted.get(r.doc.work_id)?.score >= score)) lifted.set(r.doc.work_id, { score, via: r.doc.kind });
  }
  if (lifted.size && (!kinds || kinds.includes("work"))) {
    const refs = [...lifted.keys()];
    for (let i = 0; i < refs.length; i += 500) {
      const chunk = refs.slice(i, i + 500);
      for (const doc of c.db.prepare(`SELECT * FROM search_doc WHERE kind='work' AND ref IN (${chunk.map(() => "?").join(",")})`).all(...chunk))
        ranked.push({ doc, data: parse(doc.data, {}), ...lifted.get(doc.ref) });
    }
  }
  ranked.sort((a, b) => b.score - a.score || (b.data.recordings || 0) - (a.data.recordings || 0) || a.doc.title.localeCompare(b.doc.title) || a.doc.id - b.doc.id);
  if (SORTS[sort]) ranked.sort(SORTS[sort]);
  const sections = [];
  for (const [kind, title] of SECTIONS) {
    const all = ranked.filter((r) => r.doc.kind === kind);
    if (!all.length) continue;
    sections.push({ id: kind, title, total: all.length, items: all.slice(offset, offset + limit).map(resultItem) });
  }
  const facets = !countFacets ? [] : facetCounts(c, ranked.map((r) => r.doc.id), wanted);
  return {
    version: 1,
    query: String(q),
    filters: wanted,
    keys: query.keys,
    total: ranked.length,
    // The best match leads, whatever its kind: works rank first among equals.
    best: ranked[0] ? resultItem(ranked[0]) : null,
    sections,
    facets,
    index: { docs: index.docs, rebuilt: index.rebuilt, buildMs: Math.round(index.ms) },
    ms: Math.round(performance.now() - started),
  };
}

// Sort orders for lists. Documents without the key (a work with no catalogue
// number or date) follow those with it; ties keep the title order.
const last = (a, b) => (a && b ? a.localeCompare(b) : a ? -1 : b ? 1 : 0);
// Numbers in titles sort as numbers: No. 2 before No. 10.
const natural = new Intl.Collator("en", { numeric: true });
const byTitle = (a, b) => natural.compare(a.doc.sort_title, b.doc.sort_title) || natural.compare(a.doc.title, b.doc.title) || a.doc.id - b.doc.id;
const SORTS = {
  title: byTitle,
  catalogue: (a, b) => last(a.doc.sort_key, b.doc.sort_key) || byTitle(a, b),
  date: (a, b) => last(a.doc.sort_date, b.doc.sort_date) || byTitle(a, b),
  "date-desc": (a, b) => (a.doc.sort_date && b.doc.sort_date ? b.doc.sort_date.localeCompare(a.doc.sort_date) : last(a.doc.sort_date, b.doc.sort_date)) || byTitle(a, b),
};
export const SORT_ORDERS = Object.keys(SORTS);

function emptyResult(q, index, started) {
  return { version: 1, query: String(q), filters: {}, keys: [], total: 0, best: null, sections: [], facets: [], index: { docs: index.docs, rebuilt: index.rebuilt, buildMs: Math.round(index.ms) }, ms: Math.round(performance.now() - started) };
}

function resultItem({ doc, data, via, score }) {
  return {
    score,
    id: `${doc.kind}:${doc.ref}`,
    kind: doc.kind,
    ref: doc.ref,
    workId: doc.work_id || null,
    title: doc.title,
    subtitle: doc.subtitle,
    detail: via ? [doc.detail, `Matched through a ${via}`].filter(Boolean).join(" · ") : doc.detail,
    owned: doc.owned === 1,
    ...(doc.kind === "recording" && { realizations: data.realizations || [], albums: data.albums || [] }),
    ...(doc.kind === "release" && { albumId: doc.ref }),
    // Whether a contributor's page is a person's or an ensemble's.
    ...((doc.kind === "performer" || doc.kind === "composer") && { entity: data.entity === "ensemble" ? "ensemble" : "person" }),
  };
}

function facetCounts(c, docIds, wanted) {
  if (!docIds.length) return [];
  const counts = new Map();
  for (let i = 0; i < docIds.length; i += 500) {
    const chunk = docIds.slice(i, i + 500);
    for (const row of c.db.prepare(`SELECT facet,value,label,count(*) AS n FROM search_facet WHERE doc IN (${chunk.map(() => "?").join(",")}) GROUP BY facet,value`).all(...chunk)) {
      const key = `${row.facet}\u0000${row.value}`;
      const prior = counts.get(key);
      counts.set(key, { facet: row.facet, value: row.value, label: row.label, count: (prior?.count || 0) + row.n });
    }
  }
  return FACETS.map(([key, label]) => ({
    key,
    label,
    selected: wanted[key] || [],
    options: [...counts.values()]
      .filter((entry) => entry.facet === key)
      .sort((a, b) => (key === "year" ? Number(b.value) - Number(a.value) : b.count - a.count || a.label.localeCompare(b.label)))
      .slice(0, 50)
      .map(({ value, label: optionLabel, count }) => ({ value, label: optionLabel, count })),
  })).filter((facet) => facet.options.length || facet.selected.length);
}
