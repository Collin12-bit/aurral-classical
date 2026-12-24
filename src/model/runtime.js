import { randomUUID } from "node:crypto";
import { useOwnCredit } from "./own-credit.js";
import fs from "node:fs/promises";
import path from "node:path";
import { validateDatabase } from "./database.js";
import { openCatalogue } from "./catalogue.js";
import { Metadata } from "./metadata.js";
import { ModelJobs } from "./jobs.js";
import { autoMatchTaggedWorks, mergeDuplicateAutoWorks, mergeIntoOriginal, catalogueSubject, collectionTitle, isCollectionLike, joinCollection, namesCatalogueRange, resolvedName, splitTitle, titleHead, withArrangement, withoutComposer } from "./auto-match.js";
import { originalVersion, topWork } from "../works.js";
import { ClassicalResolver } from "../resolver.js";
import { applyQueuedMutations } from "./work-pages.js";
import { ALBUM_SCAN, PRIORITY, ingestRequests, modelFolder, pendingRequests, queueBackOnline, runAlbumScan, scanRoots } from "./album-scan.js";
import { ALBUM_LIST, CRAWL, queueCrawlIfDue, runAlbumList, runCrawl } from "./crawl.js";
import { IDENTIFY, queueUnanswered, RULES } from "./identify-queue.js";
import { answered } from "../mb.js";
import { ensureSearchIndex } from "../search/engine.js";
import { ensureSummary } from "./library-summary.js";
import { formOf } from "./forms.js";
import { identifyComposers } from "./composer-ids.js";
import { DATES, enqueueDatesIfIdle, runComposerDates } from "./composer-dates.js";
import { PERFORMERS, enqueuePerformersIfIdle, runPerformerLookup } from "./performer-lookup.js";
import { INTRODUCTIONS, enqueueIntroductionsIfIdle, runIntroductions } from "./introductions.js";

export { modelFolder };

// A work's English name: any English alias MusicBrainz gives (a primary
// one first), not only a primary one ("Prelude and Fughetta in G major, BWV
// 902" for "Präludium und Fughetta G-Dur").
function englishTitle(work, fallback = work.title) {
  return ClassicalResolver.bestEnglishAlias(work.aliases)?.name ?? fallback;
}

export async function modelStatus(ctx) {
  const catalogue = await openCatalogue(modelFolder(ctx));
  try {
    const count = (sql, ...args) => catalogue.db.prepare(sql).get(...args).n;
    return {
      ...catalogue.diagnostics(),
      albums: count("SELECT count(*) AS n FROM album_source WHERE scanned_at IS NOT NULL"),
      scansQueued: count("SELECT count(*) AS n FROM model_job WHERE type=? AND state IN ('queued','running','retry')", ALBUM_SCAN),
      crawl:
        catalogue.db
          .prepare(
            `SELECT state,CASE WHEN state IN ('retry','failed') THEN error ELSE NULL END AS error,progress,created_at AS createdAt
             FROM model_job WHERE key=? ORDER BY created_at DESC,rowid DESC LIMIT 1`,
          )
          .all(CRAWL)
          .map((row) => {
            // The artists still to read, as a count, and no file list.
            const { artists, listing, ...progress } = JSON.parse(row.progress || "{}");
            return { ...row, progress: { ...progress, ...(artists != null && { artists: Array.isArray(artists) ? artists.length : artists }) } };
          })[0] || null,
      identification: identificationStatus(catalogue),
      english: catalogue.db
        .prepare("SELECT state,progress FROM model_job WHERE type=? ORDER BY created_at DESC,rowid DESC LIMIT 1")
        .all(ENGLISH)
        .map((row) => ({ state: row.state, ...JSON.parse(row.progress || "{}") }))[0] || null,
      englishUnchecked: catalogue.db.prepare(`SELECT count(*) AS n FROM (${UNCHECKED_WORKS})`).get(ENGLISH_VERSION).n,
      now: Date.now(),
    };
  } finally {
    catalogue.close();
  }
}

// The admin's "Rescan classical works" on one album: an identification job
// like a scan's, worked on the model worker, so a large album never holds
// up the plugin's own thread. Its key is new each time, and it goes first.
export async function queueAlbumMatch(ctx, actor, albumId) {
  if (actor?.role !== "admin")
    throw new Error("Automatic work matching requires a current host admin");
  const catalogue = await openCatalogue(modelFolder(ctx));
  try {
    const key = `${IDENTIFY}:${RULES}:manual:${albumId}:${randomUUID()}`;
    new ModelJobs(catalogue).enqueue(IDENTIFY, key, { albumId: String(albumId), priority: PRIORITY.action }, { maxAttempts: 5 });
    return key;
  } finally {
    catalogue.close();
  }
}
export async function albumMatchResult(ctx, key) {
  const catalogue = await openCatalogue(modelFolder(ctx));
  try {
    const row = catalogue.db.prepare("SELECT state,progress FROM model_job WHERE key=?").get(key);
    return row ? { state: row.state, ...JSON.parse(row.progress || "{}") } : null;
  } finally {
    catalogue.close();
  }
}

export function identificationStatus(catalogue) {
  const rows = catalogue.db
    .prepare(
      `SELECT state,count(*) AS albums,
         coalesce(sum(json_extract(progress,'$.matched')),0) AS matched,coalesce(sum(json_extract(progress,'$.errors')),0) AS errors
       FROM model_job WHERE type=? AND key LIKE ? GROUP BY state`,
    )
    .all(IDENTIFY, `${IDENTIFY}:${RULES}:%`);
  const sum = (test, field = "albums") => rows.filter(test).reduce((total, row) => total + row[field], 0);
  return {
    queued: sum((row) => ["queued", "running", "retry"].includes(row.state)),
    done: sum((row) => row.state === "done"),
    failed: sum((row) => row.state === "failed"),
    matched: sum(() => true, "matched"),
    errors: sum(() => true, "errors"),
  };
}

// Works on this album that MusicBrainz identified and matching titled (never
// one an admin named) take MusicBrainz's English name when it has one: an
// earlier version kept "Präludium und Fughetta G-Dur, BWV 902" because its
// English alias wasn't the primary one. The same request identification
// makes, so it usually comes from the cache. A box set's take many minutes:
// `step` saves the last work done, and false from it stops until the next
// run, which goes on after `after`. True once every work is done.
async function englishWorkTitles(ctx, catalogue, albumId, { after = "", step }) {
  const rows = catalogue.db
    .prepare(
      `SELECT DISTINCT r.work_id AS work,x.record_id AS mbid FROM realization r
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       JOIN external_identity x ON x.entity_id=r.work_id AND x.provider='musicbrainz' AND x.record_kind='work' AND x.state='active'
       WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? AND r.work_id>? ORDER BY r.work_id,x.record_id`,
    )
    .all(String(albumId), after);
  const metadata = new Metadata(catalogue);
  let last = null;
  for (const { work, mbid } of rows) {
    if (last && work !== last && !(await step(last))) return false;
    last = work;
    const current = catalogue.db
      .prepare("SELECT a.value,a.source FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id JOIN metadata_target m ON m.id=f.target_id WHERE m.entity_id=? AND f.field='title'")
      .get(work);
    if (!current || current.source !== "derived") continue;
    try {
      const data = await ctx.mb.get("work", mbid, "aliases+artist-rels+work-rels");
      // Left to the English names job, which asks again.
      if (!data && ctx.mb.lastResult === "failed") continue;
      const english = stillArranged(catalogue, work, JSON.parse(current.value), (data && ClassicalResolver.bestEnglishAlias(data.aliases)?.name) || headingFor(catalogue, work, albumId, JSON.parse(current.value)));
      if (english && english !== JSON.parse(current.value)) metadata.derived(work, "title", english);
    } catch (error) {
      ctx.log(`English work title skipped: ${error.message}`);
    }
  }
  if (last) await step(last);
  return true;
}

// Tracks still on no work, once no album waits for MusicBrainz: another
// album may have brought their work since theirs was matched. False when
// time ran out first; the next run goes on after `progress.again`.
function matchLeftovers(catalogue, jobs, job, progress, deadline) {
  if (catalogue.db.prepare("SELECT 1 FROM model_job WHERE type=? AND id!=? AND state IN ('queued','running','retry') LIMIT 1").get(IDENTIFY, job.id)) return true;
  const albums = catalogue.db
    .prepare(
      `SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS id FROM track_link t
       JOIN classification c ON c.target_id=t.id AND c.state='classical'
       WHERE t.state='active' AND NOT EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id)
       AND EXISTS(SELECT 1 FROM model_job j WHERE j.type=? AND j.state='done' AND CAST(json_extract(j.input,'$.albumId') AS TEXT)=CAST(json_extract(t.evidence,'$.albumId') AS TEXT))
       ORDER BY id`,
    )
    .all(IDENTIFY)
    .filter(({ id }) => id > (progress.again ?? ""));
  for (const { id } of albums) {
    if (Date.now() >= deadline) return false;
    jobs.checkpoint(job, progress, { leaseMs: MATCH_LEASE_MS });
    autoMatchTaggedWorks(catalogue, { albumId: id, actor: "model-identify", allowStructuredTitles: true, settled: true });
    progress.again = id;
    jobs.checkpoint(job, progress, { leaseMs: 60_000 });
  }
  return true;
}

// With no English name on MusicBrainz ("Präludium und Fughetta G-Dur, BWV
// 902"): the heading this album's tracks give the work, when it carries the
// same catalogue number ("Prelude & Fughetta in G major, BWV 902").
function headingFor(catalogue, work, albumId, title) {
  const subject = catalogueSubject(title);
  if (!subject) return null;
  const counts = new Map();
  for (const { evidence } of catalogue.db
    .prepare(
      `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id AND t.state='active' WHERE r.work_id=?${albumId == null ? "" : " AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(work, ...(albumId == null ? [] : [String(albumId)]))) {
    const hints = JSON.parse(evidence).hints || {};
    const head = splitTitle(withoutComposer(hints.title, hints.composer)).head;
    if (head && catalogueSubject(head) === subject) counts.set(head, (counts.get(head) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// The name for an arrangement of a whole work, whose tracks MusicBrainz often
// links to the original: the original's, still saying whose arrangement it is.
const stillArranged = (catalogue, work, title, english) =>
  english && hasMovements(catalogue, work) ? withArrangement(english, title) : english;

// English work names, in the background: works matching titled from tags
// in their own language (Hyperion's Liszt titles, "Zwei Konzertetüden,
// S. 145") take MusicBrainz's English name. A work's MusicBrainz entry is
// its recorded identity, or found through its tracks' MusicBrainz Work Id
// tags (the work itself for a whole piece, the parent of a movement); a
// name is taken only when that entry carries the work's own catalogue
// number, or is the work's recorded identity. Never a title an admin set.
// Each work is looked at once (`englishChecked` on the work), and the job
// queues itself only while nothing else waits: after the Library's first
// read, and later for the works new albums bring. Paced and cached through
// src/mb.js.
const ENGLISH = "work_english";
// v2 (1.0.45): an identified work with no English name takes its tracks'
// own heading with the same catalogue number. v3 (1.0.47): a work its entry
// files under a book of works joins it as a collection.
// v4: a work whose MusicBrainz identity is a translation takes its
// original's, or joins the work that holds it.
// v5: the entry also gives the work's form, where its title names none, and
// its composers' MusicBrainz IDs.
const ENGLISH_VERSION = "v5";
const UNCHECKED_WORKS = `SELECT e.id FROM entity e JOIN metadata_target m ON m.entity_id=e.id JOIN field_resolution f ON f.target_id=m.id AND f.field='title'
  JOIN assertion a ON a.id=f.assertion_id AND a.source='derived'
  WHERE e.kind='work' AND e.deleted_at IS NULL AND coalesce(json_extract(e.data,'$.englishChecked'),'')!=?`;
// Below every other job, and queued only when none waits: no crawl, scan
// or lookup, so it never holds up a page or the Library's read.
export const ENGLISH_PRIORITY = -1;
export function enqueueEnglishNamesIfIdle(catalogue) {
  const db = catalogue.db;
  if (db.prepare("SELECT 1 FROM model_job WHERE state IN ('queued','running','retry') AND type NOT IN ('scan_chunk','tag_write') LIMIT 1").get()) return false;
  if (!db.prepare(`${UNCHECKED_WORKS} LIMIT 1`).get(ENGLISH_VERSION)) return false;
  db.prepare("DELETE FROM model_job WHERE type=? AND state IN ('done','cancelled','failed')").run(ENGLISH);
  new ModelJobs(catalogue).enqueue(ENGLISH, `${ENGLISH}:${ENGLISH_VERSION}:${Date.now()}`, { priority: ENGLISH_PRIORITY }, { maxAttempts: 5 });
  return true;
}
async function englishEntryFor(ctx, catalogue, work) {
  const inc = "aliases+artist-rels+work-rels";
  const known = catalogue.db.prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND state='active'").get(work)?.record_id;
  if (known) return { entry: await ctx.mb.get("work", known, inc), verified: true };
  const tracks = catalogue.db
    .prepare(
      `SELECT i.movement_id AS movement,json_extract(t.evidence,'$.hints.workId') AS tag FROM realization r JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE r.work_id=? AND coalesce(json_extract(t.evidence,'$.hints.workId'),'')!='' LIMIT 5`,
    )
    .all(work);
  for (const { movement, tag } of tracks) {
    const leaf = await ctx.mb.get("work", tag, inc);
    if (!leaf) continue;
    if (!movement) return { entry: leaf, verified: false };
    const parent = (leaf.relations || []).find((rel) => rel.type === "parts" && rel.direction === "backward" && rel.work?.id);
    if (parent) return { entry: await ctx.mb.get("work", parent.work.id, inc), verified: false };
  }
  return { entry: null, verified: false };
}
// A work's MusicBrainz entry that is one piece of a set ("Bunte Reihe, S.
// 484: No. 19bis. Ungarisch"), while the work is titled as the whole set
// ("Bunte Reihe, S484"): the piece's own name, in English where MusicBrainz
// has one. Null when the title already names a piece, or the entry is a
// set itself.
export function pieceTitle(entry, title) {
  if (!entry?.title || /:|\bno\.?\s*\d/i.test(title)) return null;
  if ((entry.relations || []).some((rel) => rel.type === "parts" && rel.direction === "forward")) return null;
  const colon = entry.title.indexOf(": ");
  if (colon < 0) return null;
  const set = catalogueSubject(entry.title.slice(0, colon));
  if (!set || set !== catalogueSubject(title)) return null;
  return ClassicalResolver.bestEnglishAlias(entry.aliases)?.name || entry.title;
}
const hasMovements = (catalogue, work) =>
  Boolean(catalogue.db.prepare("SELECT 1 FROM relation r JOIN entity e ON e.id=r.target_id AND e.deleted_at IS NULL WHERE r.kind='movement' AND r.source_id=?").get(work));
// A work identified as a translation (`entry`) is the original piece: that
// identity goes, and the original's comes in its place unless another work
// already holds it, which this one then joins.
export function retireVersion(catalogue, work, entry, original, kind = null) {
  const db = catalogue.db;
  db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND record_id=? AND state='active'").run(work, entry);
  const held = original && db.prepare("SELECT entity_id FROM external_identity WHERE provider='musicbrainz' AND record_kind='work' AND record_id=? AND state='active'").get(original)?.entity_id;
  if (original && !held) catalogue.externalIdentity(work, "musicbrainz", "work", original, { evidence: { source: "original-version", from: entry } });
  catalogue.audit("work.original_version", work, { from: entry, to: original || null }, "model-english");
  // MusicBrainz names the very work this one duplicates: no need to go by
  // title, which for an opera is never enough on its own.
  if (held && held !== work) mergeIntoOriginal(catalogue, held, work, "model-english", { addMissing: kind === "translation" });
}

// One work's name, and its form, its composers' IDs and the book it is filed
// under, from its MusicBrainz entry.
async function nameInEnglish(ctx, catalogue, work, metadata, progress) {
  const current = catalogue.db
    .prepare("SELECT a.value,a.source FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id JOIN metadata_target m ON m.id=f.target_id WHERE m.entity_id=? AND f.field='title'")
    .get(work);
  const title = current?.source === "derived" ? JSON.parse(current.value) : null;
  if (typeof title !== "string") return;
  const { entry, verified } = await englishEntryFor(ctx, catalogue, work);
  if (!entry && ctx.mb.lastResult === "failed") throw new Error("MusicBrainz didn't answer for its entry");
  const version = verified && originalVersion(entry);
  if (version) {
    retireVersion(catalogue, work, entry.id, version.id, version.kind);
    progress.retired = (progress.retired || 0) + 1;
  }
  // One piece of a set, titled as the set ("Bunte Reihe, S484" for
  // its No. 19bis): MusicBrainz's name for the piece.
  const piece = verified && !version && !hasMovements(catalogue, work) ? pieceTitle(entry, title) : null;
  const english = stillArranged(
    catalogue,
    work,
    title,
    piece || (!version && ((entry && ClassicalResolver.bestEnglishAlias(entry.aliases)?.name) || (entry && headingFor(catalogue, work, null, title)))),
  );
  const same = verified || (catalogueSubject(title) && [entry?.title, english].some((name) => catalogueSubject(name || "") === catalogueSubject(title)));
  if (english && same && english !== title) {
    metadata.derived(work, "title", english);
    progress.renamed++;
  }
  if (entry && same) {
    const form = formOf("", entry.type);
    if (form && !formOf(english || title) && typeof resolvedName(catalogue, work, "form") !== "string") metadata.derived(work, "form", entry.type);
    progress.composers = (progress.composers || 0) + identifyComposers(catalogue, work, entry, "model-english");
  }
  // The book above it, as identification would have found it: a
  // range or collection of works, over a work with parts of its own.
  const above = entry && !version && (verified || same) && (entry.relations || []).find((rel) => rel.type === "parts" && rel.direction === "backward" && rel.work?.id);
  const hasParts = (entry?.relations || []).some((rel) => rel.type === "parts" && rel.direction === "forward");
  if (above && hasParts && (isCollectionLike(above.work.title || "") || namesCatalogueRange(above.work.title || ""))) {
    const filed = catalogue.db.prepare("SELECT 1 FROM relation WHERE kind='collection_member' AND target_id=?").get(work);
    if (!filed) {
      const book = await ctx.mb.get("work", above.work.id, "aliases+artist-rels+work-rels");
      if (book) {
        joinCollection(catalogue, metadata, work, { id: book.id, title: collectionTitle(englishTitle(book)) }, "model-english");
        progress.filed = (progress.filed || 0) + 1;
      }
    }
  }
}

async function runEnglishNames(ctx, catalogue, jobs, job, deadline, interrupt) {
  try {
    // Those a stopped run already checked have left the list: it goes on
    // after the last one it asked about.
    const progress = { cursor: 0, renamed: 0, after: "", ...job.progress };
    const works = catalogue.db
      .prepare(`${UNCHECKED_WORKS} AND e.id>? ORDER BY e.id`)
      .all(ENGLISH_VERSION, progress.after)
      .map((row) => row.id);
    progress.total = progress.cursor + works.length;
    const checked = catalogue.db.prepare("UPDATE entity SET data=json_set(data,'$.englishChecked',?) WHERE id=?");
    const metadata = new Metadata(catalogue);
    for (const work of works) {
      // MusicBrainz down: the rest are asked on a later run.
      if (ctx.mb.disabled) break;
      if (Date.now() >= deadline || (await interrupt())) {
        jobs.checkpoint(job, progress, { leaseMs: 60_000 });
        jobs.yield(job);
        return;
      }
      // Asked again on a later run when MusicBrainz didn't answer.
      let whole = false;
      try {
        ({ whole } = await answered(ctx.mb, () => nameInEnglish(ctx, catalogue, work, metadata, progress)));
      } catch (error) {
        ctx.log(`English work name skipped: ${error.message}`);
      }
      if (whole) checked.run(ENGLISH_VERSION, work);
      progress.cursor++;
      progress.after = work;
      jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: true });
    }
    // Works only another entry's identity kept apart join their originals.
    if (progress.retired) mergeDuplicateAutoWorks(catalogue, { actor: "model-english" });
    jobs.checkpoint(job, progress, { done: true, leaseMs: 60_000 });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`English work names failed: ${error.message}`);
  }
}

// Matching a box set of 1,460 tracks can take over a minute on a slow server, and
// nothing can renew the job's lease meanwhile: one that ran out threw the
// finished match away and started it over, until the job gave up.
const MATCH_LEASE_MS = 10 * 60_000;
// How long an album waits when MusicBrainz isn't answering, and how often it
// does before it goes on without the tracks that get no answer.
const MB_WAIT_MS = 15 * 60_000;
const MAX_WAITS = 8;

// Works an identification job: its album's pending tracks, one MusicBrainz
// lookup chain at a time, saving progress after each, so an interrupted run
// resumes where it stopped (and the disk cache makes repeats free). Then
// the album is matched with what MusicBrainz said.
async function runIdentification(ctx, catalogue, jobs, job, deadline, interrupt) {
  try {
    const { albumId } = job.input;
    const rows = catalogue.db
      .prepare(
        `SELECT t.id,t.evidence FROM track_link t JOIN classification c ON c.target_id=t.id AND c.state='classical'
         WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
         AND NOT EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id)
         ORDER BY t.id`,
      )
      .all(String(albumId));
    const progress = { cursor: 0, matches: [], failed: [], errors: 0, ...job.progress };
    const lookUp = async (row) => {
      const match = await identifyTrack(ctx, JSON.parse(row.evidence).hints || {});
      if (match) progress.matches.push([row.id, match]);
    };
    let streak = [];
    while (!progress.done && progress.cursor < rows.length) {
      if (Date.now() >= deadline || (await interrupt())) break;
      const row = rows[progress.cursor];
      try {
        await lookUp(row);
        streak = [];
      } catch (error) {
        streak.push(row.id);
        // MusicBrainz down: stop and try the album again later from the
        // first lookup that failed, instead of skipping those tracks.
        const down = Boolean(ctx.mb?.disabled);
        if (down || streak.length >= 3) {
          if (down || (progress.waits ?? 0) < MAX_WAITS) {
            progress.cursor -= streak.length - 1;
            progress.failed = progress.failed.filter((id) => !streak.includes(id));
            if (!down) progress.waits = (progress.waits ?? 0) + 1;
            jobs.checkpoint(job, progress, { leaseMs: 60_000 });
            jobs.postpone(job, MB_WAIT_MS);
            ctx.log(`Classical identification of album ${albumId} waits: ${error.message}`);
            return;
          }
          // It has been answering others all along: go on without these.
          streak = [];
        }
        progress.failed.push(row.id);
        ctx.log(`Classical work identification of one track failed: ${error.message}`);
      }
      progress.cursor++;
      jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: true });
    }
    if (!progress.done && progress.cursor < rows.length) {
      jobs.yield(job);
      return;
    }
    // A lookup that failed on its own gets one more try.
    for (const id of progress.failed.splice(0)) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) continue;
      try {
        await lookUp(row);
      } catch (error) {
        progress.errors++;
        ctx.log(`Classical work identification skipped: ${error.message}`);
      }
    }
    // Matched once, whatever the steps after it take; `done` is its result.
    if (!progress.done) {
      jobs.checkpoint(job, progress, { leaseMs: MATCH_LEASE_MS });
      const result = autoMatchTaggedWorks(catalogue, {
        albumId,
        actor: "model-identify",
        allowStructuredTitles: true,
        providerMatches: new Map(progress.matches),
        settled: true,
      });
      progress.done = { cursor: progress.cursor, identified: progress.matches.length, matched: result.created, errors: progress.errors };
      progress.matches = [];
      jobs.checkpoint(job, progress, { leaseMs: 60_000 });
    }
    const step = async (work) => {
      progress.titled = work;
      jobs.checkpoint(job, progress, { leaseMs: 60_000 });
      return Date.now() < deadline && !(await interrupt());
    };
    if (!(await englishWorkTitles(ctx, catalogue, albumId, { after: progress.titled, step })) || !matchLeftovers(catalogue, jobs, job, progress, deadline)) {
      jobs.yield(job);
      return;
    }
    jobs.checkpoint(job, progress.done, { done: true, leaseMs: 60_000 });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`Classical identification of album ${job.input.albumId} failed: ${error.message}`);
  }
}

// The model worker's loop: requests from album pages become scan jobs, a
// crawl is queued when one is due, and jobs run one after another, the most
// urgent first, until the budget is spent or nothing is left. File reads
// happen outside the writer transaction; only a fenced checkpoint publishes
// them. `minPriority` runs only jobs at least that urgent (a menu action
// waiting for its album); `crawl: false` queues no crawl.
// A long job (a box set's scan, an album's lookups, English names) gives
// way after this long when an album page asked for a scan meanwhile.
const SLICE_MS = 15_000;

// A full integrity check reads the whole database, so opening never runs
// it (an album page has 5 seconds). The model worker runs it before it
// writes, at most once a day.
const VERIFY_EVERY_MS = 24 * 60 * 60_000;
async function verifyDaily(ctx, catalogue) {
  const marker = path.join(modelFolder(ctx), "verified-at");
  const stat = await fs.stat(marker).catch(() => null);
  if (stat && Date.now() - stat.mtimeMs < VERIFY_EVERY_MS) return;
  validateDatabase(catalogue.db);
  await fs.writeFile(marker, new Date().toISOString());
}

// What the pages and searches read ready-made follows the catalogue: the
// Library's summary, for the home page and its lists, and the search index.
// Both are made again once nothing but background lookups waits. Those change
// a name at a time for hours, so while they go on, only now and then; and the
// summary, much the cheaper of the two, also while the Library is read. False
// once either failed: the next run tries again, and pages use what there is.
const REFRESH_EVERY_MS = 10 * 60_000;
function refreshDerived(ctx, catalogue) {
  const { db } = catalogue;
  const now = Date.now();
  const waiting = (priority) =>
    db
      .prepare(
        `SELECT 1 FROM model_job WHERE state IN ('queued','running','retry') AND type NOT IN ('scan_chunk','tag_write')
         AND next_run_at<=? AND coalesce(json_extract(input,'$.priority'),0)>=? LIMIT 1`,
      )
      .get(now, priority);
  const recent = (table) => now - (db.prepare(`SELECT built_at FROM ${table} WHERE id=1`).get()?.built_at ?? 0) < REFRESH_EVERY_MS;
  const lookups = Boolean(waiting(-1));
  try {
    if (!lookups || !recent("library_summary")) {
      const { rebuilt, ms } = ensureSummary(catalogue);
      if (rebuilt) ctx.log?.(`Classical home page updated in ${ms} ms`);
    }
    if (waiting(0) || (lookups && recent("search_state"))) return true;
    const { rebuilt, docs, ms, lockMs } = ensureSearchIndex(catalogue);
    if (rebuilt) ctx.log?.(`Classical search index rebuilt: ${docs} entries in ${Math.round(ms)} ms, ${Math.round(lockMs)} of them writing`);
    return true;
  } catch (error) {
    ctx.log?.(`Classical home page or search index not updated: ${error.message}`);
    return false;
  }
}

export async function runModelJobs(ctx, { budgetMs = 5000, minPriority = null, crawl = true, batchSize = 200, checkpointMs = 10_000, sliceMs = SLICE_MS } = {}) {
  useOwnCredit(ctx.settings);
  // The catalogue's names are in English, whatever the Names setting says.
  if (ctx.resolver?.localNames) ctx = { ...ctx, resolver: ctx.resolver.inEnglish() };
  const catalogue = await openCatalogue(modelFolder(ctx));
  // Background work may wait for another writer; a minute, not the
  // 5 seconds an album page can afford.
  catalogue.db.exec("PRAGMA busy_timeout=60000");
  const jobs = new ModelJobs(catalogue),
    owner = randomUUID(),
    deadline = Date.now() + budgetMs;
  let roots = null;
  let english = crawl && minPriority == null;
  let dates = english;
  let performers = english;
  let introductions = english;
  let index = english;
  try {
    await verifyDaily(ctx, catalogue);
    if (crawl && minPriority == null) {
      jobs.forgetFailures();
      queueUnanswered(catalogue);
      await queueBackOnline(catalogue);
    }
    for (;;) {
      if (Date.now() >= deadline) return;
      await ingestRequests(ctx, catalogue);
      await applyQueuedMutations(ctx, catalogue);
      if (crawl) await queueCrawlIfDue(ctx, catalogue);
      if (index) index = refreshDerived(ctx, catalogue);
      // The background run (the one that crawls) also looks up English
      // work names, once nothing else waits: once a run, so works MusicBrainz
      // didn't answer for wait for the next run rather than spin this one.
      if (english && enqueueEnglishNamesIfIdle(catalogue)) english = false;
      // Then when each composer lived: one request each.
      if (dates && typeof ctx.resolver?.getArtist === "function" && enqueueDatesIfIdle(catalogue, { search: typeof ctx.mb?.query === "function" })) dates = false;
      // Then who plays each recording, as MusicBrainz credits it.
      if (performers && typeof ctx.resolver?.getRecording === "function" && enqueuePerformersIfIdle(catalogue)) performers = false;
      // Last, an introduction for each work that Wikipedia has an article on.
      if (introductions && ctx.wikimedia && enqueueIntroductionsIfIdle(catalogue)) introductions = false;
      const job = jobs.claim(owner, { leaseMs: 60_000, minPriority });
      const started = Date.now();
      const interrupt = async () => Date.now() - started >= sliceMs && (await pendingRequests(ctx));
      if (!job) {
        // A request written while this ran is worked before stopping.
        if (await pendingRequests(ctx)) continue;
        return;
      }
      try {
        if (job.type === ALBUM_SCAN) {
          await runAlbumScan(ctx, catalogue, jobs, job, deadline, (roots ??= await scanRoots(ctx)), { batchSize, checkpointMs, interrupt });
          // Asked again for the next album when Aurral didn't answer.
          if (roots.unknown) roots = null;
        }
        else if (job.type === CRAWL) await runCrawl(ctx, catalogue, jobs, job, deadline);
        else if (job.type === ALBUM_LIST) await runAlbumList(ctx, catalogue, jobs, job, deadline);
        else if (job.type === IDENTIFY) await runIdentification(ctx, catalogue, jobs, job, deadline, interrupt);
        else if (job.type === ENGLISH) await runEnglishNames(ctx, catalogue, jobs, job, deadline, interrupt);
        else if (job.type === DATES) await runComposerDates(ctx, catalogue, jobs, job, deadline, interrupt);
        else if (job.type === PERFORMERS) await runPerformerLookup(ctx, catalogue, jobs, job, deadline, interrupt);
        else if (job.type === INTRODUCTIONS) await runIntroductions(ctx, catalogue, jobs, job, deadline, interrupt, { entryFor: englishEntryFor });
        else jobs.fail(job, "Unknown model job type");
      } catch (error) {
        // A lost lease means another run took the job over; this one stops.
        if (error.message === "Stale job lease") return;
        throw error;
      }
    }
  } finally {
    catalogue.close();
  }
}

// An arrangement ("arr. Daniil Trifonov for piano") is a work of its own on
// MusicBrainz, linked to the movement it arranges instead of to a parent.
// Matching follows that link once, so the recording joins the original work.
async function arrangedWork(mb, work, inc) {
  const relations = work?.relations || [];
  if (relations.some((rel) => rel.type === "parts" && rel.direction === "backward")) return work;
  const originals = relations.filter(
    (rel) => (rel.type === "arrangement" || rel.type === "orchestration") && rel.direction === "backward" && rel.work?.id,
  );
  if (originals.length !== 1) return work;
  return (await mb.get("work", originals[0].work.id, inc)) || work;
}

// MusicBrainz's work for one unmatched track, from its WORK ID tag or its
// recording ID: the parent work (or the work itself, when it is a whole
// piece), its English title, aliases and composers' IDs. Null when there
// is none. Every request goes through the shared throttle and disk cache.
// Throws when MusicBrainz left any of it unanswered: a work without its parent
// or its English name would be kept as if that were all there is.
export async function identifyTrack(ctx, hints) {
  const { value, whole } = await answered(ctx.mb, () => identify(ctx, hints));
  if (!whole) throw new Error(`MusicBrainz didn't answer for all of ${hints.workId ? `work ${hints.workId}` : `recording ${hints.recordingMbid}`}`);
  return value;
}
async function identify(ctx, hints) {
  let workId = hints.workId;
  let composers = hints.composer || [];
  if (!workId && hints.recordingMbid) {
    const fields = await ctx.resolver.resolve(hints.recordingMbid, {
      confirmed: true,
    });
    workId = fields?.workId;
    if (!composers.length) composers = fields?.composers || [];
  }
  if (!workId) return null;
  // Aliases come in the same requests, for English titles.
  const inc = "aliases+artist-rels+work-rels";
  const found = await ctx.mb.get("work", workId, inc);
  if (!found) {
    // A work MusicBrainz no longer has is no match; one it didn't answer
    // for is asked again later.
    if (ctx.mb.lastResult === "failed") throw new Error(`MusicBrainz didn't answer for work ${workId}`);
    return null;
  }
  let leaf = await arrangedWork(ctx.mb, found, inc);
  // A book of a set (Debussy's "Préludes, Livre I") is the work, not
  // the set above it: stop below a set-named parent once the work has
  // parts of its own.
  const hasParts = (work) => (work.relations || []).some((rel) => rel.type === "parts" && rel.direction === "forward");
  // Nor into a range of works once the work below has parts of its own
  // ("The Well-Tempered Clavier, BWV 846–893" above "Prelude and Fugue in E
  // minor, BWV 855"); a madrigal goes on up to its book.
  // The book it stops below is the work's collection, as Apple Music
  // Classical subtitles "Prelude & Fugue No. 10 … · The Well-tempered
  // Clavier, Book 1".
  let book = null;
  let parent =
    leaf &&
    (await topWork(ctx.mb, leaf, 0, inc, {
      stop: (above, below) => {
        const stops = (isCollectionLike(above.title) || namesCatalogueRange(above.title)) && hasParts(below);
        if (stops) book = above;
        return stops;
      },
    }));
  // A translation is the original piece under another entry: the original
  // is the work.
  const version = originalVersion(parent);
  if (version) {
    const original = await ctx.mb.get("work", version.id, inc);
    if (!original) {
      if (ctx.mb.lastResult === "failed") throw new Error(`MusicBrainz didn't answer for work ${version.id}`);
      return null;
    }
    if (leaf.id === parent.id) leaf = original;
    parent = original;
  }
  // A work with no parent is a whole piece only when the track's own
  // title reads as one, not as a movement of something MusicBrainz
  // hasn't linked up.
  // A title's head naming this very work by its number, with a tempo or
  // nickname after it, is the whole of a work in one movement: Scriabin's
  // "Piano Sonata no. 7, op. 64 "Messe blanche": Allegro", which MusicBrainz
  // knows as a work with no parts.
  const title = withoutComposer(hints.title, hints.composer);
  const headSubject = catalogueSubject(titleHead(title) || "");
  const namesThisWork = Boolean(headSubject) && headSubject === catalogueSubject(leaf?.title || "");
  const standalone =
    parent?.id === leaf.id &&
    !(leaf.relations || []).some((rel) => rel.type === "parts" && rel.direction === "backward") &&
    !isCollectionLike(leaf.title) &&
    (!String(title).includes(":") || (namesThisWork && !hasParts(leaf))) &&
    !/^(?:[IVXLCDM]+|\d+)[.)]\s/i.test(String(title).trim());
  // A set MusicBrainz identifies is a work like any other; only a
  // free-text set name in the tags ("Études") is too loose to be one.
  if (!parent?.id || (parent.id === leaf.id && !standalone)) return null;
  return {
    workId: parent.id,
    work: englishTitle(parent),
    ...(book && book.id !== parent.id && { collection: { id: book.id, title: collectionTitle(englishTitle(book)) } }),
    ...(!ClassicalResolver.bestEnglishAlias(parent.aliases) && { untranslated: true }),
    movement: standalone ? null : englishTitle(leaf, null),
    ...(standalone && { standalone: true }),
    // The movement's own MusicBrainz work ("Nessun dorma" in Turandot), so
    // every album of it finds the same movement whatever its title says.
    ...(!standalone && leaf.id !== parent.id && { leafWorkId: leaf.id }),
    aliases: [
      ...new Set(
        (parent.aliases || [])
          .filter((alias) => alias.name && alias.type !== "Search hint")
          .map((alias) => alias.name)
          .filter((name) => name !== englishTitle(parent)),
      ),
    ].slice(0, 20),
    composers,
    // MusicBrainz's own composer IDs tell same-named people apart.
    composerIds: Object.fromEntries(
      [...(parent.relations || []), ...(leaf.relations || [])]
        .filter((rel) => rel.type === "composer" && rel.artist?.id && rel.artist?.name)
        .map((rel) => [rel.artist.name, rel.artist.id]),
    ),
  };
}

export async function autoMatchWorks(ctx, actor, albumId = null) {
  if (actor?.role !== "admin")
    throw new Error("Automatic work matching requires a current host admin");
  const catalogue = await openCatalogue(modelFolder(ctx));
  try {
    const local = autoMatchTaggedWorks(catalogue, {
      albumId,
      actor: String(actor.id),
      // Structured classical titles count, as they do after every scan.
      allowStructuredTitles: true,
    });
    const providerMatches = new Map();
    const rows = catalogue.db
      .prepare(
        `SELECT t.id,t.evidence FROM track_link t
         JOIN classification c ON c.target_id=t.id AND c.state='classical'
         WHERE t.state='active'
         AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
         AND NOT EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id)`,
      )
      .all(String(albumId));
    for (const row of rows) {
      const hints = JSON.parse(row.evidence).hints || {};
      try {
        const match = await identifyTrack(ctx, hints);
        if (match) providerMatches.set(row.id, match);
      } catch (error) {
        ctx.log(`Classical work identification skipped: ${error.message}`);
      }
    }
    const provider = autoMatchTaggedWorks(catalogue, {
      albumId,
      actor: String(actor.id),
      allowStructuredTitles: true,
      providerMatches,
      settled: true,
    });
    return {
      created: local.created + provider.created,
      candidates: local.candidates + provider.candidates,
    };
  } finally {
    catalogue.close();
  }
}
