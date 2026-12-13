// English work names, looked up on their own once nothing else waits: a
// work grouped from tags in another language takes MusicBrainz's English
// name, each work once.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { tagAlbum } from "./library-album.js";
import { writeTags } from "../src/tags.js";
import { albumGroups } from "../src/model/album-groups.js";
import { modelStatus, runModelJobs } from "../src/model/runtime.js";

const GERMAN = "Zwei Konzertetüden, S. 145";
const ENGLISH = "Two Concert Études, S. 145";
const PARENT = "aaaaaaaa-0000-4000-8000-000000000145";
const LEAVES = ["bbbbbbbb-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002"];

function fakeMb() {
  const works = {
    [PARENT]: { id: PARENT, title: GERMAN, aliases: [{ name: ENGLISH, locale: "en", primary: true, type: "Work name" }], relations: [] },
    ...Object.fromEntries(
      LEAVES.map((id, i) => [id, { id, title: ["Waldesrauschen", "Gnomenreigen"][i], aliases: [], relations: [{ type: "parts", direction: "backward", work: { id: PARENT, title: GERMAN } }] }]),
    ),
  };
  const mb = {
    calls: [],
    down: false,
    lastResult: null,
    async get(kind, id) {
      mb.calls.push(`${kind}/${id}`);
      if (mb.down) return (mb.lastResult = "failed"), null;
      mb.lastResult = works[id] ? "ok" : "missing";
      return works[id] ?? null;
    },
  };
  return mb;
}

async function setup(t) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const mb = fakeMb();
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb };
  const album = await tagAlbum(path.join(folders.libraryFolder, "liszt"), {
    id: 801,
    title: "Liszt: Études",
    artist: "Leslie Howard",
    tracks: ["Waldesrauschen", "Gnomenreigen"].map((movement) => ({ title: `${GERMAN}: ${movement}`, composer: ["Franz Liszt"], work: GERMAN })),
  });
  for (const [i, track] of album.tracks.entries()) await writeTags(track.path, { workId: [LEAVES[i]] });
  const titles = async () =>
    ((await albumGroups({ settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, album }, { startWorker: () => {} }))?.groups ?? []).map((g) => g.title);
  // The album is read (a page run: no English names yet).
  await titles();
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  return { ctx, mb, titles };
}

test("a work grouped from foreign-language tags takes its English name in the background, once", async (t) => {
  const { ctx, mb, titles } = await setup(t);
  assert.deepEqual(await titles(), [GERMAN], "a page's own run leaves English names for later");
  assert.equal((await modelStatus(ctx)).englishUnchecked, 1);
  // The background run, with nothing else waiting, looks it up.
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual(await titles(), [ENGLISH]);
  assert.equal((await modelStatus(ctx)).englishUnchecked, 0);
  // Checked: the next runs don't ask MusicBrainz about it again.
  const asked = mb.calls.length;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(mb.calls.length, asked);
});

test("a work MusicBrainz didn't answer for is asked about again on a later run", async (t) => {
  const { ctx, mb, titles } = await setup(t);
  mb.down = true;
  const started = Date.now();
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.ok(Date.now() - started < 10_000, "the run doesn't ask again until its budget is spent");
  assert.deepEqual(await titles(), [GERMAN]);
  assert.equal((await modelStatus(ctx)).englishUnchecked, 1, "not marked as looked at");
  mb.down = false;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual(await titles(), [ENGLISH]);
});

test("English names wait while the Library is still being read", async (t) => {
  const { ctx, mb, titles } = await setup(t);
  const { openCatalogue } = await import("../src/model/catalogue.js");
  const { ModelJobs } = await import("../src/model/jobs.js");
  const { enqueueEnglishNamesIfIdle } = await import("../src/model/runtime.js");
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  try {
    new ModelJobs(c).enqueue("album_scan", "album_scan:other:x", { albumId: "other", files: [], signature: "x", priority: 0 });
    assert.equal(enqueueEnglishNamesIfIdle(c), false, "an album scan waits");
    c.db.prepare("DELETE FROM model_job WHERE key='album_scan:other:x'").run();
    assert.equal(enqueueEnglishNamesIfIdle(c), true);
    assert.equal(enqueueEnglishNamesIfIdle(c), false, "one at a time");
  } finally {
    c.close();
  }
  assert.equal(mb.calls.filter((call) => call.includes(PARENT)).length, 0);
  assert.deepEqual(await titles(), [GERMAN]);
});
