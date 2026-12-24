import { randomUUID } from "node:crypto";
import { transaction } from "./database.js";

const FAILURE_KEPT_MS = 30 * 24 * 60 * 60_000;

// Leases use a generation fence, not a process-local mutex or expiring directory.
export class ModelJobs {
  constructor(catalogue) {
    this.db = catalogue.db;
  }
  enqueue(type, key, input, { maxAttempts = 3 } = {}) {
    if (!type || !key || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
      throw new Error("Invalid job");
    return transaction(this.db, () => {
      const existing = this.db
        .prepare(
          "SELECT id FROM model_job WHERE key=? AND state IN ('queued','running','retry')",
        )
        .get(key);
      if (existing) return existing.id;
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO model_job(id,type,key,input,state,max_attempts,created_at)
        VALUES (?,?,?,?,'queued',?,?)`,
        )
        .run(id, type, key, JSON.stringify(input), maxAttempts, Date.now());
      return id;
    });
  }
  // Higher `input.priority` first (an album an admin acted on, then one
  // someone opened, then the library crawl's); then album scans, which read
  // only local files, before the crawl and before MusicBrainz lookups.
  // `type` claims only that kind; `minPriority` only jobs at least that
  // urgent.
  claim(owner, { now = Date.now(), leaseMs = 30_000, type = null, minPriority = null } = {}) {
    if (!owner || !Number.isFinite(leaseMs) || leaseMs <= 0)
      throw new Error("Invalid job lease");
    return transaction(this.db, () => {
      this.db
        .prepare(
          "UPDATE model_job SET state='cancelled' WHERE cancel_requested=1 AND (state!='running' OR lease_until<=?)",
        )
        .run(now);
      this.db
        .prepare(
          "UPDATE model_job SET state='failed',error='ATTEMPTS_EXHAUSTED' WHERE attempt>=max_attempts AND state='running' AND lease_until<=?",
        )
        .run(now);
      const row = this.db
        .prepare(
          `SELECT * FROM model_job WHERE cancel_requested=0 AND attempt<max_attempts AND
        ((state IN ('queued','retry') AND next_run_at<=?) OR (state='running' AND lease_until<=?))
        AND type NOT IN ('scan_chunk','tag_write') ${type ? "AND type=?" : ""}
        ${minPriority == null ? "" : "AND coalesce(json_extract(input,'$.priority'),0)>=?"}
        ORDER BY coalesce(json_extract(input,'$.priority'),0) DESC,
          CASE type WHEN 'album_scan' THEN 0 WHEN 'library_scan' THEN 0 WHEN 'library_crawl' THEN 1 ELSE 2 END,created_at,rowid LIMIT 1`,
        )
        .get(now, now, ...(type ? [type] : []), ...(minPriority == null ? [] : [minPriority]));
      if (!row) return null;
      this.db
        .prepare(
          "UPDATE model_job SET state='running',owner=?,lease_until=?,generation=generation+1,attempt=attempt+1,error=NULL WHERE id=?",
        )
        .run(owner, now + leaseMs, row.id);
      return this.get(row.id);
    });
  }
  get(id) {
    const row = this.db.prepare("SELECT * FROM model_job WHERE id=?").get(id);
    return (
      row && {
        ...row,
        input: JSON.parse(row.input),
        progress: JSON.parse(row.progress),
      }
    );
  }
  // Evidence a scan has read, saved a chunk at a time with each checkpoint
  // so a checkpoint never rewrites everything read so far. Chunks are
  // model_job rows of their own (no schema change), never claimed: they are
  // born 'done'.
  static chunkKey = (id) => `scan-chunk:${id}`;
  chunks(id, count) {
    return this.db
      .prepare("SELECT input FROM model_job WHERE key=? ORDER BY id LIMIT ?")
      .all(ModelJobs.chunkKey(id), count)
      .flatMap((row) => JSON.parse(row.input));
  }
  // A finished or cancelled scan keeps only its summary: the file list and
  // the evidence it read are already in the catalogue, and keeping them made
  // every scan add tens of megabytes that integrity checks then had to read.
  compactFinished() {
    for (const row of this.db
      .prepare(
        `SELECT id,state FROM model_job WHERE type IN ('library_scan','album_scan') AND state IN ('done','cancelled')
         AND (length(input)>4096 OR length(progress)>65536 OR EXISTS(SELECT 1 FROM model_job c WHERE c.key='scan-chunk:'||model_job.id))`,
      )
      .all())
      transaction(this.db, () => this.#compact(row.id));
  }
  #compact(id) {
    this.db.prepare("DELETE FROM model_job WHERE key=?").run(ModelJobs.chunkKey(id));
    this.db
      .prepare(
        `UPDATE model_job SET
          input=json_object('instanceId',json_extract(input,'$.instanceId'),'epoch',json_extract(input,'$.epoch'),
            'albumId',json_extract(input,'$.albumId'),'signature',json_extract(input,'$.signature'),
            'generation',json_extract(input,'$.generation'),'total',coalesce(json_extract(input,'$.total'),json_array_length(input,'$.files'))),
          progress=json_object('cursor',coalesce(json_extract(progress,'$.cursor'),0),'errorCount',coalesce(json_extract(progress,'$.errorCount'),0),
            'reused',coalesce(json_extract(progress,'$.reused'),0),
            'errors',json(coalesce(json_extract(progress,'$.errors'),'[]')))
         WHERE id=?`,
      )
      .run(id);
  }
  // `advanced`: the job got further. A run cut short (the plugin turned off
  // or restarted) uses up an attempt, so a long job starts its count again
  // each time it gets on, and only one that stops at the same place gives up.
  checkpoint(
    job,
    progress,
    { done = false, now = Date.now(), leaseMs = 30_000, commit, chunk = null, advanced = false } = {},
  ) {
    return transaction(this.db, () => {
      // Do not parse the full library snapshot and collected evidence at every checkpoint.
      const row = this.db
        .prepare(
          "SELECT state,owner,generation,lease_until,cancel_requested FROM model_job WHERE id=?",
        )
        .get(job.id);
      if (
        !row ||
        row.state !== "running" ||
        row.owner !== job.owner ||
        row.generation !== job.generation ||
        row.lease_until <= now
      )
        throw new Error("Stale job lease");
      if (row.cancel_requested) {
        this.db
          .prepare("UPDATE model_job SET state='cancelled' WHERE id=?")
          .run(job.id);
        if (job.type === "library_scan" || job.type === "album_scan") this.#compact(job.id);
        return false;
      }
      // Commit callback is synchronous SQL only, covered by the same fence/transaction.
      if (commit) commit();
      if (chunk?.items.length && !done)
        this.db
          .prepare(
            `INSERT INTO model_job(id,type,key,input,state,max_attempts,created_at)
             VALUES (?,'scan_chunk',?,?,'done',1,?)`,
          )
          .run(`${job.id}#${String(chunk.seq).padStart(6, "0")}`, ModelJobs.chunkKey(job.id), JSON.stringify(chunk.items), now);
      this.db
        .prepare(
          `UPDATE model_job SET progress=?,state=?,lease_until=?,error=NULL${advanced ? ",attempt=min(attempt,1)" : ""} WHERE id=?`,
        )
        .run(
          JSON.stringify(progress),
          done ? "done" : "running",
          now + leaseMs,
          job.id,
        );
      if (done && (job.type === "library_scan" || job.type === "album_scan")) this.#compact(job.id);
      return true;
    });
  }
  // Tried again after `ms`, without using up one of its attempts.
  postpone(job, ms, { now = Date.now() } = {}) {
    this.db.prepare("UPDATE model_job SET next_run_at=? WHERE id=? AND owner=? AND generation=? AND state='running'").run(now + ms, job.id, job.owner, job.generation);
    this.yield(job);
  }
  yield(job) {
    this.db
      .prepare(
        `UPDATE model_job SET state='queued',owner=NULL,lease_until=0,attempt=attempt-1
      WHERE id=? AND owner=? AND generation=? AND state='running'`,
      )
      .run(job.id, job.owner, job.generation);
  }
  fail(job, error, { now = Date.now() } = {}) {
    this.db
      .prepare(
        `UPDATE model_job SET state=CASE WHEN attempt>=max_attempts THEN 'failed' ELSE 'retry' END,
      error=?,next_run_at=?,lease_until=0 WHERE id=? AND owner=? AND generation=? AND state='running' AND lease_until>?`,
      )
      .run(
        String(error).slice(0, 500),
        now + 1000 * 2 ** job.attempt,
        job.id,
        job.owner,
        job.generation,
        now,
      );
  }
  // Failures that no longer say anything are forgotten: the same work was done
  // since, or it was a month ago. A failure's time is the last of its times.
  forgetFailures({ now = Date.now() } = {}) {
    const gone = this.db
      .prepare(
        `SELECT f.id FROM (SELECT id,type,created_at,json_extract(input,'$.albumId') AS album,max(created_at,lease_until,next_run_at) AS at FROM model_job WHERE state='failed') f
         WHERE f.at<? OR EXISTS (SELECT 1 FROM model_job n WHERE n.type=f.type AND n.state='done' AND n.created_at>f.created_at AND json_extract(n.input,'$.albumId') IS f.album)
           OR (f.type IN ('album_list','album_scan') AND EXISTS (SELECT 1 FROM album_source s WHERE s.album_id=CAST(f.album AS TEXT) AND s.scanned_at>f.at))`,
      )
      .all(now - FAILURE_KEPT_MS);
    for (const { id } of gone)
      transaction(this.db, () => {
        this.db.prepare("DELETE FROM model_job WHERE key=?").run(ModelJobs.chunkKey(id));
        this.db.prepare("DELETE FROM model_job WHERE id=?").run(id);
      });
    return gone.length;
  }
  cancel(id) {
    this.db
      .prepare(
        "UPDATE model_job SET cancel_requested=1 WHERE id=? AND state IN ('queued','running','retry')",
      )
      .run(id);
  }
}
