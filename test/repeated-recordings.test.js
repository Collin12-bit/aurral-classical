// One performance on several releases: when two recordings of a work are one.
import assert from "node:assert/strict";
import test from "node:test";
import { groupRecordings, sameRecording } from "../src/search/engine.js";

let next = 0;
const recording = (ms, { by = ["Soloist"], mbids = [], album = `album-${++next}`, from = 0 } = {}) => ({
  id: `r${++next}`, workId: "w", albums: [album], performerNames: by, mbids: [...mbids].sort(),
  parts: new Map(ms.map((value, i) => [`m${i + from}`, value])), trackMs: ms,
});
const FULL = ["Soloist", "Orchestra", "Conductor"];
const CONCERTO = [598_000, 634_000, 689_000];

test("a release that names only the soloist holds the same recording, by three timings", () => {
  assert.ok(sameRecording(recording(CONCERTO), recording([597_500, 633_800, 689_100], { by: FULL, mbids: ["a", "b", "c"] })));
  assert.ok(sameRecording(recording(CONCERTO), recording([598_000, 634_000, 691_300], { by: FULL })), "a little more silence at the end of a long movement");
  assert.ok(!sameRecording(recording(CONCERTO), recording([610_000, 634_000, 689_000], { by: FULL })));
  assert.ok(!sameRecording(recording(CONCERTO), recording(CONCERTO, { by: ["Someone else", "Orchestra"] })));
  // Two timings, or one, could agree by chance.
  assert.ok(!sameRecording(recording([300_000, 200_000]), recording([300_000, 200_000], { by: FULL })));
  assert.ok(sameRecording(recording([300_000, 200_000]), recording([300_500, 200_000])));
});

test("one variation of many cut elsewhere, and MusicBrainz telling recordings apart", () => {
  const variations = Array.from({ length: 26 }, (_, i) => 20_000 + i * 1000);
  const cut = variations.map((ms, i) => (i === 2 ? ms + 2_100 : ms));
  assert.ok(sameRecording(recording(variations), recording(cut)));
  assert.ok(!sameRecording(recording(variations), recording(variations.map((ms, i) => (i < 6 ? ms + 2_600 : ms)))));
  assert.ok(!sameRecording(recording(CONCERTO, { mbids: ["a", "b", "c"] }), recording(CONCERTO, { mbids: ["d", "e", "f"] })));
  assert.ok(sameRecording(recording(CONCERTO, { mbids: ["a", "b", "c"] }), recording(CONCERTO, { mbids: ["a", "e", "f"] })), "one shared, and every timing agrees");
});

test("a movement on a compilation belongs to its whole recording, which speaks for both", () => {
  const excerpt = recording([634_000], { mbids: ["b"], from: 1 });
  const whole = recording(CONCERTO, { mbids: ["a", "b", "c"], by: FULL });
  const [group, ...rest] = groupRecordings([excerpt, whole]);
  assert.equal(rest.length, 0);
  assert.equal(group.key, whole.id);
  // Two albums that share one movement and differ in the others.
  assert.equal(groupRecordings([recording([1000, 2000], { mbids: ["a", "b"] }), recording([2000, 90_000], { mbids: ["b", "x"], from: 1 })]).length, 2);
  // Nor does it need MusicBrainz: a long movement as long to the second, or
  // two, by the same people. A short piece could be another performance.
  assert.ok(sameRecording(recording([634_400], { from: 1 }), recording(CONCERTO, { by: FULL })));
  assert.ok(sameRecording(recording([200_000, 100_900]), recording([200_500, 100_000, 90_000], { by: FULL })));
  assert.ok(!sameRecording(recording([200_000]), recording([200_000, 100_000, 90_000])));
  assert.ok(!sameRecording(recording([637_000], { from: 1 }), recording(CONCERTO, { by: FULL })));
  assert.ok(!sameRecording(recording([634_000], { from: 1, by: ["Someone else"] }), recording(CONCERTO, { by: FULL })));
  // Never two on one album.
  assert.ok(!sameRecording(recording(CONCERTO, { album: "one" }), recording(CONCERTO, { album: "one" })));
});
