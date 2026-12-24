// Albums are read into the catalogue one at a time, from Aurral's own list
// of each album's files: the album an album page, a menu action or the
// library crawl names. Reading a file opens it for its tags and hashes its
// audio; nothing here writes to a scanned file.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ownFills } from "../fill-tags.js";
import { readTags } from "../tags.js";
import { transaction } from "./database.js";
import { ModelJobs } from "./jobs.js";
import { reconcileAlbum, classify, liftAlbumMajority } from "./reconcile.js";
import { autoMatchTaggedWorks } from "./auto-match.js";
import { IDENTIFY, queueAlbumIdentification } from "./identify-queue.js";
import { followPicks } from "./picks.js";
import { followMovedFiles, keptManualWork, readManualWorks, withManualWork } from "./manual-work-store.js";

export const modelFolder = (ctx) => path.join(ctx.dataFolder, "model");
export const ALBUM_SCAN = "album_scan";
// One Aurral library per catalogue. A library database replaced under the
// plugin shows as changed track ids, and an album whose ids changed is
// scanned again; nothing needs another epoch.
export const EPOCH = "initial";
// What goes first: an album an admin acted on, then one someone opened,
// then what the library crawl found.
export const PRIORITY = { crawl: 0, opened: 1, action: 2 };

// An album as Aurral passes it to albumGroups and album actions
// (`albumTarget`): { id, title, tracks: [{ id, path, title, artist, album,
// durationMs, mbid, trackNumber, discNumber }] }. Tracks without a file are
// left out. A file's id is its album and path: Aurral gives plugins no file
// id, and one file on two albums is a track of each.
export function albumFiles(album) {
  const albumId = String(album?.id ?? "");
  const seen = new Set();
  return (album?.tracks || []).flatMap((track) => {
    if (typeof track?.path !== "string" || !track.path || track.id == null) return [];
    const coreId = String(track.id);
    if (seen.has(coreId)) return [];
    seen.add(coreId);
    return [
      {
        coreId,
        fileId: `${albumId}:${track.path}`,
        path: track.path,
        readPath: track.path,
        ...(Number.isSafeInteger(track.durationMs) && track.durationMs > 0 && { durationMs: track.durationMs }),
        albumId,
        title: text(track.title),
        artist: text(track.artist),
        recordingMbid: text(track.mbid),
        album: text(track.album) || text(album.title),
        trackNumber: Number(track.trackNumber) || 0,
        discNumber: Number(track.discNumber) || 1,
      },
    ];
  });
}
const text = (value) => (typeof value === "string" ? value : "");

// What an album's listing says, as a hash: the same from an album page and
// from the crawl, so an unchanged album is never scanned twice.
export function albumSignature(files) {
  const rows = files
    .map((file) => [file.coreId, file.path, file.title || "", file.trackNumber || 0, file.discNumber || 1, file.recordingMbid || ""])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 32);
}

// Asking for a scan from the plugin's own thread writes a small file the
// model worker reads, and never waits on the catalogue's write lock (an
// album page has 5 seconds).
const requestsFolder = (ctx) => path.join(modelFolder(ctx), "requests");
const requestName = (albumId) =>
  /^[A-Za-z0-9_-]{1,64}$/.test(albumId) ? `album-${albumId}.json` : `album-${createHash("sha256").update(albumId).digest("hex").slice(0, 32)}.json`;
// `match` names a MusicBrainz lookup of the album to run after its scan
// (Rescan classical works).
export async function requestAlbumScan(ctx, album, options = {}) {
  const albumId = String(album?.id ?? "");
  if (!albumId) return;
  await requestScanOf(ctx, albumId, albumFiles(album), options);
}
// The same, for an album known only by the listing the catalogue kept of it
// (`album_source.files`), as when a track menu names only its tracks.
export async function requestScanOf(ctx, albumId, files, { priority = PRIORITY.opened, force = false, match = null } = {}) {
  const folder = requestsFolder(ctx);
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, requestName(albumId));
  // A request already waiting keeps the higher priority.
  const waiting = await fs.readFile(file, "utf8").then(JSON.parse, () => null);
  const request = {
    albumId,
    files,
    priority: Math.max(priority, waiting?.priority ?? 0),
    force: force || waiting?.force === true,
    ...((match || waiting?.match) && { match: match || waiting.match }),
    at: Date.now(),
  };
  const staged = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(staged, JSON.stringify(request));
  await fs.rename(staged, file);
}
// An album to list again from Aurral's API, then scan (the admin page's
// buttons): the catalogue's own listing can name files moved since. The
// model worker runs it as an ALBUM_LIST job (crawl.js).
export const ALBUM_LIST = "album_list";
export async function requestAlbumListing(ctx, albumId, { priority = PRIORITY.action, match = null } = {}) {
  const folder = requestsFolder(ctx);
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, `list-${requestName(String(albumId))}`);
  const staged = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(staged, JSON.stringify({ albumId: String(albumId), list: true, priority, ...(match && { match }), at: Date.now() }));
  await fs.rename(staged, file);
}
// Requests named so are changes from work pages (work-pages.js), not scans.
export const WORK_CHANGE = "work-";
export const pendingRequests = async (ctx) =>
  (await fs.readdir(requestsFolder(ctx)).catch(() => [])).some((name) => name.endsWith(".json"));

// On the model worker: each request becomes a scan job. A request is moved
// aside before it is read, so one written meanwhile is a new request.
export async function ingestRequests(ctx, catalogue) {
  const folder = requestsFolder(ctx);
  let names;
  try {
    names = await fs.readdir(folder);
  } catch {
    return 0;
  }
  let queued = 0;
  for (const name of names) {
    const file = path.join(folder, name);
    if (name.endsWith(".tmp")) {
      // Left by a writer that stopped mid-write.
      const stat = await fs.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 10 * 60_000) await fs.rm(file, { force: true });
      continue;
    }
    if (!name.endsWith(".json") && !name.endsWith(".claim")) continue;
    // A work page's favourite or pick, which work-pages.js applies.
    if (name.startsWith(WORK_CHANGE)) continue;
    const claim = name.endsWith(".claim") ? file : `${file}.${randomUUID()}.claim`;
    if (claim !== file && !(await fs.rename(file, claim).then(() => true, () => false))) continue;
    try {
      const request = JSON.parse(await fs.readFile(claim, "utf8"));
      if (request?.albumId && request.list === true) {
        const input = { albumId: String(request.albumId), priority: request.priority || 0, ...(typeof request.match === "string" && request.match && { match: request.match }) };
        if (new ModelJobs(catalogue).enqueue(ALBUM_LIST, `${ALBUM_LIST}:${input.albumId}`, input, { maxAttempts: 3 })) queued++;
      } else if (request?.albumId && Array.isArray(request.files)) {
        if (enqueueAlbumScan(catalogue, request)) queued++;
        // Claimed after the scan: a scan goes before a lookup at the same priority.
        if (typeof request.match === "string" && request.match)
          new ModelJobs(catalogue).enqueue(IDENTIFY, request.match, { albumId: String(request.albumId), priority: request.priority || 0 }, { maxAttempts: 5 });
      }
    } catch (error) {
      ctx.log?.(`Classical album request skipped: ${error.message}`);
    }
    await fs.rm(claim, { force: true });
  }
  return queued;
}

// Queues an album's scan unless the catalogue already holds this listing.
// A queued scan of an older listing gives way; a running one finishes, and
// this one follows it. Returns the job id, or null when nothing changed.
export function enqueueAlbumScan(catalogue, { albumId, files, priority = PRIORITY.crawl, force = false, remove = false }) {
  const album = String(albumId);
  const signature = albumSignature(files);
  const db = catalogue.db;
  return transaction(db, () => {
    const key = `${ALBUM_SCAN}:${album}:${remove ? "removed" : signature}`;
    const active = db
      .prepare(
        `SELECT id,key,state,input FROM model_job WHERE type=? AND state IN ('queued','running','retry')
         AND json_extract(input,'$.albumId')=?`,
      )
      .all(ALBUM_SCAN, album);
    const same = active.find((job) => job.key === key);
    if (same) {
      const was = JSON.parse(same.input).priority || 0;
      if (priority > was) db.prepare("UPDATE model_job SET input=json_set(input,'$.priority',?) WHERE id=?").run(priority, same.id);
      return same.id;
    }
    for (const job of active.filter((job) => job.state !== "running")) {
      db.prepare("DELETE FROM model_job WHERE key=?").run(ModelJobs.chunkKey(job.id));
      db.prepare("DELETE FROM model_job WHERE id=?").run(job.id);
    }
    const running = active.some((job) => job.state === "running");
    const known = db.prepare("SELECT signature FROM album_source WHERE album_id=?").get(album);
    if (!force && !running && (remove ? !known : known?.signature === signature)) return null;
    return new ModelJobs(catalogue).enqueue(
      ALBUM_SCAN,
      key,
      { albumId: album, files: remove ? [] : files, signature, priority, ...(remove && { remove: true }) },
      { maxAttempts: 3 },
    );
  });
}

// Albums whose files a scan couldn't open, scanned again once one can be: the
// disk or the share they are on is back. Their whole listing was kept. Not
// sooner than an hour after the last scan, for a file that opens and still
// can't be read.
const BACK_ONLINE_MS = 60 * 60_000;
export async function queueBackOnline(catalogue, { now = Date.now() } = {}) {
  const opens = (file) => fs.access(file.readPath || file.path, fs.constants.R_OK).then(() => true, () => false);
  let queued = 0;
  for (const { album_id: albumId, files } of catalogue.db
    .prepare(`SELECT album_id,files FROM album_source WHERE signature IS NULL AND scanned_at<=? AND files LIKE '%"offline":true%'`)
    .all(now - BACK_ONLINE_MS)) {
    const listing = JSON.parse(files);
    let back = false;
    for (const file of listing) if (file.offline && (back = await opens(file))) break;
    if (!back) continue;
    if (enqueueAlbumScan(catalogue, { albumId, files: listing.map(({ offline, ...entry }) => entry) })) queued++;
  }
  return queued;
}

// The folders a scanned file may be in: the Library folder and Aurral's
// read-only folders (Settings > Library), each as its real path. A file
// anywhere else is never opened.
export async function scanRoots(ctx) {
  const roots = [];
  let missing = false;
  const add = async (folder) => {
    const real = await fs.realpath(folder).catch(() => null);
    if (!real) missing = true;
    else if (!roots.includes(real)) roots.push(real);
  };
  if (ctx.libraryFolder) await add(ctx.libraryFolder);
  const readOnly = await readOnlyFolders(ctx);
  for (const folder of readOnly || []) await add(folder);
  // Aurral didn't say which folders are read-only, or one isn't there now (a
  // disk or a share that is offline): a file outside the others may be in
  // it, so it is tried again later, not refused.
  if (readOnly === null || missing) roots.unknown = true;
  return roots;
}
// Aurral's read-only folders: [] without API access, null when it didn't answer.
async function readOnlyFolders(ctx) {
  if (!ctx.api?.url || !ctx.api?.key) return [];
  try {
    const response = await (ctx.fetch || fetch)(`${ctx.api.url}/library/files/read-only-folders`, {
      headers: { "X-Api-Key": ctx.api.key },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Aurral answered ${response.status}`);
    const data = await response.json();
    return (Array.isArray(data?.folders) ? data.folders : []).map((folder) => folder?.path).filter((folder) => typeof folder === "string" && folder);
  } catch (error) {
    ctx.log?.(`Read-only folders unknown, scanning the Library folder only: ${error.message}`);
    return null;
  }
}
const inside = (root, real) => {
  const relative = path.relative(root, real);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

// Whether a file that couldn't be opened is really gone: its folder is there,
// with other files in it. Otherwise the folder may be offline (a disk not
// mounted, a share not connected), which leaves no folder or an empty one, and
// the file is as it was until Aurral says otherwise.
async function isGone(file, error) {
  if (error?.code !== "ENOENT") return false;
  const names = await fs.readdir(path.dirname(file.readPath || file.path)).catch(() => []);
  return names.length > 0;
}

const emptyTags = () => ({
  title: "",
  artist: "",
  albumArtist: "",
  album: "",
  recordingMbid: "",
  releaseMbid: "",
  releaseGroupMbid: "",
  albumArtistMbids: [],
  artistMbids: [],
  conductor: "",
  performers: [],
  genres: [],
  composer: [],
  work: "",
  grouping: "",
  workId: "",
  trackNumber: 0,
  discNumber: 0,
  durationMs: 0,
});
const readModelTags = (file) => {
  try {
    return readTags(file);
  } catch {
    // If optional tag parsing rejects a file (unsupported format, malformed
    // header, or an unusual encoder), keep it from Aurral's metadata instead
    // of failing an otherwise read-only scan.
    return null;
  }
};

// Who plays was read only from FLAC and Ogg files before 4.0.0; other files
// read then are opened once more.
const PLAYERS_READ = 1;
const OTHER_FILES = /\.(?:mp3|m4a|mp4)$/i;
const readBefore = (evidence) => !OTHER_FILES.test(evidence.observedRealPath || "") || evidence.players === PLAYERS_READ;
// Aurral's own values a reused reading must still agree with.
const LISTED = ["title", "albumId", "trackNumber", "discNumber", "recordingMbid"];
const REUSED = Symbol("reused");
const OUTSIDE = "OUTSIDE_ROOTS";
// A scan reads tags only. Audio is never hashed: Aurral's track id, the
// file's path and its length say which recording a file is, and a library's
// worth of audio (hundreds of gigabytes) is never read for it.
// `withoutFills` takes out the values the plugin itself filled in, which are
// no evidence of its own matches (src/fill-tags.js).
export async function scanFile(file, roots, prior, withoutFills = async (_, tags) => tags) {
  const real = await fs.realpath(file.readPath || file.path);
  if (!roots.some((root) => inside(root, real)))
    throw Object.assign(new Error("Indexed model file is outside the Library and read-only folders"), { code: OUTSIDE });
  const before = await fs.stat(real);
  // Same file, not written since the last scan. Any write or replacement
  // moves ctime, so where the last scan stored one it decides; the inode is
  // the fallback. Some filesystems (mergerfs, network shares, some container
  // mounts) report a new inode number for an unchanged file.
  const unchanged =
    prior?.observedRealPath === real &&
    prior.size === before.size &&
    prior.mtimeMs === before.mtimeMs &&
    (prior.ctimeMs != null ? prior.ctimeMs === before.ctimeMs : prior.ino === before.ino);
  // Nothing wrote to the file since the last scan read it, and Aurral still
  // lists it the same way: what that scan read still holds, so the file is
  // not opened again. A rescan of an unchanged album only stats its files.
  if (unchanged && prior.hints && !prior.hints.tagsUnreadable && prior.ctimeMs != null && readBefore(prior) && LISTED.every((key) => prior[key] === file[key]))
    return { ...prior, ...file, ino: before.ino, durationMs: prior.durationMs, [REUSED]: true };
  const parsed = readModelTags(real);
  const tags = parsed ? await withoutFills(real, parsed) : emptyTags();
  const after = await fs.stat(real);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino)
    throw new Error("Library file changed during model scan; retry required");
  // The parser rejected the file this time: keep what it read before from
  // the same file rather than erasing composer, WORK, MusicBrainz and genre
  // evidence.
  const kept = !parsed && prior?.hints && prior.observedRealPath === real ? prior : null;
  const durationMs = tags.durationMs || file.durationMs || kept?.durationMs;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Missing track duration");
  const observed = { observedRealPath: real, size: after.size, mtimeMs: after.mtimeMs, ino: after.ino, ctimeMs: after.ctimeMs, durationMs, ...(OTHER_FILES.test(real) && { players: PLAYERS_READ }) };
  if (kept)
    return {
      ...file,
      ...observed,
      hints: {
        ...kept.hints,
        title: kept.hints.title || file.title || "",
        album: kept.hints.album || file.album || "",
        artist: kept.hints.artist || file.artist || "",
        tagsUnreadable: true,
      },
    };
  return {
    ...file,
    ...observed,
    hints: {
      title: tags.title || file.title || "",
      album: tags.album || file.album || "",
      artist: tags.artist || file.artist || "",
      albumArtist: tags.albumArtist,
      composer: tags.composer,
      trackNumber: tags.trackNumber || file.trackNumber || 0,
      discNumber: tags.discNumber || file.discNumber || 0,
      genres: tags.genres,
      work: tags.work,
      // Only when set, so files without it keep their stored evidence.
      ...(tags.grouping && { grouping: tags.grouping }),
      ...(tags.year && { year: tags.year }),
      ...(tags.label && { label: tags.label }),
      ...(tags.conductor && { conductor: tags.conductor }),
      ...(tags.performers.length && { performers: tags.performers }),
      ...(tags.artistMbids.length && { artistMbids: tags.artistMbids }),
      workId: tags.workId,
      recordingMbid: tags.recordingMbid || file.recordingMbid || "",
      composerDistinct: tags.composer.length > 0 && !tags.composer.includes(tags.artist),
    },
  };
}

export function catalogueInstance(catalogue) {
  const instance = catalogue.db.prepare("SELECT * FROM core_instance LIMIT 1").get();
  if (instance) return instance;
  const id = randomUUID();
  catalogue.db.prepare("INSERT INTO core_instance VALUES (?,?,0)").run(id, EPOCH);
  return { id, epoch: EPOCH, generation: 0 };
}

// Works an album's scan job: reads its files a batch at a time, saving what
// it read with each checkpoint, so an interrupted scan resumes where it
// stopped. When every file is read, the album is reconciled, classified and
// matched to works from its tags, all in one transaction, and its
// MusicBrainz lookup is queued.
export async function runAlbumScan(ctx, catalogue, jobs, job, deadline, roots, { batchSize = 200, checkpointMs = 10_000, interrupt = async () => false } = {}) {
  try {
    const input = job.input;
    const album = String(input.albumId);
    const instance = catalogueInstance(catalogue);
    // Works set by hand for these files (Set classical work…).
    const manual = await readManualWorks(ctx)
      .then((all) => (input.remove ? all : followMovedFiles(ctx, catalogue, input.files, all)))
      .catch((error) => {
        ctx.log?.(`Works set by hand stay as last read: ${error.message}`);
        return null;
      });
    const withoutFills = ownFills(ctx);
    let cursor = job.progress.cursor || 0;
    let chunks = job.progress.chunks || 0;
    const collected = jobs.chunks(job.id, chunks);
    let saved = collected.length;
    const errors = job.progress.errors || [];
    let errorCount = job.progress.errorCount || 0;
    let reused = job.progress.reused || 0;
    // Files that may only be offline, by Aurral's track id.
    const offline = new Set(job.progress.offline || []);
    const save = (extra = {}) => {
      const items = collected.slice(saved);
      const ok = jobs.checkpoint(
        job,
        { cursor, chunks: chunks + (items.length && !extra.done ? 1 : 0), errors, errorCount, reused, ...(offline.size && { offline: [...offline] }), total: input.files.length },
        { leaseMs: 60_000, chunk: { seq: chunks, items }, advanced: true, ...extra },
      );
      if (ok && items.length && !extra.done) {
        chunks++;
        saved = collected.length;
      }
      return ok;
    };
    // Last known evidence per file: unchanged files skip re-hashing, and a
    // file that can't be read this time keeps its previous evidence.
    const previous = new Map(
      catalogue.db
        .prepare(
          `SELECT core_id,file_id,evidence FROM track_link WHERE instance_id=? AND state='active'
           AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
        )
        .all(instance.id, album)
        .map((row) => [JSON.stringify([row.core_id, row.file_id]), JSON.parse(row.evidence)]),
    );
    const skip = async (file, error, prior) => {
      errorCount++;
      if (errors.length < 50) errors.push({ path: file.path, error: String(error?.message ?? error).slice(0, 200) });
      const gone = await isGone(file, error);
      if (!gone && error?.syscall) offline.add(file.coreId);
      if (prior && !gone)
        collected.push({
          ...file,
          observedRealPath: prior.observedRealPath,
          size: prior.size,
          durationMs: prior.durationMs,
          ...(prior.mtimeMs != null && { mtimeMs: prior.mtimeMs, ino: prior.ino }),
          hints: prior.hints,
        });
    };
    while (cursor < input.files.length && Date.now() < deadline) {
      const stop = Math.min(cursor + batchSize, input.files.length);
      const checkpointAt = Date.now() + checkpointMs;
      let cancelled = false;
      for (; cursor < stop && Date.now() < deadline && Date.now() < checkpointAt; cursor++) {
        if (catalogue.db.prepare("SELECT cancel_requested FROM model_job WHERE id=?").get(job.id).cancel_requested) {
          cancelled = true;
          break;
        }
        const file = input.files[cursor];
        const prior = previous.get(JSON.stringify([file.coreId, file.fileId]));
        try {
          const evidence = withManualWork(await scanFile(file, roots, prior, withoutFills), manual ? manual[file.path] : keptManualWork(prior?.hints));
          if (evidence[REUSED]) reused++;
          collected.push(evidence);
        } catch (error) {
          if (error.code === OUTSIDE && roots.unknown) throw new Error("Read-only folders unknown (Aurral's API didn't answer, or one is offline); the album is scanned again later");
          await skip(file, error, prior);
        }
        // Tag reading is synchronous; let other work on this thread run
        // between files.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (!save()) return;
      if (cancelled) return;
      // A box set gives way to an album someone just opened.
      if (cursor < input.files.length && (await interrupt())) {
        jobs.yield(job);
        return;
      }
    }
    const done = cursor === input.files.length;
    const committed = save({ done, commit: done ? () => commitAlbum(catalogue, job, instance, collected, offline) : undefined });
    if (committed && !done) jobs.yield(job);
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log?.(`Classical scan of album ${job.input?.albumId} failed: ${error.message}`);
  }
}

// A track whose work set by hand was set, changed or cleared since the last
// scan leaves the work it is in, so matching places it again from what it
// now says: a placement otherwise outlasts the evidence that made it.
const manualKey = (hints) => (hints?.manualWork ? JSON.stringify([hints.work || "", hints.workId || "", hints.composer || []]) : "");
function releaseManualChanges(catalogue, album, collected) {
  const db = catalogue.db;
  const stored = db.prepare("SELECT id,evidence FROM track_link WHERE core_id=? AND state!='missing' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?");
  const items = db.prepare("SELECT i.id,r.work_id AS work FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN realization r ON r.id=i.realization_id WHERE s.track_link_id=?");
  const left = new Set();
  for (const evidence of collected) {
    for (const link of stored.all(String(evidence.coreId), album)) {
      if (manualKey(JSON.parse(link.evidence).hints) === manualKey(evidence.hints)) continue;
      for (const item of items.all(link.id)) {
        catalogue.detachItem(item.id, { dropRecording: true });
        left.add(item.work);
      }
    }
  }
  if (!left.size) return;
  // Nor is an album looked up on MusicBrainz again for tracks it was looked up
  // for before.
  db.prepare("DELETE FROM model_job WHERE type=? AND state IN ('done','cancelled','failed') AND CAST(json_extract(input,'$.albumId') AS TEXT)=?").run(IDENTIFY, album);
  // Matching doesn't make a work again that an album made and has no track of
  // any more: someone took them out. Here only the work set by hand did, and
  // clearing it, or setting it again, makes the work again.
  const holds = db.prepare(
    `SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
     WHERE r.work_id=? AND t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? LIMIT 1`,
  );
  for (const work of left)
    if (!holds.get(work, album))
      db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND record_kind='album-work' AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?").run(work, album);
}

function commitAlbum(catalogue, job, instance, collected, offline) {
  const db = catalogue.db;
  const input = job.input;
  const album = String(input.albumId);
  releaseManualChanges(catalogue, album, collected);
  const rows = reconcileAlbum(catalogue, { instanceId: instance.id, epoch: instance.epoch || EPOCH, albumId: album, tracks: collected });
  const target = catalogue.albumTarget(instance.id, album);
  const albumPin = db.prepare("SELECT state,pinned FROM classification WHERE target_id=?").get(target);
  const inherited = albumPin?.pinned ? albumPin.state : null;
  const tracks = rows.map((row) => ({
    id: row.id,
    hints: row.hints,
    state: classify(catalogue, row.id, { ...row.hints, ...(inherited && { albumOverride: inherited }) }, { inherited }),
  }));
  if (tracks.length) {
    // An album pin decided its tracks already.
    const states = inherited ? tracks.map((track) => track.state) : liftAlbumMajority(catalogue, tracks);
    // Mixed albums stay unsure as a whole; only their confirmed tracks opt in.
    const state = states.every((s) => s === "classical") ? "classical" : states.every((s) => s === "not_classical") ? "not_classical" : "unsure";
    if (!albumPin?.pinned)
      db.prepare(
        `INSERT INTO classification VALUES (?,?,0,0,?,1,?)
         ON CONFLICT(target_id) DO UPDATE SET state=excluded.state,evidence=excluded.evidence,updated_at=excluded.updated_at`,
      ).run(target, state, JSON.stringify({ trackStates: states }), Date.now());
    // The same tag and title rules as Rescan classical works, with no
    // network. MusicBrainz is asked in the background, and only about
    // tracks these rules left out.
    if (states.includes("classical")) {
      autoMatchTaggedWorks(catalogue, { albumId: album, actor: "model-scan", allowStructuredTitles: true });
      queueAlbumIdentification(catalogue, album, { priority: input.priority || 0 });
    }
  }
  followPicks(catalogue);
  if (input.remove) db.prepare("DELETE FROM album_source WHERE album_id=?").run(album);
  else
    db.prepare(
      `INSERT INTO album_source(album_id,files,signature,scanned_at) VALUES (?,?,?,?)
       ON CONFLICT(album_id) DO UPDATE SET files=excluded.files,signature=excluded.signature,scanned_at=excluded.scanned_at`,
    ).run(
      album,
      JSON.stringify(offline.size ? input.files.map((file) => ({ ...file, ...(offline.has(file.coreId) && { offline: true }) })) : input.files.map(({ coreId, path: file, size }) => ({ coreId, path: file, ...(size != null && { size }) }))),
      // Without one, the album is scanned again as soon as anyone asks.
      offline.size ? null : input.signature,
      Date.now(),
    );
  // Earlier scans of this album are only history now.
  for (const old of db
    .prepare(`SELECT id FROM model_job WHERE type=? AND id!=? AND state IN ('done','cancelled','failed') AND json_extract(input,'$.albumId')=?`)
    .all(ALBUM_SCAN, job.id, album)) {
    db.prepare("DELETE FROM model_job WHERE key=?").run(ModelJobs.chunkKey(old.id));
    db.prepare("DELETE FROM model_job WHERE id=?").run(old.id);
  }
}
