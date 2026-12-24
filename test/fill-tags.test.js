import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { File, TagTypes } from "node-taglib-sharp";
import { fillPage, fillPageKey } from "../src/fill-page.js";
import { discardFill, ownFills, planFill, readFill, startFill, undoFills, writeFill } from "../src/fill-tags.js";
import plugin, { makeContext } from "../src/index.js";
import { scanFile } from "../src/model/album-scan.js";
import { PAGE_ACTIONS } from "../src/page-actions.js";
import { applyRequest, requestTags } from "../src/tag-requests.js";
import { rawId3v23Frame, readTags, readValues, writeTags } from "../src/tags.js";
import { baseSettings, copyFixture, fakeFetch, RECORDING, symphonyEntities, tempFolders } from "./helpers.js";
import { pageProblems } from "./page-schema.js";

const ADMIN = { id: 1, role: "admin" };
const FIELDS = ["title", "artist", "albumArtist", "composer", "work", "workId", "parentWork", "movementName", "movementNumber", "movementTotal", "conductor", "performers"];
const EXPECTED = {
  composer: ["Ludwig van Beethoven"],
  work: ["Symphony No. 5 in C minor, op. 67: I. Allegro con brio"],
  workId: ["mvt1"],
  parentWork: ["Symphony No. 5 in C minor, op. 67"],
  movementName: ["Allegro con brio"],
  movementNumber: ["1"],
  movementTotal: ["4"],
  conductor: ["Herbert von Karajan"],
  performers: ["Berlin Philharmonic (orchestra)"],
};

function entities() {
  const out = symphonyEntities();
  const work = out["work:mvt1"];
  work.relations.find((rel) => rel.type === "parts")["ordering-key"] = 1;
  out["work:sym5"].relations.push(...[1, 2, 3, 4].map((n) => ({ type: "parts", "target-type": "work", direction: "forward", "ordering-key": n, work: { id: `mvt${n}`, title: `m${n}` } })));
  return out;
}

async function setup(t, { extensions = ["flac"], data = entities(), settings = baseSettings } = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const fetchImpl = fakeFetch({ entities: data });
  const ctx = makeContext({ settings, ...folders }, { fetchImpl });
  ctx.log = () => {};
  const files = [];
  for (const [i, extension] of extensions.entries()) files.push(await copyFixture(`sine.${extension}`, path.join(folders.libraryFolder, "Album", `${i + 1}.${extension}`)));
  const album = { id: 7, title: "Symphony", tracks: files.map((file, i) => ({ path: file, title: `Track ${i + 1}` })) };
  const fill = async () => {
    const { id } = await startFill(ctx, album);
    return planFill(ctx, id, Date.now() + 30_000);
  };
  const page = (id, extra = {}) => fillPage({ page: fillPageKey(id), user: ADMIN, dataFolder: folders.dataFolder, hostFeatures: ["pages", "actionResults"], ...extra }, { declared: PAGE_ACTIONS });
  return { ...folders, ctx, files, file: files[0], album, fill, page, fetchImpl };
}
const actionsOf = (page) => (page.header.actions || []).map((action) => (action.payload?.write ? `${action.id} write` : action.id));

test("blanks are filled in on every format, and undone", async (t) => {
  const { ctx, files, fill, page } = await setup(t, { extensions: ["flac", "mp3", "m4a", "opus"] });
  const before = files.map((file) => readValues(file, FIELDS));
  const bytes = await Promise.all(files.map((file) => fs.readFile(file)));
  const request = await fill();
  assert.equal(request.state, "ready");
  for (const entry of request.files) assert.deepEqual(entry.values, EXPECTED, entry.file);
  // The preview writes nothing.
  for (const [i, file] of files.entries()) assert.deepEqual(await fs.readFile(file), bytes[i]);
  const shown = await page(request.id);
  assert.deepEqual(pageProblems(shown), []);
  assert.match(shown.header.detail, /36 blank tags to fill in on 4 tracks\. Nothing is written yet/);
  assert.deepEqual(actionsOf(shown), ["classical-fill-step write", "classical-fill-discard"]);

  assert.equal(await writeFill(ctx, request.id), '"Symphony": filled in 36 tags on 4 tracks.');
  for (const [i, file] of files.entries()) assert.deepEqual(readValues(file, FIELDS), { ...before[i], ...EXPECTED }, file);
  const done = await page(request.id);
  assert.deepEqual(pageProblems(done), []);
  assert.deepEqual(actionsOf(done), []);
  // Nothing is left to fill in.
  assert.ok((await fill()).files.every((entry) => entry.status === "complete"));

  assert.match(await undoFills(ctx, files, "Symphony"), /cleared 36 filled-in tags on 4 tracks/);
  for (const [i, file] of files.entries()) assert.deepEqual(readValues(file, FIELDS), before[i], file);
  assert.match(await undoFills(ctx, files, "Symphony"), /no filled-in tags/);
});

test("a tag with a value is never changed, and movement tags are filled together or not at all", async (t) => {
  const { ctx, file, fill } = await setup(t);
  const mine = { composer: ["Beethoven, Ludwig van"], performers: ["My Orchestra"], movementName: ["First bit"], artist: ["Mine"] };
  await writeTags(file, mine);
  const request = await fill();
  assert.deepEqual(Object.keys(request.files[0].values).sort(), ["conductor", "parentWork", "work", "workId"]);
  await writeFill(ctx, request.id);
  const now = readValues(file, FIELDS);
  for (const [field, value] of Object.entries(mine)) assert.deepEqual(now[field], value);
  assert.deepEqual(now.movementNumber, []);
  await undoFills(ctx, [file], "x");
  for (const [field, value] of Object.entries(mine)) assert.deepEqual(readValues(file, [field])[field], value);
});

test("a file whose own tags contradict its recording is left alone", async (t) => {
  const { file, fill } = await setup(t);
  for (const [tags, reason] of [
    [{ composer: ["Johannes Brahms"] }, /composer tag/],
    [{ composer: ["Ludwig Spohr"] }, /composer tag/],
    [{ composer: [], title: ["Symphony No. 7, Op. 92: I"] }, /title/],
  ]) {
    await writeTags(file, tags);
    const [entry] = (await fill()).files;
    assert.equal(entry.status, "skipped");
    assert.match(entry.reason, reason);
  }
  for (const composer of ["L. van Beethoven", "BEETHOVEN, Ludwig van", "Beethoven", "Ludwig van Beethoven: Symphony No. 5"]) {
    await writeTags(file, { composer: [composer], title: ["Symphony, Op. 67"] });
    assert.equal((await fill()).files[0].status, "fill", composer);
  }
  // Another work's ID: nothing is said beside it of this one.
  await writeTags(file, { composer: [], workId: ["another"] });
  assert.deepEqual(Object.keys((await fill()).files[0].values).sort(), ["composer", "conductor", "performers"]);
});

test("a number the title and MusicBrainz's order disagree on isn't written, nor movements of a track that plays two", async (t) => {
  const data = entities();
  data["work:mvt1"].relations.find((rel) => rel.type === "parts")["ordering-key"] = 3;
  const one = await setup(t, { data });
  const { values } = (await one.fill()).files[0];
  assert.deepEqual([values.movementName, values.movementNumber, values.movementTotal], [["I. Allegro con brio"], undefined, undefined]);

  const two = entities();
  two[`recording:${RECORDING}`].relations.push({ type: "performance", "target-type": "work", direction: "forward", work: { id: "mvt2", title: "II" } });
  const both = await setup(t, { data: two });
  assert.deepEqual(Object.keys((await both.fill()).files[0].values).sort(), ["composer", "conductor", "performers"]);
});

test("a sonata's parent work isn't the book above it", async (t) => {
  const data = entities();
  data["work:sym5"].relations.push({ type: "parts", "target-type": "work", direction: "backward", attributes: ["part of collection"], work: { id: "all" } });
  data["work:all"] = { id: "all", title: "The Nine Symphonies", relations: [] };
  const { fill } = await setup(t, { data });
  assert.deepEqual((await fill()).files[0].values, EXPECTED);
});

test("undo keeps a filled tag someone changed since, and a file changed since the preview isn't written", async (t) => {
  const { ctx, files, fill } = await setup(t, { extensions: ["flac", "mp3"] });
  const request = await fill();
  await writeTags(files[1], { conductor: ["Someone"] });
  assert.match(await writeFill(ctx, request.id), /9 tags on 1 track, 1 skipped \(changed since the preview\)/);
  assert.deepEqual(readValues(files[1], ["conductor", "work"]), { conductor: ["Someone"], work: [] });
  await writeTags(files[0], { conductor: ["Carlos Kleiber"] });
  assert.match(await undoFills(ctx, files, "x"), /cleared 8 filled-in tags on 1 track, kept 1 tag changed since/);
  assert.deepEqual(readValues(files[0], ["conductor", "work"]), { conductor: ["Carlos Kleiber"], work: [] });
});

test("undo finds a file Aurral moved", async (t) => {
  const { ctx, file, fill } = await setup(t);
  await writeFill(ctx, (await fill()).id);
  const moved = path.join(path.dirname(file), "moved.flac");
  await fs.rename(file, moved);
  assert.deepEqual((await ownFills(ctx)(moved, readTags(moved))).composer, []);
  assert.match(await undoFills(ctx, [moved], "x"), /cleared 9/);
});

test("Tag as classical after a fill keeps its tags on undo, and Remove brings no filled value back", async (t) => {
  const { ctx, file, fill } = await setup(t);
  const before = readValues(file, FIELDS);
  await writeFill(ctx, (await fill()).id);
  const planned = await requestTags(ctx, [file], { mode: "tag", what: "x", actor: ADMIN });
  await applyRequest(ctx, planned.id, ADMIN);
  await undoFills(ctx, [file], "x");
  const tagged = readValues(file, FIELDS);
  assert.deepEqual([tagged.composer, tagged.work, tagged.conductor], [EXPECTED.composer, EXPECTED.work, []]);
  const removal = await requestTags(ctx, [file], { mode: "restore", what: "x", actor: ADMIN });
  await applyRequest(ctx, removal.id, ADMIN);
  assert.deepEqual(readValues(file, FIELDS), before);
});

for (const extension of ["flac", "mp3", "m4a"]) test(`filled-in values are no evidence for album scans; a person's own are (${extension})`, async (t) => {
  const { ctx, file, fill, libraryFolder } = await setup(t, { extensions: [extension] });
  const listed = { path: file, title: "Track 1", albumId: "7" };
  const roots = [await fs.realpath(libraryFolder)];
  const before = await scanFile(listed, roots);
  await writeFill(ctx, (await fill()).id);
  assert.deepEqual((await scanFile(listed, roots, undefined, ownFills(ctx))).hints, before.hints);
  await writeTags(file, { conductor: ["Carlos Kleiber"], performers: ["Martha Argerich (piano)", "Wiener Philharmoniker"] });
  const { hints } = await scanFile(listed, roots, undefined, ownFills(ctx));
  assert.equal(hints.conductor, "Carlos Kleiber");
  assert.deepEqual(hints.performers, ["Martha Argerich (piano)", "Wiener Philharmoniker"]);
});

test("a lookup MusicBrainz can't answer waits, and goes on where it stopped", async (t) => {
  const { ctx, album, page, fetchImpl } = await setup(t, { extensions: ["flac", "mp3"] });
  const { id } = await startFill(ctx, album);
  ctx.mb.disabled = true;
  const stopped = await planFill(ctx, id, Date.now() + 30_000);
  assert.deepEqual([stopped.state, stopped.files.length, stopped.unreachable], ["looking", 0, true]);
  assert.deepEqual(actionsOf(await page(id)), ["classical-fill-step", "classical-fill-discard"]);
  assert.match(await writeFill(ctx, id), /Nothing was written/);
  ctx.mb.disabled = false;
  assert.equal((await planFill(ctx, id, Date.now() + 30_000)).state, "ready");
  assert.ok(fetchImpl.mbCalls().length > 0);
  await discardFill(ctx, id);
  assert.equal(await readFill(ctx, id), null);
  assert.equal(await page(id), null);
});

test("files outside the Library folder are left alone, and the page is for admins", async (t) => {
  const { ctx, album, root, page } = await setup(t);
  const outside = await copyFixture("sine.flac", path.join(root, "elsewhere", "1.flac"));
  const { id } = await startFill(ctx, { ...album, tracks: [{ path: outside, title: "Out" }] });
  const request = await planFill(ctx, id, Date.now() + 30_000);
  assert.deepEqual([request.files[0].status, request.files[0].reason], ["skipped", "read-only"]);
  const shown = await page(id);
  assert.deepEqual(pageProblems(shown), []);
  assert.deepEqual(actionsOf(shown), ["classical-fill-discard"]);
  assert.equal(await page(id, { user: { id: 2, role: "user" } }), null);
  assert.equal(await readFill(ctx, "../originals"), null);
});

test("writing an MP3 keeps the musician credits it has", async (t) => {
  const { file, fill } = await setup(t, { extensions: ["mp3"] });
  await writeTags(file, { performers: ["Martha Argerich (piano)"] });
  await writeTags(file, { artist: ["Someone else"] });
  assert.deepEqual(readValues(file, ["performers"]).performers, ["Martha Argerich (piano)"]);
  assert.ok(!("performers" in (await fill()).files[0].values));
});

test("the menu items: look up, open the page, write, undo; for admins only", async (t) => {
  const { files, album, libraryFolder, dataFolder, fetchImpl } = await setup(t);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => (globalThis.fetch = realFetch));
  const input = (extra) => ({ settings: baseSettings, libraryFolder, dataFolder, user: ADMIN, hostFeatures: ["pages", "actionResults"], ...extra });
  await assert.rejects(plugin.actions["classical-fill"](input({ album, user: { id: 2, role: "user" } })), /Only an admin/);
  assert.match((await plugin.actions["classical-fill"](input({ album, hostFeatures: [] }))).message, /Update Aurral/);
  const { destination } = await plugin.actions["classical-fill"](input({ album }));
  assert.equal(destination.type, "page");
  assert.match((await plugin.page(input({ page: destination.page }))).header.detail, /9 blank tags/);
  // Without the payload of "Write these tags", nothing is written.
  assert.match((await plugin.actions["classical-fill-step"](input({ page: destination.page }))).message, /^Looked up/);
  assert.match((await plugin.actions["classical-fill-step"](input({ page: destination.page, payload: { write: true } }))).message, /filled in 9 tags/);
  assert.deepEqual(readValues(files[0], ["conductor"]).conductor, EXPECTED.conductor);
  assert.match((await plugin.actions["classical-fill-undo"](input({ album }))).message, /cleared 9/);
});

test("an ID3v2.3 file is filled in and keeps its genres as they were written", async (t) => {
  const { ctx, file, fill } = await setup(t, { extensions: ["mp3"] });
  // The fixture's tag as version 2.3, its two genres joined with a slash.
  const tagged = File.createFromPath(file);
  const id3 = tagged.getTag(TagTypes.Id3v2, false);
  id3.version = 3;
  tagged.save();
  tagged.dispose();
  const genres = rawId3v23Frame(file, "TCON");
  const encoding = genres[0] === 1 ? "utf16le" : "latin1";
  const bytes = await fs.readFile(file);
  Buffer.from("/", encoding).copy(bytes, bytes.indexOf(genres) + genres.indexOf(Buffer.from(";", encoding)));
  await fs.writeFile(file, bytes);
  const own = rawId3v23Frame(file, "TCON");
  assert.match(own.toString(encoding, 1), /classical\/orchestral/);
  await writeFill(ctx, (await fill()).id);
  assert.deepEqual(readValues(file, Object.keys(EXPECTED)), EXPECTED);
  assert.deepEqual(rawId3v23Frame(file, "TCON"), own);
  await undoFills(ctx, [file], "x");
  assert.deepEqual(rawId3v23Frame(file, "TCON"), own);
});
