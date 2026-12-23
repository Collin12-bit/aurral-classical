// The instruments a work is for: from its title, and from who its recordings feature.
import assert from "node:assert/strict";
import test from "node:test";
import { instrumentsNamed, instrumentsOf } from "../src/model/instruments.js";
import { library } from "./search-library.js";

test("titles name instruments in the languages they come in", () => {
  for (const [title, instruments] of [
    ["Cello Concerto in B minor, op. 104", ["cello"]],
    ["Klavierkonzert a-Moll", ["piano"]],
    ["Sonate für Flöte und Klavier", ["piano", "flute"]],
    ["Violinsonate Nr. 1", ["violin"]],
    ["Suite pour violoncelle et orchestre", ["cello"]],
    ["Concerto for Recorder, Viola da gamba and Strings", ["viola-da-gamba", "recorder"]],
    ["Concerto for Viola d'amore", []],
    ["Triple Concerto for Violin, Cello and Piano", ["piano", "violin", "cello"]],
    ["Serenade for Tenor, Horn & Strings", ["horn"]],
    ["String Quartet no. 10 “Harp”, op. 74", []],
    ["The Magic Flute", []],
    ["Concerto for English horn", []],
    ["Des Knaben Wunderhorn", []],
    ["Das wohltemperierte Klavier", []],
    ["Symphony No. 5 in C minor", []],
  ])
    assert.deepEqual(instrumentsNamed(title), instruments, title);
});

// One work, each recording's players as [name, role, instrument].
async function found(t, ...recordings) {
  const { c, db, works } = await library(t, [{ composer: "Ada Composer", title: "Reverie", by: recordings.map((_, i) => `Placeholder ${i}`) }]);
  const performances = db.prepare("SELECT target_id AS id FROM credit WHERE role='performer' ORDER BY rowid").all();
  db.prepare("DELETE FROM credit WHERE role='performer'").run();
  recordings.forEach((players, i) =>
    players.forEach(([name, role, instrument], at) => {
      const person = c.createEntity(["orchestra", "choir"].includes(role) ? "ensemble" : "person", {});
      const kept = c.credit(performances[i].id, person, role, { instrument, position: at + 1, source: "provider" });
      assert.ok(kept, name);
    }),
  );
  const id = works.get("Reverie");
  return [...instrumentsOf(c, [{ id, title: "Reverie" }]).get(id)];
}
const player = (instrument, role = "performer") => [instrument || role, role, instrument || null];

test("a recording features its soloist, not the pianist who accompanies or the orchestra", async (t) => {
  assert.deepEqual(await found(t, [player("Cello"), player("Piano")]), ["cello"]);
  assert.deepEqual(await found(t, [player("Piano"), player("Baritone")]), ["baritone"]);
  assert.deepEqual(await found(t, [player("Piano"), player("Piano")]), ["piano"]);
  assert.deepEqual(await found(t, [player("", "conductor"), player("", "orchestra"), player("Violin")]), ["violin"]);
  assert.deepEqual(await found(t, [player("", "orchestra"), player("Oboe"), player("Trumpet")]), []);
  assert.deepEqual(await found(t, [player("", "choir"), player("", "orchestra"), player("Soprano")]), []);
  assert.deepEqual(await found(t, [player("Violin"), player("Violin"), player("Viola"), player("Cello")]), [], "a string quartet");
  assert.deepEqual(await found(t, [player("Violin"), player("Cello"), player("Piano")]), ["violin", "cello"]);
});

test("a work is for what at least half of its recordings feature", async (t) => {
  const orchestra = [player("", "conductor"), player("", "orchestra")];
  assert.deepEqual(await found(t, orchestra, orchestra, [player("Piano")]), [], "an arrangement of a symphony");
  assert.deepEqual(await found(t, [player("Piano")], [player("Cello"), player("Piano")]), ["piano", "cello"]);
});
