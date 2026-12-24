// The library crawl: Aurral's own list of what the Library holds, read with
// the plugin's API key, so every album is in the catalogue before anyone
// opens it. It talks only to Aurral, never to MusicBrainz, and asks only
// about what changed: the artist list (a page of a thousand artists a
// request), then the albums of artists whose counts or size moved, then the
// tracks of albums whose counts or size moved, then the files of tracks it
// doesn't know yet. Each album whose listing changed is queued for its own
// scan.
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { transaction } from "./database.js";
import { ModelJobs } from "./jobs.js";
import { ALBUM_LIST, PRIORITY, albumSignature, enqueueAlbumScan, modelFolder } from "./album-scan.js";
import { IDENTIFY } from "./identify-queue.js";

export const CRAWL = "library_crawl";
// A crawl every 6 hours, or sooner when a download asks for one.
export const CRAWL_INTERVAL_MS = 6 * 60 * 60_000;
// An artist or album whose counts never change (a retag can keep a file's
// size) is listed and read again this often; unchanged files cost a stat.
export const REFRESH_MS = 7 * 24 * 60 * 60_000;
const PAGE = 1000;
// Aurral's own server: a short pause between requests keeps a crawl light.
const PAUSE_MS = 25;
const REQUEST_MS = 30_000;

const syncFlag = (ctx) => path.join(modelFolder(ctx), "sync-requested");
export const canCrawl = (ctx) => Boolean(ctx.api?.url && ctx.api?.key);

// Called from download events: cheap, and the crawl runs later.
export async function requestModelSync(ctx) {
  await fs.mkdir(modelFolder(ctx), { recursive: true });
  // Unique per request, so a request made while a crawl starts is never
  // mistaken for the one that crawl already covers.
  await fs.writeFile(syncFlag(ctx), `${Date.now()}:${randomUUID()}`);
}
const readSyncFlag = (ctx) => fs.readFile(syncFlag(ctx), "utf8").catch(() => null);
async function clearSyncFlag(ctx, seen) {
  if (seen != null && (await readSyncFlag(ctx)) === seen) await fs.rm(syncFlag(ctx), { force: true });
}

// Queues a crawl when a download asked for one or the last is stale.
// `force` queues one anyway (an admin's Rescan classical works).
export async function queueCrawlIfDue(ctx, catalogue, { now = Date.now(), force = false } = {}) {
  if (!canCrawl(ctx)) return null;
  const db = catalogue.db;
  const active = db.prepare("SELECT id FROM model_job WHERE key=? AND state IN ('queued','running','retry')").get(CRAWL);
  if (active) return active.id;
  const requested = await readSyncFlag(ctx);
  const last = db.prepare("SELECT max(created_at) AS at FROM model_job WHERE key=? AND state='done'").get(CRAWL).at;
  if (!force && !requested && last && now - last < CRAWL_INTERVAL_MS) return null;
  const id = transaction(db, () => {
    // Only the last crawl is kept, for its time and counts.
    db.prepare("DELETE FROM model_job WHERE key=? AND state IN ('done','cancelled','failed')").run(CRAWL);
    return new ModelJobs(catalogue).enqueue(CRAWL, CRAWL, { startedAt: now }, { maxAttempts: 5 });
  });
  await clearSyncFlag(ctx, requested);
  return id;
}

// Aurral limits how many requests a plugin makes: a 429 says when to ask
// again. Without a time, five minutes; never more than an hour.
const BUSY_MS = 5 * 60_000;
const BUSY_MAX_MS = 60 * 60_000;
function busy(response, route) {
  const after = response.headers.get("retry-after");
  const ms = /^\d+$/.test(after || "") ? Number(after) * 1000 : Date.parse(after || "") - Date.now();
  return Object.assign(new Error(`Aurral answered 429 for ${route}`), { waitMs: Math.min(BUSY_MAX_MS, Math.max(1000, Number.isFinite(ms) ? ms : BUSY_MS)) });
}

const outOfTime = () => Object.assign(new Error("Out of time"), { outOfTime: true });
async function get(ctx, route, deadline, progress) {
  const ms = Math.min(REQUEST_MS, deadline - Date.now());
  if (ms <= PAUSE_MS) throw outOfTime();
  await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  progress.requests++;
  let response;
  try {
    response = await (ctx.fetch || fetch)(`${ctx.api.url}${route}`, {
      headers: { "X-Api-Key": ctx.api.key },
      signal: AbortSignal.timeout(ms),
    });
  } catch (error) {
    if (Date.now() >= deadline) throw outOfTime();
    throw error;
  }
  if (response.status === 429) throw busy(response, route.split("?")[0]);
  if (!response.ok) throw new Error(`Aurral answered ${response.status} for ${route.split("?")[0]}`);
  return response.json();
}
const statsOf = (statistics) =>
  JSON.stringify([statistics?.albumCount ?? null, statistics?.trackCount ?? null, statistics?.trackFileCount ?? null, statistics?.sizeOnDisk ?? null]);
// When Aurral added an album, in ms; null when it doesn't say.
const addedAt = (album) => Date.parse(album.addedAt ?? "") || null;
const textOr = (value, fallback = "") => (typeof value === "string" ? value : fallback);

// A track's file for this album. Aurral lists a track's files without
// saying which album each belongs to; the one with the size Aurral gives for
// this album's track is it, else the first that exists. A file the last
// scan of this album had, with the same size, is not asked about again
// while it is still there.
async function trackFile(ctx, track, known, deadline, progress) {
  const size = Number(track.size) || 0;
  const remembered = known.get(String(track.id));
  // Unless it moved: a renamed folder keeps its tracks' sizes.
  if (remembered?.path && remembered.size === size && (await fs.stat(remembered.path).then((stat) => stat.isFile(), () => false))) return remembered.path;
  const { paths } = await get(ctx, `/library/tracks/${encodeURIComponent(track.id)}/files`, deadline, progress);
  const files = (Array.isArray(paths) ? paths : []).filter((file) => typeof file === "string" && file);
  let first = null;
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) continue;
    if (stat.size === size) return file;
    first ??= file;
  }
  return first ?? files[0] ?? null;
}

// One album, listed again: its tracks with files, in the shape an album
// page gives them, queued for a scan when that listing changed (or, with
// `refresh`, in any case).
async function crawlAlbum(ctx, catalogue, album, deadline, progress, refresh, renew, priority = PRIORITY.crawl) {
  const albumId = String(album.id);
  const row = catalogue.db.prepare("SELECT files FROM album_source WHERE album_id=?").get(albumId);
  const known = new Map((row ? JSON.parse(row.files) : []).map((file) => [String(file.coreId), file]));
  // The files a stopped run of this job had found, so a big box goes on
  // from there. Kept in the job's progress until the album is listed.
  if (progress.listing?.albumId !== albumId) progress.listing = { albumId, files: {} };
  const found = progress.listing.files;
  for (const [id, [file, size]] of Object.entries(found)) known.set(id, { path: file, size });
  const tracks = await get(ctx, `/library/tracks?albumId=${encodeURIComponent(albumId)}`, deadline, progress);
  const files = [];
  const seen = new Set();
  for (const track of Array.isArray(tracks) ? tracks : []) {
    // Flow playlists' tracks are not the Library's.
    if (!track?.hasFile || track.source === "flow" || track.id == null || seen.has(String(track.id))) continue;
    seen.add(String(track.id));
    // A box set's files take a while to look up; the job keeps its lease.
    if (seen.size % 50 === 0) renew();
    const file = await trackFile(ctx, track, known, deadline, progress);
    if (!file) continue;
    found[track.id] = [file, Number(track.size) || 0];
    files.push({
      coreId: String(track.id),
      fileId: `${albumId}:${file}`,
      path: file,
      readPath: file,
      ...(Number.isSafeInteger(track.length) && track.length > 0 && { durationMs: track.length }),
      size: Number(track.size) || 0,
      albumId,
      title: textOr(track.title, textOr(track.trackName)),
      artist: textOr(album.artistName),
      recordingMbid: textOr(track.mbid),
      album: textOr(album.title, textOr(album.albumName)),
      trackNumber: Number(track.trackNumber) || 0,
      discNumber: Number(track.discNumber) || 1,
    });
  }
  if (enqueueAlbumScan(catalogue, { albumId, files, priority, force: refresh })) progress.queued++;
  // Unchanged since an album page asked for its scan: keep the sizes just
  // learned, so the next crawl needn't ask for these files again.
  else
    catalogue.db
      .prepare("UPDATE album_source SET files=? WHERE album_id=? AND signature=?")
      .run(JSON.stringify(files.map(({ coreId, path: file, size }) => ({ coreId, path: file, size }))), albumId, albumSignature(files));
  delete progress.listing;
}

// Works the crawl job: the artist list first, then each changed artist's
// albums. Progress is saved after every page and every artist, and the job
// gives way every `sliceMs` so the album scans it queued run between its
// steps: albums group as the crawl goes, not after it. A failed request
// fails this run, which retries from where it stopped. Only a crawl that
// read every artist removes the albums Aurral no longer lists.
export async function runCrawl(ctx, catalogue, jobs, job, deadline, { sliceMs = 20_000 } = {}) {
  const db = catalogue.db;
  const progress = { phase: "artists", offset: 0, artists: [], cursor: 0, albums: 0, queued: 0, requests: 0, removed: 0, ...job.progress };
  const startedAt = job.input.startedAt || job.created_at;
  const sliceEnd = Math.min(deadline, Date.now() + sliceMs);
  try {
    while (progress.phase === "artists") {
      const page = await get(ctx, `/library/artists?limit=${PAGE}&offset=${progress.offset}`, deadline, progress);
      const list = Array.isArray(page) ? page : [];
      transaction(db, () => {
        for (const artist of list) {
          if (artist?.id == null) continue;
          const id = String(artist.id);
          const stats = statsOf(artist.statistics);
          const last = db.prepare("SELECT stats,albums,listed_at FROM crawl_artist WHERE artist_id=?").get(id);
          if (last && last.stats === stats && startedAt - last.listed_at < REFRESH_MS) {
            // Unchanged: its albums count as seen.
            db.prepare("UPDATE crawl_artist SET crawled_at=? WHERE artist_id=?").run(startedAt, id);
            db.prepare("UPDATE album_source SET crawled_at=? WHERE album_id IN (SELECT value FROM json_each(?))").run(startedAt, last.albums);
          } else if (Number(artist.statistics?.albumCount ?? 1) > 0 || last) progress.artists.push([id, stats]);
        }
      });
      progress.offset += list.length;
      if (list.length < PAGE) progress.phase = "albums";
      if (!jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: true })) return;
    }
    while (progress.phase === "albums" && progress.cursor < progress.artists.length) {
      if (Date.now() >= sliceEnd) {
        jobs.yield(job);
        return;
      }
      const [artistId, artistStats] = progress.artists[progress.cursor];
      const albums = await get(ctx, `/library/albums?artistId=${encodeURIComponent(artistId)}`, deadline, progress);
      const ids = [];
      for (const album of Array.isArray(albums) ? albums : []) {
        if (album?.id == null) continue;
        const albumId = String(album.id);
        ids.push(albumId);
        const stats = statsOf(album.statistics);
        const last = db.prepare("SELECT stats,crawled_at,scanned_at FROM album_source WHERE album_id=?").get(albumId);
        // A shared album shows under each of its artists; once a crawl is enough.
        if (last?.crawled_at === startedAt) continue;
        const refresh = Boolean(last?.scanned_at) && startedAt - last.scanned_at >= REFRESH_MS;
        if (!last || last.stats !== stats || !last.scanned_at || refresh) {
          await crawlAlbum(ctx, catalogue, album, deadline, progress, refresh, () => jobs.checkpoint(job, progress, { leaseMs: 60_000 }));
          progress.albums++;
        }
        db.prepare(
          `INSERT INTO album_source(album_id,stats,crawled_at,added_at) VALUES (?,?,?,?)
           ON CONFLICT(album_id) DO UPDATE SET stats=excluded.stats,crawled_at=excluded.crawled_at,added_at=coalesce(excluded.added_at,added_at)`,
        ).run(albumId, stats, startedAt, addedAt(album));
      }
      db.prepare(
        `INSERT INTO crawl_artist VALUES (?,?,?,?,?) ON CONFLICT(artist_id) DO UPDATE SET
         stats=excluded.stats,albums=excluded.albums,listed_at=excluded.listed_at,crawled_at=excluded.crawled_at`,
      ).run(artistId, artistStats, JSON.stringify(ids), startedAt, startedAt);
      progress.cursor++;
      if (!jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: true })) return;
    }
    // Every artist was read: what this crawl didn't see is gone from the
    // Library, unless it was scanned since the crawl began (an album added
    // meanwhile and opened before the crawl reached it).
    transaction(db, () => {
      db.prepare("DELETE FROM crawl_artist WHERE crawled_at<?").run(startedAt);
      for (const { album_id: albumId } of db
        .prepare("SELECT album_id FROM album_source WHERE coalesce(crawled_at,0)<? AND coalesce(scanned_at,0)<?")
        .all(startedAt, startedAt)) {
        if (enqueueAlbumScan(catalogue, { albumId, files: [], remove: true, priority: PRIORITY.crawl })) progress.removed++;
        // Never scanned, so nothing to remove: only the crawl's own record.
        else db.prepare("DELETE FROM album_source WHERE album_id=? AND scanned_at IS NULL").run(albumId);
      }
      // Tracks of an album with no record at all were written before the
      // crawl kept one. Had Aurral listed it, this crawl would have made
      // the record, so its tracks are leftovers, often of an album that
      // now has another ID.
      for (const { album_id: albumId } of db
        .prepare(
          `SELECT DISTINCT CAST(json_extract(evidence,'$.albumId') AS TEXT) AS album_id FROM track_link
           WHERE state!='missing' AND updated_at<? AND json_extract(evidence,'$.albumId') IS NOT NULL
             AND CAST(json_extract(evidence,'$.albumId') AS TEXT) NOT IN (SELECT album_id FROM album_source)`,
        )
        .all(startedAt))
        if (enqueueAlbumScan(catalogue, { albumId, files: [], remove: true, force: true, priority: PRIORITY.crawl })) progress.removed++;
    });
    // The finished crawl keeps its counts only.
    const { artists, ...summary } = progress;
    jobs.checkpoint(job, { ...summary, phase: "done", artists: artists.length }, { done: true, leaseMs: 60_000 });
  } catch (error) {
    if (error.message === "Stale job lease") throw error;
    jobs.checkpoint(job, progress, { leaseMs: 60_000 });
    if (error.outOfTime) jobs.yield(job);
    else if (error.waitMs) jobs.postpone(job, error.waitMs);
    else {
      jobs.fail(job, error.message);
      ctx.log?.(`Classical library crawl stopped: ${error.message}`);
    }
  }
}

// One album listed again and scanned, whatever changed (the admin page's
// buttons), then looked up on MusicBrainz when the request asked. An album
// Aurral no longer has is left to the next crawl, which removes it.
export async function runAlbumList(ctx, catalogue, jobs, job, deadline) {
  const progress = { requests: 0, queued: 0, ...job.progress };
  const { albumId, priority = PRIORITY.action, match } = job.input;
  try {
    let album = null;
    try {
      album = await get(ctx, `/library/albums/${encodeURIComponent(albumId)}`, deadline, progress);
    } catch (error) {
      if (!/ 404 /.test(error.message)) throw error;
    }
    if (album) {
      const renew = () => jobs.checkpoint(job, progress, { leaseMs: 60_000 });
      await crawlAlbum(ctx, catalogue, { ...album, id: albumId }, deadline, progress, true, renew, priority);
      // After the scan, at the same priority.
      if (match) new ModelJobs(catalogue).enqueue(IDENTIFY, match, { albumId: String(albumId), priority }, { maxAttempts: 5 });
    }
    jobs.checkpoint(job, { ...progress, found: Boolean(album) }, { done: true, leaseMs: 60_000 });
  } catch (error) {
    if (error.message === "Stale job lease") throw error;
    jobs.checkpoint(job, progress, { leaseMs: 60_000 });
    if (error.outOfTime) jobs.yield(job);
    else if (error.waitMs) jobs.postpone(job, error.waitMs);
    else jobs.fail(job, error.message);
  }
}
export { ALBUM_LIST };
