import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { reconcile, classify } from "../src/model/reconcile.js";
import { autoMatchTaggedWorks, resolvedName, splitTitle } from "../src/model/auto-match.js";

async function setup(t) {
  const folders = await tempFolders();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  t.after(async () => {
    try {
      c.close();
    } catch {}
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  return c;
}
let generation = 0;
function scan(c, tracks) {
  if (!generation) c.db.prepare("INSERT INTO core_instance VALUES ('i','e',0)").run();
  const rows = reconcile(c, { version: 1, complete: true, instanceId: "i", epoch: "e", generation: ++generation, tracks });
  for (const row of rows) classify(c, row.id, row.hints);
}
// Hexaméron as MusicBrainz tags it: each variation credited to the pianist
// who wrote it, Liszt only on his own parts.
const parts = [
  ["Introduction", ["Franz Liszt"]],
  ["Tema", ["Vincenzo Bellini", "Franz Liszt"]],
  ["Variation I", ["Sigismond Thalberg"]],
  ["Variation II", ["Franz Liszt"]],
  ["Variation III", ["Johann Peter Pixis"]],
  ["Finale", ["Franz Liszt"]],
];
const hexameron = (albumId, { title = (part) => `Hexaméron, S. 392: ${part}` } = {}) =>
  parts.map(([part, composer], i) => ({
    coreId: `${albumId}-${i}`,
    fileId: `${albumId}-${i}`,
    path: `/library/${albumId}/${i}.flac`,
    size: 1000,
    durationMs: 60000,
    fingerprint: `audio-sha256-v2:${albumId}-${i}`,
    albumId,
    hints: {
      title: title(part),
      album: "Liszt: Complete Piano Music",
      artist: `${composer.join("; ")} — Leslie Howard`,
      composer,
      work: "",
      trackNumber: i + 1,
      discNumber: 1,
      genres: ["Classical"],
    },
  }));
const recordings = (c) =>
  c.db
    .prepare(
      `SELECT r.work_id AS work,count(i.id) AS n FROM realization r JOIN realization_item i ON i.realization_id=r.id
       GROUP BY r.id ORDER BY n DESC`,
    )
    .all();
const composerOf = (c, work) =>
  c.db
    .prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'")
    .all(work)
    .map((row) => resolvedName(c, row.contributor_id, "name"));

test("a colon straight before a numbered part splits work from part", () => {
  assert.deepEqual(splitTitle("Ungarischer Romanzero, S241a:No 14, D major"), { head: "Ungarischer Romanzero, S241a", tail: "No 14, D major" });
  assert.deepEqual(splitTitle("Sonata K.330:II. Andante cantabile"), { head: "Sonata K.330", tail: "II. Andante cantabile" });
  // Not a catalogue number's own colon, nor a time.
  assert.equal(splitTitle("Hob. XVI:52").head, "");
  assert.equal(splitTitle("Symphony 1:30").head, "");
});

test("an album's tracks of one Searle number are one Liszt work, even those crediting only another composer", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, hexameron("A"));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const made = recordings(c);
  assert.deepEqual(made.map((r) => r.n), [6], JSON.stringify(made));
  assert.deepEqual(composerOf(c, made[0].work), ["Franz Liszt"]);
});

// The split an older version left: the album's last tracks moved into a
// recording of their own, with its own performance.
function splitOff(c, from) {
  const items = c.db
    .prepare(
      `SELECT i.id,i.movement_id,i.sequence,s.track_link_id AS track,r.work_id AS work FROM realization_item i
       JOIN realization r ON r.id=i.realization_id JOIN segment s ON s.id=i.segment_id WHERE i.sequence>=? ORDER BY i.sequence`,
    )
    .all(from);
  const work = items[0].work;
  const performance = c.createEntity("performance");
  const pw = c.relate("performance_work", performance, work);
  const recording = c.createEntity("recording");
  c.relate("recording_performance", recording, performance);
  const realization = c.realization(work, pw);
  items.forEach((item, i) => {
    c.detachItem(item.id, { dropRecording: true });
    const segment = c.segment(item.track, { kind: "whole" });
    const content = c.recordingContent(recording, pw, { movement: item.movement_id, position: i + 1 });
    c.segmentContent(segment, content);
    c.realizationItem(realization, segment, { movement: item.movement_id, sequence: i + 1 });
  });
}

test("one work an older version split into recordings is joined into one, in album order", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, hexameron("A"));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  splitOff(c, 4);
  splitOff(c, 3);
  assert.deepEqual(recordings(c).map((r) => r.n), [2, 2, 2]);
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  assert.deepEqual(recordings(c).map((r) => r.n), [6]);
  const order = c.db
    .prepare(
      `SELECT json_extract(t.evidence,'$.hints.trackNumber') AS n FROM realization_item i JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id ORDER BY i.sequence`,
    )
    .all()
    .map((row) => row.n);
  assert.deepEqual(order, [1, 2, 3, 4, 5, 6]);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM audit_event WHERE action='work.join_split_recordings'").get().n, 1);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM entity WHERE kind='performance' AND deleted_at IS NULL").get().n, 1);
});

test("a recording someone picked is never joined", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, hexameron("A"));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  splitOff(c, 4);
  const { id, work_id } = c.db.prepare("SELECT id,work_id FROM realization LIMIT 1").get();
  c.db.prepare("INSERT INTO admin_work_pick VALUES (?,?,1,0)").run(work_id, id);
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  assert.deepEqual(recordings(c).map((r) => r.n), [3, 3]);
});

// A ballet on one album, one of its tracks linked by MusicBrainz to the
// work's later revision.
const scenes = ["The Shrovetide Fair", "Russian Dance", "Petrushka's Room", "The Moor's Room", "Dance of the Coachmen", "The Masqueraders"];
const petrushka = (albumId) =>
  scenes.map((scene, i) => ({
    coreId: `${albumId}-${i}`,
    fileId: `${albumId}-${i}`,
    path: `/library/${albumId}/${i}.flac`,
    size: 1000,
    durationMs: 60000,
    fingerprint: `audio-sha256-v2:${albumId}-${i}`,
    albumId,
    hints: {
      title: `Petrushka: ${scene}`,
      album: "Stravinsky: Petrushka",
      artist: "Igor Stravinsky — London Symphony Orchestra",
      composer: ["Igor Stravinsky"],
      work: "",
      trackNumber: i + 1,
      discNumber: 1,
      genres: ["Classical"],
    },
  }));
const linkedTo = (c, stray, { strayWork = "mb-petrushka-1946" } = {}) =>
  new Map(
    c.db
      .prepare("SELECT id,json_extract(evidence,'$.hints.trackNumber') AS n,json_extract(evidence,'$.hints.title') AS title FROM track_link")
      .all()
      .map(({ id, n, title }) => [
        id,
        {
          work: "Petrushka",
          workId: stray.includes(n) ? strayWork : "mb-petrushka",
          movement: title.split(": ")[1],
          leafWorkId: `leaf-${n}`,
          composers: ["Igor Stravinsky"],
          composerIds: {},
          aliases: [],
        },
      ]),
  );
const placed = (c) =>
  c.db
    .prepare(
      `SELECT r.work_id AS work,json_extract(t.evidence,'$.hints.trackNumber') AS n FROM realization r
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       ORDER BY r.id,i.sequence`,
    )
    .all();

test("a track of an opera or ballet MusicBrainz links to a sibling version stays in the performance", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, petrushka("A"));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true, providerMatches: linkedTo(c, [5]) });
  const rows = placed(c);
  assert.equal(new Set(rows.map((row) => row.work)).size, 1, JSON.stringify(rows));
  assert.deepEqual(rows.map((row) => row.n), [1, 2, 3, 4, 5, 6]);
  // The stray movement sits in the work in album order.
  const work = rows[0].work;
  const order = c.db
    .prepare("SELECT r.target_id FROM relation r WHERE r.kind='movement' AND r.source_id=? ORDER BY r.position")
    .all(work)
    .map((row) => resolvedName(c, row.target_id, "title"));
  assert.equal(order[4], "Dance of the Coachmen", JSON.stringify(order));
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM audit_event WHERE action='work.join_sibling_runs'").get().n, 1);
});

test("two works that only share a title start are not joined: a catalogue number tells them apart", async (t) => {
  generation = 0;
  const c = await setup(t);
  const tracks = petrushka("A").map((track, i) => ({
    ...track,
    hints: { ...track.hints, title: i < 3 ? `Sonata, K. 545: ${scenes[i]}` : `Sonata, K. 330: ${scenes[i]}`, composer: ["Wolfgang Amadeus Mozart"] },
  }));
  scan(c, tracks);
  const matches = new Map(
    c.db
      .prepare("SELECT id,json_extract(evidence,'$.hints.trackNumber') AS n,json_extract(evidence,'$.hints.title') AS title FROM track_link")
      .all()
      .map(({ id, n, title }) => [
        id,
        { work: title.split(": ")[0], workId: n < 4 ? "mb-545" : "mb-330", movement: title.split(": ")[1], leafWorkId: `leaf-${n}`, composers: ["Wolfgang Amadeus Mozart"], composerIds: {}, aliases: [] },
      ]),
  );
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true, providerMatches: matches });
  assert.equal(new Set(placed(c).map((row) => row.work)).size, 2);
});

test("volumes of a set are not one performance, however alike their titles", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, petrushka("A"));
  const matches = new Map(
    [...linkedTo(c, [5, 6])].map(([id, match]) => [
      id,
      { ...match, work: match.workId === "mb-petrushka" ? "Etudes for Piano, Volume 1" : "Etudes for Piano, Volume 2", workId: match.workId === "mb-petrushka" ? "mb-v1" : "mb-v2" },
    ]),
  );
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true, providerMatches: matches });
  assert.equal(new Set(placed(c).map((row) => row.work)).size, 2);
});

// Piano arrangements of two songs from one set, which MusicBrainz files
// under the set.
const romances = (albumId) =>
  ["Lilacs, op. 21 no. 5 (Version for Piano)", "How Fair This Spot, op. 21 no. 7 (Transcr. Volodos for Piano)"].map((title, i) => ({
    coreId: `${albumId}-${i}`,
    fileId: `${albumId}-${i}`,
    path: `/library/${albumId}/${i}.flac`,
    size: 1000,
    durationMs: 60000,
    fingerprint: `audio-sha256-v2:${albumId}-${i}`,
    albumId,
    hints: { title, album: "Rachmaninoff / Tchaikovsky", composer: ["Sergei Rachmaninoff"], work: "", trackNumber: 8 + i, discNumber: 1, genres: ["Classical"] },
  }));
const inSongSet = (c) =>
  new Map(
    c.db
      .prepare("SELECT id,json_extract(evidence,'$.hints.title') AS title FROM track_link")
      .all()
      .map(({ id, title }) => [id, { work: "12 Romances, op. 21", workId: "mb-romances", movement: title.split(" (")[0], leafWorkId: `leaf-${title}`, composers: ["Sergei Rachmaninoff"], composerIds: {}, aliases: [] }]),
  );
const titles = (c) =>
  c.db
    .prepare("SELECT DISTINCT r.work_id AS work FROM realization r")
    .all()
    .map((row) => resolvedName(c, row.work, "title"))
    .sort();

test("an arrangement a track's title names is a piece of its own, though MusicBrainz files it under the original", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, romances("A"));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true, providerMatches: inSongSet(c) });
  assert.ok(!titles(c).includes("12 Romances, op. 21"), JSON.stringify(titles(c)));
});

test("arrangements an earlier pass filed under the original are made pieces of their own", async (t) => {
  generation = 0;
  const c = await setup(t);
  // Read first without the arrangement in the title, as MusicBrainz files them.
  const plain = romances("A").map((track) => ({ ...track, hints: { ...track.hints, title: track.hints.title.split(" (")[0] } }));
  scan(c, plain);
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true, providerMatches: inSongSet(c) });
  assert.deepEqual(titles(c), ["12 Romances, op. 21"]);
  scan(c, romances("A"));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  assert.deepEqual(titles(c), ["How Fair This Spot, op. 21 no. 7 (Transcr. Volodos for Piano)", "Lilacs, op. 21 no. 5 (Version for Piano)"]);
});
