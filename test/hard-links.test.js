// Files hard-linked elsewhere, as for seeding: tagging one makes it a file of
// its own that takes its own space, so they are left alone unless the setting
// Tag hard-linked files is on.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fillLibrary, fillQueue } from "../src/auto-fill.js";
import { planFill, startFill, undoFills, writeFill } from "../src/fill-tags.js";
import { makeContext } from "../src/index.js";
import { applyRequest, listRequests, requestTags } from "../src/tag-requests.js";
import { describeStats, enqueue, HARD_LINKED, queueLength, readProcessed, runQueue, runScheduled } from "../src/tagger.js";
import { readTags, readValues } from "../src/tags.js";
import { baseSettings, copyFixture, EXPECTED_ARTIST, fakeFetch, RECORDING, symphonyEntities, tempFolders } from "./helpers.js";

const BUDGET = 30_000;
const ADMIN = { id: 1, role: "admin" };

// Two tracks, the first with another link outside the Library.
async function setup(t) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const linked = await copyFixture("sine.flac", path.join(folders.libraryFolder, "Album", "1.flac"));
  const single = await copyFixture("sine.flac", path.join(folders.libraryFolder, "Album", "2.flac"));
  const seeding = path.join(folders.root, "seeding", "1.flac");
  await fs.mkdir(path.dirname(seeding));
  await fs.link(linked, seeding);
  const entities = symphonyEntities();
  entities[`recording:${RECORDING}`].length = readTags(linked).durationMs;
  const fetchImpl = fakeFetch({ entities });
  const context = (settings = {}) => Object.assign(makeContext({ settings: { ...baseSettings, ...settings }, ...folders }, { fetchImpl }), { log: () => {} });
  const links = async () => (await fs.stat(linked)).nlink;
  const album = { id: 7, title: "Symphony", tracks: [linked, single].map((file, i) => ({ path: file, title: `Track ${i + 1}` })) };
  return { ...folders, linked, single, seeding, original: await fs.readFile(linked), context, links, album, fetchImpl };
}
const ON = { tagHardLinked: true };
const artist = (file) => readTags(file).artist;

test("the setting is off by default", async () => {
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const setting = manifest.settings.find((entry) => entry.key === "tagHardLinked");
  assert.deepEqual([setting.type, Boolean(setting.default)], ["boolean", false]);
  assert.ok(HARD_LINKED.includes(setting.label));
});

test("automatic tagging leaves a hard-linked file alone, and looks nothing up for it", async (t) => {
  const { linked, single, original, context, links, fetchImpl } = await setup(t);
  await fs.rename(single, `${single}.away`);
  let stats = await runScheduled(context(), BUDGET);
  assert.equal(fetchImpl.calls.length, 0);
  assert.deepEqual([stats.tagged, stats.left, stats.skipped], [0, 0, { [HARD_LINKED]: 1 }]);
  assert.match(describeStats(stats), /1 skipped \(hard-linked: the setting Tag hard-linked files is off\)/);

  await fs.rename(`${single}.away`, single);
  stats = await runScheduled(context(), BUDGET);
  assert.deepEqual([stats.tagged, stats.left, stats.skipped], [1, 0, { [HARD_LINKED]: 1 }]);
  assert.equal(artist(single), EXPECTED_ARTIST);
  assert.deepEqual(await fs.readFile(linked), original);
  assert.equal(await links(), 2);
});

test("a file is tagged once its other link is gone, or the setting is on", async (t) => {
  for (const change of ["link gone", "setting on"]) {
    const { linked, seeding, original, context, links } = await setup(t);
    await runScheduled(context(), BUDGET);
    assert.notEqual(artist(linked), EXPECTED_ARTIST);
    if (change === "link gone") await fs.rm(seeding);
    const stats = await runScheduled(context(change === "setting on" ? ON : {}), BUDGET);
    assert.deepEqual([stats.tagged, stats.skipped], [1, {}], change);
    assert.equal(artist(linked), EXPECTED_ARTIST, change);
    assert.equal(await links(), 1);
    // The other file keeps the tags it had.
    if (change === "setting on") assert.deepEqual(await fs.readFile(seeding), original);
  }
});

test("a queued download that is hard-linked leaves the queue untagged", async (t) => {
  const { linked, original, context } = await setup(t);
  await enqueue(context(), [linked]);
  const stats = await runQueue(context(), BUDGET);
  assert.deepEqual([stats.tagged, stats.skipped], [0, { [HARD_LINKED]: 1 }]);
  assert.equal(await queueLength(context()), 0);
  assert.deepEqual(await readProcessed(context()), {});
  await enqueue(context(), [linked]);
  await fillQueue(context({ fillMissingTags: true }), BUDGET);
  assert.equal(await queueLength(context()), 0);
  assert.deepEqual(await fs.readFile(linked), original);
});

test("Tag as classical skips hard-linked files and says why", async (t) => {
  const { linked, single, seeding, original, context, links } = await setup(t);
  const plan = async (settings) => {
    const ctx = context(settings);
    const known = new Set(listRequests(ctx).map((entry) => entry.id));
    const { notes } = await requestTags(ctx, [linked, single], { mode: "tag", what: "the album", actor: ADMIN });
    return { ctx, notes, request: listRequests(ctx).find((entry) => !known.has(entry.id)) };
  };
  const first = await plan();
  assert.deepEqual(first.notes, [`1 skipped (${HARD_LINKED})`]);
  assert.match((await requestTags(context(), [linked], { mode: "tag", what: "The album", actor: ADMIN })).message, /^The album: nothing to write \(1 skipped \(hard-linked/);
  await applyRequest(first.ctx, first.request.id, ADMIN);
  assert.equal(artist(single), EXPECTED_ARTIST);
  assert.deepEqual(await fs.readFile(linked), original);

  // Planned with the setting on and confirmed after it was turned off.
  const second = await plan(ON);
  const { message } = await applyRequest(context(), second.request.id, ADMIN);
  assert.match(message, /0 tagged.*1 skipped \(hard-linked/);
  assert.deepEqual(await fs.readFile(linked), original);
  assert.equal(await links(), 2);

  const third = await plan(ON);
  await applyRequest(third.ctx, third.request.id, ADMIN);
  assert.equal(artist(linked), EXPECTED_ARTIST);
  assert.deepEqual(await fs.readFile(seeding), original);
});

test("filling in tags leaves hard-linked files alone, from the menu and automatically", async (t) => {
  const { linked, single, seeding, original, context, links, album } = await setup(t);
  const plan = async (settings) => {
    const ctx = context(settings);
    const { id } = await startFill(ctx, album);
    return planFill(ctx, id, Date.now() + BUDGET);
  };
  const request = await plan();
  assert.deepEqual(request.files.map((entry) => [entry.status, entry.reason]), [["skipped", HARD_LINKED], ["fill", undefined]]);

  // Linked after the preview.
  const other = path.join(path.dirname(seeding), "2.flac");
  await fs.link(single, other);
  assert.match(await writeFill(context(), request.id), /filled in 0 tags on 0 tracks, 1 skipped \(hard-linked/);
  await fs.rm(other);

  const FILLS = { fillMissingTags: true };
  assert.match(await fillLibrary(context(FILLS), BUDGET), /on 1 file, 1 left alone \(hard-linked/);
  assert.match(await fillLibrary(context(FILLS), BUDGET), /on 0 files, 1 left alone \(hard-linked/);
  assert.deepEqual(await fs.readFile(linked), original);
  assert.equal(await links(), 2);

  assert.match(await fillLibrary(context({ ...FILLS, ...ON }), BUDGET), /on 1 file$/);
  assert.deepEqual(readValues(linked, ["conductor"]).conductor, ["Herbert von Karajan"]);
  assert.deepEqual(await fs.readFile(seeding), original);

  // Undoing works on any file, whatever the setting.
  await fs.link(linked, other);
  await undoFills(context(), [linked], "the album");
  assert.deepEqual(readValues(linked, ["conductor"]).conductor, []);
});
