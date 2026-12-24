// What the background's own lookups share: when one starts, and how a run
// pauses, stops and ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { enqueueLookup, runLookup } from "../src/model/background-lookup.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { ModelJobs } from "../src/model/jobs.js";
import { tempFolders } from "./helpers.js";

const TYPE = "test_lookup";

// A lookup over `items`: `answers(item)` says whether an answer came. Items
// answered leave the list, as marked entities do.
async function lookup(t, items, answers = () => true) {
  const { root } = await tempFolders();
  const c = await openCatalogue(root);
  t.after(async () => {
    c.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const jobs = new ModelJobs(c);
  const left = new Set(items);
  const state = { c, jobs, left, asked: [], logged: [], finished: 0, enqueue: () => enqueueLookup(c, TYPE, "v1", () => left.size) };
  state.run = async ({ deadline = Infinity, interrupt = async () => false } = {}) => {
    const job = jobs.claim("test");
    await runLookup({ log: (line) => state.logged.push(line) }, jobs, job, { label: "Test", progress: { found: 0 }, deadline, interrupt, finish: () => state.finished++ }, async (run) => {
      for (const item of [...left]) {
        await run.next();
        state.asked.push(item);
        if (!answers(item)) {
          run.failed(`no answer for ${item}`);
          continue;
        }
        left.delete(item);
        run.progress.found++;
        run.answered();
      }
    });
    return jobs.get(job.id);
  };
  // As if every job had ended that much longer ago.
  state.later = (ms) => c.db.prepare("UPDATE model_job SET lease_until=lease_until-?").run(ms);
  return state;
}

test("a lookup starts only when nothing else waits and something is left to ask", async (t) => {
  const { jobs, c, left, enqueue, run } = await lookup(t, ["a"]);
  const other = jobs.enqueue("album_scan", "other", {});
  assert.equal(enqueue(), false);
  c.db.prepare("DELETE FROM model_job WHERE id=?").run(other);
  assert.equal(enqueue(), true);
  assert.equal(enqueue(), false, "one at a time");
  const job = await run();
  assert.deepEqual([job.state, job.progress, left.size], ["done", { found: 1 }, 0]);
  assert.equal(enqueue(), false, "nothing left");
});

test("a run that is out of time or interrupted goes on from there, and finishes once", async (t) => {
  const state = await lookup(t, ["a", "b", "c", "d"]);
  state.enqueue();
  let checks = 0;
  let job = await state.run({ interrupt: async () => checks++ >= 2 });
  assert.deepEqual([job.state, job.progress.found, state.finished], ["queued", 2, 0]);
  assert.equal(job.attempt, 0, "a pause uses up no attempt");
  job = await state.run({ deadline: 0 });
  assert.equal(job.state, "queued");
  job = await state.run();
  assert.deepEqual([job.state, job.progress.found, state.finished], ["done", 4, 1]);
  assert.deepEqual(state.asked, ["a", "b", "c", "d"]);
});

test("three without an answer in a row stop a lookup, and it is left alone for an hour", async (t) => {
  let down = true;
  const state = await lookup(t, ["a", "b", "c", "d", "e"], (item) => item === "a" || !down);
  state.enqueue();
  const job = await state.run();
  assert.deepEqual([job.state, job.progress], ["done", { found: 1, unanswered: 3, stopped: "3 unanswered" }]);
  assert.deepEqual(state.asked, ["a", "b", "c", "d"]);
  assert.deepEqual(state.logged[0], "Test skipped: no answer for b");
  assert.equal(state.finished, 1);
  assert.equal(state.enqueue(), false);
  down = false;
  state.later(30 * 60_000);
  assert.equal(state.enqueue(), false);
  state.later(31 * 60_000);
  assert.equal(state.enqueue(), true);
  assert.equal((await state.run()).progress.stopped, undefined);
  assert.equal(state.left.size, 0);
});

test("a few unanswered here and there don't stop it, and are asked again an hour later", async (t) => {
  const state = await lookup(t, ["a", "b", "c", "d", "e", "f"], (item) => "bdf".indexOf(item) < 0);
  state.enqueue();
  const job = await state.run();
  assert.deepEqual([job.progress.found, job.progress.stopped, state.asked.length], [3, "3 unanswered", 6]);
  assert.equal(state.enqueue(), false);
  state.later(61 * 60_000);
  assert.equal(state.enqueue(), true);
});

test("a fault in a lookup is tried again and logged, and a lost lease changes nothing", async (t) => {
  const state = await lookup(t, ["a"], () => {
    throw new Error("broken");
  });
  state.enqueue();
  const job = await state.run();
  assert.deepEqual([job.state, job.error, state.logged, state.finished], ["retry", "broken", ["Test failed: broken"], 0]);

  const taken = await lookup(t, ["a", "b"], (item) => {
    // Another run took the job over meanwhile.
    if (item === "a") taken.c.db.prepare("UPDATE model_job SET owner='another',generation=generation+1").run();
    return true;
  });
  taken.enqueue();
  assert.deepEqual([(await taken.run()).owner, taken.asked, taken.finished], ["another", ["a"], 0]);
});
