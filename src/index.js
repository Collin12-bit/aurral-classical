import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { MusicBrainz, mbBaseUrl, TTL } from "./mb.js";
import { Wikimedia } from "./wikimedia.js";
import { ClassicalResolver } from "./resolver.js";
import { localNamesFrom, parseOrder, separatorFrom, slskdSettings } from "./settings.js";
import { Slskd } from "./slskd.js";
import { albumWorkLinks } from "./model/work-links.js";
import { setManualWork, suggestWorks } from "./model/manual-works.js";
import { discardDownload, downloadStatus, retryCancellations, searchAlbum, searchTrack, startDownload } from "./source.js";
import { applyRequest, requestTags } from "./tag-requests.js";
import { describeStats, enqueue, libraryIndex, runQueue, runScheduled } from "./tagger.js";
import { fillIdOf, fillPage, fillPageKey } from "./fill-page.js";
import { discardFill, planFill, startFill, undoAllFills, undoFills, writeFill } from "./fill-tags.js";
import { fillLibrary, fillQueue, fillsAutomatically } from "./auto-fill.js";
import { pruneCache } from "./store.js";
import { albumGroups } from "./model/album-groups.js";
import { playRecording, workAction, workPage } from "./model/work-pages.js";
import { homePage } from "./model/home-pages.js";
import { composerPage } from "./model/composer-pages.js";
import { goToWork } from "./model/go-to-work.js";
import { artistSection, personPage } from "./model/people-pages.js";
import { searchResults } from "./model/search.js";
import { ADMIN_PAGE, adminAction, adminPage } from "./model/admin-page.js";
import { hostHas, parsePageKey } from "./model/page-keys.js";
import { PAGE_ACTIONS } from "./page-actions.js";
import { PRIORITY, requestAlbumScan } from "./model/album-scan.js";
import { canCrawl, requestModelSync } from "./model/crawl.js";
import { noteTrouble, readTrouble, unreadableRecords } from "./state-check.js";
import { IDENTIFY, RULES } from "./model/identify-queue.js";
import { albumMatchResult, runModelJobs } from "./model/runtime.js";
import { randomUUID } from "node:crypto";

const BACKGROUND_BUDGET_MS = 4 * 60_000; // the process stops 5 idle minutes after a call
const ACTION_BUDGET_MS = 25 * 60_000; // a background action has 30 minutes
// Tag as classical looks up that long, and writes in the rest.
const LOOK_UP_MS = 20 * 60_000;
// A foreground action has 2 minutes; the album is read again within one.
const SET_WORK_BUDGET_MS = 60_000;
// Fill in classical tags opens its page after this long, and looks the rest
// of the album up behind it.
const FILL_WAIT_MS = 20_000;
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
  const resolver = new ClassicalResolver(mb, { log, separator: separatorFrom(settings), order, localNames: localNamesFrom(settings) });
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
    wikimedia: new Wikimedia({ fetchImpl }),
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
      if (fillsAutomatically(ctx.settings)) {
        const filled = await fillQueue(ctx, BACKGROUND_BUDGET_MS);
        if (filled) log(`Fill in: ${filled}`);
        continue;
      }
      const stats = await runQueue(ctx, BACKGROUND_BUDGET_MS);
      if (stats && (stats.tagged || stats.failed)) log(`Tagging: ${describeStats(stats)}`);
    } while (again);
  })()
    .catch((error) => console.warn(`Tagging stopped: ${error.message}`))
    .finally(() => {
      background = null;
    });
}

// The classical catalogue's work (album scans, the library crawl and
// MusicBrainz lookups) runs on a worker thread: its synchronous SQLite and
// tag reading never holds up this thread, where album pages have 5 seconds.
// The worker opens the catalogue itself (SQLite's WAL lets pages read
// meanwhile) and builds its own MusicBrainz client, which shares the
// plugin's 1-request-a-second limit through its lock file. One run at a
// time in this process; a later run waits for the one before it.
let modelRun = null;
export function modelJobs(ctx, options) {
  const run = (modelRun || Promise.resolve())
    .catch(() => {})
    .then(() => modelJobsWorker(ctx, options))
    .then(
      () => noteTrouble(ctx, null),
      async (error) => {
        await noteTrouble(ctx, error);
        throw error;
      },
    );
  const tracked = run.finally(() => {
    if (modelRun === tracked) modelRun = null;
  });
  // Whoever started the run hears how it went; this copy only tracks it.
  tracked.catch(() => {});
  modelRun = tracked;
  return run;
}
export async function waitForModel() {
  while (modelRun || modelAgain) await (modelRun || new Promise((resolve) => setImmediate(resolve)));
}
// `until`, a time, rather than `budgetMs`: a run that waited for another
// still ends when its call's time is up.
function modelJobsWorker(ctx, { until, ...options }) {
  if (until != null) options.budgetMs = until - Date.now();
  if (!(options.budgetMs > 0)) return Promise.resolve();
  const input = { settings: ctx.settings, dataFolder: ctx.dataFolder, libraryFolder: ctx.libraryFolder, api: ctx.api };
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { classicalModelJobs: { input, options } } });
    worker.once("message", (message) => (message?.error ? reject(new Error(message.error)) : resolve()));
    worker.once("error", reject);
    worker.once("exit", (code) => (code ? reject(new Error(`Classical model worker stopped (${code})`)) : resolve()));
  });
}
// An album page asked for a scan: work it now, in the background. A run
// already going picks the request up between its jobs, and one more run
// follows it in case it ends first.
let modelAgain = false;
function modelInBackground(ctx) {
  if (modelRun) {
    modelAgain = true;
    return;
  }
  (async () => {
    do {
      modelAgain = false;
      await modelJobs(ctx, { budgetMs: BACKGROUND_BUDGET_MS });
    } while (modelAgain);
  })().catch((error) => {
    modelAgain = false;
    log(`Classical model unavailable: ${error.message}`);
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
  const planned = await requestTags(ctx, paths, { ...options, until: Date.now() + LOOK_UP_MS });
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
  return { manual: input.manual === true || typed !== "", typed: typed || null, upgrade: input.upgrade ?? null };
}

// A change the catalogue was too busy to take is left for the model worker.
// For someone waiting: MusicBrainz answers them before the background work.
const waitingContext = (input) => {
  const ctx = makeContext(input);
  ctx.mb.throttle.ahead = true;
  return ctx;
};
// Searches go by names in English, whatever the Names setting says.
const searchContext = (input) => {
  const ctx = waitingContext(input);
  return { ...ctx, resolver: ctx.resolver.inEnglish() };
};

const workWriter = (input) => ({ startWorker: () => modelInBackground(makeContext(input)) });

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
function requireAdmin(input) {
  if (input.user?.role !== "admin") throw new Error("Only an admin can do this");
}

export default {
  async test(input) {
    const ctx = makeContext(input);
    if (ctx.settingsProblem) throw new Error(`${ctx.settingsProblem} Downloads still work; tagging waits until it's fixed.`);
    const unreadable = await unreadableRecords(ctx);
    if (unreadable.length) throw new Error(unreadable.join(" ").slice(0, 500));
    const trouble = await readTrouble(ctx);
    if (trouble) throw new Error(`By work: the plugin's background work stopped with: ${trouble.message}`.slice(0, 500));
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
    parts.push(
      fillsAutomatically(ctx.settings)
        ? "blank classical tags are filled in automatically, and tags with a value stay as they are"
        : ctx.settings.enableFileWrites === true
          ? "new downloads are tagged automatically"
          : "new downloads aren't tagged automatically",
    );
    if (!canCrawl(ctx)) parts.push("turn on Aurral API access so By work covers albums before they're opened");
    return { message: parts.join(". ").slice(0, 500) };
  },

  // An album's By work tab, from the classical catalogue.
  albumGroups: (input) => albumGroups(input, { startWorker: () => modelInBackground(makeContext(input)), log }),

  // A work's pages (`works/<workId>`), a composer's (`composers/<id>`), a
  // performer's (`people/<id>`), the home page and its lists, the admin page
  // (`admin`), and an album's blank tags to fill in (`fill/<request>`).
  page(input) {
    if (fillIdOf(input?.page)) return fillPage(input, { declared: PAGE_ACTIONS });
    if (input?.page === ADMIN_PAGE) return adminPage(input, { declared: PAGE_ACTIONS });
    const key = parsePageKey(input?.page);
    if (key?.composerId) return composerPage(input);
    if (key?.personId) return personPage(input, { declared: PAGE_ACTIONS });
    if (key && !key.workId) return homePage(input);
    return workPage(input, { declared: PAGE_ACTIONS });
  },

  // A composer's works and a performer's recordings, on their Aurral artist page.
  sections: { artist: (input) => artistSection(input) },

  // Works, composers and performers in Aurral's search.
  search: (input) => searchResults(input),

  // Works to suggest while Set classical work… is typed in.
  suggest: {
    "classical-set-work": (input) => suggestWorks(waitingContext(input), input),
  },

  actions: {
    async "tag-album"(input) {
      requireAdmin(input);
      const ctx = waitingContext(input);
      if (ctx.settingsProblem) return { message: `${ctx.settingsProblem} Nothing was tagged.` };
      const what = `"${input.album.title}"`;
      return { message: await tagNow(ctx, albumPaths(input.album), { mode: "tag", what, actor: input.user, target: `album:${input.album.id}` }) };
    },

    async "untag-album"(input) {
      requireAdmin(input);
      const ctx = waitingContext(input);
      const what = `"${input.album.title}"`;
      return { message: await tagNow(ctx, albumPaths(input.album), { mode: "restore", what, actor: input.user, target: `album:${input.album.id}` }) };
    },

    // Looks up the album's blank classical tags and opens a page of what
    // would be written; that page's buttons write or discard it.
    async "classical-fill"(input) {
      requireAdmin(input);
      if (!hostHas(input, "pages") || !hostHas(input, "actionResults")) return { message: "This Aurral can't show what would be written. Update Aurral to fill in classical tags." };
      const ctx = waitingContext(input);
      if (!albumPaths(input.album).length) return { message: `No files in "${input.album.title}"` };
      const request = await startFill(ctx, input.album);
      const looking = planFill(ctx, request.id, Date.now() + BACKGROUND_BUDGET_MS);
      looking.catch((error) => console.warn(`Looking up blank tags stopped: ${error.message}`));
      let timer;
      await Promise.race([looking, new Promise((resolve) => (timer = setTimeout(resolve, FILL_WAIT_MS)))]).finally(() => clearTimeout(timer));
      return { destination: { type: "page", page: fillPageKey(request.id) } };
    },
    // "Write these tags" writes; "Keep looking" goes on with the lookups;
    // "Undo all", on the admin page, clears everything ever filled in.
    async "classical-fill-step"(input) {
      requireAdmin(input);
      if (input.payload?.undoAll === true) {
        const ctx = makeContext(input);
        if (fillsAutomatically(ctx.settings)) return { message: "Turn off Fill in missing tags automatically in the plugin's settings first, or they'd be filled in again. Nothing was changed." };
        return { message: await undoAllFills(ctx, Date.now() + ACTION_BUDGET_MS), refresh: "page" };
      }
      if (input.payload?.write === true) return { message: await writeFill(makeContext(input), fillIdOf(input.page)), refresh: "page" };
      const request = await planFill(waitingContext(input), fillIdOf(input.page), Date.now() + ACTION_BUDGET_MS);
      if (!request) throw new Error("These lookups are gone. Choose Fill in classical tags again.");
      const looked = `Looked up ${request.files.length} of ${plural(request.tracks.length, "track")}.`;
      return { message: request.unreachable ? `${looked} MusicBrainz couldn't be reached.` : looked, refresh: "page" };
    },
    async "classical-fill-discard"(input) {
      requireAdmin(input);
      await discardFill(makeContext(input), fillIdOf(input.page));
      return { message: "Discarded. No tags were written.", destination: { type: "page", page: "home" } };
    },

    // Clears what was filled in, and only that.
    async "classical-fill-undo"(input) {
      requireAdmin(input);
      return { message: await undoFills(makeContext(input), albumPaths(input.album), `"${input.album.title}"`) };
    },

    // Reads this album's files again now, groups it, and looks its unplaced
    // classical tracks up on MusicBrainz (one request a second on public
    // MusicBrainz); the rest of the Library follows in the background.
    async "classical-rescan"(input) {
      requireAdmin(input);
      const ctx = makeContext(input);
      const key = `${IDENTIFY}:${RULES}:manual:${input.album.id}:${randomUUID()}`;
      await requestAlbumScan(ctx, input.album, { priority: PRIORITY.action, force: true, match: key });
      if (canCrawl(ctx)) await requestModelSync(ctx);
      await modelJobs(ctx, { budgetMs: ACTION_BUDGET_MS, minPriority: PRIORITY.action, crawl: false });
      modelInBackground(ctx);
      const result = await albumMatchResult(ctx, key);
      const works =
        result?.state !== "done"
          ? "Still looking it up on MusicBrainz in the background: reload it in a few minutes."
          : result.matched > 0
            ? `Matched ${plural(result.matched, "more work")} from tags, titles and MusicBrainz. Reload the album to see it By work.`
            : "Reload the album to see it By work. Its tags, titles and MusicBrainz found no more works to group.";
      const library = canCrawl(ctx) ? "" : " Turn on Aurral API access for the plugin so the rest of the Library is read too.";
      return { message: `Rescanned "${input.album.title}". ${works}${library}`.slice(0, 500) };
    },

    // Puts the chosen tracks in a work named by hand, kept by the plugin
    // (not written to the files), and reads their album again for it.
    async "classical-set-work"(input) {
      requireAdmin(input);
      const ctx = makeContext(input);
      const message = await setManualWork(ctx, input, {
        scan: async () => {
          await modelJobs(ctx, { budgetMs: SET_WORK_BUDGET_MS, minPriority: PRIORITY.action, crawl: false });
          modelInBackground(ctx);
        },
      });
      return { message };
    },

    // Opens the page of the work a track plays.
    "classical-go-to-work": (input) => goToWork(input),

    // A dialog of links to the album's release and works on MusicBrainz.
    "classical-work-links": (input) => albumWorkLinks(input),

    // Opens the admin page: what the catalogue holds and what its rules
    // decided, with the admin's overrides.
    async "classical-admin"(input) {
      requireAdmin(input);
      if (!hostHas(input, "pages")) return { message: "This Aurral has no plugin pages. Update Aurral to see the classical catalogue." };
      return { destination: { type: "page", page: ADMIN_PAGE } };
    },

    // A work page's buttons: Play on a recording, the listener's favourite and recording, and
    // the admin's default (src/page-actions.js).
    "work-play": (input) => playRecording(input),
    "work-favourite": (input) => workAction(input, "favourite", true, workWriter(input)),
    "work-unfavourite": (input) => workAction(input, "favourite", false, workWriter(input)),
    "work-pick": (input) => workAction(input, "pick", input.payload?.clear !== true, workWriter(input)),
    "work-default": (input) => workAction(input, "admin-pick", input.payload?.clear !== true, workWriter(input)),

    // The admin page's buttons.
    "classical-album-state": (input) => adminAction(input, "album-state", workWriter(input)),
    "classical-album-rescan": (input) => adminAction(input, "album-rescan", workWriter(input)),
    "classical-conductor-tags": (input) => adminAction(input, "conductor-tags", workWriter(input)),

    async "tag-artist"(input) {
      requireAdmin(input);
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
      // The next scheduled run reads the Library again for the catalogue.
      if (canCrawl(ctx)) await requestModelSync(ctx).catch((error) => log(`Classical model unavailable: ${error.message}`));
      const fills = fillsAutomatically(ctx.settings);
      if ((!fills && ctx.settings.enableFileWrites !== true) || !input.track?.path) return;
      await enqueue(ctx, [input.track.path], { source: input.source });
      // Queued either way, so it's tagged once the settings are fixed. The
      // artist tag's settings don't matter to filling in, which never writes it.
      if (fills || !ctx.settingsProblem) tagInBackground(ctx);
    },
  },

  async scheduled(input) {
    const ctx = makeContext(input);
    // Downloads Aurral cancelled while slskd couldn't be reached, within one
    // shared minute, counted in the run's own time below.
    const startedAt = Date.now();
    await retryCancellations(ctx).catch((error) => console.warn(`Couldn't retry cancelled downloads: ${error.message}`));
    const spentMs = Date.now() - startedAt;
    const workMs = Math.max(0, (input.scheduleWorkMs ?? SCHEDULE_WORK_MS) - spentMs);
    // The classical catalogue on its worker thread, beside tagging: album
    // scans, the library crawl when one is due, MusicBrainz lookups. Its
    // failures never stop tagging or the download source.
    const model = modelJobs(ctx, { until: Date.now() + workMs }).catch((error) => log(`Classical model unavailable: ${error.message}`));
    // One pass at a time: a run that comes while one still works waits on it.
    if (fillsAutomatically(ctx.settings)) {
      scheduledPass ??= fillLibrary(ctx, workMs)
        .then((filled) => filled && log(`Scheduled fill in: ${filled}`))
        .catch((error) => console.warn(`Scheduled fill in stopped: ${error.message}`))
        .finally(() => {
          scheduledPass = null;
        });
    } else if (ctx.settingsProblem) log(`Scheduled tagging waits: ${ctx.settingsProblem}`);
    else if (ctx.settings.enableFileWrites === true) {
      scheduledPass ??= runScheduled(ctx, workMs)
        .then((stats) => stats && log(`Scheduled tagging: ${describeStats(stats)}`))
        .catch((error) => console.warn(`Scheduled tagging stopped: ${error.message}`))
        .finally(() => {
          scheduledPass = null;
        });
    }
    const callMs = Math.max(0, (input.scheduleCallMs ?? SCHEDULE_CALL_MS) - spentMs);
    let timer;
    await Promise.race([
      Promise.all([scheduledPass, model]),
      new Promise((resolve) => (timer = setTimeout(resolve, callMs))),
    ]);
    clearTimeout(timer);
    await pruneCache(path.join(ctx.dataFolder, "mb-cache"), TTL.default).catch(() => {});
  },

  downloadSource: {
    search: (input) => searchTrack(searchContext(input), input.track, searchOptions(input)),
    searchAlbum: (input) => searchAlbum(searchContext(input), input.album, searchOptions(input)),
    download: (input) => startDownload(searchContext(input), input.result, "track"),
    downloadAlbum: (input) => startDownload(searchContext(input), input.result, "album"),
    status: (input) => downloadStatus(searchContext(input), input.id, input.directory),
    discard: (input) => discardDownload(searchContext(input), input.id),
  },
};

if (!isMainThread && workerData?.classicalModelJobs) {
  const { input, options } = workerData.classicalModelJobs;
  runModelJobs(makeContext(input), options).then(
    () => parentPort.postMessage({}),
    (error) => parentPort.postMessage({ error: error?.message || String(error) }),
  );
}
