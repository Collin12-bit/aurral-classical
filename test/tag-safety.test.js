// What tagging does when something goes wrong on the way: MusicBrainz leaves
// a lookup out, a file is replaced meanwhile, the plugin's own records are
// damaged, or someone edited the tags since.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import plugin, { makeContext, waitForBackgroundTagging } from "../src/index.js";
import { DamagedState, Ledger, readState, tryLock } from "../src/store.js";
import { FileChanged, readTags, readValues, writeTags } from "../src/tags.js";
import { enqueue, readProcessed, runQueue, runScheduled } from "../src/tagger.js";
import { baseSettings, copyFixture, EXPECTED_ARTIST, fakeFetch, MB, RECORDING, symphonyEntities, tempFolders } from "./helpers.js";

let folders;
const realFetch = globalThis.fetch;
beforeEach(async () => {
  folders = await tempFolders();
  globalThis.fetch = fakeFetch({ entities: symphonyEntities() });
});
afterEach(async () => {
  await waitForBackgroundTagging();
  globalThis.fetch = realFetch;
  await fs.rm(folders.root, { recursive: true, force: true });
});

const input = (extra = {}) => ({ settings: baseSettings, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 1, role: "admin" }, ...extra });
const quick = (extra) => {
  const ctx = makeContext(input(extra));
  ctx.mb.retryWaitMs = 1;
  return ctx;
};
const album = (...files) => ({ album: { id: 1, title: "X", tracks: files.map((file) => ({ path: file })) } });
const inLibrary = (name, fixture = `sine${path.extname(name)}`) => copyFixture(fixture, path.join(folders.libraryFolder, name));
const dataFile = (name) => path.join(folders.dataFolder, name);
const originals = async () => JSON.parse(await fs.readFile(dataFile("originals.json"), "utf8"));

// MusicBrainz with some of its answers missing: `broken(url)` ones are 503s.
function partlyDown(broken, entities = symphonyEntities()) {
  const whole = fakeFetch({ entities });
  const state = { broken };
  globalThis.fetch = async (url, init) => (state.broken?.(String(url)) ? new Response("", { status: 503 }) : whole(url, init));
  return state;
}

test("a work MusicBrainz didn't answer for is asked again, not kept as no composer", async () => {
  const mb = partlyDown((url) => url.includes("/work/"));
  const file = await inLibrary("x.flac");
  const before = await fs.readFile(file);
  const ctx = quick();
  await enqueue(ctx, [file]);
  assert.equal((await runQueue(ctx, 5000)).left, 1, "still queued");
  assert.deepEqual(await fs.readFile(file), before);
  assert.deepEqual(await readProcessed(ctx), {}, "nothing is kept of it");

  mb.broken = null;
  assert.equal((await runQueue(quick(), 5000)).tagged, 1);
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("a name MusicBrainz didn't answer for is never written in its own language instead", async () => {
  const mb = partlyDown((url) => url.includes("/artist/bpo"));
  const [first, second] = [await inLibrary("a/1.flac"), await inLibrary("a/2.flac")];
  assert.equal((await runScheduled(quick(), 5000)).tagged, 0);
  const said = await plugin.actions["tag-album"]({ ...input(album(first, second)), settings: { ...baseSettings } }).catch((error) => error);
  assert.match(said.message, /2 skipped \(MusicBrainz didn't answer for all of it: try again later\)/);
  assert.equal(readTags(first).artist, "Berliner Philharmoniker, Herbert von Karajan");
  mb.broken = null;
  assert.equal((await runScheduled(quick(), 5000)).tagged, 2);
  assert.equal(readTags(second).artist, EXPECTED_ARTIST);
});

test("one lookup that keeps failing doesn't hold up the files after it", async () => {
  const other = randomUUID();
  const entities = { ...symphonyEntities(), ...Object.fromEntries(Object.entries(symphonyEntities(other)).filter(([key]) => key.startsWith("recording:"))) };
  entities[`recording:${other}`].relations = [{ type: "performance", "target-type": "work", direction: "forward", work: { id: "broken" } }];
  partlyDown((url) => url.includes("/work/broken"), entities);
  const [first, second] = [await inLibrary("1.flac"), await inLibrary("2.flac")];
  await withRecording(first, other);
  const ctx = quick();
  await enqueue(ctx, [first, second]);
  const stats = await runQueue(ctx, 5000);
  assert.deepEqual([stats.tagged, stats.left], [1, 1]);
  assert.equal(readTags(second).artist, EXPECTED_ARTIST);
});

async function withRecording(file, id) {
  const { File, TagTypes } = await import("node-taglib-sharp");
  const audio = File.createFromPath(file);
  audio.getTag(TagTypes.Xiph, false).setFieldAsStrings("MUSICBRAINZ_TRACKID", id);
  audio.save();
  audio.dispose();
  assert.equal(readTags(file).recordingMbid, id);
}

test("a file 3.0.1 kept as having no composer is looked up once more if its genre is classical", async () => {
  const { File } = await import("node-taglib-sharp");
  const [classical, plain] = [await inLibrary("1.flac"), await inLibrary("2.flac")];
  for (const [file, genres] of [[classical, ["Classical"]], [plain, []]]) {
    const audio = File.createFromPath(file);
    audio.tag.genres = genres;
    audio.save();
    audio.dispose();
  }
  const records = {};
  for (const file of [classical, plain]) {
    const stat = await fs.stat(file);
    records[await fs.realpath(file)] = { mtimeMs: Math.round(stat.mtimeMs), size: stat.size, status: "skipped", reason: "no composer", recording: RECORDING };
  }
  await fs.writeFile(dataFile("processed.json"), JSON.stringify(records));
  assert.equal((await runScheduled(quick(), 5000)).tagged, 1);
  assert.equal(readTags(classical).artist, EXPECTED_ARTIST);
  assert.equal(readTags(plain).artist, "Berliner Philharmoniker, Herbert von Karajan");
  assert.equal((await runScheduled(quick(), 5000)).found, 0, "once");
});

test("a mirror's error page or an answer cut short is no answer, and stops only that file", async () => {
  for (const body of ["<html>Bad gateway</html>", '{"id": "mvt1", "tit']) {
    const whole = fakeFetch({ entities: symphonyEntities() });
    let calls = 0;
    const ctx = quick({ dataFolder: dataFile(randomUUID()) });
    ctx.mb.fetch = async (url, init) => (String(url).includes("/work/mvt1") ? (calls++, new Response(body, { status: 200 })) : whole(url, init));
    assert.equal(await ctx.mb.get("work", "mvt1", "artist-rels"), null);
    assert.equal(ctx.mb.lastResult, "failed");
    assert.equal(ctx.mb.unanswered, 1);
    assert.equal(calls, 4, "tried again first");
    assert.equal((await ctx.mb.get("work", "sym5", "artist-rels")).id, "sym5");
  }
});

test("an ID that isn't one is an answer, not an outage", async () => {
  const ctx = quick();
  ctx.mb.fetch = async () => new Response('{"error":"Invalid mbid."}', { status: 400 });
  for (let i = 0; i < 6; i++) assert.equal(await ctx.mb.get("artist", `not an id ${i}`), null);
  assert.deepEqual([ctx.mb.lastResult, ctx.mb.unanswered, ctx.mb.disabled], ["missing", 0, false]);
});

for (const name of ["originals.json", "fills.json", "excluded.json", "fill-excluded.json"])
  test(`a damaged ${name} stops tagging and is never written over`, async () => {
    const file = await inLibrary("x.flac");
    await fs.writeFile(dataFile(name), '{"/music/old.flac":{"artist":["Kept');
    const before = await fs.readFile(file);
    await assert.rejects(plugin.actions["tag-album"](input(album(file))), new RegExp(`${name.replace(".", "\\.")} in the plugin's data folder is damaged`));
    assert.deepEqual(await fs.readFile(file), before);
    for (const kept of [name, `${name}.damaged`]) assert.equal(await fs.readFile(dataFile(kept), "utf8"), '{"/music/old.flac":{"artist":["Kept');
    await fs.rm(dataFile(name));
    assert.match((await plugin.actions["tag-album"](input(album(file)))).message, /1 tagged/, "the lock was let go");
  });

test("readState tells a file that isn't there from one it can't read", async () => {
  assert.deepEqual(await readState(dataFile("none.json"), { a: 1 }), { a: 1 });
  for (const text of ["", "null", "[1,"]) {
    await fs.writeFile(dataFile("bad.json"), text);
    await assert.rejects(readState(dataFile("bad.json"), {}), DamagedState);
  }
  await fs.mkdir(dataFile("folder.json"));
  await assert.rejects(readState(dataFile("folder.json"), {}), DamagedState);
});

test("a ledger keeps what its log had when it stopped before saving", async () => {
  const file = dataFile("ledger.json");
  const ledger = await Ledger.open(file);
  await ledger.put([["a", 1], ["b", 2]]);
  await ledger.put([["a"], ["c", 3]]);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
  await fs.appendFile(dataFile("ledger.log"), '\n{"key":"d","val');
  const again = await Ledger.open(file);
  assert.deepEqual(again.entries, { b: 2, c: 3 });
  await again.put([["e", 5]]);
  assert.deepEqual((await Ledger.open(file)).entries, { b: 2, c: 3, e: 5 }, "a line after the broken one still counts");
  await again.save();
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { b: 2, c: 3, e: 5 });
  await assert.rejects(fs.stat(dataFile("ledger.log")), { code: "ENOENT" });
});

test("a file's originals are on the disk before it changes, and the whole record is written once a run", async () => {
  const files = [];
  for (let i = 0; i < 5; i++) files.push(await inLibrary(`${i}.flac`));
  const fsp = (await import("node:fs/promises")).default;
  const { rename } = fsp;
  let whole = 0;
  const seen = [];
  fsp.rename = async (from, to) => {
    if (String(to).endsWith("originals.json")) whole++;
    if (String(from).endsWith(".tagging")) seen.push((await Ledger.open(dataFile("originals.json"))).entries[to]?.artist);
    return rename(from, to);
  };
  try {
    await plugin.actions["tag-album"](input(album(...files)));
  } finally {
    fsp.rename = rename;
  }
  assert.deepEqual(seen, files.map(() => ["Berliner Philharmoniker, Herbert von Karajan"]));
  assert.equal(whole, 1);
  assert.equal(Object.keys(await originals()).length, 5);
});

test("a better file that arrives while one is being tagged stays, and a moved one doesn't come back", async () => {
  const fsp = (await import("node:fs/promises")).default;
  const { copyFile } = fsp;
  const file = await inLibrary("x.flac");
  const better = await fs.readFile(await inLibrary("better.flac"));
  const during = (change) => {
    fsp.copyFile = async (from, to, mode) => {
      await copyFile(from, to, mode);
      fsp.copyFile = copyFile;
      await change();
    };
  };
  try {
    const later = new Date(Date.now() + 5000);
    during(async () => (await fs.writeFile(file, better), await fs.utimes(file, later, later)));
    await assert.rejects(writeTags(file, { artist: ["New"] }), FileChanged);
    assert.deepEqual(await fs.readFile(file), better);

    const moved = path.join(folders.libraryFolder, "moved.flac");
    during(() => fs.rename(file, moved));
    await assert.rejects(writeTags(file, { artist: ["New"] }), FileChanged);
    assert.deepEqual((await fs.readdir(folders.libraryFolder)).sort(), ["better.flac", "moved.flac"], "no copy is left either");
  } finally {
    fsp.copyFile = copyFile;
  }
});

test("a file replaced between its lookup and its tagging waits, and leaves no originals behind", async () => {
  const file = await inLibrary("x.flac");
  const whole = globalThis.fetch;
  let replaced = false;
  globalThis.fetch = async (url, init) => {
    if (!replaced && String(url).startsWith(MB)) {
      replaced = true;
      const later = new Date(Date.now() + 5000);
      await fs.utimes(file, later, later);
    }
    return whole(url, init);
  };
  const ctx = quick();
  await enqueue(ctx, [file]);
  assert.equal((await runQueue(ctx, 5000)).left, 1);
  assert.deepEqual(await originals(), {});
  assert.equal((await runQueue(ctx, 5000)).tagged, 1);
});

for (const ext of ["flac", "mp3", "m4a", "opus"])
  test(`Remove classical tags keeps what someone edited since (${ext})`, async () => {
    const file = await inLibrary(`x.${ext}`);
    await writeTags(file, { composer: ["Own composer"], work: ["Own work"] });
    await plugin.actions["tag-album"](input(album(file)));
    await writeTags(file, { artist: ["My own; artist"], work: ["My own work"] });
    const { message } = await plugin.actions["untag-album"](input(album(file)));
    assert.match(message, /1 restored/);
    assert.match(message, /2 tags changed since left as they are/);
    const { artist, work, composer, workId } = readValues(file, ["artist", "work", "composer", "workId"]);
    assert.equal(artist.join("; "), "My own; artist");
    assert.deepEqual([work, composer, workId], [["My own work"], ["Own composer"], []]);
  });

test("a tag edited between two taggings is what Remove puts back", async () => {
  const file = await inLibrary("x.flac");
  await plugin.actions["tag-album"](input(album(file)));
  await writeTags(file, { artist: ["My own"] });
  await plugin.actions["tag-album"](input(album(file)));
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
  await plugin.actions["untag-album"](input(album(file)));
  assert.deepEqual(readValues(file, ["artist", "composer", "work"]), { artist: ["My own"], composer: [], work: [] });
});

test("Remove keeps an artist edited since 3.0.1 tagged the file, and restores the rest", async () => {
  const file = await inLibrary("x.flac");
  await plugin.actions["tag-album"](input(album(file)));
  const kept = await originals();
  for (const backup of Object.values(kept)) delete backup.wrote;
  await fs.writeFile(dataFile("originals.json"), JSON.stringify(kept));
  await writeTags(file, { artist: ["My own"] });
  await plugin.actions["untag-album"](input(album(file)));
  assert.deepEqual(readValues(file, ["artist", "composer", "work"]), { artist: ["My own"], composer: [], work: [] });
});

// `sine2` has other audio than `sine`.
async function otherAudio(file) {
  const bytes = await fs.readFile(file);
  bytes[bytes.length - 40] ^= 0xff;
  await fs.writeFile(file, bytes);
}

test("another file at a tagged file's path doesn't get that file's tags", async () => {
  const other = randomUUID();
  const file = await inLibrary("01.flac");
  await writeTags(file, { artist: ["First file's own"] });
  await plugin.actions["tag-album"](input(album(file)));
  await fs.rm(file);
  await inLibrary("01.flac");
  await withRecording(file, other);
  await otherAudio(file);
  const before = await fs.readFile(file);
  await plugin.actions["untag-album"](input(album(file)));
  assert.deepEqual(await fs.readFile(file), before);
});

test("files that took each other's names get their own tags back", async () => {
  const other = randomUUID();
  const entities = symphonyEntities();
  entities[`recording:${other}`] = { ...entities[`recording:${RECORDING}`], id: other };
  globalThis.fetch = fakeFetch({ entities });
  const [first, second] = [await inLibrary("01.flac"), await inLibrary("02.flac")];
  await withRecording(second, other);
  await otherAudio(second);
  await writeTags(first, { artist: ["First"] });
  await writeTags(second, { artist: ["Second"] });
  await plugin.actions["tag-album"](input(album(first, second)));
  const aside = path.join(folders.libraryFolder, "aside");
  await fs.rename(first, aside);
  await fs.rename(second, first);
  await fs.rename(aside, second);
  await plugin.actions["tag-album"](input(album(first, second)));
  await plugin.actions["untag-album"](input(album(first, second)));
  assert.deepEqual([readTags(first).artist, readTags(second).artist], ["Second", "First"]);
  assert.deepEqual(await originals(), {});
});

test("a file with the longest name a disk allows can be tagged", async () => {
  const file = await inLibrary(`${"é".repeat(125)}.flac`);
  assert.equal(Buffer.byteLength(path.basename(file)), 255);
  assert.match((await plugin.actions["tag-album"](input(album(file)))).message, /1 tagged/);
});

test("copies a crash left are cleared, and nothing else is", async () => {
  const file = await inLibrary("x.flac");
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  const uuid = randomUUID();
  const names = { [`.x.${uuid}.tagging`]: false, [`.aurral-classical-${uuid}.tagging`]: false, ".mine.tagging": true, [`y.${uuid}.tagging`]: true };
  const { clearDeadCopies } = await import("../src/tags.js");
  for (const name of Object.keys(names)) await fs.writeFile(path.join(folders.libraryFolder, name), "copy");
  await clearDeadCopies(folders.libraryFolder);
  assert.equal((await fs.readdir(folders.libraryFolder)).length, 5, "none while it may be in use");
  const fsp = (await import("node:fs/promises")).default;
  const { lstat } = fsp;
  fsp.lstat = async (name) => Object.assign(await lstat(name), { mtimeMs: old.getTime(), ctimeMs: old.getTime() });
  try {
    await clearDeadCopies(folders.libraryFolder);
  } finally {
    fsp.lstat = lstat;
  }
  assert.deepEqual((await fs.readdir(folders.libraryFolder)).sort(), [path.basename(file), ...Object.keys(names).filter((name) => names[name])].sort());
});

test("only one of many that find a dead lock gets it", async () => {
  for (let round = 0; round < 20; round++) {
    const dir = dataFile(`lock-${round}`);
    await fs.mkdir(dir);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(dir, old, old);
    const locks = (await Promise.all(Array.from({ length: 12 }, () => tryLock(dir, 30_000)))).filter(Boolean);
    assert.ok(locks.length <= 1, `${locks.length} hold it`);
    const lock = locks[0] ?? (await tryLock(dir, 30_000));
    assert.equal(await tryLock(dir, 30_000), null);
    await lock.release();
    await (await tryLock(dir, 30_000)).release();
  }
});

test("a lock taken over from a holder that was held up isn't released by it", async () => {
  const dir = dataFile("lock");
  const first = await tryLock(dir, 30_000);
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(dir, old, old);
  const second = await tryLock(dir, 30_000);
  assert.ok(second);
  await first.release();
  assert.equal(await tryLock(dir, 30_000), null, "the second still holds it");
  await second.release();
});

test("a file's own genre says it isn't classical however it is written", async () => {
  const { genreNames, ClassicalResolver } = await import("../src/resolver.js");
  const resolver = new ClassicalResolver({});
  for (const name of ["Hip-Hop", "hip hop", "Synthpop", "Trip-Hop", "Electropop"]) assert.equal(resolver.classifyGenres(genreNames({ genres: [{ name }] })), false, name);
  const { fileGenres } = await import("../src/tagger.js");
  assert.deepEqual([...fileGenres({ genres: ["Hip-Hop"] })], ["hip hop"]);
});
