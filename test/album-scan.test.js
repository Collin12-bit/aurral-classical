// One album at a time: an album page's request becomes a scan of that
// album's files, reconciled into the catalogue without touching the rest.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { copyFixture, tempFolders, json } from "./helpers.js";
import { writeTags } from "../src/tags.js";
import { tagAlbum, fifth } from "./library-album.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { renderAlbumPresentation } from "../src/model/presentation.js";
import { PRIORITY, albumFiles, enqueueAlbumScan, requestAlbumScan, scanFile, scanRoots } from "../src/model/album-scan.js";
import { runModelJobs } from "../src/model/runtime.js";

async function setup(t, extra = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null }, ...extra };
  const scan = async (album, options = {}) => {
    await requestAlbumScan(ctx, album, { priority: PRIORITY.action, ...options });
    await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  };
  const read = async (fn) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return fn(c);
    } finally {
      c.close();
    }
  };
  return { folders, ctx, scan, read };
}
const links = (c, albumId) =>
  c.db
    .prepare("SELECT id,core_id,state FROM track_link WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)=? ORDER BY core_id")
    .all(String(albumId))
    .map((row) => ({ ...row }));
const workTitles = (c, albumId) => (renderAlbumPresentation(c, albumId)?.groups || []).map((group) => group.title);

test("indexing one album leaves every other album's tracks and works as they were", async (t) => {
  const { folders, scan, read } = await setup(t);
  const a = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 1, ...fifth() });
  const pastoral = "Symphony No. 6 in F major, Op. 68";
  const b = await tagAlbum(path.join(folders.libraryFolder, "b"), {
    id: 2,
    title: "Pastoral",
    artist: "Wiener Philharmoniker",
    tracks: ["I. Allegro ma non troppo", "II. Andante molto mosso"].map((movement) => ({ title: `${pastoral}: ${movement}`, composer: ["Ludwig van Beethoven"], work: pastoral })),
  });
  await scan(a);
  const before = await read((c) => links(c, 1));
  assert.equal(before.length, 4);
  await scan(b);
  await read((c) => {
    assert.deepEqual(links(c, 1), before);
    assert.ok(links(c, 2).every((link) => link.state === "active"));
    assert.deepEqual(workTitles(c, 1), ["Symphony No. 5 in C minor, Op. 67"]);
    assert.deepEqual(workTitles(c, 2), [pastoral]);
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM album_source WHERE scanned_at IS NOT NULL").get().n, 2);
  });
});

test("a rescan keeps the same track links and the same works", async (t) => {
  const { folders, scan, read } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 3, ...fifth() });
  await scan(album);
  const before = await read((c) => ({ links: links(c, 3), works: c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all().map((row) => row.id) }));
  await scan(album, { force: true });
  await read((c) => {
    assert.deepEqual(links(c, 3), before.links);
    assert.deepEqual(c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all().map((row) => row.id), before.works);
    // History of earlier scans is not kept.
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM model_job WHERE type='album_scan'").get().n, 1);
  });
});

test("a track Aurral no longer lists on an album is retired from that album only", async (t) => {
  const { folders, scan, read } = await setup(t);
  const a = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 4, ...fifth() });
  const b = await tagAlbum(path.join(folders.libraryFolder, "b"), { id: 5, ...fifth() });
  await scan(a);
  await scan(b);
  await scan({ ...a, tracks: a.tracks.slice(0, 3) });
  await read((c) => {
    assert.deepEqual(links(c, 4).map((link) => link.state), ["active", "active", "active", "missing"]);
    assert.ok(links(c, 5).every((link) => link.state === "active"));
  });
});

test("an album removed from the Library is removed from the catalogue", async (t) => {
  const { folders, scan, read } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 6, ...fifth() });
  await scan(album);
  await read((c) => assert.ok(enqueueAlbumScan(c, { albumId: 6, files: [], remove: true })));
  await runModelJobs({ ...folders, settings: {}, log: () => {} }, { budgetMs: 60_000, crawl: false });
  await read((c) => {
    assert.ok(links(c, 6).every((link) => link.state === "missing"));
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM album_source WHERE album_id='6'").get().n, 0);
    assert.equal(renderAlbumPresentation(c, 6), null);
  });
});

test("an unchanged listing queues no scan; a changed one replaces a waiting scan", async (t) => {
  const { folders, scan, read } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 7, ...fifth() });
  await scan(album);
  await read((c) => {
    const files = albumFiles(album);
    assert.equal(enqueueAlbumScan(c, { albumId: 7, files }), null);
    const renamed = files.map((file, i) => (i ? file : { ...file, title: "Renamed" }));
    const first = enqueueAlbumScan(c, { albumId: 7, files: renamed });
    assert.ok(first);
    // The same listing again keeps the job and raises its priority.
    assert.equal(enqueueAlbumScan(c, { albumId: 7, files: renamed, priority: PRIORITY.opened }), first);
    assert.equal(JSON.parse(c.db.prepare("SELECT input FROM model_job WHERE id=?").get(first).input).priority, PRIORITY.opened);
    // A newer listing replaces it.
    const second = enqueueAlbumScan(c, { albumId: 7, files: renamed.map((file, i) => (i === 1 ? { ...file, title: "Renamed too" } : file)) });
    assert.notEqual(second, first);
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM model_job WHERE type='album_scan' AND state='queued'").get().n, 1);
  });
});

test("album page requests keep the highest priority, force and lookup asked for", async (t) => {
  const { folders, ctx } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 8, ...fifth() });
  await requestAlbumScan(ctx, album, { priority: PRIORITY.action, force: true, match: "album_identify:test" });
  await requestAlbumScan(ctx, album, { priority: PRIORITY.opened });
  const request = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "model", "requests", "album-8.json"), "utf8"));
  assert.equal(request.priority, PRIORITY.action);
  assert.equal(request.force, true);
  assert.equal(request.match, "album_identify:test");
});

test("files in Aurral's read-only folders are scanned and never written; files elsewhere are refused", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const readOnly = path.join(folders.root, "read-only");
  const elsewhere = path.join(folders.root, "elsewhere");
  const kept = await tagAlbum(path.join(readOnly, "fifth"), { id: 9, ...fifth() });
  const outside = await tagAlbum(path.join(elsewhere, "fifth"), { id: 10, ...fifth() });
  const bytes = await Promise.all(kept.tracks.map((track) => fs.readFile(track.path)));
  const calls = [];
  const ctx = {
    ...folders,
    settings: {},
    log: () => {},
    resolver: { resolve: async () => null },
    mb: { get: async () => null },
    api: { url: "http://aurral.test/api", key: "test-key" },
    fetch: async (url, init) => {
      calls.push([String(url), init.headers["X-Api-Key"]]);
      return json({ folders: [{ path: readOnly, readable: true, insideLibraryFolder: false, tracks: 4 }], scanning: false });
    },
  };
  assert.deepEqual(await scanRoots(ctx), [await fs.realpath(folders.libraryFolder), await fs.realpath(readOnly)]);
  assert.deepEqual(calls[0], ["http://aurral.test/api/library/files/read-only-folders", "test-key"]);
  for (const album of [kept, outside]) await requestAlbumScan(ctx, album, { priority: PRIORITY.action });
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    assert.equal(links(c, 9).filter((link) => link.state === "active").length, 4);
    assert.deepEqual(renderAlbumPresentation(c, 9).groups.map((group) => group.title), ["Symphony No. 5 in C minor, Op. 67"]);
    assert.equal(links(c, 10).length, 0);
    const job = c.db.prepare("SELECT progress FROM model_job WHERE type='album_scan' AND json_extract(input,'$.albumId')='10'").get();
    assert.match(JSON.parse(job.progress).errors[0].error, /outside the Library and read-only folders/);
  } finally {
    c.close();
  }
  for (const [i, track] of kept.tracks.entries()) assert.ok(bytes[i].equals(await fs.readFile(track.path)), "read-only file unchanged");
});

test("without Aurral's API the Library folder alone is scanned", async (t) => {
  const { ctx, folders } = await setup(t);
  assert.deepEqual(await scanRoots(ctx), [await fs.realpath(folders.libraryFolder)]);
  const logged = [];
  const failing = { ...ctx, api: { url: "http://aurral.test/api", key: "k" }, log: (line) => logged.push(line), fetch: async () => json({}, 500) };
  assert.deepEqual([...(await scanRoots(failing))], [await fs.realpath(folders.libraryFolder)]);
  assert.match(logged[0], /Library folder only/);
  assert.equal((await scanRoots(failing)).unknown, true);
  assert.equal((await scanRoots(ctx)).unknown, undefined);
});

test("when Aurral doesn't say which folders are read-only, a read-only album is scanned again later, not recorded empty", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const readOnly = path.join(folders.root, "read-only");
  const album = await tagAlbum(path.join(readOnly, "fifth"), { id: 11, ...fifth() });
  let answering = false;
  const ctx = {
    ...folders,
    settings: {},
    log: () => {},
    resolver: { resolve: async () => null },
    mb: { get: async () => null },
    api: { url: "http://aurral.test/api", key: "test-key" },
    fetch: async () => (answering ? json({ folders: [{ path: readOnly }], scanning: false }) : json({ error: "unauthorized" }, 401)),
  };
  await requestAlbumScan(ctx, album, { priority: PRIORITY.action });
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const read = async (fn) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return fn(c);
    } finally {
      c.close();
    }
  };
  await read((c) => {
    const job = c.db.prepare("SELECT state,error FROM model_job WHERE type='album_scan'").get();
    assert.equal(job.state, "retry");
    assert.match(job.error, /Read-only folders unknown/);
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM album_source WHERE album_id='11'").get().n, 0);
    c.db.prepare("UPDATE model_job SET next_run_at=0").run();
  });
  answering = true;
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  await read((c) => {
    assert.equal(links(c, 11).filter((link) => link.state === "active").length, 4);
    assert.ok(c.db.prepare("SELECT signature FROM album_source WHERE album_id='11'").get().signature);
  });
});

test("an MP3 read before its performers were is opened once more, and a FLAC file isn't", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const roots = [await fs.realpath(folders.libraryFolder)];
  for (const [extension, again] of [["mp3", true], ["flac", false]]) {
    const file = await copyFixture(`sine.${extension}`, path.join(folders.libraryFolder, `1.${extension}`));
    await writeTags(file, { performers: ["Martha Argerich (piano)"] });
    const listed = { path: file, title: "Track", albumId: "1", trackNumber: 1, discNumber: 1, recordingMbid: "" };
    const { players, ...before } = await scanFile(listed, roots);
    delete before.hints.performers;
    const now = await scanFile(listed, roots, before);
    assert.deepEqual(now.hints.performers, again ? ["Martha Argerich (piano)"] : undefined, extension);
    // And not a second time.
    delete now.hints.performers;
    assert.equal((await scanFile(listed, roots, now)).hints.performers, undefined, extension);
  }
});

test("a file retagged in place keeps its track link, and the new tags are read", async (t) => {
  const { folders, scan, read } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 12, ...fifth() });
  await scan(album);
  const before = await read((c) => links(c, 12));
  const { writeTags } = await import("../src/tags.js");
  // As the plugin's own tagging writes it.
  await writeTags(album.tracks[0].path, { artist: ["Ludwig van Beethoven — Berliner Philharmoniker — Herbert von Karajan"], conductor: ["Herbert von Karajan"] });
  await scan(album, { force: true });
  await read((c) => {
    assert.deepEqual(links(c, 12), before);
    const evidence = JSON.parse(c.db.prepare("SELECT evidence FROM track_link WHERE id=?").get(before[0].id).evidence);
    assert.equal(evidence.hints.conductor, "Herbert von Karajan");
    assert.equal(evidence.fingerprint, undefined);
    assert.deepEqual(workTitles(c, 12), ["Symphony No. 5 in C minor, Op. 67"]);
  });
});
