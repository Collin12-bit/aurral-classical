import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { reconcile, classify } from "../src/model/reconcile.js";
import { autoMatchTaggedWorks } from "../src/model/auto-match.js";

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
const movements = ["I. Allegro con brio", "II. Andante con moto", "III. Allegro", "IV. Allegro"];
// The same files as plugin 2.x named them (Aurral's file id, an audio
// fingerprint) and as 3.0 does (album and path, no fingerprint).
const files = ({ named = "2.x", folder = "/data/media/music/Beethoven", fingerprint = (i) => `audio-sha256-v2:${i}` } = {}) =>
  movements.map((title, i) => ({
    coreId: `${100 + i}`,
    fileId: named === "2.x" ? `${7000 + i}` : `A:${folder}/${i + 1}.flac`,
    path: `${folder}/${i + 1}.flac`,
    size: 1000 + i,
    durationMs: 60000 + i,
    ...(named === "2.x" && { fingerprint: fingerprint(i) }),
    albumId: "A",
    hints: {
      title: `Symphony No. 5 in C minor, Op. 67: ${title}`,
      album: "Beethoven 5",
      composer: ["Ludwig van Beethoven"],
      work: "",
      trackNumber: i + 1,
      discNumber: 1,
      genres: ["Classical"],
    },
  }));
const links = (c) => c.db.prepare("SELECT id,state FROM track_link ORDER BY core_id").all().map((row) => ({ ...row }));
const placed = (c) =>
  c.db
    .prepare(
      `SELECT t.id FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE t.state='active' ORDER BY i.sequence`,
    )
    .all()
    .map((row) => row.id);
const open = (c) => c.db.prepare("SELECT count(*) AS n FROM review_item WHERE status='open'").get().n;

test("a file read before 3.0 is the same file under its new name, at its path or moved", async (t) => {
  for (const folder of ["/data/media/music/Beethoven", "/data/media/aurral/Beethoven/Symphony 5"]) {
    generation = 0;
    const c = await setup(t);
    scan(c, files());
    autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
    const before = links(c);
    assert.equal(placed(c).length, 4);
    scan(c, files({ named: "3.0", folder }));
    autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
    assert.deepEqual(links(c), before, folder);
    assert.deepEqual(placed(c), before.map((row) => row.id));
    assert.equal(open(c), 0);
  }
});

test("files an earlier 3.0 scan set aside under their old names are taken back, and the copies it made dropped", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, files());
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const before = links(c);
  // As 3.0.0 did it: no file recognised, every old link set aside and a
  // new one made for the same file. A fingerprint that disagrees stands in
  // for the missing rule here.
  scan(c, files({ fingerprint: (i) => `audio-sha256-v2:other-${i}`, folder: "/data/media/aurral/Beethoven" }).map((file) => ({ ...file, fileId: `A:${file.path}` })));
  // …and asked about each old one, as this version no longer does.
  for (const old of c.db.prepare("SELECT id,core_id FROM track_link WHERE state='missing'").all()) {
    const twin = c.db.prepare("SELECT evidence FROM track_link WHERE core_id=? AND state='active'").get(old.core_id);
    c.db.prepare("UPDATE track_link SET state='review' WHERE id=?").run(old.id);
    c.review("track_link", old.id, { epochChanged: false, candidates: [], reused: [JSON.parse(twin.evidence)] });
  }
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  assert.equal(links(c).filter((row) => row.state === "review").length, 4);
  assert.equal(links(c).filter((row) => row.state === "active").length, 4);
  // The next scan, as 3.0 names them.
  scan(c, files({ named: "3.0", folder: "/data/media/aurral/Beethoven" }));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  assert.deepEqual(links(c), before);
  assert.deepEqual(placed(c), before.map((row) => row.id));
  assert.equal(open(c), 0);
});

test("a copy that replaced the file (a FLAC for an MP3) takes its place when its tags agree", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, files());
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const before = links(c);
  const replaced = (extra) =>
    files({ named: "3.0" }).map((file) => ({ ...file, path: file.path.replace(".flac", ".mp3"), fileId: file.fileId.replace(".flac", ".mp3"), size: 5000, durationMs: file.durationMs + 26, ...extra(file) }));
  scan(c, replaced(() => ({})));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  assert.deepEqual(links(c), before);
  assert.deepEqual(placed(c), before.map((row) => row.id));
  assert.equal(open(c), 0);
});

test("another recording under the same Aurral track is not taken for the old one", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, files());
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const before = links(c).map((row) => row.id);
  // Ten seconds longer: another performance.
  scan(c, files({ named: "3.0" }).map((file) => ({ ...file, size: 5000, durationMs: file.durationMs + 10000 })));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const now = links(c);
  assert.ok(now.filter((row) => row.state === "active").every((row) => !before.includes(row.id)));
  // The old files are gone, nothing waits on a question, and the new
  // recording is matched.
  assert.deepEqual(now.filter((row) => before.includes(row.id)).map((row) => row.state), ["missing", "missing", "missing", "missing"]);
  assert.equal(open(c), 0);
  assert.equal(placed(c).length, 4);
});

test("where the copy a 3.0 scan made was placed in another work, the copy is kept and the old link retired", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, files());
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const before = links(c).map((row) => row.id);
  // As 3.0.0 did it, then placed the copies in a work of their own (the
  // MusicBrainz-identified one, on the album that showed it).
  scan(c, files({ fingerprint: (i) => `audio-sha256-v2:other-${i}`, folder: "/data/media/aurral/Beethoven" }).map((file) => ({ ...file, fileId: `A:${file.path}` })));
  const twins = c.db.prepare("SELECT id,core_id FROM track_link WHERE state='active' ORDER BY core_id").all();
  for (const old of c.db.prepare("SELECT id,core_id FROM track_link WHERE state='missing'").all()) {
    const twin = c.db.prepare("SELECT evidence FROM track_link WHERE core_id=? AND state='active'").get(old.core_id);
    c.db.prepare("UPDATE track_link SET state='review' WHERE id=?").run(old.id);
    c.review("track_link", old.id, { epochChanged: false, candidates: [], reused: [JSON.parse(twin.evidence)] });
  }
  const work = c.createEntity("work"), performance = c.createEntity("performance");
  const pw = c.relate("performance_work", performance, work), realization = c.realization(work, pw);
  twins.forEach((twin, i) => {
    const movement = c.createEntity("movement"), segment = c.segment(twin.id, { kind: "whole" });
    c.relate("movement", work, movement, { position: i + 1 });
    const recording = c.createEntity("recording");
    c.relate("recording_performance", recording, performance);
    c.segmentContent(segment, c.recordingContent(recording, pw, { movement }));
    c.realizationItem(realization, segment, { movement, sequence: i + 1 });
  });
  scan(c, files({ named: "3.0", folder: "/data/media/aurral/Beethoven" }));
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const now = links(c);
  assert.deepEqual(now.filter((row) => before.includes(row.id)).map((row) => row.state), ["missing", "missing", "missing", "missing"]);
  assert.deepEqual(now.filter((row) => row.state === "active").map((row) => row.id), twins.map((row) => row.id));
  assert.deepEqual(placed(c), twins.map((row) => row.id));
  assert.equal(open(c), 0);
});

test("where the old link and the copy a 3.0 scan made both wait on a newer file, the placed one takes it", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, files());
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const before = links(c);
  scan(c, files({ fingerprint: (i) => `audio-sha256-v2:other-${i}`, folder: "/data/media/aurral/Beethoven" }).map((file) => ({ ...file, fileId: `A:${file.path}` })));
  // The file was then encoded again: both the old link and its copy ask
  // about the new one.
  const encoded = files({ named: "3.0", folder: "/data/media/aurral/Beethoven" }).map((file) => ({ ...file, size: 9000, durationMs: file.durationMs + 26 }));
  for (const link of c.db.prepare("SELECT id,core_id FROM track_link").all()) {
    c.db.prepare("UPDATE track_link SET state='review' WHERE id=?").run(link.id);
    c.review("track_link", link.id, { epochChanged: false, candidates: [], reused: [encoded.find((file) => file.coreId === link.core_id)] });
  }
  scan(c, encoded);
  autoMatchTaggedWorks(c, { albumId: "A", allowStructuredTitles: true });
  const now = links(c);
  assert.deepEqual(now.filter((row) => row.state === "active"), before);
  assert.deepEqual(placed(c), before.map((row) => row.id));
  assert.equal(now.filter((row) => row.state === "missing").length, 4);
  assert.equal(open(c), 0);
});
