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
