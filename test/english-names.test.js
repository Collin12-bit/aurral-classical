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
import { openCatalogue } from "../src/model/catalogue.js";
import { modelStatus, runModelJobs } from "../src/model/runtime.js";

const GERMAN = "Zwei Konzertetüden, S. 145";
const ENGLISH = "Two Concert Études, S. 145";
const PARENT = "aaaaaaaa-0000-4000-8000-000000000145";
const LEAVES = ["bbbbbbbb-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002"];

function fakeMb({ german = GERMAN, english = ENGLISH } = {}) {
  const works = {
    [PARENT]: { id: PARENT, title: german, aliases: [{ name: english, locale: "en", primary: true, type: "Work name" }], relations: [{ type: "composer", artist: { id: "liszt", name: "Franz Liszt" } }] },
    ...Object.fromEntries(
      LEAVES.map((id, i) => [id, { id, title: ["Waldesrauschen", "Gnomenreigen"][i], aliases: [], relations: [{ type: "parts", direction: "backward", work: { id: PARENT, title: german } }] }]),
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

async function setup(t, { german = GERMAN, english = ENGLISH, note = "" } = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const mb = fakeMb({ german, english });
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb };
  const album = await tagAlbum(path.join(folders.libraryFolder, "liszt"), {
    id: 801,
    title: "Liszt: Études",
    artist: "Leslie Howard",
    tracks: ["Waldesrauschen", "Gnomenreigen"].map((movement) => ({ title: `${german}: ${movement}${note}`, composer: ["Franz Liszt"], work: note ? "" : GERMAN })),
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
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  assert.deepEqual(c.db.prepare("SELECT record_id AS id FROM external_identity WHERE record_kind='artist'").all().map((row) => row.id), ["liszt"], "and its composer who they are");
  c.close();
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
  // Not at once: MusicBrainz is left alone for an hour.
  mb.down = false;
  const asked = mb.calls.length;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(mb.calls.length, asked);
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  c.db.prepare("UPDATE model_job SET lease_until=lease_until-3700000 WHERE type='work_english'").run();
  c.close();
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

// From the Liszt box: an alternative version of one piece of a set, titled
// as the whole set, showed "Bunte Reihe, S484" twice on Liszt's page.
test("a work titled as its set, identified as one piece of it, takes the piece's name", async () => {
  const { pieceTitle } = await import("../src/model/runtime.js");
  const piece = {
    title: "Bunte Reihe, S. 484: No. 19bis. Ungarisch (fantasy on the theme of no. 19)",
    aliases: [],
    relations: [{ type: "revision of", direction: "backward", work: { title: "Bunte Reihe, S. 484: No. 19. Ungarisch in A major" } }],
  };
  assert.equal(pieceTitle(piece, "Bunte Reihe, S484"), piece.title);
  // A title naming a piece already, a set entry, or another set: unchanged.
  assert.equal(pieceTitle(piece, "Bunte Reihe, S484: 19bis. Ungarisch"), null);
  assert.equal(pieceTitle({ title: "Bunte Reihe, S. 484", relations: [{ type: "parts", direction: "forward", work: {} }] }, "Bunte Reihe, S484"), null);
  assert.equal(pieceTitle(piece, "Tanzmomente von Johann Herbeck, S492"), null);
  assert.equal(pieceTitle({ title: "Symphony no. 2 in E minor, op. 27", relations: [] }, "Symphony no. 2 in E minor, op. 27"), null);
});

test("an arrangement MusicBrainz links to the original takes its English name and still says whose it is", async (t) => {
  const [german, english] = ["Zwei Konzertetüden, Op. 145", "Two Concert Études, Op. 145"];
  const note = " (Arr. Somebody for Organ)";
  const { ctx, titles } = await setup(t, { german, english, note });
  assert.deepEqual(await titles(), [german + note]);
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual(await titles(), [english + note]);
});
