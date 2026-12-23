// The steps after an album's MusicBrainz lookups: English names for its
// works, however many runs a box set's take, and a second look at tracks
// whose work another album brought.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tempFolders } from "./helpers.js";
import { autoMatchTaggedWorks } from "../src/model/auto-match.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { IDENTIFY } from "../src/model/identify-queue.js";
import { ModelJobs } from "../src/model/jobs.js";
import { classify, reconcile } from "../src/model/reconcile.js";
import { runModelJobs } from "../src/model/runtime.js";

const idOf = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("a box set's names take several runs, each going on where the last stopped; then leftover tracks are matched again", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const read = async (work) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return await work(c);
    } finally {
      c.close();
    }
  };
  const albums = { box: Array.from({ length: 8 }, (_, i) => `Walzer Nr. ${i + 1}, S. ${i + 1}: I. Lento`), late: ["Sonata No. 1, Op. 1: I. Allegro", "Sonata No. 1, Op. 1: II. Largo"] };
  await read((c) => {
    c.db.prepare("INSERT INTO core_instance VALUES ('i','e',0)").run();
    const tracks = Object.entries(albums).flatMap(([id, titles]) =>
      titles.map((title, i) => ({
        coreId: `${id}-${i}`,
        fileId: `${id}-${i}`,
        path: `/library/${id}/${i}.flac`,
        size: 1000,
        durationMs: 60000,
        fingerprint: `audio-sha256-v2:${id}-${i}`,
        albumId: id,
        hints: { album: id, albumArtist: "Pianist", artist: "Pianist", composer: ["Franz Liszt"], genres: ["Classical"], work: "", trackNumber: i + 1, discNumber: 1, title },
      })),
    );
    for (const row of reconcile(c, { version: 1, complete: true, instanceId: "i", epoch: "e", generation: 1, tracks })) classify(c, row.id, row.hints);
    autoMatchTaggedWorks(c, { albumId: "box", actor: "admin", allowStructuredTitles: true });
    const works = c.db
      .prepare("SELECT DISTINCT r.work_id AS id FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE json_extract(t.evidence,'$.albumId')='box'")
      .all();
    assert.equal(works.length, 8);
    works.forEach(({ id }, i) => c.externalIdentity(id, "musicbrainz", "work", idOf(i), { evidence: {} }));
    const jobs = new ModelJobs(c);
    jobs.enqueue(IDENTIFY, `${IDENTIFY}:late`, { albumId: "late", priority: 0 }, { maxAttempts: 5 });
    c.db.prepare("UPDATE model_job SET state='done' WHERE key=?").run(`${IDENTIFY}:late`);
    jobs.enqueue(IDENTIFY, `${IDENTIFY}:box`, { albumId: "box", priority: 0 }, { maxAttempts: 5 });
  });
  const asked = [];
  const mb = {
    lastResult: "ok",
    async get(_kind, id) {
      asked.push(id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { id, title: "Walzer", aliases: [{ name: `Waltz ${id.slice(-2)}`, locale: "en", primary: true, type: "Work name" }], relations: [] };
    },
  };
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb };
  const job = () => read((c) => ({ ...c.db.prepare("SELECT state,attempt,progress FROM model_job WHERE key=?").get(`${IDENTIFY}:box`) }));
  let runs = 0;
  while ((await job()).state !== "done" && runs < 60) {
    runs++;
    await runModelJobs(ctx, { budgetMs: 250, crawl: false });
  }
  const after = await job();
  assert.equal(after.state, "done");
  assert.ok(runs > 2, `${runs} runs`);
  assert.equal(after.attempt, 1, "a run that stops for time uses up no attempt");
  assert.deepEqual(asked.toSorted(), Array.from({ length: 8 }, (_, i) => idOf(i)), "each work is asked for once");
  assert.deepEqual(Object.keys(JSON.parse(after.progress)).sort(), ["cursor", "errors", "identified", "matched"]);
  await read((c) => assert.equal(c.db.prepare("SELECT count(*) AS n FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE json_extract(t.evidence,'$.albumId')='late'").get().n, 2));
});

test("a match that outlasts the job's lease still counts", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const folder = path.join(folders.dataFolder, "model");
  let c = await openCatalogue(folder);
  c.db.prepare("INSERT INTO core_instance VALUES ('i','e',0)").run();
  new ModelJobs(c).enqueue(IDENTIFY, `${IDENTIFY}:slow`, { albumId: "slow", priority: 0 }, { maxAttempts: 5 });
  c.close();
  // Every look at the clock during the match is 70 seconds on.
  const now = Date.now;
  let late = 0;
  t.after(() => (Date.now = now));
  const { prepare } = DatabaseSync.prototype;
  t.after(() => (DatabaseSync.prototype.prepare = prepare));
  DatabaseSync.prototype.prepare = function (sql) {
    if (!late && new Error().stack.includes("autoMatchTaggedWorks")) late = 70_000;
    return prepare.call(this, sql);
  };
  Date.now = () => now() + late;
  await runModelJobs({ ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null } }, { budgetMs: 300_000, crawl: false });
  c = await openCatalogue(folder);
  assert.equal(late, 70_000);
  assert.deepEqual({ ...c.db.prepare("SELECT state,attempt FROM model_job WHERE key=?").get(`${IDENTIFY}:slow`) }, { state: "done", attempt: 1 });
  c.close();
});

test("matching never reads the whole audit log, which grows with every scan", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  const plan = (sql) => c.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join("; ");
  for (const where of ["action LIKE 'editor.%' AND target_id IN (?,?)", "action IN ('work.merge','person.merge') AND target_id=?"])
    assert.match(plan(`SELECT 1 FROM audit_event WHERE ${where} LIMIT 1`), /^SEARCH audit_event USING (?:COVERING )?INDEX audit_event_target/);
  c.close();
});
