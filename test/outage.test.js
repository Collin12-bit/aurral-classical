// What an outage leaves behind: the disk or share the music is on away for a
// while, or MusicBrainz not answering. Neither may take anything out of the
// catalogue, or be kept as if it were the answer.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, json, RECORDING } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import { MusicBrainz } from "../src/mb.js";
import { ClassicalResolver } from "../src/resolver.js";
import { PRIORITY, queueBackOnline, requestAlbumScan, scanRoots } from "../src/model/album-scan.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { IDENTIFY, queueUnanswered } from "../src/model/identify-queue.js";
import { ModelJobs } from "../src/model/jobs.js";
import { renderAlbumPresentation } from "../src/model/presentation.js";
import { runModelJobs } from "../src/model/runtime.js";

const HOUR = 60 * 60_000;

async function setup(t, extra = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null }, ...extra };
  const run = () => runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const scan = async (album) => {
    await requestAlbumScan(ctx, album, { priority: PRIORITY.action, force: true });
    await run();
  };
  const read = async (fn) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return await fn(c);
    } finally {
      c.close();
    }
  };
  return { folders, ctx, run, scan, read };
}
const states = (c, albumId) =>
  c.db.prepare("SELECT state FROM track_link WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)=? ORDER BY core_id").all(String(albumId)).map((row) => row.state);
const workTitles = (c, albumId) => (renderAlbumPresentation(c, albumId)?.groups || []).map((group) => group.title);
const source = (c, albumId) => c.db.prepare("SELECT files,signature,scanned_at FROM album_source WHERE album_id=?").get(String(albumId));
const FIFTH = "Symphony No. 5 in C minor, Op. 67";

for (const [away, leave] of [
  ["not there", async () => {}],
  ["an empty folder, as an unmounted disk leaves", (folder) => fs.mkdir(folder, { recursive: true })],
])
  test(`an album scanned while its folder is ${away} keeps its works, and is scanned again once it is back`, async (t) => {
    const { folders, scan, read, run } = await setup(t);
    const folder = path.join(folders.libraryFolder, "a");
    const album = await tagAlbum(folder, { id: 1, ...fifth() });
    await scan(album);
    const links = await read((c) => c.db.prepare("SELECT id FROM track_link ORDER BY id").all());
    await fs.rename(folder, `${folder}-away`);
    await leave(folder);
    await scan(album);
    await read(async (c) => {
      assert.deepEqual(states(c, 1), ["active", "active", "active", "active"]);
      assert.deepEqual(workTitles(c, 1), [FIFTH]);
      // Nothing says the album is as its files are: opening it scans it again.
      assert.equal(source(c, 1).signature, null);
      assert.equal(await queueBackOnline(c, { now: Date.now() + 2 * HOUR }), 0, "still away");
    });
    await fs.rm(folder, { recursive: true, force: true });
    await fs.rename(`${folder}-away`, folder);
    await fs.rm(album.tracks[3].path);
    await read(async (c) => {
      assert.equal(await queueBackOnline(c), 0, "not sooner than an hour after the scan");
      assert.equal(await queueBackOnline(c, { now: Date.now() + 2 * HOUR }), 1);
    });
    await run();
    await read((c) => {
      // Now it can tell what really went.
      assert.deepEqual(states(c, 1), ["active", "active", "active", "missing"]);
      assert.deepEqual(c.db.prepare("SELECT id FROM track_link ORDER BY id").all(), links);
      assert.ok(source(c, 1).signature);
      assert.ok(!source(c, 1).files.includes("offline"));
      assert.deepEqual(workTitles(c, 1), [FIFTH]);
    });
  });

test("an album first scanned while its folder is away is read once it is back", async (t) => {
  const { folders, scan, read, run } = await setup(t);
  const folder = path.join(folders.libraryFolder, "a");
  const album = await tagAlbum(folder, { id: 2, ...fifth() });
  await fs.rename(folder, `${folder}-away`);
  await scan(album);
  await read((c) => assert.deepEqual(states(c, 2), []));
  await fs.rename(`${folder}-away`, folder);
  await read(async (c) => assert.equal(await queueBackOnline(c, { now: Date.now() + 2 * HOUR }), 1));
  await run();
  await read((c) => {
    assert.equal(states(c, 2).length, 4);
    assert.deepEqual(workTitles(c, 2), [FIFTH]);
  });
});

test("a file gone from a folder that is there is gone", async (t) => {
  const { folders, scan, read } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 3, ...fifth() });
  await scan(album);
  await fs.rm(album.tracks[1].path);
  await scan(album);
  await read((c) => {
    assert.deepEqual(states(c, 3), ["active", "missing", "active", "active"]);
    assert.ok(source(c, 3).signature);
  });
});

test("a folder that is away says the list of folders isn't complete", async (t) => {
  const { folders, ctx } = await setup(t);
  assert.equal((await scanRoots(ctx)).unknown, undefined);
  assert.equal((await scanRoots({ ...ctx, libraryFolder: path.join(folders.root, "away") })).unknown, true);
  const api = { api: { url: "http://aurral.test/api", key: "k" }, fetch: async () => json({ folders: [{ path: path.join(folders.root, "share") }] }) };
  assert.equal((await scanRoots({ ...ctx, ...api })).unknown, true);
});

// A MusicBrainz that knows one recording (the test files' own), of the first
// movement of a work.
const MOVEMENT = "aaaaaaaa-0000-4000-8000-000000000002";
const SONATA = "aaaaaaaa-0000-4000-8000-000000000003";
const relation = (type, rel) => ({ type, "target-type": rel.work ? "work" : "artist", direction: "forward", ...rel });
const clementi = relation("composer", { direction: "backward", artist: { id: "aaaaaaaa-0000-4000-8000-000000000004", name: "Muzio Clementi", "sort-name": "Clementi, Muzio", type: "Person" } });
const ENTITIES = {
  [`recording/${RECORDING}`]: { id: RECORDING, title: "I. Allegro", "artist-credit": [], relations: [relation("performance", { work: { id: MOVEMENT, title: "I. Allegro" } })] },
  [`work/${MOVEMENT}`]: {
    id: MOVEMENT,
    title: "Piano Sonata in F-sharp minor, op. 25 no. 5: I. Allegro",
    relations: [clementi, relation("parts", { direction: "backward", work: { id: SONATA, title: "Piano Sonata in F-sharp minor, op. 25 no. 5" } })],
  },
  [`work/${SONATA}`]: { id: SONATA, title: "Piano Sonata in F-sharp minor, op. 25 no. 5", relations: [clementi, relation("parts", { work: { id: MOVEMENT, title: "I. Allegro" } })] },
};
// A new client for each run, as each background run has.
function musicBrainz(folders, { down = () => false } = {}) {
  const asked = [];
  const mb = new MusicBrainz({
    settings: { mbMirror: "http://mb.test" },
    dataFolder: folders.dataFolder,
    retryWaitMs: 0,
    maxRetries: 1,
    fetchImpl: async (url) => {
      const key = new URL(url).pathname.replace("/ws/2/", "");
      asked.push(key);
      if (down(key)) return json({}, 503);
      return ENTITIES[key] ? json(ENTITIES[key]) : json({}, 404);
    },
  });
  return { mb, asked, resolver: new ClassicalResolver(mb, { settings: {} }) };
}
// One track no work can be read from: MusicBrainz is asked.
const untitled = (id) => ({ id, title: "Clementi", artist: "Pianist", tracks: [{ title: "Allegro", composer: ["Muzio Clementi"] }] });
const lookup = (c) => c.db.prepare("SELECT state,attempt,next_run_at,input,progress FROM model_job WHERE type=?").get(IDENTIFY);

test("an album's lookup waits out a MusicBrainz outage, however long, without giving up", async (t) => {
  const { folders, ctx, read, scan, run } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), untitled(4));
  const down = () => {
    const client = musicBrainz(folders, { down: () => true });
    client.mb.disabled = true;
    Object.assign(ctx, client);
  };
  down();
  await scan(album);
  for (let i = 0; i < 12; i++) {
    await read((c) => {
      const job = lookup(c);
      assert.deepEqual([job.state, job.attempt], ["queued", 0]);
      assert.ok(job.next_run_at > Date.now() + 10 * 60_000, "waits before asking again");
      c.db.prepare("UPDATE model_job SET next_run_at=0").run();
    });
    down();
    await run();
  }
  await read((c) => c.db.prepare("UPDATE model_job SET next_run_at=0").run());
  Object.assign(ctx, musicBrainz(folders));
  await run();
  await read((c) => {
    assert.equal(lookup(c).state, "done");
    assert.deepEqual(workTitles(c, 4), ["Piano Sonata in F-sharp minor, op. 25 no. 5"]);
  });
});

test("half an answer isn't kept: the track is looked up again some hours later, a few times", async (t) => {
  const { folders, ctx, read, scan, run } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), untitled(5));
  // The recording and its movement answer; the work the movement is part of doesn't.
  const parentDown = () => Object.assign(ctx, musicBrainz(folders, { down: (key) => key === `work/${SONATA}` }));
  parentDown();
  await scan(album);
  await read((c) => {
    const job = lookup(c);
    assert.equal(job.state, "done");
    assert.equal(JSON.parse(job.progress).errors, 1);
    assert.deepEqual(workTitles(c, 5), []);
    assert.equal(queueUnanswered(c), 0, "not at once");
    assert.equal(queueUnanswered(c, { now: Date.now() + 7 * HOUR }), 1);
    assert.equal(JSON.parse(lookup(c).input).tries, 1);
  });
  parentDown();
  await run();
  await read((c) => assert.equal(queueUnanswered(c, { now: Date.now() + 7 * HOUR }), 1));
  Object.assign(ctx, musicBrainz(folders));
  await run();
  await read((c) => {
    assert.equal(JSON.parse(lookup(c).progress).errors, 0);
    assert.deepEqual(workTitles(c, 5), ["Piano Sonata in F-sharp minor, op. 25 no. 5"]);
    assert.equal(queueUnanswered(c, { now: Date.now() + 7 * HOUR }), 0, "answered, so not asked again");
  });
});

test("a lookup that keeps getting no answer stops being asked for", async (t) => {
  const { folders, ctx, read, scan, run } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), untitled(6));
  const parentDown = () => Object.assign(ctx, musicBrainz(folders, { down: (key) => key === `work/${SONATA}` }));
  parentDown();
  await scan(album);
  let again = 0;
  while (again < 20 && (await read((c) => queueUnanswered(c, { now: Date.now() + 7 * HOUR })))) {
    again++;
    parentDown();
    await run();
  }
  assert.equal(again, 8);
  await read((c) => assert.equal(c.db.prepare("SELECT count(*) AS n FROM model_job WHERE type=?").get(IDENTIFY).n, 1));
});

test("being cut short uses up a job's attempts only when it gets no further", async (t) => {
  const { read } = await setup(t);
  await read((c) => {
    const jobs = new ModelJobs(c);
    const id = jobs.enqueue("performer_lookup", "k", { priority: 0 }, { maxAttempts: 5 });
    let now = Date.now();
    // Each run is cut short (its lease runs out), but got a step further.
    for (let run = 1; run <= 12; run++) {
      const job = jobs.claim(`run-${run}`, { now, leaseMs: 1000 });
      assert.ok(job, `run ${run}`);
      jobs.checkpoint(job, { cursor: run }, { now, leaseMs: 1000, advanced: true });
      now += 2000;
    }
    let runs = 0;
    for (let job; (job = jobs.claim("stuck", { now, leaseMs: 1000 })); now += 2000) {
      jobs.checkpoint(job, { cursor: 12 }, { now, leaseMs: 1000 });
      runs++;
    }
    assert.equal(runs, 4, "the first attempt was the last to get further");
    assert.equal(jobs.get(id).state, "failed");
  });
});
