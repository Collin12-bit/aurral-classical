// Parts of one work that other pieces stand between on an album, and tracks
// filed by a number misread or mistyped.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { migrations } from "../src/model/schema.js";
import { reconcile, classify } from "../src/model/reconcile.js";
import { movementParts } from "../src/model/matching/titles.js";
import { resolvedName } from "../src/model/matching/names.js";
import { autoMatchTaggedWorks } from "../src/model/auto-match.js";

async function setup(t) {
  const folders = await tempFolders();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  c.db.prepare("INSERT INTO core_instance VALUES ('i','e',0)").run();
  t.after(async () => {
    c.close();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  return c;
}
// Each track is a title, or [title, its own tags].
const album = (albumId, list, { composer = "Ludwig van Beethoven", by = "Some Pianist" } = {}) =>
  list.map((entry, i) => {
    const [title, own = {}] = [].concat(entry);
    return {
      coreId: `${albumId}-${i}`,
      fileId: `${albumId}-${i}`,
      path: `/library/${albumId}/${i}.flac`,
      size: 1000,
      durationMs: 100_000 + i * 7000 + albumId.charCodeAt(0) * 900,
      fingerprint: `audio-sha256-v2:${albumId}-${i}`,
      albumId,
      hints: { title, album: `Album ${albumId}`, artist: `${composer} — ${own.by || by}`, composer: [composer], work: "", trackNumber: i + 1, discNumber: 1, genres: ["Classical"], ...own.hints },
    };
  });
let generation = 0;
function scan(c, tracks, passes = 2) {
  for (const row of reconcile(c, { version: 1, complete: true, instanceId: "i", epoch: "e", generation: ++generation, tracks })) classify(c, row.id, row.hints);
  for (let pass = 0; pass < passes; pass++)
    for (const albumId of new Set(tracks.map((track) => track.albumId))) autoMatchTaggedWorks(c, { albumId, settled: true });
}
// An album's recordings, as the track numbers each holds, by work.
const recordings = (c, albumId) => {
  const works = {};
  for (const row of c.db
    .prepare(
      `SELECT r.id,r.work_id AS work,json_extract(t.evidence,'$.hints.trackNumber') AS n FROM realization r JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE json_extract(t.evidence,'$.albumId')=? ORDER BY n`,
    )
    .all(albumId)) {
    const title = resolvedName(c, row.work, "title");
    ((works[title] ??= {})[row.id] ??= []).push(row.n);
  }
  return Object.fromEntries(Object.entries(works).map(([title, held]) => [title, Object.values(held)]));
};

const SET = "6 Bagatelles, Op. 126";
const bagatelle = (n) => `Bagatelle in ${["G major", "G minor", "E-flat major", "B minor", "G major", "E-flat major"][n - 1]}, Op. 126 No. ${n}`;
const whole = album("W", [1, 2, 3, 4, 5, 6].map((n) => [bagatelle(n), { hints: { work: SET } }]), { by: "Another Pianist" });
const ELISE = "Für Elise, WoO 59";
const RONDO = "Rondo in C major, Op. 51 No. 1";

test("pieces of a set with others between them are one recording of the album", async (t) => {
  const c = await setup(t);
  scan(c, [...whole, ...album("A", [bagatelle(1), ELISE, bagatelle(3), RONDO, bagatelle(5)])]);
  assert.deepEqual(recordings(c, "A")[SET], [[1, 3, 5]]);
  assert.deepEqual(recordings(c, "W")[SET], [[1, 2, 3, 4, 5, 6]]);
});

test("a movement tagged another way than the rest joins them across another piece", async (t) => {
  const c = await setup(t);
  const sonata = "Piano Sonata No. 14, Op. 27 No. 2";
  scan(c, album("A", [["I. Adagio sostenuto", { hints: { work: sonata } }], ELISE, `${sonata}: II. Allegretto`, `${sonata}: III. Presto agitato`]));
  assert.deepEqual(recordings(c, "A")[sonata], [[1, 3, 4]]);
});

test("a part played twice, or other performers, stay recordings of their own", async (t) => {
  const c = await setup(t);
  scan(c, [
    ...whole,
    ...album("A", [bagatelle(1), ELISE, bagatelle(3), RONDO, bagatelle(1)]),
    ...album("B", [[bagatelle(1), { by: "First Pianist" }], ELISE, [bagatelle(3), { by: "Second Pianist" }]]),
  ]);
  assert.deepEqual(recordings(c, "A")[SET].length, 3);
  assert.deepEqual(recordings(c, "B")[SET], [[1], [3]]);
});

test("a conductor with two orchestras is two performances", async (t) => {
  const c = await setup(t);
  const by = (orchestra) => ({ by: `${orchestra} — Some Conductor` });
  scan(c, [...whole, ...album("A", [[bagatelle(1), by("Berlin Philharmonic Orchestra")], ELISE, [bagatelle(3), by("Vienna Philharmonic Orchestra")]])]);
  assert.deepEqual(recordings(c, "A")[SET], [[1], [3]]);
});

test("St. Louis is Saint Louis", async (t) => {
  const c = await setup(t);
  const title = "Concerto for Violoncello and Orchestra";
  const tracks = (first) =>
    album("A", [[`${title}: I`, { by: first }], [`${title}: II`, { by: "Some Cellist — St. Louis Symphony Orchestra" }], [`${title}: III`, { by: "Some Cellist — St. Louis Symphony Orchestra" }]], { composer: "Donald Erb" });
  scan(c, tracks("Saint Louis Symphony Orchestra").slice(1));
  scan(c, tracks("Saint Louis Symphony Orchestra"));
  assert.deepEqual(recordings(c, "A")[title], [[1, 2, 3]]);
});

test("a numeral's small letters say which version, not a higher number", () => {
  assert.deepEqual(movementParts("VIiii. A minor (second edition)"), { index: 6, text: "a minor second edition" });
  assert.equal(movementParts("VIii. A minor").index, 6);
  assert.equal(movementParts("VIII. D major").index, 8);
  assert.equal(movementParts("viii. D major").index, 8);
  assert.equal(movementParts("XVIa. Valse allemande").index, 16);
});

test("a title with another work's opus number goes to the work it names", async (t) => {
  const c = await setup(t);
  const composer = "Sergei Rachmaninoff";
  const concerto = "Piano Concerto No. 4 in G minor, Op. 40";
  const rhapsody = "Rhapsody on a Theme of Paganini, Op. 43";
  const known = [
    ...album("W", ["I. Allegro vivace", "II. Largo", "III. Allegro vivace"].map((part) => `${concerto}: ${part}`), { composer }),
    ...album("X", ["Introduction", "Variation 1", "Variation 2"].map((part) => `${rhapsody}: ${part}`), { composer }),
  ];
  scan(c, known);
  const mistyped = album("A", [...["I. Allegro vivace", "II. Largo", "III. Allegro vivace"].map((part) => `${concerto}: ${part}`), "Rhapsody on a Theme of Paganini, Op. 40"], { composer });
  scan(c, [...known, ...mistyped], 3);
  assert.deepEqual(recordings(c, "A"), { [concerto]: [[1, 2, 3]], [rhapsody]: [[4]] });
  // A name the Library doesn't have elsewhere stays with its number.
  scan(c, [...known, ...album("B", ["Elegy on a Theme of Someone, Op. 40"], { composer })]);
  assert.equal(recordings(c, "B")[rhapsody], undefined);
});

test("the upgrade reads again only albums with more than one recording of a work", async (t) => {
  const c = await setup(t);
  scan(c, [...whole, ...album("A", [bagatelle(1), ELISE, bagatelle(3), RONDO, bagatelle(1)])]);
  for (const id of ["W", "A"]) c.db.prepare("INSERT INTO album_source(album_id,files,signature,scanned_at) VALUES (?,'[]','s',1)").run(id);
  c.db.exec(migrations.find((migration) => migration.version === 11).sql);
  const due = c.db.prepare("SELECT album_id AS id FROM album_source WHERE signature IS NULL").all().map((row) => row.id);
  assert.deepEqual(due, ["A"]);
});
