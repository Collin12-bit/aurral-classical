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
import { transaction } from "./database.js";
import { ModelJobs } from "./jobs.js";
import { Metadata } from "./metadata.js";
import { PERFORMING_ROLES, contributorFor, contributorIndex } from "./contributors.js";
import { ENSEMBLE } from "./credits.js";

export const PERFORMERS = "performer_lookup";
// p2: also when the recording was first released.
export const LOOKUP_VERSION = "p2";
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
  if (type === "orchestra" || /\b(orchestr\w*|philharmoni\w*|symphon\w*|sinfoni\w*|staatskapelle)\b/i.test(artist?.name || "")) return "orchestra";
  if (type === "choir" || /\b(choir\w*|chor\w*|coro|chorus|singers|voices)\b/i.test(artist?.name || "")) return "choir";
  return "ensemble";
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

// Replaces one performance's derived credits with MusicBrainz's. Nothing
// changes where an admin made or removed a performing credit, or where
// MusicBrainz names no one.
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
    for (const entry of performers) {
      const contributor = contributorFor(catalogue, index, entry.name, { kind: entry.kind, mbid: entry.mbid, metadata });
      if (!contributor) continue;
      const exists = db.prepare("SELECT 1 FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ? AND state='active'").get(performance, contributor, entry.role, entry.instrument);
      if (exists) continue;
      catalogue.credit(performance, contributor, entry.role, { instrument: entry.instrument, position: ++position, source: "provider" });
      added++;
    }
    return added;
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

// Works the job: every unchecked performance, one MusicBrainz recording at a
// time, progress saved after each. A recording MusicBrainz didn't answer for
// stays unchecked for a later run.
export async function runPerformerLookup(ctx, catalogue, jobs, job, deadline, interrupt) {
  try {
    const pending = uncheckedPerformances(catalogue);
    const progress = { cursor: 0, credited: 0, total: pending.length, ...job.progress };
    let index = null;
    let failures = 0;
    while (progress.cursor < pending.length) {
      if (Date.now() >= deadline || (await interrupt())) {
        jobs.checkpoint(job, progress, { leaseMs: 60_000 });
        jobs.yield(job);
        return;
      }
      const { performance, recording } = pending[progress.cursor];
      try {
        const found = await ctx.resolver.getRecording(recording);
        if (!found && ctx.mb.lastResult !== "missing") throw new Error(`MusicBrainz didn't answer for recording ${recording}`);
        const performers = [];
        for (const entry of recordingPerformers(found, { composerIds: composerIdsOf(catalogue, performance) })) {
          const person = await ctx.resolver.person(entry.artist);
          if (person?.name) performers.push({ ...entry, name: person.name, mbid: entry.artist.id });
        }
        index ??= contributorIndex(catalogue);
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
      jobs.checkpoint(job, progress, { leaseMs: 60_000 });
    }
    // Those MusicBrainz didn't answer for are asked again in an hour.
    jobs.checkpoint(job, progress.unanswered ? { ...progress, stopped: `${progress.unanswered} unanswered` } : progress, { done: true, leaseMs: 60_000 });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`Performer lookup failed: ${error.message}`);
  }
}
