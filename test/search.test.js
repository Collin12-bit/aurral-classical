// Classical works and composers in Aurral's search.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { fifth, tagAlbum } from "./library-album.js";
import { library } from "./search-library.js";
import plugin from "../src/index.js";
import { albumGroups } from "../src/model/album-groups.js";
import { runModelJobs } from "../src/model/runtime.js";
import { searchLibrary } from "../src/model/search.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));

const titlesOf = (c) => (query) => searchLibrary(c, query).map((result) => result.title);

test("the manifest offers page results", () => {
  assert.deepEqual(manifest.search, { label: "Classical", kinds: ["page"] });
  assert.equal(typeof plugin.search, "function");
});

test("the right page comes first", async (t) => {
  const { c, works } = await library(t);
  const search = titlesOf(c);
  const first = (query) => search(query)[0];
  const FIFTH = "Symphony No. 5 in C minor, Op. 67";
  const cases = {
    "beethoven 5": FIFTH,
    "op 67": FIFTH,
    "Op.67": FIFTH,
    goldberg: "Goldberg Variations, BWV 988",
    "swan lake": "Swan Lake, Op. 20",
    rachmaninov: "Sergei Rachmaninoff",
    // Catalogue numbers, however they are written.
    "K. 466": "Piano Concerto No. 20 in D minor, K. 466",
    "kv466": "Piano Concerto No. 20 in D minor, K. 466",
    "op 27 no 2": "Piano Sonata No. 14 in C-sharp minor, Op. 27 No. 2",
    "bwv 988": "Goldberg Variations, BWV 988",
    // Accents, spellings, beginnings and slips.
    chopin: "Frédéric Chopin",
    "Frederic Chopin": "Frédéric Chopin",
    "tschaikowsky swan lake": "Swan Lake, Op. 20",
    beeth: "Ludwig van Beethoven",
    beethovn: "Ludwig van Beethoven",
    golbderg: "Goldberg Variations, BWV 988",
    // A nickname, a performer, a movement.
    moonlight: "Piano Sonata No. 14 in C-sharp minor, Op. 27 No. 2",
    "emperor zimerman": "Piano Concerto No. 5 in E-flat major, Op. 73",
    "clair de lune": "Suite bergamasque, L. 75",
    // Messiah has a movement of this name.
    symphony: FIFTH,
  };
  for (const [query, title] of Object.entries(cases)) assert.equal(first(query), title, query);
  assert.deepEqual(searchLibrary(c, "goldberg"), [
    { type: "page", id: `work-${works.get("Goldberg Variations, BWV 988")}`, title: "Goldberg Variations, BWV 988", detail: "Johann Sebastian Bach · 1 recording", page: `works/${works.get("Goldberg Variations, BWV 988")}` },
  ]);
});

test("composers: first for their name, last beside something else, several who share a name", async (t) => {
  const { c, person } = await library(t);
  const search = titlesOf(c);
  const [beethoven, ...theirs] = searchLibrary(c, "beethoven");
  assert.deepEqual(beethoven, { type: "page", id: `composer-${person("Ludwig van Beethoven")}`, title: "Ludwig van Beethoven", detail: "Composer · 4 works", page: `composers/${person("Ludwig van Beethoven")}` });
  assert.equal(theirs.length, 4);
  assert.match(theirs[0].detail, /2 recordings$/, "most recordings first");
  assert.equal(search("beethoven 5").at(-1), "Ludwig van Beethoven");
  assert.deepEqual(search("bach").slice(0, 2).sort(), ["Johann Christian Bach", "Johann Sebastian Bach"]);
  // His own works, then those named after him.
  assert.deepEqual(search("paganini"), ["Niccolò Paganini", "24 Caprices, Op. 1", "Rhapsody on a Theme of Paganini, Op. 43"]);
  // A performer is no result, but finds what they play.
  assert.deepEqual(search("glenn gould"), ["Goldberg Variations, BWV 988"]);
});

test("only what the Library has now: nothing unowned, deleted or gone, and nothing for too little to go on", async (t) => {
  const { c, db, works } = await library(t);
  const search = titlesOf(c);
  for (const query of ["", " ", "b", "—", null, undefined, "taylor swift", "winterreise", "schubert", "%", "x".repeat(5000)]) assert.deepEqual(search(query), [], String(query).slice(0, 20));
  assert.ok(search("op").length <= 5);
  // The index still has them: it is a little old.
  db.prepare("UPDATE entity SET deleted_at=1 WHERE id=?").run(works.get("Swan Lake, Op. 20"));
  assert.deepEqual(search("swan lake"), []);
  assert.deepEqual(search("tchaikovsky"), [], "a composer with nothing left");
  db.prepare("UPDATE track_link SET state='missing' WHERE json_extract(evidence,'$.hints.title')='Goldberg Variations, BWV 988'").run();
  assert.deepEqual(search("goldberg"), []);
});

test("the background worker keeps the index, and Aurral's call reads it", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const input = { settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, username: "listener", role: "user" }, hostFeatures: ["pages"] };
  const search = (extra = {}) => plugin.search({ ...input, query: "beethoven 5", ...extra });
  assert.deepEqual(await search(), [], "no catalogue yet");
  const album = await tagAlbum(path.join(folders.libraryFolder, "801"), { id: 801, ...fifth(), artist: "Berliner Philharmoniker" });
  await albumGroups({ ...input, album }, { startWorker: () => {} });
  const logs = [];
  const ctx = { ...folders, settings: {}, log: (line) => logs.push(line) };
  // A menu action's run leaves the index to the background.
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  assert.deepEqual(await search(), []);
  await runModelJobs(ctx, { budgetMs: 60_000 });
  const found = await search();
  assert.match(found[0].title, /^Symphony No\. 5/);
  assert.match(found[0].page, /^works\/[0-9a-f-]{36}$/);
  assert.equal(found[1].title, "Ludwig van Beethoven");
  assert.equal(logs.filter((line) => /index rebuilt/.test(line)).length, 1);
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(logs.filter((line) => /index rebuilt/.test(line)).length, 1, "nothing changed");
  assert.deepEqual(await search({ hostFeatures: [] }), [], "a host without plugin pages");
});
