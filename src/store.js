// Files in dataFolder. Aurral runs a copy of the plugin in each of its
// processes (the app, the downloads worker, the maintenance worker), so
// anything shared goes through files, written atomically, and locks are
// directories (mkdir is atomic).
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

// `durable`: on the disk, not only handed to it, before the file is replaced,
// so a crash or a power cut can't leave it empty or cut short.
export async function writeJson(file, value, { durable = false } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value), { flush: durable });
  await fs.rename(temp, file);
}

// What the plugin can't work out again (a file's original tags, works set by
// hand). readJson reads a damaged file as empty, and the next save would put
// that over what is still in it; this keeps a copy and stops instead.
export class DamagedState extends Error {}
export async function readState(file, fallback) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw new DamagedState(`${path.basename(file)} in the plugin's data folder can't be read (${error.code || error.message}).`);
  }
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object") return value;
  } catch {}
  await fs.copyFile(file, `${file}.damaged`, fs.constants.COPYFILE_EXCL).catch(() => {});
  throw new DamagedState(`${path.basename(file)} in the plugin's data folder is damaged. Put back a copy from a backup, or delete it to start it again.`);
}

// A record for each of many files, which has to be on the disk before the file
// itself is changed. The whole of it is many megabytes in a large Library, so
// what changes is added to a log beside it, a line each, and `save` puts the
// two together. `entries` is the record itself; whoever changes a value in
// place sets `dirty`.
const logOf = (file) => file.replace(/\.json$/, ".log");
export class Ledger {
  constructor(file, entries, dirty) {
    this.file = file;
    this.entries = entries;
    this.dirty = dirty;
    this.last = Promise.resolve();
  }

  // The log is read first: one that `save` puts away meanwhile is then in the
  // file, and reading it twice changes nothing.
  static async open(file) {
    const log = await fs.readFile(logOf(file), "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw new DamagedState(`${path.basename(logOf(file))} in the plugin's data folder can't be read (${error.code || error.message}).`);
    });
    const entries = await readState(file, {});
    for (const line of log.split("\n")) {
      let change;
      try {
        change = JSON.parse(line);
      } catch {
        // Cut short by a crash, before what it was for was done.
        continue;
      }
      if (change.value === undefined) delete entries[change.key];
      else entries[change.key] = change.value;
    }
    return new Ledger(file, entries, log !== "");
  }

  // Sets each [key, value], or deletes it where the value is undefined. On
  // the disk once this resolves.
  put(changes) {
    for (const [key, value] of changes) {
      if (value === undefined) delete this.entries[key];
      else this.entries[key] = value;
    }
    this.dirty = true;
    const lines = changes.map(([key, value]) => `\n${JSON.stringify({ key, value })}`).join("");
    return this.inOrder(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.appendFile(logOf(this.file), lines, { flush: true });
    });
  }

  save() {
    return this.inOrder(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await writeJson(this.file, this.entries, { durable: true });
        await fs.rm(logOf(this.file), { force: true });
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
  }

  inOrder(write) {
    const run = this.last.then(write);
    this.last = run.catch(() => {});
    return run;
  }
}
// Changes with the record, for whoever reads it again only then.
export async function ledgerStamp(file) {
  const stats = await Promise.all([file, logOf(file)].map((name) => fs.stat(name).catch(() => null)));
  return stats.map((stat) => (stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : "")).join("|");
}

// A lock held by one process at a time. `staleMs` frees a lock whose holder
// died: the holder refreshes the directory's mtime while it works.
const isStale = async (dir, staleMs) => {
  const stat = await fs.stat(dir).catch(() => null);
  return !stat || Date.now() - stat.mtimeMs >= staleMs;
};
const made = (dir) =>
  fs.mkdir(dir).then(
    () => true,
    (error) => {
      if (error.code === "EEXIST") return false;
      throw error;
    },
  );
export async function tryLock(dir, staleMs) {
  if (!(await made(dir))) {
    if (!(await isStale(dir, staleMs))) return null;
    // One process at a time clears a dead lock and looks again first: two
    // that found it dead together would each delete the other's new one.
    const clearing = `${dir}.clearing`;
    if (!(await made(clearing))) {
      if (await isStale(clearing, staleMs)) await fs.rm(clearing, { recursive: true, force: true });
      return null;
    }
    try {
      if (!(await isStale(dir, staleMs))) return null;
      await fs.rm(dir, { recursive: true, force: true });
      if (!(await made(dir))) return null;
    } finally {
      await fs.rm(clearing, { recursive: true, force: true }).catch(() => {});
    }
  }
  // Says whose lock it is, for a holder that was held up so long that another
  // process took the lock over: it doesn't release that one's.
  const owner = path.join(dir, randomUUID());
  const marked = await fs.writeFile(owner, "").then(() => true, () => false);
  let released = false;
  return {
    async touch() {
      if (released) return;
      const now = new Date();
      await fs.utimes(dir, now, now).catch(() => {});
    },
    async release() {
      released = true;
      const lost = marked && await fs.stat(owner).then(() => false, (error) => error.code === "ENOENT");
      if (!lost) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function withLock(dir, staleMs, run, { waitMs = 30_000 } = {}) {
  const until = Date.now() + waitMs;
  for (;;) {
    const lock = await tryLock(dir, staleMs);
    if (lock) {
      try {
        return await run(lock);
      } finally {
        await lock.release();
      }
    }
    if (Date.now() > until) throw new Error(`Timed out waiting for ${path.basename(dir)}`);
    await sleep(50 + Math.random() * 100);
  }
}

// How long after its last request a person's lookup still counts as going on,
// and how long one background request waits for it.
const AHEAD_MS = 2500;
const YIELD_MS = 15_000;

// One request per interval across every process of the plugin.
export class Throttle {
  constructor(folder, intervalMs) {
    this.lockDir = path.join(folder, "mb-throttle.lock");
    this.stateFile = path.join(folder, "mb-throttle.json");
    this.aheadFile = path.join(folder, "mb-throttle.ahead");
    this.intervalMs = intervalMs;
    // Set for someone waiting for an answer: background requests let theirs
    // go first, in every process.
    this.ahead = false;
  }

  // Lets the requests of someone who waits go first, though not for ever: a
  // person's lookups can take many minutes too.
  async giveWay(waitMs) {
    const until = Date.now() + Math.min(YIELD_MS, waitMs / 2);
    for (;;) {
      const at = (await fs.stat(this.aheadFile).catch(() => null))?.mtimeMs ?? 0;
      if (Date.now() - at >= AHEAD_MS || Date.now() >= until) return;
      await sleep(100);
    }
  }

  async run(dispatch, { waitMs = 120_000 } = {}) {
    if (!this.intervalMs) return dispatch();
    const started = Date.now();
    let marking = null;
    if (this.ahead) {
      const mark = () => fs.writeFile(this.aheadFile, "").catch(() => {});
      await mark();
      marking = setInterval(mark, AHEAD_MS / 2);
    } else await this.giveWay(waitMs);
    try {
      // Hold the cross-process rate lock through actual dispatch. Reserving future
      // slots and sleeping after release lets late clients bunch up under load.
      return await withLock(this.lockDir, 120_000, async () => {
        const state = await readJson(this.stateFile, { next: 0 });
        const wait = (Number(state.next) || 0) - Date.now();
        if (wait > 0) await sleep(wait);
        await writeJson(this.stateFile, { next: Date.now() + this.intervalMs });
        try { return await dispatch(); }
        finally { await writeJson(this.stateFile, { next: Date.now() + this.intervalMs }); }
      }, { waitMs: Math.max(Math.min(1000, waitMs), waitMs - (Date.now() - started)) });
    } finally {
      clearInterval(marking);
    }
  }
}

// One JSON file per entry, so processes never fight over one big file.
export class FileCache {
  constructor(folder) {
    this.folder = folder;
  }

  file(key) {
    const hash = createHash("sha1").update(key).digest("hex");
    return path.join(this.folder, hash.slice(0, 2), `${hash}.json`);
  }

  async get(key, ttlMs) {
    const entry = await readJson(this.file(key), null);
    if (!entry || Date.now() - entry.time > ttlMs) return null;
    return entry.value;
  }

  async set(key, value) {
    await writeJson(this.file(key), { time: Date.now(), key, value }).catch(() => {});
  }
}

// Deletes cache files older than maxAgeMs, at most once a day.
export async function pruneCache(folder, maxAgeMs) {
  const stamp = path.join(folder, ".pruned");
  const last = (await fs.stat(stamp).catch(() => null))?.mtimeMs ?? 0;
  if (Date.now() - last < 24 * 60 * 60_000) return 0;
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(stamp, "");
  let removed = 0;
  for (const dir of await fs.readdir(folder).catch(() => [])) {
    const sub = path.join(folder, dir);
    for (const name of await fs.readdir(sub).catch(() => [])) {
      const file = path.join(sub, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > maxAgeMs) {
        await fs.rm(file, { force: true });
        removed++;
      }
    }
  }
  return removed;
}
