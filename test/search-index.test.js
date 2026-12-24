// The search index: what it finds, and when the model worker rebuilds it.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { fifth, tagAlbum } from "./library-album.js";
import { library } from "./search-library.js";
import { albumGroups } from "../src/model/album-groups.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { ModelJobs } from "../src/model/jobs.js";
import { runModelJobs } from "../src/model/runtime.js";
import { editDistance, ensureSearchIndex, searchCatalogue } from "../src/search/engine.js";

const titlesOf = (c) => (q) => (searchCatalogue(c, { q, ensure: false }).sections.find((section) => section.id === "work")?.items || []).map((item) => item.title);

test("slips: letters missed, added, changed or swapped", () => {
  assert.equal(editDistance("beethovn", "beethoven", 2), 1);
  assert.equal(editDistance("golbderg", "goldberg", 2), 1);
  assert.equal(editDistance("chopin", "chopin", 1), 0);
  assert.ok(editDistance("brahms", "britten", 2) > 2);
});

test("ranking: catalogue numbers, accents, spellings, slips, and more recordings among equals", async (t) => {
  const { c } = await library(t);
  const search = titlesOf(c);
  assert.deepEqual(search("op 67"), ["Symphony No. 5 in C minor, Op. 67", "Mazurkas, Op. 67"]);
  assert.equal(search("beethoven 5")[0], "Symphony No. 5 in C minor, Op. 67");
  assert.deepEqual(search("K. 466"), ["Piano Concerto No. 20 in D minor, K. 466"]);
  assert.deepEqual(search("tschaikowsky"), ["Swan Lake, Op. 20"], "a composer's other spelling");
  assert.deepEqual(search("frédéric"), search("Frederic"));
  assert.deepEqual(search("golbderg"), ["Goldberg Variations, BWV 988"]);
  assert.deepEqual(search("goldfinch"), []);
});

test("ranking: the name a title has in quotes is the work's nickname", async (t) => {
  const WINTER = "Violin Concerto in F minor, Op. 8 No. 4, RV 297 “Winter”";
  const { c } = await library(t, [
    { composer: "Antonio Vivaldi", title: WINTER, by: ["Janine Jansen"] },
    { composer: "Philip Glass", title: "Winter Music", by: ["Víkingur Ólafsson", "Lavinia Meijer"] },
  ]);
  assert.deepEqual(titlesOf(c)("winter"), [WINTER, "Winter Music"]);
});

test("a rebuild replaces the whole index, and only when the catalogue changed", async (t) => {
  const { c, db, metadata, works } = await library(t);
  const search = titlesOf(c);
  assert.equal(ensureSearchIndex(c).rebuilt, false);
  metadata.derived(works.get("The Bells, Op. 35"), "nickname", "Kolokola");
  assert.deepEqual(search("kolokola"), [], "a search never rebuilds");
  // What a rebuild that was cut off left behind.
  db.exec("CREATE TABLE search_doc_next (id INTEGER)");
  assert.equal(ensureSearchIndex(c).rebuilt, true);
  assert.deepEqual(search("kolokola"), ["The Bells, Op. 35"]);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'search%'").all().map((row) => row.name).sort();
  assert.deepEqual(names, ["search_doc", "search_doc_sort_title", "search_facet", "search_facet_doc", "search_key", "search_state", "search_term"]);
});

test("the background worker rebuilds the index once no scan waits; a menu action's run doesn't", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const input = { settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, hostFeatures: [] };
  const album = await tagAlbum(path.join(folders.libraryFolder, "801"), { id: 801, ...fifth(), artist: "Berliner Philharmoniker" });
  await albumGroups({ ...input, album }, { startWorker: () => {} });
  const logs = [];
  const ctx = { ...folders, settings: {}, log: (line) => logs.push(line) };
  const rebuilds = () => logs.filter((line) => /index rebuilt/.test(line)).length;
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  assert.equal(rebuilds(), 0);
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    // A job another run is working on.
    const job = new ModelJobs(c).enqueue("album_scan", "busy", { priority: 1 });
    c.db.prepare("UPDATE model_job SET state='running',owner='other',lease_until=? WHERE id=?").run(Date.now() + 600_000, job);
    await runModelJobs(ctx, { budgetMs: 60_000 });
    assert.equal(rebuilds(), 0);
    c.db.prepare("DELETE FROM model_job WHERE id=?").run(job);
  } finally {
    c.close();
  }
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(rebuilds(), 1);
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(rebuilds(), 1, "nothing changed");
});
