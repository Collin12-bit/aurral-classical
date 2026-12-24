// Who plays each recording, as MusicBrainz credits it: the conductor, the
// orchestra, each soloist with their instrument, and everyone's MusicBrainz
// artist ID, for the recording pages' "On this recording".
//
// Tags rarely say who conducted or who played which instrument, so the scan's
// derived credits name everyone a "performer". This job asks MusicBrainz once
// per recording: the answer replaces the derived credits as provider credits,
// and the performance is marked with the recording it was asked about, so it
// is asked again only when its first recording changes (or LOOKUP_VERSION
// does). Credits an admin made or removed are never touched.
//
// It runs only when nothing else waits, like English names, and every request
// goes through the shared throttle and disk cache.
import { answered } from "../mb.js";
import { transaction } from "./database.js";
import { ModelJobs } from "./jobs.js";
import { Metadata } from "./metadata.js";
import { PERFORMING_ROLES, contributorFor, contributorIndex, contributorKey, ensembleRole as roleByName, performerNames } from "./contributors.js";
import { ENSEMBLE } from "./credits.js";
import { resolvedName } from "./auto-match.js";

export const PERFORMERS = "performer_lookup";
// p2: also when the recording was first released. p3: also who only wrote or
// arranged the music, of the people the artist tag names. p4: choirs named
// for their orchestra are choirs.
export const LOOKUP_VERSION = "p4";
export const PERFORMERS_PRIORITY = -1;
const RETRY_MS = 60 * 60 * 1000;

const words = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// Each performance's first recording ID (its first realization's first track
// that has one), where it was never asked about.
const UNCHECKED = `WITH first AS (
  SELECT p.id AS performance,p.data AS data,
    (SELECT json_extract(t.evidence,'$.hints.recordingMbid') FROM relation pw
       JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
     WHERE pw.kind='performance_work' AND pw.source_id=p.id AND coalesce(json_extract(t.evidence,'$.hints.recordingMbid'),'')!=''
     ORDER BY r.id,i.sequence LIMIT 1) AS recording
  FROM entity p WHERE p.kind='performance' AND p.deleted_at IS NULL)
SELECT performance,recording FROM first
WHERE recording IS NOT NULL AND coalesce(json_extract(data,'$.performersChecked'),'')!=?||':'||recording`;

export function uncheckedPerformances(catalogue) {
  return catalogue.db.prepare(`${UNCHECKED} ORDER BY performance`).all(LOOKUP_VERSION);
}

// Queued when no other job waits and something is left to ask.
export function enqueuePerformersIfIdle(catalogue) {
  const db = catalogue.db;
  if (db.prepare("SELECT 1 FROM model_job WHERE state IN ('queued','running','retry') AND type NOT IN ('scan_chunk','tag_write') LIMIT 1").get()) return false;
  // A run MusicBrainz stopped is tried again an hour later.
  if (db.prepare("SELECT 1 FROM model_job WHERE type=? AND json_extract(progress,'$.stopped') IS NOT NULL AND created_at>? LIMIT 1").get(PERFORMERS, Date.now() - RETRY_MS)) return false;
  if (!db.prepare(`${UNCHECKED} LIMIT 1`).get(LOOKUP_VERSION)) return false;
  db.prepare("DELETE FROM model_job WHERE type=? AND state IN ('done','cancelled','failed')").run(PERFORMERS);
  new ModelJobs(catalogue).enqueue(PERFORMERS, `${PERFORMERS}:${LOOKUP_VERSION}:${Date.now()}`, { priority: PERFORMERS_PRIORITY }, { maxAttempts: 5 });
  return true;
}

// Attributes that say how someone played, not what.
const NOT_INSTRUMENTS = new Set(["solo", "guest", "additional", "co", "assistant", "executive", "minor", "task"]);
const capital = (value) => (value ? value[0].toUpperCase() + value.slice(1) : value);

const kindOf = (artist) => {
  const type = String(artist?.type || "").toLowerCase();
  if (type === "person" || type === "character") return "person";
  if (["orchestra", "choir", "group"].includes(type)) return "ensemble";
  return ENSEMBLE.test(artist?.name || "") ? "ensemble" : "person";
};
const ensembleRole = (artist) => {
  const type = String(artist?.type || "").toLowerCase();
  return ["orchestra", "choir"].includes(type) ? type : roleByName(artist?.name || "");
};

// What one MusicBrainz recording says about who plays it, without names in
// English yet: [{ artist, kind, role, instrument }]. Relations first; where
// there are none, the recording's artist credit, less its composers.
export function recordingPerformers(recording, { composerIds = [] } = {}) {
  const out = [];
  const add = (artist, role, instrument = null) => {
    if (!artist?.id) return;
    const kind = kindOf(artist);
    const fitted = kind === "ensemble" ? ensembleRole(artist) : ["orchestra", "choir", "ensemble"].includes(role) ? "performer" : role;
    const key = `${artist.id}|${fitted}|${instrument || ""}`;
    if (out.some((entry) => `${entry.artist.id}|${entry.role}|${entry.instrument || ""}` === key)) return;
    out.push({ artist, kind, role: fitted, instrument: kind === "ensemble" ? null : instrument });
  };
  for (const rel of recording?.relations || []) {
    if (!rel.artist) continue;
    const attributes = (rel.attributes || []).map((value) => String(value).toLowerCase());
    if (rel.type === "conductor") add(rel.artist, "conductor");
    else if (rel.type === "performing orchestra") add(rel.artist, "orchestra");
    else if (rel.type === "instrument") {
      const role = attributes.includes("solo") ? "soloist" : "performer";
      const played = attributes.filter((value) => !NOT_INSTRUMENTS.has(value));
      if (!played.length) add(rel.artist, role);
      for (const instrument of played) add(rel.artist, role, capital(instrument));
    } else if (rel.type === "vocal") {
      const voice = attributes.filter((value) => !NOT_INSTRUMENTS.has(value)).map((value) => value.replace(/\s+vocals?$/, ""))[0];
      if (voice === "choir") add(rel.artist, "choir");
      else add(rel.artist, attributes.includes("solo") ? "soloist" : "performer", capital(voice && voice !== "lead" ? voice : "voice"));
    } else if (rel.type === "performer") add(rel.artist, "performer");
  }
  // A composer who plays or conducts is credited for it (Rachmaninoff at
  // the piano); only the artist credit, which names composers as well,
  // leaves them out.
  if (!out.length)
    for (const credit of recording?.["artist-credit"] || []) if (!composerIds.includes(credit.artist?.id)) add(credit.artist, "performer");
  // Someone credited both alone and with an instrument keeps the instrument.
  return out.filter((entry) => entry.instrument || !out.some((other) => other !== entry && other.artist.id === entry.artist.id && other.instrument));
}

// Replaces one performance's derived credits with MusicBrainz's, and the
// parts an earlier lookup gave the same people. Nothing changes where an
// admin made or removed a performing credit, or where MusicBrainz names no
// one.
export function replacePerformers(catalogue, performance, performers, { index = null, metadata = null } = {}) {
  const db = catalogue.db;
  return transaction(db, () => {
    const roles = [...PERFORMING_ROLES];
    const touched = db
      .prepare(`SELECT 1 FROM credit WHERE target_id=? AND role IN (${roles.map(() => "?").join(",")}) AND (source='manual' OR state='removed') LIMIT 1`)
      .get(performance, ...roles);
    if (touched || !performers.length) return 0;
    db.prepare(`DELETE FROM credit WHERE target_id=? AND source='derived' AND role IN (${roles.map(() => "?").join(",")})`).run(performance, ...roles);
    index ??= contributorIndex(catalogue);
    metadata ??= new Metadata(catalogue);
    let position = db.prepare("SELECT coalesce(max(position),0) AS n FROM credit WHERE target_id=?").get(performance).n;
    let added = 0;
    const kept = new Set();
    const people = new Set();
    for (const entry of performers) {
      const contributor = contributorFor(catalogue, index, entry.name, { kind: entry.kind, mbid: entry.mbid, metadata });
      if (!contributor) continue;
      people.add(contributor);
      const exists = db.prepare("SELECT id FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ? AND state='active'").get(performance, contributor, entry.role, entry.instrument);
      if (exists) {
        kept.add(exists.id);
        continue;
      }
      kept.add(catalogue.credit(performance, contributor, entry.role, { instrument: entry.instrument, position: ++position, source: "provider" }));
      added++;
    }
    // An earlier version had a choir as an orchestra, say.
    const earlier = db.prepare(`SELECT id,contributor_id AS person FROM credit WHERE target_id=? AND source='provider' AND role IN (${roles.map(() => "?").join(",")})`).all(performance, ...roles);
    for (const { id, person } of earlier) if (people.has(person) && !kept.has(id)) db.prepare("DELETE FROM credit WHERE id=?").run(id);
    return added;
  });
}

// Who of the people the artist tag names only wrote, arranged or completed
// the music: this plugin and MusicBrainz's own taggers list them beside the
// players ("Bach — Busoni — Ólafsson"). A name MusicBrainz has playing is
// passed over; each other one is looked for on the work of the first track
// that has it, and the works above, so a recording costs a request or two
// and most none. Returns { arrangers: [artist], names: [every name of all] }.
const WRITING = new Set(["composer", "writer", "lyricist", "librettist", "translator", "reconstructed by", "revised by"]);
const ARRANGING = new Set(["arranger", "instrument arranger", "orchestrator", "vocal arranger"]);
const WORK_INC = "aliases+artist-rels+work-rels";
async function whoWrote(ctx, tracks, recording, performers) {
  const nameKeys = (artist, shown) => {
    const [surname, given] = String(artist["sort-name"] || "").split(/,\s*/);
    return [shown, artist.name, given && `${given} ${surname}`].filter(Boolean).map(contributorKey);
  };
  const plays = new Set(performers.flatMap((entry) => nameKeys(entry.artist, entry.name)));
  const playing = new Set([...performers.map((entry) => entry.artist.id), ...(recording?.["artist-credit"] || []).map((credit) => credit.artist?.id)]);
  const wrote = new Set();
  const arrangers = new Map();
  const add = async (artist, arranged) => {
    if (!artist?.id || playing.has(artist.id)) return;
    const person = await ctx.resolver.person(artist);
    for (const key of nameKeys(artist, person?.name)) wrote.add(key);
    if (arranged) arrangers.set(artist.id, { artist, name: person?.name || artist.name });
  };
  for (const rel of recording?.relations || []) if (ARRANGING.has(rel.type)) await add(rel.artist, true);
  const asked = new Set();
  // Each work read, with the works above it.
  const read = new Map();
  for (const hints of tracks) {
    const names = performerNames(hints).map(contributorKey).filter((key) => key && !plays.has(key) && !wrote.has(key) && !asked.has(key));
    if (!names.length || !hints.workId) continue;
    let above = [hints.workId];
    for (let depth = 0; depth < 4 && above.length && names.some((key) => !wrote.has(key)); depth++) {
      const next = [];
      for (const id of above) {
        if (read.has(id)) {
          next.push(...read.get(id));
          continue;
        }
        const work = await ctx.mb.get("work", id, WORK_INC);
        if (!work && ctx.mb.lastResult === "failed") throw new Error(`MusicBrainz didn't answer for work ${id}`);
        for (const rel of work?.relations || []) {
          if (WRITING.has(rel.type) || ARRANGING.has(rel.type)) await add(rel.artist, ARRANGING.has(rel.type));
        }
        const parents = (work?.relations || []).filter((rel) => rel.type === "parts" && rel.direction === "backward" && rel.work?.id).map((rel) => rel.work.id);
        read.set(id, parents);
        next.push(...parents);
      }
      above = next;
    }
    for (const key of names) asked.add(key);
  }
  return { arrangers: [...arrangers.values()], names: [...wrote].filter((key) => key && !plays.has(key)) };
}
const tracksOf = (catalogue, performance) =>
  catalogue.db
    .prepare(
      `SELECT t.evidence FROM relation pw JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       WHERE pw.kind='performance_work' AND pw.source_id=? ORDER BY r.id,i.sequence`,
    )
    .all(performance)
    .map((row) => JSON.parse(row.evidence).hints || {});
// Kept with the performance, for the pages that read the artist tag, and
// its arrangers credited as that. An admin's credits stay as they are.
function keepWriters(catalogue, performance, { arrangers, names }, { index, metadata = new Metadata(catalogue) }) {
  const db = catalogue.db;
  transaction(db, () => {
    db.prepare("UPDATE entity SET data=json_set(data,'$.wrote',json(?)) WHERE id=?").run(JSON.stringify(names), performance);
    // What the tags had them playing, where MusicBrainz names no player.
    const roles = [...PERFORMING_ROLES].map((role) => `'${role}'`).join(",");
    const playing = db.prepare(`SELECT id,contributor_id AS person,source FROM credit WHERE target_id=? AND state='active' AND role IN (${roles})`).all(performance);
    const writers = playing.filter((credit) => credit.source === "derived" && names.includes(contributorKey(resolvedName(catalogue, credit.person, "name"))));
    if (writers.length < playing.length) for (const { id } of writers) db.prepare("DELETE FROM credit WHERE id=?").run(id);
    if (db.prepare("SELECT 1 FROM credit WHERE target_id=? AND role='arranger' AND (source='manual' OR state='removed') LIMIT 1").get(performance)) return;
    db.prepare("DELETE FROM credit WHERE target_id=? AND role='arranger' AND source='provider'").run(performance);
    let position = db.prepare("SELECT coalesce(max(position),0) AS n FROM credit WHERE target_id=?").get(performance).n;
    for (const { artist, name } of arrangers) {
      const contributor = kindOf(artist) === "person" && contributorFor(catalogue, index, name, { mbid: artist.id, metadata });
      if (contributor) catalogue.credit(performance, contributor, "arranger", { position: ++position, source: "provider" });
    }
  });
}

const markChecked = (catalogue, performance, recording, released = null) =>
  catalogue.db
    .prepare("UPDATE entity SET data=json_set(data,'$.performersChecked',?,'$.firstReleased',?) WHERE id=?")
    .run(`${LOOKUP_VERSION}:${recording}`, String(released || "").match(/^\d{4}/)?.[0] ?? null, performance);

// The work's composers' MusicBrainz IDs, left out of an artist credit.
function composerIdsOf(catalogue, performance) {
  return catalogue.db
    .prepare(
      `SELECT DISTINCT x.record_id FROM relation pw JOIN credit k ON k.target_id=pw.target_id AND k.role='composer' AND k.state='active'
       JOIN external_identity x ON x.entity_id=k.contributor_id AND x.provider='musicbrainz' AND x.record_kind='artist' AND x.state='active'
       WHERE pw.kind='performance_work' AND pw.source_id=?`,
    )
    .all(performance)
    .map((row) => row.record_id);
}

async function askWhoPlays(ctx, catalogue, performance, recording) {
  const found = await ctx.resolver.getRecording(recording);
  if (!found && ctx.mb.lastResult !== "missing") throw new Error(`MusicBrainz didn't answer for recording ${recording}`);
  const performers = [];
  for (const entry of recordingPerformers(found, { composerIds: composerIdsOf(catalogue, performance) })) {
    const person = await ctx.resolver.person(entry.artist);
    if (person?.name) performers.push({ ...entry, name: person.name, mbid: entry.artist.id });
  }
  return { found, performers, writers: found ? await whoWrote(ctx, tracksOf(catalogue, performance), found, performers) : null };
}

// Works the job: every unchecked performance, one MusicBrainz recording at a
// time, progress saved after each. A recording MusicBrainz didn't answer for
// stays unchecked for a later run.
export async function runPerformerLookup(ctx, catalogue, jobs, job, deadline, interrupt) {
  try {
    // Those a stopped run already checked have left the list: it goes on
    // after the last one it asked about.
    const progress = { cursor: 0, credited: 0, after: "", ...job.progress };
    const pending = uncheckedPerformances(catalogue).filter(({ performance }) => performance > progress.after);
    progress.total = progress.cursor + pending.length;
    let index = null;
    let failures = 0;
    for (const { performance, recording } of pending) {
      if (Date.now() >= deadline || (await interrupt())) {
        jobs.checkpoint(job, progress, { leaseMs: 60_000 });
        jobs.yield(job);
        return;
      }
      try {
        const { value, whole } = await answered(ctx.mb, () => askWhoPlays(ctx, catalogue, performance, recording));
        if (!whole) throw new Error(`MusicBrainz didn't answer for all of recording ${recording}`);
        const { found, performers, writers } = value;
        index ??= contributorIndex(catalogue);
        if (writers) keepWriters(catalogue, performance, writers, { index });
        progress.credited += replacePerformers(catalogue, performance, performers, { index });
        markChecked(catalogue, performance, recording, found?.["first-release-date"]);
        failures = 0;
      } catch (error) {
        progress.unanswered = (progress.unanswered || 0) + 1;
        ctx.log(`Performer lookup skipped: ${error.message}`);
        // MusicBrainz down: stop, and start again in an hour.
        if (++failures >= 3) {
          jobs.checkpoint(job, { ...progress, stopped: error.message }, { done: true, leaseMs: 60_000 });
          return;
        }
      }
      progress.cursor++;
      progress.after = performance;
      jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: true });
    }
    // Those MusicBrainz didn't answer for are asked again in an hour.
    jobs.checkpoint(job, progress.unanswered ? { ...progress, stopped: `${progress.unanswered} unanswered` } : progress, { done: true, leaseMs: 60_000 });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`Performer lookup failed: ${error.message}`);
  }
}
