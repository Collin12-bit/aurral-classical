import path from "node:path";
import { MusicBrainz, mbBaseUrl, TTL } from "./mb.js";
import { ClassicalResolver } from "./resolver.js";
import { parseOrder, parseSeparator, slskdSettings } from "./settings.js";
import { Slskd } from "./slskd.js";
import { discardDownload, downloadStatus, retryCancellations, searchAlbum, searchTrack, startDownload } from "./source.js";
import { applyRequest, requestTags } from "./tag-requests.js";
import { describeStats, enqueue, libraryIndex, runQueue, runScheduled } from "./tagger.js";
import { pruneCache } from "./store.js";

const BACKGROUND_BUDGET_MS = 4 * 60_000; // the process stops 5 idle minutes after a call
// A scheduled run has 10 minutes, every 15, and Aurral stops the plugin's
// process 5 minutes after its last call. The Library pass answers the run
// at 9.5 minutes and keeps working until 13.5, ending before that stop and
// before the next run: about 14 minutes of work in every 15.
const SCHEDULE_CALL_MS = 9.5 * 60_000;
const SCHEDULE_WORK_MS = 13.5 * 60_000;

const log = (...args) => console.log(...args);

export function makeContext(input, { fetchImpl = fetch } = {}) {
  const settings = input.settings || {};
  const mb = new MusicBrainz({ settings, dataFolder: input.dataFolder, fetchImpl, log });
  // A mistyped Name order mustn't stop downloads: tagging waits for a fix,
  // and Test says what's wrong.
  let order;
  let settingsProblem = null;
  try {
    order = parseOrder(settings.nameOrder);
  } catch (error) {
    order = parseOrder("");
    settingsProblem = error.message;
  }
  const resolver = new ClassicalResolver(mb, { log, separator: parseSeparator(settings.separator), order });
  return {
    settings,
    settingsProblem,
    libraryFolder: input.libraryFolder,
    dataFolder: input.dataFolder,
    api: input.api,
    fetch: fetchImpl,
    log,
    mb,
    resolver,
  };
}

// The scheduled Library pass, which may outlive the call that started it.
let scheduledPass = null;
export async function waitForScheduledTagging() {
  while (scheduledPass) await scheduledPass;
}

// Tagging that runs after an event has answered. One at a time per process;
// another process may hold the lock, and then it works the queue instead.
let background = null;
let again = false;
export async function waitForBackgroundTagging() {
  while (background) await background;
}
function tagInBackground(ctx) {
  if (background) {
    again = true;
    return;
  }
  background = (async () => {
    do {
      again = false;
      const stats = await runQueue(ctx, BACKGROUND_BUDGET_MS);
      if (stats && (stats.tagged || stats.failed)) log(`Tagging: ${describeStats(stats)}`);
    } while (again);
  })()
    .catch((error) => console.warn(`Tagging stopped: ${error.message}`))
    .finally(() => {
      background = null;
    });
}

function artistFiles(index, artist) {
  const albumIds = new Set(artist.albums.flatMap((a) => [a.mbid]).filter(Boolean));
  const name = String(artist.name || "").toLowerCase();
  return Object.entries(index)
    .filter(
      ([, entry]) =>
        (artist.mbid && entry.albumArtistMbids?.includes(artist.mbid)) ||
        albumIds.has(entry.releaseGroupMbid) ||
        albumIds.has(entry.releaseMbid) ||
        (name && String(entry.albumArtist || "").toLowerCase() === name),
    )
    .map(([file]) => file);
}

const albumPaths = (album) => album.tracks.map((t) => t.path).filter(Boolean);

// Tag as classical and Remove classical tags write straight away: the
// plan is made with the tagger's rules and written at once. Remove classical
// tags puts back the tags the plugin kept, so it undoes Tag as classical.
async function tagNow(ctx, paths, options) {
  const planned = await requestTags(ctx, paths, options);
  if (!planned.id) return planned.message;
  const { message } = await applyRequest(ctx, planned.id, options.actor);
  // What was written, as the plan named it; skips the plan found come too.
  const extra = [...(options.mode === "tag" ? planned.shown : []), ...(planned.notes.length ? [`Also ${planned.notes.join(", ")}`] : [])];
  return `${message}${extra.length ? ` ${extra.join(". ")}.` : ""}`.slice(0, 500);
}

// Text typed into Manual Search comes only from a person, so it marks the
// search as manual and replaces the search ladder.
function searchOptions(input) {
  const typed = typeof input.input === "string" ? input.input.trim() : "";
  return { manual: input.manual === true || typed !== "", typed: typed || null };
}

export default {
  async test(input) {
    const ctx = makeContext(input);
    if (ctx.settingsProblem) throw new Error(`${ctx.settingsProblem} Downloads still work; tagging waits until it's fixed.`);
    const parts = [];
    const host = new URL(mbBaseUrl(ctx.settings)).host;
    const reached = await ctx.mb.ping();
    if (reached !== true) throw new Error(`Couldn't reach MusicBrainz at ${host}: ${reached}`);
    parts.push(`MusicBrainz answers at ${host}`);
    const slskd = slskdSettings(ctx.settings);
    if (slskd.configured) {
      const app = await new Slskd(slskd).application();
      const version = app?.version?.full || app?.version?.current || app?.version || "";
      parts.push(`slskd ${typeof version === "string" ? version : ""} answers`.replace(/\s+/g, " "));
      if (!slskd.downloadFolder) parts.push("set slskd's download folder to download");
    } else parts.push("slskd isn't set up, so the download source is off");
    parts.push(`Artists read like ${ctx.resolver.order.filter((r) => r !== "credited").join(ctx.resolver.separator)}`);
    parts.push(ctx.settings.enableFileWrites === true ? "new downloads are tagged automatically" : "new downloads aren't tagged automatically");
    return { message: parts.join(". ").slice(0, 500) };
  },

  actions: {
    async "tag-album"(input) {
      const ctx = makeContext(input);
      if (ctx.settingsProblem) return { message: `${ctx.settingsProblem} Nothing was tagged.` };
      const what = `"${input.album.title}"`;
      return { message: await tagNow(ctx, albumPaths(input.album), { mode: "tag", what, actor: input.user, target: `album:${input.album.id}` }) };
    },

    async "untag-album"(input) {
      const ctx = makeContext(input);
      const what = `"${input.album.title}"`;
      return { message: await tagNow(ctx, albumPaths(input.album), { mode: "restore", what, actor: input.user, target: `album:${input.album.id}` }) };
    },

    async "tag-artist"(input) {
      const ctx = makeContext(input);
      if (ctx.settingsProblem) return { message: `${ctx.settingsProblem} Nothing was tagged.` };
      // Reads the Library first, so a fresh install finds the artist's files.
      const index = await libraryIndex(ctx, 10 * 60_000, { priority: true });
      return { message: await tagNow(ctx, artistFiles(index, input.artist), { mode: "tag", what: input.artist.name, actor: input.user, target: `artist:${input.artist.id}` }) };
    },
  },

  events: {
    async "download.finished"(input) {
      const ctx = makeContext(input);
      if (ctx.settings.enableFileWrites !== true || !input.track?.path) return;
      await enqueue(ctx, [input.track.path], { source: input.source });
      // Queued either way, so it's tagged once the settings are fixed.
      if (!ctx.settingsProblem) tagInBackground(ctx);
    },
  },

  async scheduled(input) {
    const ctx = makeContext(input);
    // Downloads Aurral cancelled while slskd couldn't be reached, within one
    // shared minute, counted in the run's own time below.
    const startedAt = Date.now();
    await retryCancellations(ctx).catch((error) => console.warn(`Couldn't retry cancelled downloads: ${error.message}`));
    const spentMs = Date.now() - startedAt;
    if (ctx.settingsProblem) log(`Scheduled tagging waits: ${ctx.settingsProblem}`);
    else if (ctx.settings.enableFileWrites === true) {
      // One pass at a time: a run that comes while one still works waits on it.
      scheduledPass ??= runScheduled(ctx, Math.max(0, (input.scheduleWorkMs ?? SCHEDULE_WORK_MS) - spentMs))
        .then((stats) => stats && log(`Scheduled tagging: ${describeStats(stats)}`))
        .catch((error) => console.warn(`Scheduled tagging stopped: ${error.message}`))
        .finally(() => {
          scheduledPass = null;
        });
      const callMs = Math.max(0, (input.scheduleCallMs ?? SCHEDULE_CALL_MS) - spentMs);
      let timer;
      await Promise.race([scheduledPass, new Promise((resolve) => (timer = setTimeout(resolve, callMs)))]);
      clearTimeout(timer);
    }
    await pruneCache(path.join(ctx.dataFolder, "mb-cache"), TTL.default).catch(() => {});
  },

  downloadSource: {
    search: (input) => searchTrack(makeContext(input), input.track, searchOptions(input)),
    searchAlbum: (input) => searchAlbum(makeContext(input), input.album, searchOptions(input)),
    download: (input) => startDownload(makeContext(input), input.result, "track"),
    downloadAlbum: (input) => startDownload(makeContext(input), input.result, "album"),
    status: (input) => downloadStatus(makeContext(input), input.id, input.directory),
    discard: (input) => discardDownload(makeContext(input), input.id),
  },
};
