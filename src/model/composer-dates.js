// When each composer lived, for their page ("1873–1943"): MusicBrainz's life
// span for every composer with works in the Library and a MusicBrainz ID.
// Asked once each, in the background when nothing else waits, like who plays
// each recording (performer-lookup.js), and kept on the composer's record
// with the ID it was asked for, so it is asked again only when the ID (or
// DATES_VERSION) changes.
import { answered } from "../mb.js";
import { ModelJobs } from "./jobs.js";
import { OWNED_WORKS } from "./composers.js";
import { findComposer, giveArtistId, markNamed, unidentifiedComposers } from "./composer-ids.js";
import { latinName } from "./contributors.js";

export const DATES = "composer_dates";
export const DATES_VERSION = "d1";
const DATES_PRIORITY = -1;
const RETRY_MS = 60 * 60 * 1000;

const UNCHECKED = `SELECT e.id AS composer,a.record_id AS mbid FROM entity e
  JOIN external_identity a ON a.entity_id=e.id AND a.provider='musicbrainz' AND a.record_kind='artist' AND a.state='active'
  WHERE e.kind IN ('person','ensemble') AND e.deleted_at IS NULL
    AND coalesce(json_extract(e.data,'$.life.checked'),'')!=?||':'||a.record_id
    AND e.id IN (SELECT x.contributor_id FROM ${OWNED_WORKS})
  GROUP BY e.id`;

export const undatedComposers = (catalogue) => catalogue.db.prepare(`${UNCHECKED} ORDER BY e.id`).all(DATES_VERSION);

// Queued when no other job waits and a composer is left to ask about.
export function enqueueDatesIfIdle(catalogue, { search = false } = {}) {
  const db = catalogue.db;
  if (db.prepare("SELECT 1 FROM model_job WHERE state IN ('queued','running','retry') AND type NOT IN ('scan_chunk','tag_write') LIMIT 1").get()) return false;
  // Composers MusicBrainz didn't answer for are asked again an hour later.
  if (db.prepare("SELECT 1 FROM model_job WHERE type=? AND json_extract(progress,'$.stopped') IS NOT NULL AND created_at>? LIMIT 1").get(DATES, Date.now() - RETRY_MS)) return false;
  if (!db.prepare(`${UNCHECKED} LIMIT 1`).get(DATES_VERSION) && !(search && unidentifiedComposers(catalogue).length)) return false;
  db.prepare("DELETE FROM model_job WHERE type=? AND state IN ('done','cancelled','failed')").run(DATES);
  new ModelJobs(catalogue).enqueue(DATES, `${DATES}:${DATES_VERSION}:${Date.now()}`, { priority: DATES_PRIORITY }, { maxAttempts: 5 });
  return true;
}

const year = (date) => String(date || "").match(/^\d{4}(?!\d)/)?.[0] || null;
// A person's years, from their MusicBrainz artist. A group's (the Strauss
// family, a collective) say when it was formed, so they aren't kept.
export function lifeOf(artist) {
  if (artist?.type !== "Person") return {};
  const span = artist["life-span"] || {};
  return { born: year(span.begin), died: year(span.end), ended: span.ended === true || Boolean(span.end) };
}

// "1873–1943"; "born 1947" for someone living, or whose death has no date;
// "died 1594"; or "".
export function lifeText(life) {
  if (life?.born && life.died) return `${life.born}–${life.died}`;
  if (life?.born) return `born ${life.born}`;
  return life?.died ? `died ${life.died}` : "";
}

export async function runComposerDates(ctx, catalogue, jobs, job, deadline, interrupt) {
  try {
    const save = catalogue.db.prepare("UPDATE entity SET data=json_set(data,'$.life',json(?)) WHERE id=?");
    const progress = { asked: 0, unanswered: 0, ...job.progress };
    let failures = 0;
    // First who they are, for those no work's entry named: then they have
    // dates to ask for.
    for (const { id, name } of typeof ctx.mb?.query === "function" ? unidentifiedComposers(catalogue) : []) {
      if (Date.now() >= deadline || (await interrupt())) {
        jobs.checkpoint(job, progress, { leaseMs: 60_000 });
        jobs.yield(job);
        return;
      }
      const mbid = await findComposer(ctx.mb, name);
      if (mbid !== undefined) {
        markNamed(catalogue, id, name);
        if (mbid && giveArtistId(catalogue, id, mbid, "model-names", { source: "name" })) progress.named = (progress.named || 0) + 1;
        failures = 0;
      } else {
        progress.unanswered++;
        if (++failures >= 3) break;
      }
      jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: !failures });
    }
    // Those already answered have left the list, so a run that was stopped
    // goes on from here.
    for (const { composer, mbid } of failures >= 3 ? [] : undatedComposers(catalogue)) {
      if (Date.now() >= deadline || (await interrupt())) {
        jobs.checkpoint(job, progress, { leaseMs: 60_000 });
        jobs.yield(job);
        return;
      }
      const { value, whole } = await answered(ctx.mb, async () => {
        const artist = await ctx.resolver.getArtist(mbid);
        const missing = !artist && ctx.mb.lastResult === "missing";
        return { artist, missing, person: artist && (await ctx.resolver.person?.(artist)) };
      });
      const { artist, missing, person } = value;
      if (whole && (artist || missing)) {
        if (person?.name) latinName(catalogue, composer, person.name);
        save.run(JSON.stringify({ checked: `${DATES_VERSION}:${mbid}`, ...lifeOf(artist) }), composer);
        progress.asked++;
        failures = 0;
      } else {
        progress.unanswered++;
        ctx.log(`Composer dates skipped: MusicBrainz didn't answer for artist ${mbid}`);
        if (++failures >= 3) break;
      }
      jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: !failures });
    }
    jobs.checkpoint(job, progress.unanswered ? { ...progress, stopped: `${progress.unanswered} unanswered` } : progress, { done: true, leaseMs: 60_000 });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`Composer dates failed: ${error.message}`);
  }
}
