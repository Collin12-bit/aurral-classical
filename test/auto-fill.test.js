import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { File } from "node-taglib-sharp";
import { fillLibrary } from "../src/auto-fill.js";
import { planFill, startFill, undoAllFills, undoFills, writeFill } from "../src/fill-tags.js";
import plugin, { makeContext, waitForBackgroundTagging, waitForModel, waitForScheduledTagging } from "../src/index.js";
import { buildAdminPage } from "../src/model/admin-page.js";
import { PAGE_ACTIONS } from "../src/page-actions.js";
import { queueLength, runScheduled } from "../src/tagger.js";
import { readTags, readValues, writeTags } from "../src/tags.js";
import { baseSettings, copyFixture, emptyMusicBrainz, fakeFetch, RECORDING, symphonyEntities, tempFolders } from "./helpers.js";
import { pageProblems } from "./page-schema.js";

const ADMIN = { id: 1, role: "admin" };
const FIELDS = ["title", "artist", "albumArtist", "composer", "work", "workId", "parentWork", "movementName", "conductor", "performers"];
const FILLS = { mbMirror: baseSettings.mbMirror, fillMissingTags: true };
const BUDGET = 30_000;

async function setup(t, { count = 1, change = () => {}, settings = FILLS } = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const files = [];
  for (let i = 0; i < count; i++) files.push(await copyFixture("sine.flac", path.join(folders.libraryFolder, "Album", `${i + 1}.flac`)));
  const entities = symphonyEntities();
  const recording = entities[`recording:${RECORDING}`];
  recording.length = readTags(files[0]).durationMs + 1500;
  change(entities, recording);
  const fetchImpl = fakeFetch({ entities });
  const context = () => Object.assign(makeContext({ settings, ...folders }, { fetchImpl }), { log: () => {} });
  const ctx = context();
  return { ...folders, files, file: files[0], ctx, context, fetchImpl, entities, recording, run: () => fillLibrary(context(), BUDGET) };
}

function setGenres(file, genres) {
  const opened = File.createFromPath(file);
  opened.tag.genres = genres;
  opened.save();
  opened.dispose();
}

test("the Library pass fills blanks and changes no tag that has a value", async (t) => {
  const { file, run, fetchImpl } = await setup(t);
  await writeTags(file, { artist: ["Mine"], conductor: ["Karajan, H."] });
  const before = readValues(file, FIELDS);
  assert.match(await run(), /^\d blank tags filled in on 1 file$/);
  const after = readValues(file, FIELDS);
  for (const field of FIELDS) if (before[field].length) assert.deepEqual(after[field], before[field], field);
  assert.deepEqual([after.composer, after.performers], [["Ludwig van Beethoven"], ["Berlin Philharmonic (orchestra)"]]);
  // Looked at once.
  const asked = fetchImpl.calls.length;
  const bytes = await fs.readFile(file);
  assert.match(await run(), /^0 blank tags/);
  assert.equal(fetchImpl.calls.length, asked);
  assert.deepEqual(await fs.readFile(file), bytes);
});

test("a recording up to 10 seconds longer or shorter is the same one", async (t) => {
  const { file, run } = await setup(t, { change: (_, recording) => (recording.length += 8_000) });
  assert.match(await run(), /filled in on 1 file$/);
  assert.notDeepEqual(readValues(file, ["conductor"]).conductor, []);
});

test("without a preview, more is left alone", async (t) => {
  for (const [reason, change, tags] of [
    // The recording is 1.5 seconds longer already.
    [/length and MusicBrainz's differ/, (_, recording) => (recording.length += 9_000)],
    [/no length/, (_, recording) => delete recording.length],
    // Nothing says it's classical: enough for an admin's own request only.
    [/skipped|evidence|classical/, (entities) => {
      delete entities["artist:beet"]["life-span"];
      delete entities["work:sym5"].type;
    }],
    [/non-classical/, () => {}, { genres: ["Soundtrack"] }],
    [/composer tag/, () => {}, { composer: ["Johannes Brahms"] }],
  ]) {
    const { file, run } = await setup(t, { change });
    const { genres = [], ...others } = tags ?? {};
    setGenres(file, genres);
    if (tags) await writeTags(file, others);
    const bytes = await fs.readFile(file);
    const said = await run();
    assert.match(said, /^0 blank tags/);
    assert.match(said, reason);
    assert.deepEqual(await fs.readFile(file), bytes);
  }
});

test("a lookup MusicBrainz didn't answer writes nothing, and the file waits for the next run", async (t) => {
  const { file, context, run } = await setup(t);
  const bytes = await fs.readFile(file);
  const ctx = context();
  const { get } = ctx.mb;
  // The orchestra's own entry can't be had: its name would be left out.
  ctx.mb.get = function (entity, id, ...rest) {
    if (id !== "bpo") return get.call(this, entity, id, ...rest);
    this.lastResult = "failed";
    this.unanswered++;
    return Promise.resolve(null);
  };
  assert.equal(await fillLibrary(ctx, BUDGET), "0 blank tags filled in on 0 files");
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.match(await run(), /filled in on 1 file$/);
});

test("undone for an album, tags stay undone until an admin fills them in again", async (t) => {
  const { file, ctx, run } = await setup(t);
  const before = readValues(file, FIELDS);
  await run();
  assert.match(await undoFills(ctx, [file], "Album"), /cleared \d filled-in tags on 1 track\. Automatic fill-in leaves this album alone now\./);
  assert.deepEqual(readValues(file, FIELDS), before);
  // Changed since, so looked at again, and still left alone.
  await writeTags(file, { title: ["Another title"] });
  assert.match(await run(), /undone/);
  assert.deepEqual(readValues(file, ["conductor"]).conductor, []);

  const { id } = await startFill(ctx, { id: 7, title: "Album", tracks: [{ path: file, title: "One" }] });
  await planFill(ctx, id, Date.now() + BUDGET);
  await writeFill(ctx, id);
  await writeTags(file, { title: ["A third title"], composer: [] });
  // A filled tag someone cleared isn't filled again.
  assert.match(await run(), /^0 blank tags/);
  assert.deepEqual(readValues(file, ["composer"]).composer, []);
});

test("Remove classical tags is respected too", async (t) => {
  const { file, ctx, run } = await setup(t);
  await fs.mkdir(ctx.dataFolder, { recursive: true });
  await fs.writeFile(path.join(ctx.dataFolder, "excluded.json"), JSON.stringify({ [RECORDING]: { at: 1 } }));
  assert.match(await run(), /classical tags removed/);
  assert.deepEqual(readValues(file, ["conductor"]).conductor, []);
});

test("a file replaced by another recording's isn't taken for the one filled in", async (t) => {
  const { file, ctx, run } = await setup(t);
  await run();
  const fills = path.join(ctx.dataFolder, "fills.json");
  const records = JSON.parse(await fs.readFile(fills, "utf8"));
  const [key] = Object.keys(records);
  records[key].fingerprint = records[key].fingerprint.replace(/.{4}$/, "0000");
  await fs.writeFile(fills, JSON.stringify(records));
  const mine = readValues(file, FIELDS);
  assert.match(await undoFills(ctx, [file], "Album"), /no filled-in tags/);
  assert.deepEqual(readValues(file, FIELDS), mine);
});

test("Undo all clears every album, finds moved files, and rules nothing out", async (t) => {
  const { files, ctx, run } = await setup(t, { count: 3 });
  const before = readValues(files[0], FIELDS);
  assert.match(await run(), /on 3 files$/);
  const moved = path.join(path.dirname(files[2]), "moved.flac");
  await fs.rename(files[2], moved);
  await run();
  await writeTags(files[1], { conductor: ["Someone"] });
  assert.match(await undoAllFills(ctx, Date.now() + BUDGET), /^Every album: cleared \d+ filled-in tags on 3 tracks, kept 1 tag changed since\.$/);
  for (const file of [files[0], moved]) assert.deepEqual(readValues(file, FIELDS), before);
  assert.deepEqual(readValues(files[1], ["conductor", "work"]), { conductor: ["Someone"], work: [] });
  assert.match(await run(), /on 3 files$/);
});

test("the settings: off by default, and filling in is used when both are on", async (t) => {
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.ok(manifest.settings.some((setting) => setting.key === "fillMissingTags" && setting.type === "boolean" && !setting.default));
  const { file, libraryFolder, dataFolder, fetchImpl } = await setup(t);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => (globalThis.fetch = realFetch));
  const mirror = await emptyMusicBrainz(t);
  const input = (settings, extra) => ({ settings, libraryFolder, dataFolder, user: ADMIN, hostFeatures: ["pages", "actionResults"], ...extra });
  const finished = async (settings) => {
    await plugin.events["download.finished"](input(settings, { track: { path: file } }));
    await waitForBackgroundTagging();
  };
  const bytes = await fs.readFile(file);
  await finished({ mbMirror: baseSettings.mbMirror });
  assert.deepEqual(await fs.readFile(file), bytes);

  const { artist } = readValues(file, ["artist"]);
  // A mistyped Name order doesn't matter: the artist tag isn't written.
  await finished({ ...baseSettings, fillMissingTags: true, nameOrder: "nonsense" });
  assert.deepEqual(readValues(file, ["artist", "conductor"]), { artist, conductor: ["Herbert von Karajan"] });
  assert.equal(await queueLength({ dataFolder }), 0);

  await assert.rejects(plugin.actions["classical-fill-step"](input(FILLS, { page: "admin", payload: { undoAll: true }, user: { id: 2, role: "user" } })), /Only an admin/);
  assert.match((await plugin.actions["classical-fill-step"](input(FILLS, { page: "admin", payload: { undoAll: true } }))).message, /^Turn off/);
  assert.match((await plugin.actions["classical-fill-step"](input(baseSettings, { page: "admin", payload: { undoAll: true } }))).message, /cleared/);
  assert.deepEqual(readValues(file, ["conductor"]).conductor, []);

  globalThis.fetch = realFetch;
  // The schedule, on a MusicBrainz that knows nothing.
  await plugin.scheduled(input({ ...FILLS, mbMirror: mirror }));
  await waitForScheduledTagging();
  await waitForModel();
  const checked = JSON.parse(await fs.readFile(path.join(dataFolder, "fill-checked.json"), "utf8"));
  assert.equal(Object.keys(checked).length, 1);
});

test("automatic tagging still writes over what is there", async (t) => {
  const { file, context } = await setup(t, { settings: baseSettings });
  await writeTags(file, { composer: ["Mine"] });
  await runScheduled(context(), BUDGET);
  assert.deepEqual(readValues(file, ["composer", "conductor"]), { composer: ["Ludwig van Beethoven"], conductor: [] });
});

test("the admin page says how much is filled in, with Undo all", () => {
  const status = { works: 1, recordings: 1, people: 1, albums: 1, lastRead: 1, states: {}, jobs: [] };
  const data = { status, undecided: [], pinned: [], unplaced: [], conductors: [], recent: [], albums: new Map() };
  const shown = buildAdminPage({ ...data, filled: { tracks: 2, tags: 9 } }, { actions: new Set(PAGE_ACTIONS) });
  assert.deepEqual(pageProblems(shown), []);
  const [item] = shown.sections.find((section) => section.id === "filled").items;
  assert.equal(item.title, "9 tags on 2 tracks");
  assert.deepEqual(item.actions, [{ id: "classical-fill-step", label: "Undo all", payload: { undoAll: true } }]);
  assert.ok(!buildAdminPage({ ...data, filled: { tracks: 0, tags: 0 } }).sections.some((section) => section.id === "filled"));
});
