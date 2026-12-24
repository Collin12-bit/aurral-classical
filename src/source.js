// slskd download source for classical requests. A Soulseek folder qualifies
// only if its files line up with the pinned MusicBrainz release: the same
// number of tracks per disc and every length within 3 seconds (one outlier
// up to 10 seconds on an album of 4 or more tracks).
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { FAILED_STATES, isSucceeded, OutOfTime, Slskd, Unreachable } from "./slskd.js";
import { readJson, sleep, withLock, writeJson } from "./store.js";
import { readTags, writeTags } from "./tags.js";
import { catalogueNumber, creditString, RELEASE_INC, releaseYear, searchWords, shortWorkTitle, surname, topWork } from "./works.js";
import { slskdSettings } from "./settings.js";
import { GOOD_SCORE, isAmbiguous, rankCandidates, scoreFolder, searchLadder, typedSearch, withLineUp } from "./slskd-ranking.js";

// Aurral itself counts a file more than 3 seconds off as another recording.
export const LENGTH_TOLERANCE_MS = 3000;
// One track of an album folder may be further off (extra silence, applause
// or a hidden track) when every other lines up: the plugin doesn't tag that
// file, so Aurral checks it like any other.
const OUTLIER_MS = 10_000;
const OUTLIER_MIN_TRACKS = 4;
// Aurral gives a search call one minute, and stops the plugin's whole
// process (tagging and other downloads with it) when one runs over. Every
// MusicBrainz and slskd request of a search ends by SEARCH_DEADLINE_MS; new
// Soulseek searches start only within SEARCH_BUDGET_MS. A status or discard
// call has a minute too.
const SEARCH_DEADLINE_MS = 55_000;
const SEARCH_BUDGET_MS = 50_000;
const CALL_DEADLINE_MS = 50_000;
const SEARCH_TIMEOUT_MS = 12_000;
const MAX_RESULTS = 50;
// A result carries the next qualifying folders, tried in turn when its own
// transfer fails or stalls, before the download is given up to Aurral.
const ALTERNATES = 4;
// A transfer with no progress for this long (queued at a busy user, or a
// user who went away) counts as failed.
export const STALL_MS = 15 * 60_000;
// Searches are kept this long. Aurral asks for an album's tracks one by one
// when the album isn't found, and their searches repeat the album's; Soulseek
// returns nothing to an account that searches too often.
const SEARCH_CACHE_MS = 15 * 60_000;
// Fresh searches a track search may run; cached steps don't count.
const TRACK_FRESH_SEARCHES = 2;
// Only formats Aurral can import: its quality profiles have tiers for FLAC,
// MP3 and M4A, and never for Ogg or Opus, so a folder of those would be
// downloaded and then rejected whole.
const SOURCE_EXTENSIONS = new Set(["flac", "mp3", "m4a"]);
const LOSSLESS = new Set(["flac"]);

// -- the pinned release ------------------------------------------------------

export async function loadRelease(mb, releaseMbid) {
  if (!releaseMbid) return null;
  const release = await mb.get("release", releaseMbid, RELEASE_INC);
  if (!release) return null;
  const discs = (release.media || [])
    .map((medium) => ({
      position: medium.position,
      tracks: (medium.tracks || []).map((track) => ({
        position: track.position,
        number: track.number,
        title: track.title || track.recording?.title || "",
        lengthMs: track.length ?? track.recording?.length ?? null,
        recordingId: track.recording?.id ?? null,
        artist: creditString(track["artist-credit"] || track.recording?.["artist-credit"]),
      })),
    }))
    .filter((disc) => disc.tracks.length > 0);
  // A track also matches its length on another pressing of the album, the
  // way Aurral's release manifest counts one (pressingLengths in
  // brainzmashRanking.ts): only official pressings when the album has any,
  // with the same track titles in the same order, and the same recording at
  // that place. Lengths Aurral wouldn't accept would only get the download
  // rejected after it finished.
  const groupId = release["release-group"]?.id;
  const editions = groupId ? await mb.query("release", { "release-group": groupId, inc: "recordings", limit: "100" }) : null;
  const flat = (r) => (r.media || []).flatMap((m) => (m.tracks || []).map((t) => ({ title: t.title || t.recording?.title || "", length: t.length, recordingId: t.recording?.id })));
  const order = (tracks) => tracks.map((t) => normalizeTitle(t.title)).join("\n");
  const own = flat(release);
  const others = (editions?.releases || []).filter((r) => r.id !== release.id);
  const officialOnly = others.some((r) => r.status === "Official") || release.status === "Official";
  const pressings = others
    .filter((r) => (!officialOnly || r.status === "Official"))
    .map(flat)
    .filter((tracks) => tracks.length === own.length && order(tracks) === order(own));
  const byRecording = new Map();
  for (const tracks of (editions?.releases || []).map(flat))
    for (const t of tracks)
      if (t.recordingId && t.length > 0) byRecording.set(t.recordingId, [...(byRecording.get(t.recordingId) ?? []), t.length]);
  let index = 0;
  for (const disc of discs)
    for (const track of disc.tracks) {
      const i = index++;
      const lengths = pressings.map((tracks) => tracks[i]).filter((t) => t?.recordingId === track.recordingId && t.length > 0).map((t) => t.length);
      // A track without a length takes the median of its pressings'.
      if (track.lengthMs == null && lengths.length) track.lengthMs = [...lengths].sort((a, b) => a - b)[Math.floor(lengths.length / 2)];
      track.lengthsMs = [...new Set([track.lengthMs, ...lengths].filter((l) => l != null))];
      // Its length on every edition of the album, for single tracks: Aurral
      // checks those one at a time, by the recording ID the plugin tags them
      // with, and sends doubtful ones to review instead of dropping them.
      track.anyLengthsMs = [...new Set([...track.lengthsMs, ...(byRecording.get(track.recordingId) ?? [])])];
    }
  // The album's other editions, for folders that hold one of them: another
  // CD issue splits or orders the tracks differently, or adds some.
  const otherEditions = others
    .filter((r) => !officialOnly || r.status === "Official")
    .map((r) => ({
      id: r.id,
      discs: (r.media || [])
        .map((m) => ({ position: m.position, tracks: (m.tracks || []).map((t) => ({ title: t.title || t.recording?.title || "", lengthMs: t.length ?? t.recording?.length ?? null, recordingId: t.recording?.id ?? null })) }))
        .filter((d) => d.tracks.length > 0),
    }))
    .filter((r) => r.discs.length > 0 && r.discs.every((d) => d.tracks.every((t) => t.lengthMs > 0 && t.recordingId)));
  return {
    id: release.id,
    title: release.title,
    artist: creditString(release["artist-credit"]),
    artistCredit: release["artist-credit"] || [],
    year: releaseYear(release.date),
    releaseGroupId: release["release-group"]?.id ?? null,
    discs,
    editions: otherEditions,
  };
}

// Aurral's normalizeText: no accents, lower case, letters and digits only.
function normalizeTitle(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// -- folders -----------------------------------------------------------------

const extensionOf = (filename) => (filename.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
export const remoteDir = (filename) => filename.replace(/[\\/][^\\/]*$/, "");
export const remoteBase = (filename) => filename.split(/[\\/]/).pop();
const naturalCompare = new Intl.Collator("en", { numeric: true, sensitivity: "base" }).compare;

// Soulseek responses grouped into folders of audio files, sorted by name.
export function groupFolders(responses) {
  const folders = new Map();
  for (const response of responses || []) {
    for (const file of response.files || []) {
      const extension = extensionOf(file.filename || "");
      if (!SOURCE_EXTENSIONS.has(extension) || file.isLocked) continue;
      const directory = remoteDir(file.filename);
      const key = `${response.username}\u0000${directory}`;
      if (!folders.has(key))
        folders.set(key, {
          username: response.username,
          directory,
          files: [],
          freeSlot: response.hasFreeUploadSlot !== false,
          queueLength: Number(response.queueLength) || 0,
          speed: Number(response.uploadSpeed) || 0,
        });
      folders.get(key).files.push({
        filename: file.filename,
        size: file.size,
        lengthMs: Number.isFinite(file.length) ? file.length * 1000 : null,
        bitRate: file.bitRate ?? null,
        ...(file.sampleRate && { sampleRate: file.sampleRate }),
        ...(file.bitDepth && { bitDepth: file.bitDepth }),
        extension,
      });
    }
  }
  for (const folder of folders.values()) {
    folder.files.sort((a, b) => naturalCompare(remoteBase(a.filename), remoteBase(b.filename)));
    const extensions = new Set(folder.files.map((f) => f.extension));
    folder.format = extensions.size === 1 ? [...extensions][0] : null;
  }
  return [...folders.values()];
}

// How far a length is from a track's, on its nearest edition.
export function lengthGap(lengthMs, track, { anyEdition = false } = {}) {
  const lengths = anyEdition && track.anyLengthsMs?.length ? track.anyLengthsMs : track.lengthsMs?.length ? track.lengthsMs : [track.lengthMs];
  const gaps = lengths.filter((l) => l != null).map((l) => Math.abs(lengthMs - l));
  return gaps.length ? Math.min(...gaps) : Infinity;
}

// Does this folder's file list line up with these tracks, in order?
export function linesUp(files, tracks, options = {}) {
  if (files.length !== tracks.length) return false;
  if (files.some((file) => file.lengthMs == null)) return false;
  const gaps = files.map((file, i) => lengthGap(file.lengthMs, tracks[i], options));
  const off = gaps.filter((gap) => gap > LENGTH_TOLERANCE_MS);
  return off.length === 0 || (off.length === 1 && off[0] <= OUTLIER_MS && files.length >= OUTLIER_MIN_TRACKS);
}

// A folder can hold one disc, or the whole release with the discs in order.
// Returns the disc positions it covers, or null.
export function folderDiscs(folder, release, options = {}) {
  const all = release.discs.flatMap((disc) => disc.tracks);
  if (release.discs.length > 1 && linesUp(folder.files, all, options)) return release.discs.map((d) => d.position);
  const disc = release.discs.find((d) => linesUp(folder.files, d.tracks, options));
  return disc ? [disc.position] : null;
}

const folderScore = (folder) =>
  (folder.freeSlot ? 0 : 1e9) + folder.queueLength * 1e6 + (LOSSLESS.has(folder.format) ? 0 : 1e5) - Math.min(folder.speed, 99_999);

// Where each file goes: [{ file, disc, track }].
function mapFiles(folder, release, discPositions) {
  const tracks = discPositions.flatMap((position) => {
    const disc = release.discs.find((d) => d.position === position);
    return disc.tracks.map((track) => ({ disc: position, track }));
  });
  return folder.files.map((file, i) => ({ file, ...tracks[i] }));
}

// For an album: one user's folders that together cover every disc once.
export function albumCandidates(folders, release) {
  const byUser = new Map();
  for (const folder of folders) {
    const discs = folderDiscs(folder, release);
    if (!discs) continue;
    if (!byUser.has(folder.username)) byUser.set(folder.username, []);
    byUser.get(folder.username).push({ folder, discs });
  }
  const wanted = release.discs.map((d) => d.position);
  const candidates = [];
  for (const [username, matches] of byUser) {
    matches.sort((a, b) => b.discs.length - a.discs.length || folderScore(a.folder) - folderScore(b.folder));
    const chosen = [];
    const covered = new Set();
    for (const match of matches) {
      if (match.discs.some((d) => covered.has(d))) continue;
      chosen.push(match);
      match.discs.forEach((d) => covered.add(d));
    }
    if (!wanted.every((d) => covered.has(d))) continue;
    const files = chosen.flatMap(({ folder, discs }) => mapFiles(folder, release, discs));
    const first = chosen[0].folder;
    candidates.push({ username, folders: chosen.map((c) => c.folder), files, score: Math.max(...chosen.map((c) => folderScore(c.folder))), format: first.format, bitRate: first.files[0]?.bitRate ?? null });
  }
  return candidates.sort((a, b) => a.score - b.score);
}

// For an album, also folders that hold another edition of it: their files
// go to the pinned edition's tracks by recording (the same performance),
// when every one of its tracks is there. Extra tracks stay behind. A file
// is vouched for by its length on the edition it lined up with.
export function albumCandidatesAnyEdition(folders, release) {
  const direct = albumCandidates(folders, release);
  const seen = new Set(direct.map((c) => c.username + "\u0000" + c.folders.map((f) => f.directory).join("|")));
  const pinned = new Map();
  for (const disc of release.discs) for (const track of disc.tracks) if (track.recordingId) pinned.set(track.recordingId, { disc: disc.position, track });
  const total = release.discs.reduce((n, d) => n + d.tracks.length, 0);
  if (pinned.size !== total) return direct;
  const extra = [];
  for (const edition of release.editions || []) {
    const editionRecordings = new Set(edition.discs.flatMap((d) => d.tracks.map((t) => t.recordingId)));
    if (![...pinned.keys()].every((id) => editionRecordings.has(id))) continue;
    for (const candidate of albumCandidates(folders, edition)) {
      const key = candidate.username + "\u0000" + candidate.folders.map((f) => f.directory).join("|");
      if (seen.has(key)) continue;
      const files = [];
      const used = new Set();
      for (const m of candidate.files) {
        const target = pinned.get(m.track.recordingId);
        if (!target || used.has(m.track.recordingId)) continue;
        used.add(m.track.recordingId);
        const lengthsMs = [...new Set([...(target.track.lengthsMs || [target.track.lengthMs]), m.track.lengthMs].filter((l) => l != null))];
        files.push({ file: m.file, disc: target.disc, track: { ...target.track, lengthsMs } });
      }
      if (used.size !== pinned.size) continue;
      seen.add(key);
      extra.push({ ...candidate, files, edition: edition.id });
    }
  }
  return [...direct, ...extra];
}

// For a track: each folder holding its disc, and the file at its position.
// Single tracks may line up with any edition of the album (see anyLengthsMs).
export function trackCandidates(folders, release, discPosition, trackIndexInDisc) {
  const out = [];
  for (const folder of folders) {
    const discs = folderDiscs(folder, release, { anyEdition: true });
    if (!discs?.includes(discPosition)) continue;
    const mapped = mapFiles(folder, release, discs);
    const hit = mapped.find((m) => m.disc === discPosition && m.track === release.discs.find((d) => d.position === discPosition).tracks[trackIndexInDisc]);
    // The track asked for must line up itself, not be its folder's outlier.
    if (hit && lengthGap(hit.file.lengthMs, hit.track, { anyEdition: true }) <= LENGTH_TOLERANCE_MS) out.push({ folder, ...hit, score: folderScore(folder) });
  }
  return out.sort((a, b) => a.score - b.score);
}

// Why folders didn't qualify, for the log.
export function describeMisses(folders, release, options = {}) {
  const counts = new Set(release.discs.map((d) => d.tracks.length));
  counts.add(release.discs.reduce((n, d) => n + d.tracks.length, 0));
  let noLengths = 0;
  let wrongCount = 0;
  let wrongLengths = 0;
  let closest = null;
  for (const folder of folders) {
    if (folderDiscs(folder, release, options)) continue;
    if (!counts.has(folder.files.length)) wrongCount++;
    else if (folder.files.some((f) => f.lengthMs == null)) noLengths++;
    else {
      wrongLengths++;
      const tracks = release.discs.find((d) => d.tracks.length === folder.files.length)?.tracks ?? release.discs.flatMap((d) => d.tracks);
      const offs = folder.files.map((f, i) => (tracks[i] ? lengthGap(f.lengthMs, tracks[i], options) : Infinity));
      const worst = Math.max(...offs);
      if (!closest || worst < closest.worst) closest = { worst, at: offs.indexOf(worst) + 1, over: offs.filter((o) => o > LENGTH_TOLERANCE_MS).length };
    }
  }
  const near = closest ? ` (closest: ${closest.over} track(s) off, worst ${(closest.worst / 1000).toFixed(1)}s at track ${closest.at})` : "";
  return `${folders.length} folders: ${wrongCount} with another track count, ${noLengths} without lengths, ${wrongLengths} with lengths off by more than 3s${near}`;
}

// -- what to search for ------------------------------------------------------

// The classical picture of a recording, or null when it isn't classical.
export async function classicalInfo(ctx, recordingId, { albumArtistIds = [], releaseGroupId = null } = {}) {
  if (!recordingId) return null;
  const fields = await ctx.resolver.resolve(recordingId, { albumArtistIds, releaseGroupId });
  if (!fields) return null;
  const movement = fields.workId ? await ctx.mb.get("work", fields.workId, "artist-rels+work-rels") : null;
  const work = movement ? await topWork(ctx.mb, movement) : null;
  const people = fields.people;
  const performer = people.soloists[0] || people.conductors[0] || people.ensembles[0] || null;
  return {
    fields,
    composer: people.composers[0] || null,
    performer,
    conductor: people.conductors[0] || null,
    ensemble: people.ensembles[0] || null,
    workTitle: work?.title || fields.work || "",
    movementTitle: fields.work || "",
  };
}

// Search texts, in the order of the v0.2 ladder (slskd-ranking.js).
export function searchQueries(info, { albumTitle = "" } = {}) {
  return searchLadder(info, { albumTitle }).map((step) => step.query);
}

export function performerMatches(folder, info) {
  const wanted = searchWords(surname(info.performer)).toLowerCase().split(/\s+/).filter(Boolean);
  if (!wanted.length) return false;
  const haystack = ` ${searchWords([folder.directory, ...folder.files.map((file) => file.filename)].join(" ")).toLowerCase()} `;
  return wanted.every((word) => haystack.includes(` ${word} `));
}

export async function acquisitionIdentity(ctx, track) {
  const info = await classicalInfo(ctx, track.trackMbid);
  if (!info) return null;
  if (!info.performer) return { blocked: true };
  return { artist: [info.performer.name, info.performer !== info.ensemble && info.ensemble?.name].filter(Boolean).join(" "), aliases: [], requiredTerms: [surname(info.performer)] };
}

// Runs the ladder one step at a time (slskd runs one search at a time) and
// stops once a folder lines up and scores GOOD_SCORE. Aurral gives a search
// call one minute, which also covers the MusicBrainz lookups before and the
// matching after. Folders naming none of the performers are set aside with
// their reason. Returns { folders, rejected, steps }.
async function searchFolders(ctx, slskd, ladder, { info, albumTitle, movements, accept, maxFresh = Infinity }, started) {
  const deadline = Math.min(started + SEARCH_BUDGET_MS, (slskd.deadline ?? Infinity) - (SEARCH_DEADLINE_MS - SEARCH_BUDGET_MS));
  const kept = new Map();
  const rejected = [];
  const steps = [];
  let fresh = 0;
  for (const { step, label, query } of ladder) {
    let found = await cachedSearch(ctx, query);
    const cached = Boolean(found);
    if (!cached && fresh >= maxFresh) {
      steps.push({ step, label, query, skipped: "search limit" });
      continue;
    }
    const listenMs = Math.min(SEARCH_TIMEOUT_MS, deadline - Date.now() - 3000);
    if (!cached && listenMs < 5000) {
      ctx.log(`Out of time before searching for "${query}"`);
      steps.push({ step, label, query, skipped: "out of time" });
      break;
    }
    try {
      if (!cached) {
        fresh++;
        ctx.log(`Searching Soulseek for "${query}" (${label}, ${Math.round(listenMs / 1000)}s)`);
        const responses = await slskd.search(query, { searchTimeoutMs: listenMs, deadline: Math.min(deadline, Date.now() + listenMs + 4000) });
        found = groupFolders(responses);
        // An empty answer is worth asking again: Soulseek sometimes answers
        // nothing to a search it answers a minute later.
        if (found.length) await cacheSearch(ctx, query, found);
      }
    } catch (error) {
      if (!kept.size && step === ladder.at(-1).step) throw error;
      ctx.log(`A Soulseek search failed: ${error.message}`);
      steps.push({ step, label, query, error: error.message });
      continue;
    }
    let qualified = 0;
    for (const folder of found) {
      const key = `${folder.username}\u0000${folder.directory}`;
      if (kept.has(key)) continue;
      const match = scoreFolder(folder, info, { albumTitle, movements });
      if (match.rejected) {
        if (rejected.length < 200) rejected.push({ username: folder.username, directory: folder.directory, reason: match.rejected, step });
        continue;
      }
      qualified++;
      kept.set(key, Object.assign(folder, { match, step }));
    }
    const done = accept([...kept.values()]);
    steps.push({ step, label, query, folders: found.length, qualified, stopped: done, ...(cached && { cached: true }) });
    if (done) break;
  }
  return { folders: [...kept.values()], rejected, steps };
}

// Recent searches by their text, as grouped folders.
const searchCacheDir = (ctx) => path.join(ctx.dataFolder, "slskd-search-cache");
const searchCacheFile = (ctx, query) => path.join(searchCacheDir(ctx), `${createHash("sha1").update(query.toLowerCase()).digest("hex")}.json`);

async function cachedSearch(ctx, query) {
  const entry = await readJson(searchCacheFile(ctx, query), null);
  return entry && Date.now() - entry.at < (ctx.searchCacheMs ?? SEARCH_CACHE_MS) ? entry.folders : null;
}

async function cacheSearch(ctx, query, folders) {
  const dir = searchCacheDir(ctx);
  for (const name of await fs.readdir(dir).catch(() => [])) {
    const stat = await fs.stat(path.join(dir, name)).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > SEARCH_CACHE_MS) await fs.rm(path.join(dir, name), { force: true });
  }
  await writeJson(searchCacheFile(ctx, query), { at: Date.now(), folders }).catch((error) => ctx.log(`Couldn't keep a search: ${error.message}`));
}

// The last searches, newest first, for diagnosing what was found.
const DIAGNOSTICS = "slskd-searches.json";
const KEEP_DIAGNOSTICS = 25;
// Album searches are kept apart from track searches: one album Aurral fills
// track by track would otherwise push every album search out.
export async function recordSearch(ctx, record) {
  const file = path.join(ctx.dataFolder, DIAGNOSTICS);
  const previous = await readJson(file, []);
  const all = [{ at: Date.now(), ...record }, ...(Array.isArray(previous) ? previous : [])];
  const albums = all.filter((r) => r.kind === "album").slice(0, KEEP_DIAGNOSTICS);
  const tracks = all.filter((r) => r.kind !== "album").slice(0, KEEP_DIAGNOSTICS);
  const kept = [...albums, ...tracks].sort((a, b) => b.at - a.at);
  await writeJson(file, kept).catch((error) => ctx.log(`Couldn't save slskd diagnostics: ${error.message}`));
}

// A search that ended before asking Soulseek, and why.
async function recordSkip(ctx, kind, title, reason, extra = {}) {
  ctx.log(`No Soulseek search for "${title}": ${reason}`);
  await recordSearch(ctx, { kind, release: { id: extra.releaseId ?? null, title: title || "" }, ...(extra.track && { track: extra.track }), skipped: reason, steps: [], candidates: [], rejected: [] });
  return [];
}

// Why the classical lookup turned a recording down, in words.
const notClassical = (ctx) => {
  const reason = ctx.resolver?.skipReason;
  if (reason === "unreachable" || reason === "unanswered") return "MusicBrainz didn't answer in time";
  return reason ? `MusicBrainz shows it as ${reason === "no composer" ? "having no composer" : reason}` : "no performer is credited on MusicBrainz";
};

// The edition to match folders against: the one Aurral named, else the
// group's official edition with as many tracks as Aurral asked for.
export async function pickEdition(mb, album) {
  if (album?.releaseMbid) return album.releaseMbid;
  if (!album?.releaseGroupMbid) return null;
  const found = await mb.query("release", { "release-group": album.releaseGroupMbid, inc: "media", limit: "100" });
  const releases = found?.releases || [];
  const count = (r) => (r.media || []).reduce((sum, m) => sum + (m["track-count"] ?? m.tracks?.length ?? 0), 0);
  const wanted = Array.isArray(album.tracks) && album.tracks.length ? album.tracks.length : null;
  const official = releases.filter((r) => r.status === "Official");
  const pool = official.length ? official : releases;
  return (pool.find((r) => wanted && count(r) === wanted) ?? (wanted ? null : pool[0]))?.id ?? null;
}
export const searchDiagnostics = (ctx) => readJson(path.join(ctx.dataFolder, DIAGNOSTICS), []);

const describe = (candidate) => ({
  username: candidate.username,
  directory: candidate.folders?.[0]?.directory ?? candidate.folder?.directory,
  score: candidate.match.score,
  reasons: candidate.match.reasons,
  step: candidate.step,
  ...(candidate.duplicateOf && { duplicateOf: candidate.duplicateOf }),
  ...(isAmbiguous(candidate) && { review: true }),
});

// Candidates for Aurral, best first. An automatic search leaves out
// ambiguous ones (a person's manual search still sees them, marked).
function chooseCandidates(candidates, { manual, upgrade = null }) {
  const ranked = rankCandidates(candidates);
  const offered = manual ? ranked : ranked.filter((candidate) => !isAmbiguous(candidate));
  return { ranked, offered: upgrade ? offered.filter((candidate) => betterThan(candidateTier(candidate), upgrade)) : offered };
}

// Aurral's quality tiers, best last. A search for an upgrade offers only
// what is better than the file Aurral has; when it doesn't know that
// file's quality, only lossless, as anything less may be no better.
const TIERS = ["mp3-128", "mp3-192", "mp3-256", "mp3-320", "flac-standard", "flac-hires"];
const rankOf = (tier) => TIERS.indexOf(String(tier || "").replace(/^m4a-/, "mp3-"));
export function fileTier(file) {
  if (LOSSLESS.has(file.extension)) return (file.bitDepth || 0) > 16 || (file.sampleRate || 0) > 48_000 ? "flac-hires" : "flac-standard";
  const kbps = Number(file.bitRate) || 0;
  const at = [320, 256, 192, 128].find((step) => kbps >= step);
  return at ? `${file.extension}-${at}` : null;
}
// A folder is as good as its worst file.
function candidateTier(candidate) {
  const files = candidate.file ? [candidate.file] : (candidate.files || []).map((m) => m.file);
  return files.map(fileTier).sort((a, b) => rankOf(a) - rankOf(b))[0] ?? null;
}
export function betterThan(tier, upgrade) {
  if (!upgrade) return true;
  const have = rankOf(upgrade.currentTier);
  return have < 0 ? rankOf(tier) >= rankOf("flac-standard") : rankOf(tier) > have;
}

// Who plays, from the release's credit alone, for releases whose tracks link
// no Work or performer: the first credited artist is the composer, and must
// be one (born before 1900, or classical by genre); the others are an
// ensemble and the person leading it, or a soloist. null when that doesn't
// hold, so nothing is searched on a guess.
export async function creditInfo(ctx, release, recordingIds = []) {
  const credit = (release.artistCredit || []).map((c) => c.artist).filter((a) => a?.id);
  if (credit.length < 2) return null;
  const { resolver } = ctx;
  // Only where MusicBrainz links no Work at all: a track linked to a Work
  // without a composer was weighed by the classical check already.
  for (const id of recordingIds) {
    const recording = await resolver.getRecording(id);
    if ((recording?.relations || []).some((r) => r["target-type"] === "work")) return null;
  }
  // The credit's artists carry no sort name: the full records give the
  // surnames searches and folder checks go by.
  const full = async (artist) => ({ ...artist, ...((await resolver.getArtist(artist.id)) || {}) });
  const [first, ...rest] = await Promise.all(credit.map(full));
  if (!((await resolver.isEarlyComposer(first.id)) || (await resolver.isClassicalArtist(first.id)))) return null;
  if (await resolver.isNonClassicalArtist(first)) return null;
  const composer = await resolver.person(first);
  const ensembles = [];
  const people = [];
  for (const artist of rest) {
    const type = await resolver.artistType(artist);
    const person = await resolver.person(artist);
    if (!person) continue;
    (["orchestra", "choir", "group"].includes(type) ? ensembles : people).push(person);
  }
  const conductor = ensembles.length && people.length ? people.at(-1) : null;
  const soloist = people.find((p) => p !== conductor) || null;
  const ensemble = ensembles[0] || null;
  const performer = soloist || conductor || ensemble;
  if (!composer || !performer) return null;
  const workTitle = String(release.title || "").replace(/^[^:]{2,40}:\s*/, "");
  return { fields: null, composer, performer, conductor, ensemble, workTitle, movementTitle: "", fromCredit: true };
}

// -- the download source -----------------------------------------------------

function slskdFor(ctx, deadline = null) {
  const settings = slskdSettings(ctx.settings);
  if (!settings.configured) throw new Error("Set the slskd URL and API key on the plugin's page");
  return new Slskd(settings, ctx.fetch, { deadline });
}

const noEdition = (ctx) => (ctx.mb?.lastResult === "failed" ? "MusicBrainz didn't answer in time" : "MusicBrainz doesn't have that edition");

// The time a search call must end by: MusicBrainz lookups keep to it too.
function searchDeadline(ctx, started) {
  const deadline = started + (ctx.searchDeadlineMs ?? SEARCH_DEADLINE_MS);
  if (ctx.mb) ctx.mb.deadline = deadline;
  return deadline;
}

// The requested track on the release: by recording, else by disc and number.
export function locateTrack(release, track) {
  for (const disc of release.discs) {
    const index = disc.tracks.findIndex((t) => t.recordingId === track.trackMbid);
    if (index >= 0) return { discPosition: disc.position, index };
  }
  const disc = release.discs.find((d) => d.position === (track.discNumber || 1));
  const index = disc ? disc.tracks.findIndex((t) => t.position === track.trackNumber) : -1;
  return { discPosition: disc?.position ?? null, index };
}

export async function searchTrack(ctx, track, { manual = false, typed = null, upgrade = null } = {}) {
  const started = Date.now();
  const deadline = searchDeadline(ctx, started);
  // The release pins what a folder must look like. Aurral may clear a
  // recording ID it couldn't verify; the release's track at the requested
  // disc and position stands in for it.
  const title = track?.title || "";
  if (!track?.releaseMbid) return recordSkip(ctx, "track", track?.album || "", "Aurral named no edition for the track", { track: title });
  let release, info, discPosition, index;
  try {
    release = await loadRelease(ctx.mb, track.releaseMbid);
    if (!release) return recordSkip(ctx, "track", track.album || "", noEdition(ctx), { track: title });
    ({ discPosition, index } = locateTrack(release, track));
    if (index < 0) return recordSkip(ctx, "track", release.title, "the track isn't on that edition", { releaseId: release.id, track: title });
    const recordingId = track.trackMbid || release.discs.find((d) => d.position === discPosition).tracks[index].recordingId;
    info = await classicalInfo(ctx, recordingId, { releaseGroupId: release.releaseGroupId });
  } catch (error) {
    return recordSkip(ctx, "track", release?.title || track.album || "", `MusicBrainz didn't answer: ${error.message}`, { track: title });
  }
  if (!info) return recordSkip(ctx, "track", release.title, `not searched as classical: ${notClassical(ctx)}`, { releaseId: release.id, track: title });
  const slskd = slskdFor(ctx, deadline);
  const target = release.discs.find((d) => d.position === discPosition).tracks[index];
  // Without a performer no folder can qualify, so typed words aren't searched either.
  const ladder = (info.performer && typed && typedSearch(typed)) || searchLadder(info, { albumTitle: release.title });
  const withScore = (found) =>
    trackCandidates(found, release, discPosition, index).map((c) => ({ ...c, username: c.folder.username, folders: [c.folder], match: withLineUp(c.folder.match, { whole: false }), step: c.folder.step, availability: c.score }));
  const { folders, rejected, steps } = await searchFolders(
    ctx,
    slskd,
    ladder,
    { info, albumTitle: release.title, movements: [target.title], accept: (found) => withScore(found).some((c) => c.match.score >= GOOD_SCORE), maxFresh: TRACK_FRESH_SEARCHES },
    started,
  );
  ctx.log(`Release ${release.id}: ${describeMisses(folders, release, { anyEdition: true })}`);
  const seen = new Set();
  const unique = withScore(folders).filter((c) => !seen.has(`${c.folder.username}\u0000${c.file.filename}`) && seen.add(`${c.folder.username}\u0000${c.file.filename}`));
  const { ranked, offered } = chooseCandidates(unique, { manual, upgrade });
  await recordSearch(ctx, { kind: "track", manual, ...(upgrade && { upgradeFrom: upgrade.currentTier ?? "unknown" }), release: { id: release.id, title: release.title }, track: target.title, performer: info.performer?.name || null, steps, candidates: ranked.slice(0, 30).map(describe), rejected: rejected.slice(0, 30), offered: offered.length });
  const trackData = (c) => ({
    username: c.folder.username,
    files: [{ filename: c.file.filename, size: c.file.size, title: target.title, artist: target.artist, recordingId: target.recordingId, lengthMs: target.lengthMs, lengthsMs: target.anyLengthsMs }],
  });
  return withAlternates(offered, trackData)
    .slice(0, MAX_RESULTS)
    .map(({ candidate: c, data }) => ({
      id: `${c.folder.username}:${c.file.filename}`.slice(0, 500),
      title: track.title || target.title,
      artist: track.artist || release.artist,
      album: track.album || release.title,
      durationMs: c.file.lengthMs,
      format: c.file.extension,
      bitrate: c.file.bitRate,
      data,
    }));
}

// Each candidate with its download data and the next few candidates' as
// alternates, other users' first (a different user is the likelier cure
// for a transfer that failed).
function withAlternates(offered, dataOf) {
  const all = offered.map((candidate) => ({ candidate, data: dataOf(candidate) }));
  return all.map((entry, i) => {
    if (i >= 10) return entry;
    const rest = all.slice(i + 1).map((other) => other.data);
    const alternates = [...rest.filter((d) => d.username !== entry.data.username), ...rest.filter((d) => d.username === entry.data.username)].slice(0, ALTERNATES);
    return { ...entry, data: { ...entry.data, alternates } };
  });
}

export async function searchAlbum(ctx, album, { manual = false, typed = null, upgrade = null } = {}) {
  const started = Date.now();
  const deadline = searchDeadline(ctx, started);
  const title = album?.title || "";
  let release;
  try {
    const editionId = await pickEdition(ctx.mb, album);
    if (!editionId) return recordSkip(ctx, "album", title, album?.releaseGroupMbid ? "no edition of the album has the tracks Aurral asked for" : "Aurral named no edition of the album");
    release = await loadRelease(ctx.mb, editionId);
  } catch (error) {
    return recordSkip(ctx, "album", title, `MusicBrainz didn't answer: ${error.message}`);
  }
  if (!release) return recordSkip(ctx, "album", title, noEdition(ctx));
  // The first tracks with a Work and a performer on MusicBrainz speak for the
  // album; some releases leave the first few unlinked. At most 8 are looked
  // up, and for at most 20 seconds, to leave Aurral's minute for searching.
  const firstTracks = release.discs.flatMap((d) => d.tracks).slice(0, 8);
  const lookupUntil = started + 20_000;
  let info = null;
  const albumArtistIds = release.artistCredit.map((c) => c.artist?.id).filter(Boolean);
  try {
    for (const t of firstTracks) {
      const found = await classicalInfo(ctx, t.recordingId, { albumArtistIds, releaseGroupId: release.releaseGroupId });
      if (found) info = found;
      if (info?.performer || Date.now() > lookupUntil) break;
    }
  } catch (error) {
    return recordSkip(ctx, "album", release.title, `MusicBrainz didn't answer: ${error.message}`, { releaseId: release.id });
  }
  // MusicBrainz sometimes links no track to a Work or a performer, and has
  // the people only in the release's credit: "Composer; Orchestra, Conductor".
  if (!info?.performer) {
    const reason = notClassical(ctx);
    const credited = await creditInfo(ctx, release, firstTracks.map((t) => t.recordingId).filter(Boolean)).catch(() => null);
    if (credited) info = credited;
    else if (!info) return recordSkip(ctx, "album", release.title, `not searched as classical: ${reason}`, { releaseId: release.id });
  }
  if (!info.performer) return recordSkip(ctx, "album", release.title, "no performer is credited on MusicBrainz, and the plugin never searches by composer alone", { releaseId: release.id });
  const slskd = slskdFor(ctx, deadline);
  const ladder = (typed && typedSearch(typed)) || searchLadder(info, { albumTitle: release.title });
  const movements = release.discs.flatMap((d) => d.tracks.map((t) => t.title)).slice(0, 60);
  const withScore = (found) =>
    albumCandidatesAnyEdition(found, release).map((c) => {
      // The weakest of its folders speaks for a candidate spread over several.
      const lead = [...c.folders].sort((a, b) => a.match.score - b.match.score)[0];
      const match = c.edition
        ? { ...lead.match, score: Math.min(100, lead.match.score + 22), reasons: [...lead.match.reasons, `every track lines up with another edition of the album (${c.edition})`] }
        : withLineUp(lead.match, { whole: true });
      return { ...c, match, step: lead.step, availability: c.score };
    });
  const { folders, rejected, steps } = await searchFolders(
    ctx,
    slskd,
    ladder,
    { info, albumTitle: release.title, movements, accept: (found) => withScore(found).some((c) => c.match.score >= GOOD_SCORE) },
    started,
  );
  const misses = describeMisses(folders, release);
  ctx.log(`Release ${release.id}: ${misses}`);
  const { ranked, offered } = chooseCandidates(withScore(folders), { manual, upgrade });
  await recordSearch(ctx, { kind: "album", manual, ...(upgrade && { upgradeFrom: upgrade.currentTier ?? "unknown" }), release: { id: release.id, title: release.title }, performer: info.performer?.name || null, ...(info.fromCredit && { basis: "the release's credit (no track links a Work on MusicBrainz)" }), steps, misses, candidates: ranked.slice(0, 30).map(describe), rejected: rejected.slice(0, 30), offered: offered.length });
  const albumData = (c) => ({
    username: c.username,
    files: c.files.map((m) => ({
      filename: m.file.filename,
      size: m.file.size,
      disc: m.disc,
      title: m.track.title,
      artist: m.track.artist,
      recordingId: m.track.recordingId,
      lengthMs: m.track.lengthMs,
      lengthsMs: m.track.lengthsMs,
    })),
  });
  return withAlternates(offered, albumData)
    .slice(0, MAX_RESULTS)
    .map(({ candidate: c, data }) => ({
      id: `${c.username}:${c.folders.map((f) => f.directory).join("|")}`.slice(0, 500),
      title: album.title || release.title,
      artist: album.artist || release.artist,
      year: release.year,
      trackCount: c.files.length,
      format: c.format,
      bitrate: c.bitRate,
      data,
    }));
}

const downloadsDir = (ctx) => path.join(ctx.dataFolder, "downloads");

const recordFile = (ctx, id) => path.join(downloadsDir(ctx), `${id}.json`);
// Aurral cancelled it: kept until slskd confirms its transfers stopped.
// (`discarded`: what 2.0 development builds wrote.)
const cancelling = (record) => Boolean(record?.cancelling || record?.discarded);

// One download's record changes under its own lock, across Aurral's
// processes: starting it, moving to the next folder, and discarding it.
// Held while slskd is asked for a folder, so it outlasts a few requests.
const RECORD_LOCK_STALE_MS = 3 * 60_000;
const RECORD_LOCK_WAIT_MS = 45_000;
// `busy`: what a call that can try again later (a status call) returns when
// the lock isn't free within `waitMs`, instead of failing.
async function withRecordLock(ctx, key, run, { waitMs = RECORD_LOCK_WAIT_MS, busy } = {}) {
  const hash = createHash("sha1").update(key).digest("hex");
  const dir = path.join(downloadsDir(ctx), `${hash}.lock`);
  await fs.mkdir(downloadsDir(ctx), { recursive: true });
  if (busy === undefined) return withLock(dir, RECORD_LOCK_STALE_MS, run, { waitMs });
  let ran = false;
  try {
    return await withLock(dir, RECORD_LOCK_STALE_MS, () => ((ran = true), run()), { waitMs });
  } catch (error) {
    if (ran || !/^Timed out waiting/.test(error.message)) throw error;
    return busy;
  }
}
// What a status call may wait for the lock.
const STATUS_LOCK_WAIT_MS = 15_000;

// A record whose enqueue never finished (its process stopped) is given up.
export const STARTING_STALE_MS = 5 * 60_000;

export async function startDownload(ctx, result, kind) {
  const data = result?.data;
  if (!data?.username || !Array.isArray(data.files) || !data.files.length) throw new Error("The result has no files to download");
  const { downloadFolder } = slskdSettings(ctx.settings);
  if (!downloadFolder) throw new Error("Set slskd's download folder on the plugin's page");
  // Aurral can start two downloads of one album at once (two of its tracks
  // each leading an album download). The second joins the first instead of
  // asking slskd for the same files again: the first reserves the download,
  // under the lock, before it asks slskd.
  const key = downloadKey(data.username, data.files);
  const alternates = (Array.isArray(data.alternates) ? data.alternates : []).filter((a) => a?.username && Array.isArray(a.files) && a.files.length === data.files.length);
  await fs.mkdir(downloadsDir(ctx), { recursive: true });
  // An earlier cancel of these files is settled first; folders whose cancel
  // slskd can't confirm yet aren't asked for again.
  if (!(await clearToStart(ctx, data)))
    throw new Error("slskd hasn't confirmed an earlier cancel of these files yet; try again in a few minutes");
  const clear = [];
  for (const alternate of alternates) if (await clearToStart(ctx, alternate)) clear.push(alternate);
  alternates.splice(0, alternates.length, ...clear);
  const before = await snapshotFor(ctx, [{ files: data.files }, ...alternates]);
  const reserved = await withRecordLock(ctx, key, async () => {
    const existing = await findDownload(ctx, key);
    if (existing) return { existing };
    const id = randomUUID();
    const now = Date.now();
    await writeJson(recordFile(ctx, id), { kind, key, starting: true, username: data.username, files: data.files, alternates, tried: 0, before, startedAt: now, progressAt: now, progressBytes: 0 });
    return { id };
  });
  if (reserved.existing) {
    ctx.log(`Joining the download already running for ${remoteBase(remoteDir(data.files[0].filename))}`);
    return { pending: reserved.existing };
  }
  const { id } = reserved;
  const slskd = slskdFor(ctx);
  let started;
  try {
    // A user who went offline since the search: slskd refuses at once, and
    // the next folder is asked for instead.
    started = await enqueueFirst(ctx, slskd, [{ username: data.username, files: data.files }, ...alternates]);
  } catch (error) {
    await withRecordLock(ctx, key, async () => {
      const record = await readJson(recordFile(ctx, id), null);
      // Nothing was queued, so a cancellation has nothing left to stop.
      if (cancelling(record)) await fs.rm(recordFile(ctx, id), { force: true });
      else if (record) await writeJson(recordFile(ctx, id), { ...record, starting: false, failed: true });
    });
    throw error;
  }
  const cancelled = await withRecordLock(ctx, key, async () => {
    const record = await readJson(recordFile(ctx, id), null);
    const now = Date.now();
    // Cancelled while slskd was being asked: the record names what was just
    // queued, so the cancellation stops it, now or on a later try.
    await writeJson(recordFile(ctx, id), { ...(record ?? { kind, key }), starting: false, username: started.username, files: started.files, alternates: started.rest, tried: started.tried, owned: started.owned, old: started.old, transferIds: [], startedAt: now, progressAt: now, progressBytes: 0, ...(cancelling(record) && { cancelling: true }) });
    return cancelling(record);
  });
  if (cancelled) await settleCancellation(ctx, id);
  return { pending: id };
}

// Asks slskd for each folder in turn until one is accepted. Returns it, the
// folders after it, how many were tried, and its transfers (`owned`, `old`,
// from enqueueOwned); throws the last refusal.
async function enqueueFirst(ctx, slskd, folders, tried = 0) {
  let lastError;
  for (const [i, folder] of folders.entries()) {
    try {
      const { owned, old } = await enqueueOwned(ctx, slskd, folder);
      return { username: folder.username, files: folder.files, rest: folders.slice(i + 1), tried: tried + i + 1, owned, old };
    } catch (error) {
      // Out of time, or slskd down: slskd refused nothing, and the next
      // call carries on with the same folder.
      if (error instanceof OutOfTime || error instanceof Unreachable) throw error;
      lastError = error;
      ctx.log(`slskd refused ${folder.username}'s ${remoteBase(remoteDir(folder.files[0].filename))}: ${error.message}`);
    }
  }
  const count = tried + folders.length;
  throw new Error(`${lastError?.message || "slskd refused the download"}${count > 1 ? ` (tried ${count} folders)` : ""}`);
}

// Enqueues one folder. Returns the transfers that are this request's, by
// remote filename (`owned`): those slskd answers with, and those its list
// gains for these files across the enqueue. Enqueues from one user wait for
// each other, so another download's request is never taken for this one's.
// Also returns the finished transfers slskd already listed for these files
// (`old`): they ended before this request, so they are never its own.
const USER_LOCK_STALE_MS = 2 * 60_000;
// slskd can list some of a request's transfers a moment after the others.
const LIST_SETTLE_TRIES = 3;
const LIST_SETTLE_MS = 300;
async function enqueueOwned(ctx, slskd, folder) {
  const hash = createHash("sha1").update(`user\u0000${folder.username}`).digest("hex");
  const names = new Set(folder.files.map((f) => f.filename));
  const mine = (list) => (list ?? []).filter((t) => t?.id && names.has(t.filename));
  return withLock(path.join(downloadsDir(ctx), `${hash}.lock`), USER_LOCK_STALE_MS, async () => {
    const before = await slskd.downloads(folder.username).catch((error) => {
      if (error instanceof OutOfTime) throw error;
      return null;
    });
    const answer = await slskd.enqueue(folder.username, folder.files.map((f) => ({ filename: f.filename, size: f.size })));
    // Once queued, nothing may throw: the caller must record the request.
    const others = await claimedElsewhere(ctx, null, folder.username).catch(() => new Set());
    const known = new Set(mine(before).map((t) => String(t.id)));
    const owned = {};
    const take = (t) => {
      const tid = String(t.id);
      if (others.has(tid) || (before && known.has(tid))) return;
      owned[t.filename] = [...new Set([...(owned[t.filename] || []), tid])];
    };
    for (const t of mine(answer?.enqueued)) take(t);
    // Listed for some files but not yet others: looked at again briefly.
    // (A cancel waits for every file's own transfer either way.)
    for (let attempt = 0; before && attempt < LIST_SETTLE_TRIES; attempt++) {
      const listed = folder.files.filter((f) => owned[f.filename]?.length).length;
      if (listed === folder.files.length || (attempt && !listed)) break;
      if (attempt) await sleep(LIST_SETTLE_MS);
      const after = await slskd.downloads(folder.username).catch(() => null);
      for (const t of mine(after)) take(t);
    }
    const old = mine(before).filter((t) => /^Completed/i.test(t.state || "")).map((t) => String(t.id));
    return { owned, old };
  }, { waitMs: RECORD_LOCK_WAIT_MS });
}

// A record's own transfer IDs by remote filename. Records from before these
// were kept by file had a flat list: its IDs slskd lists now are placed by
// the filename slskd gives them.
function ownedByFile(record, transfers = []) {
  const owned = {};
  for (const [name, ids] of Object.entries(record.owned || {})) owned[name] = ids.map(String);
  const flat = new Set([...(record.transferIds || []), ...(record.cancelIds || [])].map(String));
  const names = new Set(record.files.map((f) => f.filename));
  for (const t of transfers) {
    if (!t?.id || !flat.has(String(t.id)) || !names.has(t.filename)) continue;
    owned[t.filename] = [...new Set([...(owned[t.filename] || []), String(t.id)])];
  }
  return owned;
}
const allOwned = (record) => new Set([...Object.values(record.owned || {}).flat(), ...(record.transferIds || []), ...(record.cancelIds || [])].map(String));
const sameOwned = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

const downloadKey = (username, files) => `${username}\u0000${files.map((f) => f.filename).sort().join("\u0000")}`;
const KEEP_DOWNLOADS_MS = 2 * 24 * 60 * 60_000;
// How long a just-queued file may be missing from slskd's transfers.
export const MISSING_GRACE_MS = 2 * 60_000;

// When a download was last known to be going: one waiting its turn in slskd's
// queue can take days.
const lastSeen = (record) => Math.max(record.startedAt || 0, record.progressAt || 0);

// An unfinished download of exactly these files, if there is one. Records of
// nothing going for two days are cleared out on the way.
async function findDownload(ctx, key) {
  const dir = downloadsDir(ctx);
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const record = await readJson(path.join(dir, name), null);
    if (!record || Date.now() - lastSeen(record) > KEEP_DOWNLOADS_MS) {
      await fs.rm(path.join(dir, name), { force: true });
      continue;
    }
    if (record.key === key && !record.failed && !cancelling(record) && !(record.starting && Date.now() - (record.startedAt || 0) > STARTING_STALE_MS)) return name.replace(/\.json$/, "");
  }
  return null;
}

// slskd saves a download as <folder>/<remote folder>/<file>, adding a
// "_<ticks>" suffix when that name is taken. Only that folder is looked in:
// a file of the same name and size anywhere else may be anything, so it
// never counts, and a setup that saves elsewhere fails closed.
const sameName = (name, base) => name === base || name.replace(/_\d{15,}(?=\.[^.]+$)/, "") === base;
const identity = ({ full, stat }) => `${full}\u0000${stat.ino}\u0000${stat.size}\u0000${Math.round(stat.mtimeMs)}`;
const expectedDir = (downloadFolder, file) => path.join(downloadFolder, remoteBase(remoteDir(file.filename)));
const MAX_SNAPSHOT = 5000;

// The files in the folders slskd saves `files` in that are named like one
// of them, with their stats.
async function filesFor(downloadFolder, files) {
  if (!downloadFolder) return [];
  const byDir = new Map();
  for (const file of files) {
    const dir = expectedDir(downloadFolder, file);
    if (!byDir.has(dir)) byDir.set(dir, new Set());
    byDir.get(dir).add(remoteBase(file.filename));
  }
  const found = [];
  for (const [dir, bases] of byDir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || ![...bases].some((base) => sameName(entry.name, base))) continue;
      const full = path.join(dir, entry.name);
      const stat = await fs.stat(full).catch(() => null);
      if (stat) found.push({ full, stat, name: entry.name, dir });
    }
  }
  return found;
}

// What those folders already hold under the names about to be asked for,
// taken before slskd is asked: none of it is this download.
async function snapshotFor(ctx, folders) {
  const { downloadFolder } = slskdSettings(ctx.settings);
  return (await filesFor(downloadFolder, folders.flatMap((folder) => folder.files))).slice(0, MAX_SNAPSHOT).map(identity);
}

const presentFor = filesFor;

// Finds this download's file: in the folder slskd saves it in, with the
// size slskd reported (from the search, and from the transfer while slskd
// lists it), and new or changed since the download started (a file that was
// already there, in `before`, is another download's however well it fits).
// One candidate only; several are ambiguous and none is taken. Records from
// before the snapshot was kept take only a file written since they started.
// `present`: filesFor this download's files, read once per call.
// { path } or { path: null, ambiguous }.
async function locate(downloadFolder, file, { transfer = null, since = 0, before = null, present = null } = {}) {
  const base = remoteBase(file.filename);
  const sizes = [file.size, transfer?.size].map(Number).filter((n) => n > 0);
  const fits = (stat) => Boolean(stat?.isFile()) && sizes.every((n) => stat.size === n);
  const dir = expectedDir(downloadFolder, file);
  const all = (present ?? (await filesFor(downloadFolder, [file]))).filter((c) => c.dir === dir && sameName(c.name, base) && fits(c.stat));
  if (before) {
    const old = new Set(before);
    const fresh = all.filter((c) => !old.has(identity(c)));
    if (fresh.length === 1) return { path: fresh[0].full };
    return { path: null, ambiguous: fresh.length > 1 };
  }
  // No snapshot: only a file written since the download started may be it.
  const recent = all.filter((c) => c.stat.mtimeMs >= since);
  if (recent.length === 1) return { path: recent[0].full };
  return { path: null, ambiguous: recent.length > 1 };
}

export async function downloadStatus(ctx, id, directory) {
  const deadline = Date.now() + (ctx.callDeadlineMs ?? CALL_DEADLINE_MS);
  try {
    return await checkDownload(ctx, id, directory, deadline);
  } catch (error) {
    // The next status call carries on where this one ran out of time.
    if (error instanceof OutOfTime) return { done: false };
    if (error instanceof Unreachable) return slskdDown(ctx, id, error);
    throw error;
  }
}

// slskd can be down for a restart or an update. A download carries on
// through that for SLSKD_DOWN_GRACE_MS from the first status call that
// couldn't reach it; only then does it fail.
export const SLSKD_DOWN_GRACE_MS = 10 * 60_000;
async function slskdDown(ctx, id, error) {
  const record = await readJson(recordFile(ctx, id), null);
  if (!record || cancelling(record)) throw error;
  const now = Date.now();
  const since = record.unreachableSince ?? now;
  if (now - since >= (ctx.slskdDownGraceMs ?? SLSKD_DOWN_GRACE_MS))
    throw new Error(`slskd has been unreachable for ${Math.max(1, Math.round((now - since) / 60_000))} minutes: ${error.message}`);
  if (!record.unreachableSince) {
    ctx.log(`slskd can't be reached; waiting for it: ${error.message}`);
    await withRecordLock(
      ctx,
      record.key,
      async () => {
        const current = await readJson(recordFile(ctx, id), null);
        if (current && !cancelling(current) && !current.unreachableSince) await writeJson(recordFile(ctx, id), { ...current, unreachableSince: since });
      },
      { waitMs: STATUS_LOCK_WAIT_MS, busy: null },
    );
  }
  return { done: false };
}

async function checkDownload(ctx, id, directory, deadline) {
  const record = await readJson(recordFile(ctx, id), null);
  if (!record) throw new Error("This download is unknown to the plugin");
  if (cancelling(record)) throw new Error("This download was cancelled");
  if (record.failed) throw new Error("slskd: this download failed");
  if (record.starting) {
    // Another call is still asking slskd for it.
    if (Date.now() - (record.startedAt || 0) < STARTING_STALE_MS) return { done: false };
    throw new Error("slskd: the download never started");
  }
  const slskd = slskdFor(ctx, deadline);
  const transfers = await slskd.downloads(record.username);
  // slskd answers again: the outage is over, and its time doesn't count as
  // a stall.
  if (record.unreachableSince) {
    const now = Date.now();
    await withRecordLock(
      ctx,
      record.key,
      async () => {
        const current = await readJson(recordFile(ctx, id), null);
        if (current?.unreachableSince) await writeJson(recordFile(ctx, id), { ...current, unreachableSince: null, progressAt: now });
      },
      { waitMs: STATUS_LOCK_WAIT_MS, busy: null },
    );
    Object.assign(record, { unreachableSince: null, progressAt: now });
  }
  // slskd can hold several requests for one file, as when Aurral asks again
  // after the plugin was turned off mid-download, or another job asked for
  // it too. Once this download owns a transfer for a file, only its own
  // count: another request's finishing says nothing about this one. A file
  // with none owned yet takes the best of those not known to predate it
  // (done, else still going; it fails only when every request did), and
  // owns that one from then on.
  const rank = (state) => (isSucceeded(state) ? 0 : FAILED_STATES.test(state) ? 2 : 1);
  const owned = ownedByFile(record, transfers);
  const old = new Set((record.old || []).map(String));
  const best = record.files.map((file) => {
    const mine = owned[file.filename] || [];
    const listed = transfers.filter((t) => t.filename === file.filename && !(t.id && old.has(String(t.id))));
    const pool = mine.length ? listed.filter((t) => t.id && mine.includes(String(t.id))) : listed;
    return pool.sort((a, b) => rank(a.state || "") - rank(b.state || ""))[0] ?? null;
  });
  for (const [i, t] of best.entries()) if (t?.id && !owned[record.files[i].filename]?.length) owned[record.files[i].filename] = [String(t.id)];
  const states = best.map((t) => (t ? t.state || "" : null));
  // The ones seen finished are the evidence a file in slskd's folder is this
  // download's once slskd stops listing its transfer.
  const finished = {};
  for (const [i, t] of best.entries()) if (t && isSucceeded(t.state || "")) finished[record.files[i].filename] = { id: t.id ? String(t.id) : null, size: Number(t.size) || null };
  const newFinished = Object.keys(finished).some((name) => !record.completed?.[name]);
  if (newFinished || !sameOwned(owned, record.owned || {})) {
    await withRecordLock(
      ctx,
      record.key,
      async () => {
        const current = await readJson(recordFile(ctx, id), null);
        if (current && !cancelling(current) && current.username === record.username && (current.tried || 0) === (record.tried || 0))
          await writeJson(recordFile(ctx, id), { ...current, owned: { ...owned, ...current.owned }, completed: { ...current.completed, ...finished } });
      },
      { waitMs: STATUS_LOCK_WAIT_MS, busy: null },
    );
    record.owned = { ...owned, ...record.owned };
  }
  record.completed = { ...record.completed, ...finished };
  // A file slskd no longer lists was cleared from its transfers, or never
  // queued. slskd can clear completed transfers on its own, so one this
  // download saw finish counts as done, its file still to be found; any
  // other is not: a file of that name may be another user's same-named
  // download (two remote folders can land in one local one). Nothing is
  // downloading it, and waiting would last until Aurral gives up a day later.
  for (const [i, file] of record.files.entries()) {
    if (isSucceeded(states[i] || "")) continue;
    if (record.completed[file.filename]) {
      // Seen finished before: a later request for the file failing or still
      // going (another job's) doesn't undo that.
      [states[i], best[i]] = ["Completed, Succeeded", null];
      continue;
    }
    if (states[i] !== null) continue;
    if (Date.now() - (record.startedAt || 0) < (ctx.missingGraceMs ?? MISSING_GRACE_MS)) states[i] = "";
    else states[i] = "Completed, Failed (slskd no longer has this transfer)";
  }
  const failed = states.find((state) => FAILED_STATES.test(state));
  if (failed) return nextFolder(ctx, slskd, id, record, transfers, `${remoteBase(record.files[states.indexOf(failed)].filename)} ${failed.replace(/^Completed,\s*/, "").toLowerCase()}`);
  if (!states.every(isSucceeded)) {
    // Progress is the bytes slskd has received; none for STALL_MS fails the folder.
    const bytes = best.reduce((sum, t) => sum + (Number(t?.bytesTransferred) || 0), 0);
    const now = Date.now();
    // Waiting in this slskd's own queue (other downloads ahead) isn't the
    // remote user's fault: the clock starts once slskd asks for the files.
    if (bytes > (record.progressBytes || 0) || states.some((state) => /Queued,\s*Locally/i.test(state || ""))) {
      // Only onto the folder this call looked at: another call may have
      // moved the download on, or Aurral discarded it, meanwhile.
      await withRecordLock(
        ctx,
        record.key,
        async () => {
          const current = await readJson(recordFile(ctx, id), null);
          if (current && !cancelling(current) && current.username === record.username && (current.tried || 0) === (record.tried || 0))
            await writeJson(recordFile(ctx, id), { ...current, progressBytes: bytes, progressAt: now });
        },
        { waitMs: STATUS_LOCK_WAIT_MS, busy: null },
      );
      return { done: false };
    }
    const quietFor = now - (record.progressAt || record.startedAt || now);
    if (quietFor > (ctx.stallMs ?? STALL_MS)) return nextFolder(ctx, slskd, id, record, transfers, `stalled: no progress from ${record.username} in ${Math.round(quietFor / 60_000)} minutes`);
    return { done: false };
  }

  // Every file must be found, and be this download's, before anything is
  // staged: slskd may report success before its file is in place. Polling
  // goes on for the grace period, then the next folder is tried.
  if (!finishing.has(`${id}\u0000${directory}`)) {
    const { downloadFolder } = slskdSettings(ctx.settings);
    const present = await presentFor(downloadFolder, record.files);
    for (const [i, file] of record.files.entries()) {
      const found = await locate(downloadFolder, file, { transfer: best[i] ?? record.completed[file.filename], since: record.startedAt, before: record.before, present });
      if (found.path) continue;
      const now = Date.now();
      const since = record.unverifiedSince ?? now;
      if (now - since < (ctx.missingGraceMs ?? MISSING_GRACE_MS)) {
        if (!record.unverifiedSince)
          await withRecordLock(
            ctx,
            record.key,
            async () => {
              const current = await readJson(recordFile(ctx, id), null);
              if (current && !cancelling(current) && current.username === record.username && (current.tried || 0) === (record.tried || 0))
                await writeJson(recordFile(ctx, id), { ...current, unverifiedSince: since });
            },
            { waitMs: STATUS_LOCK_WAIT_MS, busy: null },
          );
        return { done: false };
      }
      const why = found.ambiguous ? "several new files of that name and size are in slskd's folder" : "no new file of that name and size is in slskd's folder";
      return nextFolder(ctx, slskd, id, record, transfers, `${remoteBase(file.filename)} finished, but ${why}`);
    }
  }
  return finishDownload(ctx, id, record, directory, best.map((t, i) => t ?? record.completed[record.files[i].filename]), deadline);
}

// The transfer IDs other downloads from `username` still count on: those of
// every record but `id` that isn't cancelled or given up. A transfer two
// jobs share keeps running while either needs it.
async function claimedElsewhere(ctx, id, username) {
  const ids = new Set();
  for (const name of await fs.readdir(downloadsDir(ctx)).catch(() => [])) {
    if (!name.endsWith(".json") || name === `${id}.json`) continue;
    const other = await readJson(path.join(downloadsDir(ctx), name), null);
    if (!other || cancelling(other) || other.failed || other.username !== username) continue;
    for (const tid of allOwned(other)) ids.add(tid);
  }
  return ids;
}

// A record's own transfers by file, for stopping them. A file with none
// known yet (slskd hadn't listed it when the download started, and no status
// call has seen it) takes those slskd lists for it now that no other
// download claims and that didn't end before it started. `covered`: every
// file has at least one.
async function coverage(ctx, id, record, transfers) {
  const owned = ownedByFile(record, transfers);
  const old = new Set((record.old || []).map(String));
  const shared = await claimedElsewhere(ctx, id, record.username);
  for (const file of record.files) {
    if (owned[file.filename]?.length) continue;
    const found = transfers.filter((t) => t.filename === file.filename && t.id && !old.has(String(t.id)) && !shared.has(String(t.id))).map((t) => String(t.id));
    if (found.length) owned[file.filename] = found;
  }
  return { owned, covered: record.files.every((f) => owned[f.filename]?.length) };
}

// Cancels what slskd still has of a record's files, unless done or another
// download still counts on it. Returns false when slskd refused or couldn't
// be reached for one of them.
// `ids`: only these transfers (the download's own), when known.
async function cancelTransfers(ctx, slskd, id, record, transfers, ids = null) {
  const names = new Set(record.files.map((f) => f.filename));
  const shared = await claimedElsewhere(ctx, id, record.username);
  let ok = true;
  const running = new Map();
  for (const t of transfers) {
    if (!names.has(t.filename) || !t.id || isSucceeded(t.state || "")) continue;
    if (ids && !ids.has(String(t.id))) continue;
    if (shared.has(String(t.id))) {
      ctx.log(`Leaving ${remoteBase(t.filename)} running in slskd: another download still needs it`);
      continue;
    }
    const stopped = await slskd.cancel(record.username, t.id).then(
      () => true,
      (error) => {
        ok = false;
        ctx.log(`Couldn't cancel ${remoteBase(t.filename)} in slskd: ${error.message}`);
        return false;
      },
    );
    if (stopped && !isFinished(t.state)) running.set(String(t.id), t.filename);
  }
  return (await confirmStopped(ctx, slskd, record.username, running)) && ok;
}

// slskd answers a cancel at once and stops the transfer afterwards, and it
// removes only a finished transfer from its list: a running one it was asked
// to remove stays listed, as cancelled, once it stops. So a cancel counts
// only once slskd lists the transfer finished (then removed with a second
// request) or no longer lists it. One still running is left for the next
// try, as is one slskd couldn't be asked about.
const isFinished = (state) => /^Completed/i.test(state || "");
export const CANCEL_WAIT_MS = 5000;
const CANCEL_POLL_MS = 500;
async function confirmStopped(ctx, slskd, username, running) {
  const until = Date.now() + (ctx.cancelWaitMs ?? CANCEL_WAIT_MS);
  while (running.size > 0) {
    let listed;
    try {
      listed = new Map((await slskd.downloads(username)).filter((t) => t.id).map((t) => [String(t.id), t]));
    } catch (error) {
      ctx.log(`Couldn't ask slskd whether its cancelled transfers stopped; trying again later: ${error.message}`);
      return false;
    }
    for (const [tid, filename] of running) {
      const t = listed.get(tid);
      if (t && !isFinished(t.state)) continue;
      running.delete(tid);
      if (t) await slskd.cancel(username, tid).catch((error) => ctx.log(`Couldn't remove ${remoteBase(filename)} from slskd's list: ${error.message}`));
    }
    if (!running.size) return true;
    if (Date.now() + CANCEL_POLL_MS > until) break;
    await sleep(ctx.cancelPollMs ?? CANCEL_POLL_MS);
  }
  if (!running.size) return true;
  for (const filename of running.values()) ctx.log(`slskd hasn't stopped ${remoteBase(filename)} yet; trying again later`);
  return false;
}

// A folder failed or stalled: cancel it and start the next alternate, or
// give the download up when none is left. Two status calls for one download
// (two jobs joined it) move on once: the second finds the record moved on.
async function nextFolder(ctx, slskd, id, seen, transfers, reason) {
  const file = recordFile(ctx, id);
  return withRecordLock(ctx, seen.key, async () => {
    const record = await readJson(file, null);
    if (!record) throw new Error("This download is unknown to the plugin");
    if (cancelling(record)) throw new Error("This download was cancelled");
    if (record.failed) throw new Error(`slskd: ${reason}`);
    if (record.username !== seen.username || (record.tried || 0) !== (seen.tried || 0)) return { done: false };
    const { owned, covered } = await coverage(ctx, id, record, transfers);
    const stopped = await cancelTransfers(ctx, slskd, id, record, transfers, new Set(Object.values(owned).flat()));
    // What slskd didn't confirm stopping (it refused or was down), or a file
    // whose transfer it may still list, is kept as a cancel of its own,
    // before this record moves on: the schedule retries it on its own, and
    // the folder's files aren't asked for again until it's settled.
    if (!stopped || (!covered && Date.now() - (record.startedAt || 0) < (ctx.missingGraceMs ?? MISSING_GRACE_MS))) {
      await writeJson(recordFile(ctx, randomUUID()), { kind: record.kind, key: record.key, username: record.username, files: record.files, owned, old: record.old, startedAt: record.startedAt, cancelling: true, cancelledAt: Date.now(), replacedBy: id });
      ctx.log(`Couldn't confirm stopping ${record.username}'s ${remoteBase(remoteDir(record.files[0].filename))} in slskd; trying again later`);
    }
    // A folder an earlier cancel of is still waiting on is skipped: asking
    // for it again could have that cancel stop the new request.
    const open = [];
    for (const folder of record.alternates || []) if (!(await pendingCancels(ctx, folder)).length) open.push(folder);
    const [next, ...rest] = open;
    if (!next) {
      await writeJson(file, { ...record, failed: true });
      const tried = record.tried > 1 ? ` (tried ${record.tried} folders)` : "";
      throw new Error(`slskd: ${reason}${tried}`);
    }
    ctx.log(`${reason}; trying ${next.username}'s ${remoteBase(remoteDir(next.files[0].filename))} instead`);
    const before = await snapshotFor(ctx, [next, ...rest]);
    let started;
    try {
      started = await enqueueFirst(ctx, slskd, [next, ...rest], record.tried || 1);
    } catch (error) {
      if (error instanceof OutOfTime || error instanceof Unreachable) throw error;
      await writeJson(file, { ...record, failed: true });
      throw new Error(`slskd: ${reason}; then ${error.message}`);
    }
    const now = Date.now();
    await writeJson(file, { ...record, username: started.username, files: started.files, alternates: started.rest, tried: started.tried, before, unverifiedSince: null, owned: started.owned, old: started.old, transferIds: [], cancelIds: undefined, completed: {}, startedAt: now, progressAt: now, progressBytes: 0 });
    return { done: false };
  }, { waitMs: STATUS_LOCK_WAIT_MS, busy: { done: false } });
}

// Aurral no longer wants a pending download (cancelled, failed, or its files
// didn't match): stop what slskd is still fetching for it. The record is
// marked first and kept until slskd confirms, so a cancel that meets slskd
// down or busy is tried again (`retryCancellations`, on the schedule), even
// after a restart. Finished files in slskd's folder stay, as slskd keeps them.
export async function discardDownload(ctx, id) {
  const file = recordFile(ctx, id);
  const first = await readJson(file, null);
  if (!first) return;
  const marked = await withRecordLock(ctx, first.key, async () => {
    const current = await readJson(file, null);
    if (!current) return false;
    if (!cancelling(current)) await writeJson(file, { ...current, cancelling: true, cancelledAt: Date.now() });
    return true;
  });
  if (marked) await settleCancellation(ctx, id);
}

// Stops a cancelled download's transfers in slskd and then forgets it.
// True once done; false leaves the record for the next try. Only the
// download's own transfers are stopped, file by file (`coverage`), never
// one another download still counts on. The record is forgotten only once
// every file's own transfers are known and stopped, or a file slskd still
// doesn't list was never queued: a set that covers some files never retires
// a request whose other transfers slskd lists a moment later. No newer
// request for the files can start meanwhile (`clearToStart`).
async function settleCancellation(ctx, id, { deadline = null } = {}) {
  const file = recordFile(ctx, id);
  const record = await readJson(file, null);
  if (!record) return true;
  if (!cancelling(record)) return false;
  // Still being started: the call starting it settles it once slskd answers.
  if (record.starting && Date.now() - (record.startedAt || 0) < STARTING_STALE_MS) return false;
  const slskd = slskdFor(ctx, Math.min(deadline ?? Infinity, Date.now() + (ctx.callDeadlineMs ?? CALL_DEADLINE_MS)));
  let transfers;
  try {
    transfers = await slskd.downloads(record.username);
  } catch (error) {
    ctx.log(`Couldn't reach slskd to cancel a download; trying again later: ${error.message}`);
    return false;
  }
  // Kept on the record, so a later try stops the same ones.
  const { owned, covered } = await coverage(ctx, id, record, transfers);
  if (!sameOwned(owned, record.owned || {}))
    await withRecordLock(ctx, record.key, async () => {
      const current = await readJson(file, null);
      if (cancelling(current)) await writeJson(file, { ...current, owned: { ...owned, ...current.owned } });
    });
  if (!(await cancelTransfers(ctx, slskd, id, record, transfers, new Set(Object.values(owned).flat())))) return false;
  // A file whose transfer slskd may not list yet keeps the record, so a
  // later try stops that one too; once a just-queued file would be listed,
  // one that still isn't was never queued.
  if (!covered && Date.now() - (record.startedAt || 0) < (ctx.missingGraceMs ?? MISSING_GRACE_MS)) return false;
  await withRecordLock(ctx, record.key, async () => {
    if (cancelling(await readJson(file, null))) await fs.rm(file, { force: true });
  });
  return true;
}

// The cancelled downloads still waiting on slskd that share files with
// `folder` (same user, a file in common).
async function pendingCancels(ctx, folder) {
  const names = new Set(folder.files.map((f) => f.filename));
  const ids = [];
  for (const name of await fs.readdir(downloadsDir(ctx)).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const record = await readJson(path.join(downloadsDir(ctx), name), null);
    if (cancelling(record) && record.username === folder.username && record.files?.some((f) => names.has(f.filename))) ids.push(name.slice(0, -5));
  }
  return ids;
}

// Before files are asked for again, an earlier cancel of them is settled,
// so its clean-up can never stop the new request. True when none waits.
async function clearToStart(ctx, folder) {
  for (const id of await pendingCancels(ctx, folder)) if (!(await settleCancellation(ctx, id).catch(() => false))) return false;
  return true;
}

// Cancellations slskd couldn't confirm yet, tried again, all within one
// deadline. Returns how many are still waiting.
export const RETRY_CANCEL_MS = 60_000;
export async function retryCancellations(ctx, { budgetMs = RETRY_CANCEL_MS } = {}) {
  if (!slskdSettings(ctx.settings).configured) return 0;
  const deadline = Date.now() + budgetMs;
  let waiting = 0;
  for (const name of await fs.readdir(downloadsDir(ctx)).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!cancelling(await readJson(recordFile(ctx, id), null))) continue;
    if (deadline - Date.now() < 2000 || !(await settleCancellation(ctx, id, { deadline }).catch(() => false))) waiting++;
  }
  return waiting;
}

// Moving a finished download into Aurral's folder can take longer than a
// status call may (a minute): a FLAC album is gigabytes. It runs in the
// background, and each status call waits for it a while, then reports it
// still going. A restarted process starts it again and skips what's there.
const finishing = new Map();
const FINISH_WAIT_MS = 40_000;
// Aurral keeps plugin downloads in its own data folder, beside its
// database, until it imports them. A copy never leaves it less than this.
export const KEEP_FREE_BYTES = 1024 ** 3;

async function finishDownload(ctx, id, record, directory, transfers = [], deadline = Infinity) {
  const key = `${id}\u0000${directory}`;
  let job = finishing.get(key);
  if (!job) {
    job = { promise: moveIntoPlace(ctx, id, record, directory, transfers) };
    job.promise.then(
      (value) => (job.value = value),
      (error) => (job.error = error),
    );
    finishing.set(key, job);
  }
  const waitMs = Math.max(0, Math.min(ctx.finishWaitMs ?? FINISH_WAIT_MS, deadline - Date.now() - 2000));
  let timer;
  await Promise.race([job.promise.catch(() => {}), new Promise((r) => (timer = setTimeout(r, waitMs)))]);
  clearTimeout(timer);
  if (!job.value && !job.error) return { done: false };
  finishing.delete(key);
  if (job.error) throw job.error;
  return job.value;
}

const formatBytes = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);

async function freeBytes(ctx, dir) {
  if (ctx.freeBytes) return ctx.freeBytes(dir);
  for (let at = dir; ; at = path.dirname(at)) {
    const stats = await fs.statfs(at).catch(() => null);
    if (stats) return stats.bavail * stats.bsize;
    if (path.dirname(at) === at) return Infinity;
  }
}

const link = (ctx, local, target) => (ctx.linkFile ?? fs.link)(local, target);

// Written beside the target and renamed into place, so a partial copy is
// never taken for the file.
async function copyInto(local, target) {
  const temp = `${target}.${randomUUID()}.part`;
  try {
    await fs.copyFile(local, temp);
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function moveIntoPlace(ctx, id, record, directory, transfers = []) {
  const { downloadFolder } = slskdSettings(ctx.settings);
  const files = [];
  const taken = new Set();
  const present = await presentFor(downloadFolder, record.files);
  for (const [i, file] of record.files.entries()) {
    const { path: local, ambiguous } = await locate(downloadFolder, file, { transfer: transfers[i], since: record.startedAt, before: record.before, present });
    if (!local)
      throw new Error(
        ambiguous
          ? `Found more than one ${remoteBase(file.filename)} of the expected size in slskd's download folder, and can't tell which is this download`
          : `Couldn't find ${remoteBase(file.filename)} with the size slskd reported in slskd's download folder`,
      );
    // Two of the download's files are never one local file.
    if (taken.has(local)) throw new Error(`${remoteBase(file.filename)} matches a file already taken for another track of this download`);
    taken.add(local);
    const name = `${String(file.disc || 1).padStart(2, "0")}-${String(i + 1).padStart(3, "0")} ${remoteBase(file.filename)}`.replace(/[\\/]/g, "_");
    const target = path.join(directory, record.kind === "album" ? name : remoteBase(file.filename));
    files.push({ local, target, file, size: (await fs.stat(local)).size });
  }
  await fs.mkdir(directory, { recursive: true });
  // Files that are already there, from an earlier try, stay.
  const todo = [];
  for (const entry of files) {
    const there = await fs.stat(entry.target).catch(() => null);
    if (!there || there.size !== entry.size) {
      await fs.rm(entry.target, { force: true });
      todo.push(entry);
    }
  }
  // A hard link when slskd's folder is on the same disk: instant, and it
  // takes no space. Every copy, whether no file links or one file fails to,
  // must leave KEEP_FREE_BYTES free first: the room for what is left to copy
  // is checked before the first copy.
  const roomFor = async (entries) => {
    const needed = entries.reduce((sum, entry) => sum + entry.size, 0);
    const free = await freeBytes(ctx, directory);
    if (needed + KEEP_FREE_BYTES > free) {
      throw new Error(
        `Not enough room for this download in Aurral's data folder, where Aurral keeps it until import: it needs ${formatBytes(needed)} and ${formatBytes(free)} is free, and at least ${formatBytes(KEEP_FREE_BYTES)} must stay free. Free some space and search again.`,
      );
    }
  };
  let linked = 0;
  let copied = 0;
  for (const [i, entry] of todo.entries()) {
    const ok = await link(ctx, entry.local, entry.target).then(
      () => true,
      () => false,
    );
    if (ok) {
      linked++;
      continue;
    }
    // The rest are copied: the first file that didn't link says the disk
    // differs, so the others aren't tried.
    const rest = todo.slice(i);
    await roomFor(rest);
    for (const other of rest) {
      await copyInto(other.local, other.target);
      copied++;
    }
    break;
  }

  // Tag the files we can vouch for: their length still matches the release.
  // Tagging writes a copy beside the file (a linked file gets its own), so
  // a file is tagged only when its copy leaves KEEP_FREE_BYTES free; the
  // rest go to Aurral untagged, which identifies them itself.
  let tagged = 0;
  let noRoom = 0;
  for (const { target, file } of files) {
    let identified = false;
    let size = 0;
    try {
      const { durationMs } = readTags(target);
      ({ size } = await fs.stat(target));
      identified = Boolean(file.recordingId) && (!file.size || size === file.size) && durationMs > 0 && lengthGap(durationMs, file) <= LENGTH_TOLERANCE_MS;
    } catch {
      identified = false;
    }
    if (!identified) continue;
    if (size + KEEP_FREE_BYTES > (await freeBytes(ctx, directory))) {
      noRoom++;
      continue;
    }
    try {
      await writeTags(target, { title: [file.title], artist: [file.artist].filter(Boolean), recordingMbid: [file.recordingId] });
      tagged++;
    } catch (error) {
      ctx.log(`Couldn't tag ${path.basename(target)}: ${error.message}`);
    }
  }
  if (noRoom) ctx.log(`Download ${id}: ${noRoom} file(s) left untagged, as tagging them would leave less than ${formatBytes(KEEP_FREE_BYTES)} free`);
  ctx.log(`Download ${id}: ${files.length} file(s), ${linked} linked, ${copied} copied, ${files.length - linked - copied} already there; ${tagged} identified and tagged`);
  // The record stays (cleared after two days): another Aurral job may be
  // waiting on the same download and copies the files into its own folder.
  // A track job needs the file's path, also when it joined a one-track
  // album's download (or an album job joined its track's): one file, so the
  // path is given whichever kind started it. Album jobs read the folder.
  return files.length === 1 ? { done: true, path: path.basename(files[0].target) } : { done: true };
}
