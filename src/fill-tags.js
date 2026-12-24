// Fill in classical tags: an album's blank classical tags are looked up on
// MusicBrainz, shown on a page of the plugin (src/fill-page.js), and written
// when an admin says so. A tag that has a value is never changed; Tag as
// classical is the one that writes over what is there.
//
// What it wrote is kept in fills.json, apart from the originals Remove
// classical tags puts back, for two reasons: Undo filled-in tags clears
// those values and nothing else, and album scans don't take them for
// evidence (ownFills), so a wrong MusicBrainz match can't confirm itself.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { AUDIO_PREFIX, fingerprint } from "./fingerprint.js";
import { isCollectionLike, namesCatalogueRange, spellingsAgree } from "./model/auto-match.js";
import { recordingPerformers } from "./model/performer-lookup.js";
import { readJson, tryLock, writeJson } from "./store.js";
import { allowedPath, withTagging } from "./tagger.js";
import { isAudioPath, readTags, readValues, supportedFields, UnsupportedFormat, writeTags } from "./tags.js";
import { isPlaceholder } from "./resolver.js";
import { foldedCatalogue } from "./works.js";

export const FILL_LABELS = {
  composer: "Composer",
  work: "Work",
  parentWork: "Parent work",
  movementName: "Movement",
  movementNumber: "Movement number",
  movementTotal: "Movements in the work",
  conductor: "Conductor",
  performers: "Performers",
  workId: "MusicBrainz work ID",
};
const FILL_FIELDS = Object.keys(FILL_LABELS);
// Said together or not at all: a movement's name beside the number of
// another version's would be wrong as a pair.
const MOVEMENT_FIELDS = ["movementName", "movementNumber", "movementTotal"];
// The fields Tag as classical writes and keeps originals of too.
const SHARED_FIELDS = ["composer", "work", "workId"];

const MAX_DEPTH = 3;
// MusicBrainz gives one length for all the releases of a recording, whose
// silence at the ends differs a little.
const LENGTH_TOLERANCE_MS = 5_000;
const KEEP_MS = 7 * 86_400_000;
const LOCK_STALE_MS = 2 * 60_000;
const SAVE_EVERY_MS = 2_000;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const countFields = (entries) => entries.reduce((n, entry) => n + Object.keys(entry.values || {}).length, 0);
export const fillsFile = (ctx) => path.join(ctx.dataFolder, "fills.json");

// -- what MusicBrainz says ------------------------------------------------

export class Unreachable extends Error {}

async function lookUp(mb, entity, id, inc) {
  const data = await mb.get(entity, id, inc);
  if (!data && mb.lastResult === "failed") throw new Unreachable();
  return data;
}

const partOf = (rel, direction) => rel.type === "parts" && rel.direction === direction && rel.work?.id && !(rel.attributes || []).includes("part of collection");
const orderOf = (rel) => (Number.isSafeInteger(rel["ordering-key"]) && rel["ordering-key"] > 0 ? rel["ordering-key"] : null);
const ROMAN = /^([IVXLC]+)[.:]\s+(?=\S)/;
function romanNumber(text) {
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100 };
  return [...text].reduce((sum, letter, i) => sum + (values[letter] < (values[text[i + 1]] || 0) ? -values[letter] : values[letter]), 0);
}

// The work a recorded work belongs to, and which movement of it this is:
// { parentWork, movementName, movementNumber, movementTotal }, with only
// what MusicBrainz states plainly.
async function movementValues(mb, inc, work) {
  let top = work;
  let above = null;
  let depth = 0;
  for (; depth < MAX_DEPTH; depth++) {
    const parents = (top.relations || []).filter((rel) => partOf(rel, "backward"));
    // A piece filed in two sets has no one parent.
    if (new Set(parents.map((rel) => rel.work.id)).size !== 1) break;
    const data = await lookUp(mb, "work", parents[0].work.id, inc);
    if (!data?.title) break;
    // A sonata's parent may be a book or a range of works: the sonata is
    // the parent work, not the book.
    const whole = (top.relations || []).some((rel) => partOf(rel, "forward"));
    if (whole && (isCollectionLike(data.title) || namesCatalogueRange(data.title))) break;
    if (!depth) above = { data, rel: parents[0] };
    top = data;
  }
  if (top === work) return {};
  const values = { parentWork: [top.title] };
  // Deeper down (a scene of an act of an opera) the number counts within
  // the act, not the work.
  if (depth !== 1) return values;
  const prefix = `${above.data.title}:`;
  let name = work.title.startsWith(prefix) ? work.title.slice(prefix.length).trim() : work.title;
  let number = orderOf(above.rel);
  const numeral = name.match(ROMAN);
  if (numeral) {
    const said = romanNumber(numeral[1]);
    if (number === null) number = said;
    if (number === said) name = name.slice(numeral[0].length);
    // The title and the order disagree: neither is a safe number.
    else number = null;
  }
  values.movementName = [name];
  if (number === null) return values;
  values.movementNumber = [String(number)];
  const parts = (above.data.relations || []).filter((rel) => partOf(rel, "forward"));
  const orders = new Set(parts.map(orderOf));
  if (orders.size === parts.length && !orders.has(null) && Math.max(...orders) === parts.length && number <= parts.length) values.movementTotal = [String(parts.length)];
  return values;
}

// The names a composer goes by on MusicBrainz.
async function namesOf(resolver, person) {
  const artist = person.id === person.name ? null : await resolver.getArtist(person.id);
  return [person.name, artist?.name, ...(artist?.aliases || []).map((alias) => alias.name)].filter(Boolean);
}
const nameWords = (name) => name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(" ");
async function composerAgrees(resolver, tagged, composers) {
  const names = (await Promise.all(composers.map((person) => namesOf(resolver, person)))).flat();
  // "Beethoven, Ludwig van", and "W. A. Mozart: Le nozze di Figaro".
  const given = tagged.flatMap((value) => value.split(/[;/]/)).map((value) => value.split(":")[0].trim()).filter(Boolean)
    .map((value) => (value.includes(",") ? value.split(/,(.*)/s, 2).reverse().join(" ").trim() : value));
  const initials = (value) => value.split(/[\s.]+/).filter(Boolean);
  return given.some((value) =>
    names.some((name) => {
      if (nameWords(value) === nameWords(name) || spellingsAgree(value, name)) return true;
      // "J. S. Bach" is Johann Sebastian: initials in order, one surname.
      const [a, b] = [initials(value), initials(name)];
      return a.length > 1 && a.length === b.length && spellingsAgree(a.at(-1), b.at(-1)) && a.slice(0, -1).every((part, i) => part.toLowerCase() === b[i].toLowerCase() || (part[0].toLowerCase() === b[i][0].toLowerCase() && (part.length === 1 || b[i].length === 1)));
    }),
  );
}

// Two titles numbered in the same catalogue, differently: "op 34 no 1"
// and "op 64 no 2". A number that only goes less far ("op 34") agrees.
function numbersDiffer(a, b) {
  const [x, y] = [foldedCatalogue(a), foldedCatalogue(b)];
  if (!x || !y || x.split(" ")[0] !== y.split(" ")[0]) return false;
  return !(x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
}

// Everything MusicBrainz says for one file: { values } or { reason }, or
// throws Unreachable. Files whose own tags contradict the recording they
// name are left alone, since the recording ID may be the wrong one.
//
// `automatic`: no admin chose this album and none will see the values before
// they are written, so the music must show it is classical, and the file must
// be as long as the recording it names.
async function lookUpFile(ctx, tags, options) {
  const unanswered = ctx.mb.unanswered;
  const found = await lookUpValues(ctx, tags, options);
  // A lookup that failed on the way may have left a name out, or a composer
  // looking like another one.
  if (ctx.mb.unanswered !== unanswered) throw new Unreachable();
  return found;
}
async function lookUpValues(ctx, tags, { automatic = false } = {}) {
  const { mb, resolver } = ctx;
  if (automatic && resolver.classifyGenres(new Set(tags.genres.map((genre) => genre.toLowerCase()))) === false) return { reason: "non-classical" };
  const fields = await resolver.resolve(tags.recordingMbid, {
    // Only the recording's own credits: no composer guessed from the tags.
    trackArtistIds: [],
    albumArtistIds: tags.albumArtistMbids,
    releaseGroupId: tags.releaseGroupMbid || null,
    confirmed: !automatic,
  });
  if (!fields) {
    if (resolver.skipReason === "unreachable" || mb.lastResult === "failed") throw new Unreachable();
    return { reason: resolver.skipReason || "nothing on MusicBrainz" };
  }
  const { composers, conductors } = fields.people;
  if (tags.composer.length && !(await composerAgrees(resolver, tags.composer, composers))) return { reason: "its composer tag and MusicBrainz disagree" };

  const recording = fields.recording ?? (await lookUp(mb, "recording", tags.recordingMbid, resolver.constructor.RECORDING_INC));
  if (automatic && !(recording?.length > 0)) return { reason: "no length on MusicBrainz to check" };
  if (automatic && !(Math.abs(recording.length - tags.durationMs) <= LENGTH_TOLERANCE_MS)) return { reason: "its length and MusicBrainz's differ" };
  const values = { composer: fields.composers.filter((name) => !isPlaceholder(name)), conductor: conductors.length ? [conductors.map((p) => p.name).join(", ")] : [] };
  const works = new Set((recording?.relations || []).filter((rel) => rel.type === "performance" && rel.work?.id).map((rel) => rel.work.id));
  // A track that plays several works or movements has no one name for them.
  if (works.size === 1) {
    const inc = resolver.constructor.WORK_INC;
    const work = await lookUp(mb, "work", [...works][0], inc);
    if (work?.title) {
      const within = await movementValues(mb, inc, work);
      if ([tags.title, tags.work].some((title) => numbersDiffer(title, work.title) && numbersDiffer(title, within.parentWork?.[0] ?? work.title)))
        return { reason: "its title and MusicBrainz disagree" };
      Object.assign(values, { work: [work.title], workId: [work.id] }, within);
    }
  }
  const players = [];
  for (const entry of recordingPerformers(recording, { composerIds: composers.map((p) => p.id) })) {
    if (entry.role === "conductor") continue;
    const person = await resolver.person(entry.artist);
    if (!person || isPlaceholder(person.name)) continue;
    const part = entry.instrument?.toLowerCase() || (["orchestra", "choir"].includes(entry.role) ? entry.role : "");
    players.push(part ? `${person.name} (${part})` : person.name);
  }
  values.performers = [...new Set(players)];
  return { values };
}

// Of `values`, what this file has no value for and can hold.
function blanksOf(file, tags, values) {
  const current = readValues(file, FILL_FIELDS);
  const wanted = new Set(FILL_FIELDS.filter((field) => values[field]?.length && !current[field].length));
  if (MOVEMENT_FIELDS.some((field) => current[field].length)) for (const field of MOVEMENT_FIELDS) wanted.delete(field);
  // The file names another work than its recording plays: what is said of
  // this one would sit beside that one's.
  if (tags.workId && values.workId && tags.workId !== values.workId[0]) for (const field of ["work", "parentWork", ...MOVEMENT_FIELDS]) wanted.delete(field);
  return Object.fromEntries(supportedFields(file, [...wanted]).map((field) => [field, values[field]]));
}

// -- requests -------------------------------------------------------------

const folder = (ctx) => path.join(ctx.dataFolder, "fill-requests");
const requestFile = (ctx, id) => path.join(folder(ctx), `${id}.json`);
const save = (ctx, request) => writeJson(requestFile(ctx, request.id), request);

export const readFill = (ctx, id) => (ID.test(String(id || "")) ? readJson(requestFile(ctx, id), null) : null);

async function pruneFills(ctx) {
  for (const name of await fsp.readdir(folder(ctx)).catch(() => [])) {
    const file = path.join(folder(ctx), name);
    const stat = await fsp.stat(file).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > KEEP_MS) await fsp.rm(file, { recursive: true, force: true });
  }
}

// A request to fill an album's blanks; nothing is looked up yet.
export async function startFill(ctx, album) {
  await pruneFills(ctx);
  const tracks = album.tracks.filter((track) => track.path).map((track) => ({ path: track.path, title: track.title || path.basename(track.path) }));
  const request = { id: randomUUID(), album: { id: album.id, title: album.title }, createdAt: Date.now(), state: "looking", tracks, files: [] };
  await save(ctx, request);
  return request;
}

const lockOf = (ctx, id) => tryLock(path.join(folder(ctx), `${id}.lock`), LOCK_STALE_MS);
export async function isWorking(ctx, id) {
  const stat = await fsp.stat(path.join(folder(ctx), `${id}.lock`)).catch(() => null);
  return Boolean(stat && Date.now() - stat.mtimeMs < LOCK_STALE_MS);
}
async function locked(ctx, id, work) {
  const lock = await lockOf(ctx, id);
  if (!lock) return null;
  const heartbeat = setInterval(() => lock.touch(), 30_000);
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    await lock.release();
  }
}

// `leave(tags)`: a reason to leave a file alone, asked before any lookup.
export async function planFile(ctx, track, { automatic = false, leave = () => null } = {}) {
  const entry = { file: track.path, title: track.title };
  const skip = (reason) => ({ ...entry, status: "skipped", reason });
  const real = await allowedPath(ctx, track.path);
  if (!real) return skip((await fsp.stat(track.path).catch(() => null)) ? "read-only" : "file not found");
  if (!isAudioPath(real)) return skip("unsupported format");
  const writable = await fsp.access(real, fs.constants.W_OK).then(() => fsp.access(path.dirname(real), fs.constants.W_OK)).then(() => true, () => false);
  if (!writable) return skip("read-only");
  try {
    const tags = readTags(real);
    if (!tags.recordingMbid) return skip("no recording ID");
    const left = leave(tags);
    if (left) return skip(left);
    const { values, reason } = await lookUpFile(ctx, tags, { automatic });
    if (reason) return skip(reason);
    const blanks = blanksOf(real, tags, values);
    return { ...entry, recording: tags.recordingMbid, status: Object.keys(blanks).length ? "fill" : "complete", values: blanks };
  } catch (error) {
    if (error instanceof Unreachable) throw error;
    if (!(error instanceof UnsupportedFormat)) ctx.log(`Couldn't read ${real}: ${error.message}`);
    return skip(error instanceof UnsupportedFormat ? "unsupported format" : "unreadable");
  }
}

// Looks tracks up until all are done or `until`, going on where the last
// call stopped. Writes to no music file.
export async function planFill(ctx, id, until) {
  await locked(ctx, id, async () => {
    const request = await readFill(ctx, id);
    if (request?.state !== "looking") return;
    delete request.unreachable;
    let savedAt = Date.now();
    while (request.files.length < request.tracks.length && Date.now() < until) {
      try {
        request.files.push(await planFile(ctx, request.tracks[request.files.length]));
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        request.unreachable = true;
        break;
      }
      if (Date.now() - savedAt >= SAVE_EVERY_MS) {
        await save(ctx, request);
        savedAt = Date.now();
      }
    }
    if (request.files.length === request.tracks.length) request.state = "ready";
    await save(ctx, request);
  });
  return readFill(ctx, id);
}

export async function discardFill(ctx, id) {
  if (!(await readFill(ctx, id))) return;
  if (!(await locked(ctx, id, () => fsp.rm(requestFile(ctx, id), { force: true }).then(() => true)))) throw new Error("Tracks are still being worked on. Try again in a moment.");
}

export function fillCounts(request) {
  const fills = request.files.filter((entry) => entry.status === "fill");
  const fields = {};
  for (const entry of fills) for (const field of Object.keys(entry.values)) fields[field] = (fields[field] || 0) + 1;
  const skipped = {};
  for (const entry of request.files) if (entry.status === "skipped") skipped[entry.reason] = (skipped[entry.reason] || 0) + 1;
  return { tracks: fills.length, tags: countFields(fills), complete: request.files.filter((entry) => entry.status === "complete").length, fields, skipped };
}

// -- writing --------------------------------------------------------------

const skipsText = (skipped) => Object.entries(skipped).map(([reason, count]) => `${count} skipped (${reason})`);

// The kept record of what was filled in this file. Aurral's cleanup may
// have moved it: a record whose own file is gone, of the same recording and
// the same audio, is this file's. A record of other audio at this path is of
// a file since replaced, and says nothing about this one.
export async function recordOf(state, real, recording) {
  const own = state.fills[real];
  if (own && !own.fingerprint?.startsWith(AUDIO_PREFIX)) return real;
  let hash = own && (await fingerprint(real, { extended: true }));
  if (own && (!hash.startsWith(AUDIO_PREFIX) || hash === own.fingerprint)) return real;
  for (const [file, record] of Object.entries(state.fills)) {
    if (!recording || record.recording !== recording || fs.existsSync(file)) continue;
    hash ??= await fingerprint(real, { extended: true });
    if (hash === record.fingerprint) return file;
  }
  return null;
}

export async function writeOne(session, real, entry) {
  const { state, ctx } = session;
  const fields = Object.keys(entry.values);
  const tags = readTags(real);
  if (tags.recordingMbid !== entry.recording) return "changed since the preview";
  // Someone may have filled a tag since: theirs stays, and the file is left.
  if (Object.values(readValues(real, fields)).some((value) => value.length)) return "changed since the preview";
  const before = await fsp.stat(real);
  const audio = await fingerprint(real, { extended: true });
  const key = await recordOf(state, real, entry.recording);
  const previous = key ? state.fills[key] : null;
  const keep = async (written, hash) => {
    if (key && key !== real) delete state.fills[key];
    state.fills[real] = { recording: entry.recording, at: Date.now(), fingerprint: hash, written: { ...previous?.written, ...written } };
    await writeJson(fillsFile(ctx), state.fills);
  };
  // Kept before the file changes, so a crash between the two loses nothing.
  await keep(entry.values, audio);
  try {
    await writeTags(real, entry.values);
  } catch (error) {
    if (previous) state.fills[key] = previous;
    if (!previous || key !== real) delete state.fills[real];
    await writeJson(fillsFile(ctx), state.fills);
    throw error;
  }
  session.changedFiles++;
  await settle(session, real, before);
  // As the file gives them back, for comparing later.
  await keep(readValues(real, fields), audio.startsWith(AUDIO_PREFIX) ? audio : await fingerprint(real, { extended: true }));
  return null;
}

// A file the tagger was done with stays done: the change was the plugin's
// own, so automatic tagging needn't look at it again for it.
async function settle(session, real, before) {
  const after = await fsp.stat(real);
  for (const records of [session.processed, session.index, session.state.fillChecked]) {
    const record = records[real];
    if (!record || record.mtimeMs !== Math.round(before.mtimeMs) || record.size !== before.size) continue;
    Object.assign(record, { mtimeMs: Math.round(after.mtimeMs), size: after.size });
    if (records === session.index) record.workId = readTags(real).workId;
    session.dirty++;
  }
}

const BUSY = "Tagging is busy. Try again in a few minutes.";

export async function writeFill(ctx, id) {
  if (!(await readFill(ctx, id))) throw new Error("These lookups are gone. Choose Fill in classical tags again.");
  const message = await locked(ctx, id, async () => {
    const request = await readFill(ctx, id);
    if (request.state === "done") return request.message;
    if (request.state !== "ready") return "Some tracks are still to be looked up. Nothing was written.";
    const skipped = {};
    const written = [];
    const stats = await withTagging(
      ctx,
      async (session) => {
        for (const entry of request.files) {
          if (entry.status !== "fill") continue;
          const real = await allowedPath(ctx, entry.file);
          let reason = real ? null : "file not found";
          if (real)
            try {
              reason = await session.state.exclusive(real, () => writeOne(session, real, entry));
              // Asked for by hand, so automatic fill-in may look here again.
              if (!reason && session.state.fillExcluded[entry.recording]) {
                delete session.state.fillExcluded[entry.recording];
                session.dirty++;
              }
            } catch (error) {
              ctx.log(`Couldn't fill in tags of ${real}: ${error.message}`);
              reason = "couldn't write tags";
            }
          if (reason) {
            skipped[reason] = (skipped[reason] || 0) + 1;
            Object.assign(entry, { status: "skipped", reason });
          } else written.push(entry);
        }
      },
      { priority: true },
    );
    if (!stats) return BUSY;
    request.state = "done";
    request.message = [`"${request.album.title}": filled in ${plural(countFields(written), "tag")} on ${plural(written.length, "track")}`, ...skipsText(skipped)].join(", ").slice(0, 499) + ".";
    await save(ctx, request);
    return request.message;
  });
  return message ?? "This album is being worked on already.";
}

// The caller saves the state, then fills.json: undone again after a crash
// between, a file has nothing left to clear.
async function undoOne(session, real) {
  const { state } = session;
  const tags = readTags(real);
  const key = await recordOf(state, real, tags.recordingMbid);
  if (!key) {
    // Of a file since replaced.
    delete state.fills[real];
    return null;
  }
  const { written } = state.fills[key];
  const current = readValues(real, Object.keys(written));
  const values = {};
  let edited = 0;
  // Tag as classical, run after the fill, kept the filled values as the
  // file's originals and owns the tags now: they leave its originals, so
  // that Remove classical tags doesn't bring them back.
  const originalPath = await session.originalPath(real, tags, await fsp.stat(real));
  const original = typeof originalPath === "string" ? session.originals[originalPath] : null;
  for (const [field, value] of Object.entries(written)) {
    if (original && SHARED_FIELDS.includes(field) && same(original[field], value)) {
      original[field] = [];
      session.dirty++;
    } else if (same(current[field], value)) values[field] = [];
    else if (current[field].length) edited++;
  }
  const before = await fsp.stat(real);
  if (Object.keys(values).length) {
    await writeTags(real, values);
    session.changedFiles++;
    await settle(session, real, before);
  }
  if (original && !original.fingerprint?.startsWith(AUDIO_PREFIX)) original.fingerprint = await fingerprint(real, { extended: true });
  delete state.fills[key];
  return { cleared: Object.keys(values).length, edited };
}

async function saveUndone(session) {
  session.dirty++;
  await session.save(true);
  await writeJson(fillsFile(session.ctx), session.state.fills);
}

// Undoes the files `list` gives, adding up what happened.
async function undoEach(session, list, until) {
  const counts = { cleared: 0, edited: 0, files: 0, failed: 0, left: 0 };
  let savedAt = Date.now();
  for (const file of list) {
    if (Date.now() > until) {
      counts.left++;
      continue;
    }
    const real = await allowedPath(session.ctx, file);
    if (!real || !isAudioPath(real)) continue;
    try {
      const result = await session.state.exclusive(real, () => undoOne(session, real));
      if (!result) continue;
      counts.files++;
      counts.cleared += result.cleared;
      counts.edited += result.edited;
    } catch (error) {
      session.ctx.log(`Couldn't undo filled-in tags of ${real}: ${error.message}`);
      counts.failed++;
    }
    if (Date.now() - savedAt >= SAVE_EVERY_MS) {
      await saveUndone(session);
      savedAt = Date.now();
    }
  }
  return counts;
}

const undoneText = (what, { cleared, edited, files, failed, left }, more) =>
  `${[
    `${what}: cleared ${plural(cleared, "filled-in tag")} on ${plural(files, "track")}`,
    edited && `kept ${plural(edited, "tag")} changed since`,
    failed && `${plural(failed, "track")} failed`,
    left && `${plural(left, "track")} left, so choose it again`,
  ].filter(Boolean).join(", ")}.${more ? ` ${more}` : ""}`.slice(0, 500);

// Clears what was filled in on these files, by hand or automatically, where
// the file still has it. Automatic fill-in leaves the recordings alone from
// then on.
export async function undoFills(ctx, paths, what) {
  let counts;
  const stats = await withTagging(
    ctx,
    async (session) => {
      const { state } = session;
      counts = await undoEach(session, paths, Infinity);
      if (!counts.files) return;
      for (const file of paths) {
        const real = await allowedPath(ctx, file);
        const recording = real && isAudioPath(real) && recordingOf(real);
        if (recording) state.fillExcluded[recording] = { at: Date.now() };
      }
      await saveUndone(session);
    },
    { priority: true },
  );
  if (!stats) return BUSY;
  if (!counts.files && !counts.failed) return `${what}: no filled-in tags to undo.`;
  return undoneText(what, counts, counts.files && "Automatic fill-in leaves this album alone now.");
}
function recordingOf(real) {
  try {
    return readTags(real).recordingMbid;
  } catch {
    return null;
  }
}

// The same for every file, once automatic fill-in is off. No recording is
// ruled out: turning it on again starts over.
export async function undoAllFills(ctx, until) {
  let counts;
  let missing = 0;
  const stats = await withTagging(
    ctx,
    async (session) => {
      const { state } = session;
      const list = [];
      for (const [file, { recording }] of Object.entries(state.fills)) {
        // Aurral moved it: any file of that recording may be it.
        if (fs.existsSync(file)) list.push(file);
        else list.push(...Object.keys(session.index).filter((other) => session.index[other].recordingMbid === recording && !state.fills[other]));
      }
      counts = await undoEach(session, new Set(list), until);
      for (const file of Object.keys(state.fills)) if (!fs.existsSync(file)) missing++;
      state.fillChecked = {};
      await saveUndone(session);
    },
    { priority: true },
  );
  if (!stats) return BUSY;
  return undoneText("Every album", counts, missing && `${plural(missing, "filled-in file")} ${missing === 1 ? "is" : "are"} no longer where the plugin left ${missing === 1 ? "it" : "them"}.`);
}

// How much is filled in, for the admin page.
export async function fillTotals(ctx) {
  const records = Object.values(await readJson(fillsFile(ctx), {}));
  return { tracks: records.length, tags: records.reduce((n, record) => n + Object.keys(record.written).length, 0) };
}

// -- evidence -------------------------------------------------------------

// For album scans: the tags of a file without the values the plugin filled
// in. fills.json is read again only when it changed.
export function ownFills(ctx) {
  let stamp = null;
  let fills = {};
  let byRecording = new Map();
  const load = async () => {
    const stat = await fsp.stat(fillsFile(ctx)).catch(() => null);
    const now = stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : "";
    if (now === stamp) return;
    stamp = now;
    fills = stat ? await readJson(fillsFile(ctx), {}) : {};
    byRecording = new Map();
    for (const [file, record] of Object.entries(fills)) byRecording.set(record.recording, [...(byRecording.get(record.recording) || []), { file, record }]);
  };
  return async (real, tags) => {
    await load();
    const record = fills[real] ?? (tags.recordingMbid && byRecording.get(tags.recordingMbid)?.find(({ file }) => !fs.existsSync(file))?.record);
    if (!record) return tags;
    const { written } = record;
    const out = { ...tags };
    for (const field of ["composer", "performers"]) if (written[field] && same(tags[field], written[field])) out[field] = [];
    for (const field of ["work", "workId", "conductor"]) if (written[field] && tags[field] === written[field][0]) out[field] = "";
    return out;
  };
}
