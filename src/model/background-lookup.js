// What the background's own lookups have in common: names in English,
// composers' dates, who plays each recording and introductions. Each asks
// about everything in a list, one at a time, once nothing else waits, and
// marks what it has asked on the entity itself, so a run cut short goes on
// from what is left. What got no answer stays unmarked and is asked again
// an hour later.
import { ModelJobs } from "./jobs.js";

// Below every other job: no lookup holds up a page or the Library's read.
export const LOOKUP_PRIORITY = -1;
const RETRY_MS = 60 * 60 * 1000;
const LEASE_MS = 60_000;
// So many without an answer in a row, and the service is down.
const FAILURES = 3;

// Queued when no other job waits, no run of it ended without answers in the
// last hour (its last lease was taken as it ended), and `left` says there is
// something to ask.
export function enqueueLookup(catalogue, type, version, left) {
  const db = catalogue.db;
  if (db.prepare("SELECT 1 FROM model_job WHERE state IN ('queued','running','retry') AND type NOT IN ('scan_chunk','tag_write') LIMIT 1").get()) return false;
  if (db.prepare("SELECT 1 FROM model_job WHERE type=? AND json_extract(progress,'$.stopped') IS NOT NULL AND lease_until>? LIMIT 1").get(type, Date.now() + LEASE_MS - RETRY_MS)) return false;
  if (!left()) return false;
  db.prepare("DELETE FROM model_job WHERE type=? AND state IN ('done','cancelled','failed')").run(type);
  new ModelJobs(catalogue).enqueue(type, `${type}:${version}:${Date.now()}`, { priority: LOOKUP_PRIORITY }, { maxAttempts: 5 });
  return true;
}

// How a run ends before its list does.
const PAUSED = Symbol("paused");
const STOPPED = Symbol("stopped");

// Works a lookup's job. `ask(run)` goes through the list, calling
//   run.next()            before each: saves how far it is, and ends this run
//                         when its time is up or a request waits;
//   run.answered()        when an answer came;
//   run.failed(why, n)    when none came (for n of them): ends the job when
//                         the service looks down.
// `run.progress` is kept with the job. `finish` runs once the job is over,
// whether or not everything was answered.
export async function runLookup(ctx, jobs, job, { label, progress: start = {}, deadline, interrupt, finish = () => {} }, ask) {
  const progress = { ...start, ...job.progress };
  let row = 0;
  let advanced = false;
  const save = (extra = {}) => {
    jobs.checkpoint(job, progress, { leaseMs: LEASE_MS, advanced, ...extra });
    advanced = false;
  };
  const run = {
    progress,
    async next() {
      save();
      if (Date.now() < deadline && !(await interrupt())) return;
      jobs.yield(job);
      throw PAUSED;
    },
    answered() {
      row = 0;
      advanced = true;
    },
    failed(why, count = 1) {
      progress.unanswered = (progress.unanswered || 0) + count;
      ctx.log(`${label} skipped: ${why}`);
      row += count;
      if (row >= FAILURES) throw STOPPED;
    },
  };
  try {
    try {
      await ask(run);
    } catch (end) {
      if (end === PAUSED) return;
      if (end !== STOPPED) throw end;
    }
    finish(progress);
    if (progress.unanswered) progress.stopped = `${progress.unanswered} unanswered`;
    save({ done: true });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`${label} failed: ${error.message}`);
  }
}
