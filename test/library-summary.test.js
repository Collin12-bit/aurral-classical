// What the home page and its lists show, worked out by the background worker
// and kept; and reads kept until the catalogue changes.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { emptyMusicBrainz, tempFolders } from "./helpers.js";
import { fifth, tagAlbum } from "./library-album.js";
import { library } from "./search-library.js";
import plugin, { waitForModel } from "../src/index.js";
import { namesOfAll } from "../src/model/matching/names.js";
import { transaction } from "../src/model/database.js";
import { ensureSummary, librarySummary, readSummary } from "../src/model/library-summary.js";
import { runModelJobs } from "../src/model/runtime.js";
import { groupRecordings, ownedRecordings, reissueState } from "../src/search/engine.js";

const titles = (summary) => [...summary.works.values()].map((work) => work.title).sort();

test("the summary is worked out again only when the catalogue changed", async (t) => {
  const { c, db, metadata, works } = await library(t);
  assert.equal(ensureSummary(c).rebuilt, true);
  assert.equal(ensureSummary(c).rebuilt, false);
  metadata.derived(works.get("The Bells, Op. 35"), "title", "The Bells, Op. 35a");
  assert.equal(ensureSummary(c).rebuilt, true);
  // When Aurral added an album orders Recently added.
  db.prepare("INSERT INTO album_source(album_id,added_at) VALUES ('1',5)").run();
  assert.equal(ensureSummary(c).rebuilt, true);
  assert.equal(ensureSummary(c).rebuilt, false);
  assert.deepEqual(JSON.parse(db.prepare("SELECT data FROM library_summary").get().data), JSON.parse(JSON.stringify(readSummary(c))));
});

test("a page reads what is kept, which a large Library's may be a little behind, without what is gone", async (t) => {
  const { c, db, metadata, works } = await library(t);
  const first = librarySummary(c);
  ensureSummary(c);
  assert.deepEqual(librarySummary(c), first, "kept or not, a page shows the same");
  const bells = works.get("The Bells, Op. 35");
  const composer = first.works.get(bells).composers[0];
  metadata.derived(bells, "title", "Kolokola");
  assert.ok(titles(librarySummary(c)).includes("Kolokola"), "a small one is always up to date");
  db.prepare("UPDATE library_summary SET ms=3000").run();
  assert.ok(titles(librarySummary(c)).includes("The Bells, Op. 35"));
  // Merged or deleted since: a card for it would open no page.
  db.prepare("UPDATE entity SET deleted_at=1 WHERE id=?").run(bells);
  const behind = librarySummary(c);
  assert.equal(behind.works.has(bells), false);
  assert.equal(behind.composers.find((person) => person.id === composer.id)?.works ?? 0, composer.works - 1);
  // An earlier version's is not read.
  db.prepare("UPDATE library_summary SET stamp='0|old',data='{}'").run();
  assert.equal(librarySummary(c).works.size, first.works.size - 1);
});

test("the background worker keeps the summary, and the home page shows it", async (t) => {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const user = { id: 1, username: "admin", role: "admin" };
  const base = { settings: { mbMirror: await emptyMusicBrainz(t) }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder };
  await plugin.albumGroups({ ...base, user, album: await tagAlbum(path.join(folders.libraryFolder, "whole"), { id: 801, ...fifth() }) });
  await waitForModel();
  await runModelJobs({ ...base, log: () => {} }, { budgetMs: 60_000 });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  const data = JSON.parse(db.prepare("SELECT data FROM library_summary").get().data);
  db.prepare("UPDATE library_summary SET ms=3000,stamp='1|behind',data=?").run(JSON.stringify({ ...data, works: data.works.map((work) => ({ ...work, form: "mazurkas" })) }));
  db.close();
  const home = await plugin.page({ ...base, hostFeatures: ["pages", "homePages"], user, page: "home" });
  assert.deepEqual(home.sections.find((section) => section.id === "forms").items.map((item) => item.id), ["mazurkas"]);
});

test("names read for the whole catalogue are read again after any change, one undone too", async (t) => {
  const { c, metadata, works } = await library(t);
  const bells = works.get("The Bells, Op. 35");
  const name = () => namesOfAll(c, "work", "title").get(bells);
  const before = namesOfAll(c, "work", "title");
  assert.equal(namesOfAll(c, "work", "title"), before);
  metadata.derived(bells, "title", "Kolokola");
  assert.equal(name(), "Kolokola");
  assert.throws(() =>
    transaction(c.db, () => {
      metadata.derived(bells, "title", "Undone");
      assert.equal(name(), "Undone");
      throw new Error("undo");
    }),
  );
  assert.equal(name(), "Kolokola");
  // Another process.
  const { DatabaseSync } = await import("node:sqlite");
  const other = new DatabaseSync(c.filename);
  other.prepare("UPDATE entity SET deleted_at=1 WHERE id=?").run(bells);
  other.close();
  assert.equal(name(), undefined);
});

test("recordings are only ever grouped within one work", async (t) => {
  const { c } = await library(t);
  const recordings = ownedRecordings(c);
  const [a, b] = [recordings[0], recordings.find((recording) => recording.workId !== recordings[0].workId)];
  // A link left from before one of them moved to another work.
  const [source, target] = [a.performanceId, b.performanceId].sort();
  c.relate("same_recording", source, target, { position: 1 });
  const groups = groupRecordings(recordings, reissueState(c));
  assert.equal(groups.length, recordings.length);
  assert.ok(groups.every((group) => new Set(group.realizations.map((recording) => recording.workId)).size === 1));
});
