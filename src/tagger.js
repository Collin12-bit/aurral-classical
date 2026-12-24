// Tagging: a queue of files in dataFolder, worked through by whichever plugin
// process holds the lock, plus a scan of the Library for classical files no
// one queued (Lidarr imports, files added by hand).
import { randomUUID } from "node:crypto";
import { AUDIO_PREFIX, fingerprint } from "./fingerprint.js";
import fs from "node:fs/promises";
import path from "node:path";
import { isAudioPath, readTags, readValues, UnsupportedFormat, writeTags } from "./tags.js";
import { creditString, RELEASE_INC } from "./works.js";
import { Aurral } from "./aurral.js";
import { readJson, sleep, tryLock, writeJson } from "./store.js";
import { parseOrder, parseSeparator } from "./settings.js";

const LOCK_STALE_MS = 2 * 60_000;
const SAVE_EVERY_MS = 30_000;

export const queueDir = (ctx) => path.join(ctx.dataFolder, "queue");
const processedFile = (ctx) => path.join(ctx.dataFolder, "processed.json");
const indexFile = (ctx) => path.join(ctx.dataFolder, "library-index.json");
// Each file's tags before the plugin first changed them.
const originalsFile = (ctx) => path.join(ctx.dataFolder, "originals.json");
// Recordings whose classical tags an admin removed: never tagged again
// unless an admin tags them as classical.
const excludedFile = (ctx) => path.join(ctx.dataFolder, "excluded.json");
export const TAG_FIELDS = ["artist", "albumArtist", "albumArtistSpaced", "albumArtistIds", "composer", "work", "workId"];
// Raised when the plugin writes more than before, so files it already
// tagged are tagged once more by the schedule (2: the album artist; 3: one
// album artist for albums credited to several; 4: a FLAC file's ALBUM ARTIST
// as well as its ALBUMARTIST; 5: albums credited to several keep every
// credited artist, and files version 3 or 4 reduced to one get them back).
const TAGGING_VERSION = 5;
// The artist tag's format: the Name order and Separator settings. A file
// tagged in another format is tagged again by the Library pass.
const formatOf = (resolver) => JSON.stringify([resolver.order, resolver.separator]);
const DEFAULT_FORMAT = JSON.stringify([parseOrder(""), parseSeparator("")]);
const outdated = (record, format = DEFAULT_FORMAT) =>
  record && (record.status === "tagged" || record.status === "unchanged") && ((record.v ?? 1) < TAGGING_VERSION || (record.fmt ?? DEFAULT_FORMAT) !== format);
const sameValues = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The ALBUM ARTIST a file had before the plugin, for originals an older
// version kept without it. Those versions wrote ALBUM ARTIST along with
// ALBUMARTIST when a file had both: if the two now agree on a name other than
// the kept album artist, the plugin wrote it, and the file's own was the kept
// album artist (read then from either field). Otherwise it is the file's own.
function olderAlbumArtistSpaced(real, original) {
  const now = readValues(real, ["albumArtist", "albumArtistSpaced"]);
  const written = now.albumArtistSpaced.length && sameValues(now.albumArtistSpaced, now.albumArtist) && "albumArtist" in original && !sameValues(original.albumArtist, now.albumArtist);
  return written ? original.albumArtist : now.albumArtistSpaced;
}
// Automatic fill-in (src/auto-fill.js): the files it has looked at, and the
// recordings whose filled-in tags an admin undid, which it leaves alone.
const fillCheckedFile = (ctx) => path.join(ctx.dataFolder, "fill-checked.json");
const fillExcludedFile = (ctx) => path.join(ctx.dataFolder, "fill-excluded.json");
const lockDir = (ctx) => path.join(ctx.dataFolder, "tagging.lock");
// Left by an admin action waiting for the lock: background work stops at the
// next file and picks up later.
const yieldFile = (ctx) => path.join(ctx.dataFolder, "tagging.yield");
const YIELD_FRESH_MS = 10 * 60_000;
const PRIORITY_WAIT_MS = 5 * 60_000;
const ACTION_CLAIM_MS = 2 * 60_000;

export async function enqueue(ctx, filePaths, { force = false, source = null } = {}) {
  await fs.mkdir(queueDir(ctx), { recursive: true });
  const ids = [];
  for (const filePath of filePaths) {
    if (!filePath) continue;
    const id = `${Date.now().toString().padStart(15, "0")}-${randomUUID()}`;
    await writeJson(path.join(queueDir(ctx), `${id}.json`), { path: filePath, force, source, at: Date.now() });
    ids.push(id);
  }
  return ids;
}

async function queuedEntries(ctx) {
  const names = (await fs.readdir(queueDir(ctx)).catch(() => [])).filter((n) => n.endsWith(".json")).sort();
  return names.map((name) => ({ name, file: path.join(queueDir(ctx), name) }));
}

export const queueLength = async (ctx) => (await queuedEntries(ctx)).length;

// Only files in the Library or the plugin's own folder are ever written.
export async function allowedPath(ctx, filePath) {
  const real = await fs.realpath(filePath).catch(() => null);
  if (!real) return null;
  for (const root of [ctx.libraryFolder, ctx.dataFolder]) {
    if (!root) continue;
    const base = await fs.realpath(root).catch(() => null);
    if (!base) continue;
    const relative = path.relative(base, real);
    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return real;
  }
  return null;
}

export const statKey = (stat) => ({ mtimeMs: Math.round(stat.mtimeMs), size: stat.size });
const AMBIGUOUS_BACKUP = Symbol("multiple saved tag backups match this file");
const UNVERIFIED_BACKUP = Symbol("could not verify the saved tag backup after the file moved");
const backupProblem = (match) => typeof match === "symbol" ? match.description : null;
export const sameStat = (record, stat) => record && record.mtimeMs === Math.round(stat.mtimeMs) && record.size === stat.size;

function indexEntry(tags, stat) {
  return {
    ...statKey(stat),
    title: tags.title,
    artist: tags.artist,
    album: tags.album,
    albumArtist: tags.albumArtist,
    recordingMbid: tags.recordingMbid,
    releaseMbid: tags.releaseMbid,
    releaseGroupMbid: tags.releaseGroupMbid,
    albumArtistMbids: tags.albumArtistMbids,
    trackNumber: tags.trackNumber,
    discNumber: tags.discNumber,
    durationMs: tags.durationMs,
    workId: tags.workId,
  };
}

// What a process holds while it has the tagging lock. Every tagging call in
// the process shares it: an admin action that comes while another runs
// works alongside it instead of waiting.
class State {
  constructor(ctx, lock) {
    this.ctx = ctx;
    this.lock = lock;
    this.dirty = 0;
    this.savedAt = Date.now();
    this.refs = 0;
    this.admins = 0;
    this.background = 0;
    this.claimed = new Set();
    this.busyPaths = new Map();
  }

  async load() {
    this.processed = await readJson(processedFile(this.ctx), {});
    this.index = await readJson(indexFile(this.ctx), {});
    const originals = await readJson(originalsFile(this.ctx), {});
    this.originals = {};
    this.originalPaths = new Map();
    for (const [file, backup] of Object.entries(originals)) this.keepOriginal(file, backup);
    this.excluded = await readJson(excludedFile(this.ctx), {});
    // What Fill in classical tags wrote (src/fill-tags.js, which saves it).
    this.fills = await readJson(path.join(this.ctx.dataFolder, "fills.json"), {});
    this.fillChecked = await readJson(fillCheckedFile(this.ctx), {});
    this.fillExcluded = await readJson(fillExcludedFile(this.ctx), {});
  }

  keepOriginal(file, backup) {
    this.originals[file] = backup;
    if (!this.originalPaths.has(backup.recording)) this.originalPaths.set(backup.recording, new Set());
    this.originalPaths.get(backup.recording).add(file);
  }

  dropOriginal(file) {
    const backup = this.originals[file];
    delete this.originals[file];
    const paths = this.originalPaths.get(backup.recording);
    paths.delete(file);
    if (!paths.size) this.originalPaths.delete(backup.recording);
  }

  // Saved every 30 seconds while working, and at the end: the index of a
  // large Library is several megabytes.
  async save(force = false) {
    if (!this.dirty || (!force && Date.now() - this.savedAt < SAVE_EVERY_MS)) return;
    this.savedAt = Date.now();
    this.dirty = 0;
    await writeJson(processedFile(this.ctx), this.processed);
    await writeJson(indexFile(this.ctx), this.index);
    await writeJson(originalsFile(this.ctx), this.originals);
    await writeJson(excludedFile(this.ctx), this.excluded);
    await writeJson(fillCheckedFile(this.ctx), this.fillChecked);
    await writeJson(fillExcludedFile(this.ctx), this.fillExcluded);
    await this.lock.touch();
  }

  // One call at a time works on a file.
  async exclusive(file, work) {
    while (this.busyPaths.has(file)) await this.busyPaths.get(file).catch(() => {});
    const running = work();
    this.busyPaths.set(file, running);
    try {
      return await running;
    } finally {
      this.busyPaths.delete(file);
    }
  }
}

// One tagging call: its own counts, on the shared state.
class Session {
  constructor(ctx, state, priority) {
    this.ctx = ctx;
    this.format = formatOf(ctx.resolver);
    this.state = state;
    this.priority = priority;
    this.changedFiles = 0;
    this.stats = { tagged: 0, unchanged: 0, skipped: {}, failed: 0, left: 0 };
  }

  get processed() {
    return this.state.processed;
  }
  get index() {
    return this.state.index;
  }
  get originals() {
    return this.state.originals;
  }
  get excluded() {
    return this.state.excluded;
  }
  get dirty() {
    return this.state.dirty;
  }
  set dirty(value) {
    this.state.dirty = value;
  }
  save(force = false) {
    return this.state.save(force);
  }

  // True when an admin action wants the lock and this is background work:
  // one in this process, or one waiting in another.
  async shouldYield() {
    if (this.priority) return false;
    if (this.state.admins > 0) this.yielding = true;
    else if (!this.yieldCheckedAt || Date.now() - this.yieldCheckedAt >= 500) {
      this.yieldCheckedAt = Date.now();
      const stat = await fs.stat(yieldFile(this.ctx)).catch(() => null);
      this.yielding = Boolean(stat && Date.now() - stat.mtimeMs < YIELD_FRESH_MS);
    }
    if (this.yielding && !this.yieldLogged) {
      this.yieldLogged = true;
      this.ctx.log("Pausing background tagging for an admin action");
    }
    return this.yielding;
  }

  record(filePath, stat, result) {
    this.processed[filePath] = { ...statKey(stat), ...result, at: Date.now() };
    this.dirty++;
    if (result.status === "skipped") this.stats.skipped[result.reason] = (this.stats.skipped[result.reason] || 0) + 1;
    else this.stats[result.status]++;
  }

  // Cleanup can move a file and fill missing tags in the same operation.
  // Only reclaim a backup from a vanished path, and require a unique match.
  async originalPath(real, tags, stat) {
    if (this.originals[real]) return real;
    const recording = tags.recordingMbid;
    if (!recording) return null;
    let match = null;
    let unverified = false;
    let hash;
    for (const previous of this.state.originalPaths.get(recording) ?? []) {
      const backup = this.originals[previous];
      const position = backup.position ?? this.index[previous];
      if (position && ["releaseMbid", "releaseGroupMbid", "discNumber", "trackNumber"].some(
        (field) => position[field] && tags[field] && position[field] !== tags[field],
      )) continue;
      const missing = await fs.lstat(previous).then(() => false, (error) => error.code === "ENOENT");
      if (!missing || this.originals[previous] !== backup) continue;
      if (backup.fingerprint) {
        hash ??= await fingerprint(real, { extended: true });
        if (this.originals[previous] !== backup) continue;
        if (hash !== backup.fingerprint) {
          if (!backup.fingerprint.startsWith(AUDIO_PREFIX)) unverified = true;
          continue;
        }
      } else if (!sameStat(this.processed[previous], stat)) {
        unverified = true;
        continue;
      }
      if (match) return AMBIGUOUS_BACKUP;
      match = previous;
    }
    return match ?? (unverified ? UNVERIFIED_BACKUP : null);
  }

  // Returns false when MusicBrainz can't be reached, so the caller stops.
  async processFile(filePath, options = {}) {
    const real = await allowedPath(this.ctx, filePath);
    if (!real) {
      this.ctx.log(`Not tagging ${filePath}: it isn't in the Library folder`);
      this.stats.skipped["outside the Library"] = (this.stats.skipped["outside the Library"] || 0) + 1;
      return true;
    }
    if (!isAudioPath(real)) return true;
    return this.state.exclusive(real, () => this.processReal(real, options));
  }

  // `queuedAt`: when the request to tag was made. Classical tags an admin
  // removed after that stay removed.
  //
  // `plan` (v0.3 8.7): an array that receives what would be written, with
  // the file's current values, instead of writing or recording anything.
  // `values`: write exactly these (a confirmed plan) instead of looking up.
  async processReal(real, { force = false, prefilter = false, upgrade = false, queuedAt = null, plan = null, values: planned = null } = {}) {
    const { ctx } = this;
    const stat = await fs.stat(real);
    const skip = (result) => (plan ? plan.push({ file: real, status: "skipped", reason: result.reason }) : this.record(real, stat, result));
    if (!force && sameStat(this.processed[real], stat) && !(upgrade && outdated(this.processed[real], this.format))) return true;
    let tags;
    try {
      tags = readTags(real);
    } catch (error) {
      skip({ status: "skipped", reason: error instanceof UnsupportedFormat ? "unsupported format" : "unreadable" });
      return true;
    }
    if (!plan) this.index[real] = indexEntry(tags, stat);
    if (!tags.recordingMbid) {
      skip({ status: "skipped", reason: "no recording ID" });
      return true;
    }
    if (this.excluded[tags.recordingMbid]) {
      if (!force || (queuedAt && (this.excluded[tags.recordingMbid].at ?? 0) > queuedAt)) {
        skip({ status: "skipped", reason: "classical tags removed", recording: tags.recordingMbid });
        return true;
      }
      if (!plan) delete this.excluded[tags.recordingMbid];
    }
    // Scanned files whose own genre tags say "not classical" skip the
    // lookups. Aurral writes the album's MusicBrainz genres to its files.
    if (prefilter && ctx.resolver.classifyGenres(new Set(tags.genres.map((g) => g.toLowerCase()))) === false) {
      this.record(real, stat, { status: "skipped", reason: "non-classical", recording: tags.recordingMbid });
      return true;
    }
    const originalPath = await this.originalPath(real, tags, stat);
    const problem = backupProblem(originalPath);
    if (problem) {
      skip({ status: "skipped", reason: problem });
      return true;
    }
    const original = this.originals[originalPath];
    let values = planned;
    let fields = planned && { artist: planned.artist?.[0] || "", workId: planned.workId?.[0] || "" };
    if (!values) {
      fields = await ctx.resolver.resolve(tags.recordingMbid, {
        trackArtistIds: tags.artistMbids,
        albumArtistIds: tags.albumArtistMbids,
        releaseGroupId: tags.releaseGroupMbid || null,
        confirmed: force,
      });
      if (!fields) {
        const reason = ctx.resolver.skipReason;
        if (reason === "unreachable") return false;
        skip({ status: "skipped", reason, recording: tags.recordingMbid });
        return true;
      }
      values = { artist: [fields.artist], composer: fields.composers };
      if (fields.workId) Object.assign(values, { work: [fields.work], workId: [fields.workId] });
      Object.assign(values, await this.albumArtist(real, tags, original));
    }
    if (plan) {
      plan.push({ file: real, status: "planned", recording: tags.recordingMbid, values, current: readValues(real, Object.keys(values)) });
      return true;
    }
    let changed;
    try {
      const currentHash = await fingerprint(real, { extended: true });
      if (originalPath && originalPath !== real && this.originals[originalPath] !== original) {
        skip({ status: "skipped", reason: "saved tag backup changed while tagging" });
        return true;
      }
      const backup = original ?? { ...readValues(real, TAG_FIELDS), recording: tags.recordingMbid };
      // Older backups may predate some of the fields written now.
      const missing = TAG_FIELDS.filter((field) => !(field in backup));
      if (missing.length) {
        const spaced = missing.includes("albumArtistSpaced") && olderAlbumArtistSpaced(real, backup);
        Object.assign(backup, readValues(real, missing), spaced && { albumArtistSpaced: spaced });
      }
      backup.position = {
        releaseMbid: tags.releaseMbid,
        releaseGroupMbid: tags.releaseGroupMbid,
        discNumber: tags.discNumber,
        trackNumber: tags.trackNumber,
      };
      if (currentHash.startsWith(AUDIO_PREFIX)) backup.fingerprint = currentHash;
      this.state.keepOriginal(real, backup);
      if (originalPath && originalPath !== real) this.state.dropOriginal(originalPath);
      this.dirty++;
      await writeJson(originalsFile(ctx), this.originals);
      changed = await writeTags(real, values);
      if (!currentHash.startsWith(AUDIO_PREFIX)) {
        backup.fingerprint = changed.length ? await fingerprint(real, { extended: true }) : currentHash;
      }
    } catch (error) {
      ctx.log(`Couldn't tag ${real}: ${error.message}`);
      this.record(real, stat, { status: "skipped", reason: "couldn't write tags", recording: tags.recordingMbid });
      return true;
    }
    const after = await fs.stat(real);
    this.index[real] = {
      ...this.index[real],
      ...statKey(after),
      artist: fields.artist,
      workId: fields.workId || "",
      ...(values.albumArtistIds && { albumArtistMbids: values.albumArtistIds }),
    };
    this.record(real, after, {
      v: TAGGING_VERSION,
      ...(this.format !== DEFAULT_FORMAT && { fmt: this.format }),
      status: changed.length ? "tagged" : "unchanged",
      recording: tags.recordingMbid,
      artist: fields.artist,
      workId: fields.workId,
    });
    if (changed.length) {
      this.changedFiles++;
      ctx.log(`Tagged ${path.basename(real)}: ${fields.artist}`);
    }
    return true;
  }

  // Puts back the tags a file had before the plugin changed them, from the
  // copy the plugin saved, or recovers the catalog credit for matching files.
  async untagFile(filePath, mode = "restore") {
    const real = await allowedPath(this.ctx, filePath);
    if (!real || !isAudioPath(real)) return "skipped";
    return this.state.exclusive(real, () => this.untagReal(real, mode));
  }

  // `plan` and `values` as in processReal.
  async untagReal(real, mode = "restore", { plan = null, values: planned = null } = {}) {
    const { ctx } = this;
    const skip = (reason) => (plan ? (plan.push({ file: real, status: "skipped", reason }), "skipped") : "skipped");
    let tags;
    try {
      tags = readTags(real);
    } catch {
      return skip("unreadable");
    }
    const originalPath = await this.originalPath(real, tags, await fs.stat(real));
    const problem = backupProblem(originalPath);
    if (problem) return skip(problem);
    const original = this.originals[originalPath];
    let values = planned;
    if (!values) {
      if (original && mode === "clear") {
        values = { composer: [], work: [], workId: [] };
      } else if (original) {
        const kept = "albumArtistSpaced" in original ? original : { ...original, albumArtistSpaced: olderAlbumArtistSpaced(real, original) };
        values = Object.fromEntries(TAG_FIELDS.filter((field) => field in kept).map((field) => [field, kept[field]]));
      } else if (mode === "restore") {
        values = await this.catalogRestore(real, tags);
      }
      if (!values) return skip("no saved original tags");
    }
    if (plan) {
      plan.push({ file: real, status: "planned", recording: tags.recordingMbid, restore: Boolean(original), values, current: readValues(real, Object.keys(values)) });
      return "planned";
    }
    if (original && originalPath !== real) {
      if (this.originals[originalPath] !== original) return skip("saved tag backup changed while restoring");
      this.state.keepOriginal(real, original);
      this.state.dropOriginal(originalPath);
      this.dirty++;
      await writeJson(originalsFile(ctx), this.originals);
    }
    const changed = await writeTags(real, values);
    if (tags.recordingMbid) this.excluded[tags.recordingMbid] = { at: Date.now() };
    if (original && mode !== "clear") this.state.dropOriginal(real);
    if (original && mode === "clear" && changed.length && !original.fingerprint?.startsWith(AUDIO_PREFIX)) {
      original.fingerprint = await fingerprint(real, { extended: true });
    }
    const after = await fs.stat(real);
    this.index[real] = { ...(this.index[real] ?? {}), ...indexEntry(readTags(real), after) };
    this.record(real, after, { status: "skipped", reason: "classical tags removed", recording: tags.recordingMbid });
    this.stats.skipped["classical tags removed"]--;
    if (changed.length) {
      this.changedFiles++;
      ctx.log(`Removed classical tags from ${path.basename(real)}`);
    }
    if (!changed.length) return "unchanged";
    if (mode === "clear") return "cleared";
    return original ? "restored" : "reconstructed";
  }

  async catalogRestore(real, tags) {
    const { resolver, mb } = this.ctx;
    if (!tags.recordingMbid || !tags.workId || this.excluded[tags.recordingMbid]
        || this.processed[real]?.reason === "classical tags removed") return null;

    const fields = await resolver.resolve(tags.recordingMbid, {
      trackArtistIds: tags.artistMbids,
      albumArtistIds: tags.albumArtistMbids,
      releaseGroupId: tags.releaseGroupMbid || null,
      confirmed: true,
    });
    if (!fields?.workId) return null;
    const expected = {
      artist: [fields.artist], composer: fields.composers, work: [fields.work], workId: [fields.workId],
    };
    const current = readValues(real, Object.keys(expected));
    // Without a backup, require the complete set of values the tagger writes.
    if (JSON.stringify(current) !== JSON.stringify(expected)) return null;

    let credit = "";
    if (tags.releaseMbid) {
      const release = await mb.get("release", tags.releaseMbid, RELEASE_INC);
      const tracks = (release?.media || []).flatMap((medium) => medium.tracks || []);
      const matches = tracks.filter((track) => track.recording?.id === tags.recordingMbid);
      const track = matches.find((item) => item.title === tags.title) || matches[0];
      credit = creditString(track?.["artist-credit"] || track?.recording?.["artist-credit"]);
    }
    credit ||= creditString(fields.recording?.["artist-credit"]);
    if (!credit || credit === tags.artist) return null;
    const values = { artist: [credit], composer: [], work: [], workId: [] };
    if (tags.albumArtistMbids.length === 1) {
      const catalogArtist = await resolver.getArtist(tags.albumArtistMbids[0]);
      if (catalogArtist?.name) {
        const [englishName] = await resolver.englishNames(catalogArtist);
        if (tags.albumArtist === (englishName || catalogArtist.name)) {
          values.albumArtist = [catalogArtist.name];
          const { albumArtistSpaced } = readValues(real, ["albumArtistSpaced"]);
          if (albumArtistSpaced.length === 1 && albumArtistSpaced[0] === tags.albumArtist) {
            values.albumArtistSpaced = [catalogArtist.name];
          }
        }
      }
    }
    return values;
  }

  // The album artist tags to write. Aurral shows an album credited to
  // several artists on the page of each, so a file should carry the album's
  // whole MusicBrainz credit:
  // - A file credited to several is left as it is. Versions 2.0.0 and 2.0.1
  //   cut such files down to the first credited artist; a file whose saved
  //   original names several, and which now has one of them, gets them back.
  // - A file credited to one of several on the release group, as Aurral's own
  //   downloads are (only the artist the album was requested from), gets the
  //   whole credit.
  // - A file credited to the album's only artist gets that artist's name in
  //   English.
  async albumArtist(real, tags, original) {
    const ids = tags.albumArtistMbids;
    const originalIds = original?.albumArtistIds || [];
    if (originalIds.length > 1 && ids.length === 1 && originalIds.includes(ids[0])) {
      const spaced = "albumArtistSpaced" in original ? original.albumArtistSpaced : olderAlbumArtistSpaced(real, original);
      return { albumArtistIds: originalIds, albumArtist: original.albumArtist || [], albumArtistSpaced: spaced || [] };
    }
    if (ids.length !== 1) return {};
    const hasSpaced = readValues(real, ["albumArtistSpaced"]).albumArtistSpaced.length > 0;
    const credit = await this.releaseGroupCredit(tags);
    const creditIds = credit.map((c) => c.artist?.id);
    if (credit.length > 1 && creditIds.every(Boolean) && creditIds.includes(ids[0])) {
      const name = credit.map((c, i) => (c.name || c.artist.name) + (i < credit.length - 1 ? c.joinphrase || ", " : "")).join("");
      return { albumArtistIds: creditIds, albumArtist: [name], ...(hasSpaced && { albumArtistSpaced: [name] }) };
    }
    const artist = await this.ctx.resolver.getArtist(ids[0]);
    if (!artist?.name) return {};
    const [english] = await this.ctx.resolver.englishNames(artist);
    const name = english || artist.name;
    // A FLAC file's ALBUM ARTIST, when it has one, gets the same name.
    return { albumArtist: [name], ...(hasSpaced && { albumArtistSpaced: [name] }) };
  }

  async releaseGroupCredit(tags) {
    let groupId = tags.releaseGroupMbid;
    if (!groupId && tags.releaseMbid) groupId = (await this.ctx.mb.get("release", tags.releaseMbid, RELEASE_INC))?.["release-group"]?.id;
    const group = groupId ? await this.ctx.mb.get("release-group", groupId, "artist-credits") : null;
    return group?.["artist-credit"] || [];
  }

  // `handle` works one queued job: false when the run should stop, "later"
  // to leave this job queued and go on.
  async drainQueue(until, onlyIds = null, handle = (job) => this.processFile(job.path, { force: job.force, queuedAt: job.at })) {
    for (const entry of await queuedEntries(this.ctx)) {
      if (Date.now() > until || (await this.shouldYield())) return false;
      if (onlyIds && !onlyIds.has(entry.name.replace(/\.json$/, ""))) continue;
      // Another call in this process has it.
      if (this.state.claimed.has(entry.name)) continue;
      this.state.claimed.add(entry.name);
      try {
        const job = await readJson(entry.file, null);
        // An admin action tags the files it queued itself.
        if (!this.priority && job?.source === "action" && Date.now() - (job.at || 0) < ACTION_CLAIM_MS) continue;
        if (job?.path) {
          const result = await handle(job);
          if (!result) return false;
          if (result === "later") continue;
        }
        await fs.rm(entry.file, { force: true });
      } finally {
        this.state.claimed.delete(entry.name);
      }
      await this.save();
    }
    return true;
  }

  // Walks the Library, refreshing the index, and returns files that have a
  // recording ID and were never processed (or changed since). Stops at
  // `until`; unchanged files cost only a stat, so the next run gets further.
  // `done` says whether a file needs no work.
  async scan(until, done = (file, stat) => sameStat(this.processed[file], stat) && !outdated(this.processed[file], this.format)) {
    const root = this.ctx.libraryFolder;
    const pending = [];
    const seen = new Set();
    let complete = true;
    const walk = async (dir) => {
      if (Date.now() > until || (await this.shouldYield())) {
        complete = false;
        return;
      }
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (Date.now() > until || (await this.shouldYield())) {
          complete = false;
          return;
        }
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile() && isAudioPath(full)) {
          seen.add(full);
          const stat = await fs.stat(full).catch(() => null);
          if (!stat) continue;
          if (!sameStat(this.index[full], stat)) {
            try {
              this.index[full] = indexEntry(readTags(full), stat);
            } catch {
              delete this.index[full];
              continue;
            }
            this.dirty++;
            await this.save();
          }
          if (this.index[full].recordingMbid && !done(full, stat)) pending.push(full);
        }
      }
    };
    if (root) await walk(root);
    // Files that left the Library leave the index, once a walk finishes.
    if (complete)
      for (const file of Object.keys(this.index)) if (file.startsWith(root) && !seen.has(file)) delete this.index[file];
    this.scanComplete = complete;
    return pending;
  }
}

// The state this process holds the lock for, by data folder.
const held = new Map();

async function openState(ctx, priority) {
  let lock = await tryLock(lockDir(ctx), LOCK_STALE_MS);
  if (!lock && priority) {
    // Another Aurral process has it (Aurral runs schedules, downloads and
    // actions in separate processes). Its background work stops at the
    // next file when it sees this file.
    ctx.log("Waiting for background tagging in another process to pause");
    const until = Date.now() + PRIORITY_WAIT_MS;
    while (!lock && Date.now() < until) {
      await writeJson(yieldFile(ctx), { at: Date.now() });
      await sleep(500);
      lock = await tryLock(lockDir(ctx), LOCK_STALE_MS);
    }
    await fs.rm(yieldFile(ctx), { force: true });
    if (!lock) ctx.log("Tagging in another process didn't pause within 5 minutes");
  }
  if (!lock) return null;
  const state = new State(ctx, lock);
  try {
    await state.load();
  } catch (error) {
    await lock.release();
    throw error;
  }
  state.heartbeat = setInterval(() => lock.touch(), 30_000);
  return state;
}

// Runs `work` with the tagging state, or returns null when it's busy:
// another process holds the lock, or (for background work) other
// background work in this process is running. Admin actions (`priority`)
// join whatever runs in this process, and wait for another process's
// background work to pause.
export async function withTagging(ctx, work, { priority = false } = {}) {
  const key = path.resolve(ctx.dataFolder);
  let entry;
  for (;;) {
    entry = held.get(key);
    if (!entry) {
      entry = { opening: openState(ctx, priority), state: null };
      held.set(key, entry);
      try {
        entry.state = await entry.opening;
      } catch (error) {
        held.delete(key);
        throw error;
      }
      if (!entry.state) {
        held.delete(key);
        return null;
      }
      break;
    }
    if (!entry.state) {
      // Being opened by another call.
      if (!priority) return null;
      await entry.opening.catch(() => {});
      if (held.get(key) === entry && entry.state) break;
      continue;
    }
    if (!priority && entry.state.background > 0) return null;
    break;
  }
  const { state } = entry;
  const session = new Session(ctx, state, priority);
  state.refs++;
  if (priority) state.admins++;
  else state.background++;
  try {
    await work(session);
    return session.stats;
  } finally {
    if (priority) state.admins--;
    else state.background--;
    if (--state.refs === 0) {
      held.delete(key);
      clearInterval(state.heartbeat);
      await state.save(true).catch((error) => ctx.log(`Couldn't save progress: ${error.message}`));
      await state.lock.release();
    } else {
      await state.save().catch(() => {});
    }
    if (session.changedFiles) await refreshLibrary(ctx);
  }
}

// Aurral read the files before the plugin changed their tags. A quick
// Library scan reads the changed ones again, so the Library shows the new
// artist. Needs the plugin's Aurral API access.
async function refreshLibrary(ctx) {
  if (!ctx.api?.url || !ctx.api?.key) return;
  try {
    await new Aurral(ctx.api, ctx.fetch).refreshLibrary();
  } catch (error) {
    ctx.log(`Couldn't ask Aurral to rescan the Library: ${error.message}`);
  }
}

export async function runQueue(ctx, budgetMs, onlyIds = null, { priority = false } = {}) {
  const until = Date.now() + budgetMs;
  return withTagging(
    ctx,
    async (session) => {
      await session.drainQueue(until, onlyIds);
      session.stats.left = onlyIds
        ? (await queuedEntries(ctx)).filter((e) => onlyIds.has(e.name.replace(/\.json$/, ""))).length
        : await queueLength(ctx);
    },
    { priority },
  );
}

// The schedule: the queue first, then the Library scan.
export async function runScheduled(ctx, budgetMs) {
  const until = Date.now() + budgetMs;
  return withTagging(ctx, async (session) => {
    if (!(await session.drainQueue(until))) return;
    const pending = await session.scan(until);
    session.stats.found = pending.length;
    for (const file of pending) {
      if (Date.now() > until || (await session.shouldYield())) break;
      if (!(await session.processFile(file, { prefilter: true, upgrade: true }))) break;
      await session.save();
    }
    session.stats.left = (await queueLength(ctx)) + pending.filter((f) => !session.processed[f]).length;
  });
}

// Library files from the index, refreshed first.
export async function libraryIndex(ctx, budgetMs, { priority = false } = {}) {
  let index = null;
  await withTagging(
    ctx,
    async (session) => {
      await session.scan(Date.now() + budgetMs);
      index = session.index;
    },
    { priority },
  );
  return index ?? (await readJson(indexFile(ctx), {}));
}

export async function untagFiles(ctx, paths, budgetMs, { priority = false, mode = "restore" } = {}) {
  const until = Date.now() + budgetMs;
  const counts = { restored: 0, reconstructed: 0, cleared: 0, unchanged: 0, skipped: 0, left: 0 };
  const stats = await withTagging(ctx, async (session) => {
    for (const file of paths) {
      if (Date.now() > until) {
        counts.left++;
        continue;
      }
      try {
        counts[await session.untagFile(file, mode)]++;
      } catch (error) {
        ctx.log(`Couldn't remove classical tags from ${file}: ${error.message}`);
        counts.skipped++;
      }
    }
  }, { priority });
  return stats ? counts : null;
}

export const readProcessed = (ctx) => readJson(processedFile(ctx), {});
export const readIndex = (ctx) => readJson(indexFile(ctx), {});

export function describeStats(stats) {
  if (!stats) return "Another tagging run is in progress";
  const parts = [`${stats.tagged} tagged`];
  if (stats.unchanged) parts.push(`${stats.unchanged} already right`);
  for (const [reason, count] of Object.entries(stats.skipped)) parts.push(`${count} skipped (${reason})`);
  if (stats.failed) parts.push(`${stats.failed} failed`);
  if (stats.left) parts.push(`${stats.left} left for the next run`);
  return parts.join(", ");
}
