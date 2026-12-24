// The admin page (`admin`): what the catalogue holds, what its rules left
// undecided or out of any work, and the admin's overrides.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, emptyMusicBrainz } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import plugin, { makeContext, modelJobs, waitForModel } from "../src/index.js";
import { PAGE_ACTIONS } from "../src/page-actions.js";
import { pageProblems } from "./page-schema.js";
import { LIMITS, workPageKey } from "../src/model/work-pages.js";
import { buildAdminPage } from "../src/model/admin-page.js";
import { ModelJobs } from "../src/model/jobs.js";

const FEATURES = ["pages", "actionResults", "sections", "homePages"];
const ADMIN = { id: 1, username: "admin", role: "admin" };
const LISTENER = { id: 2, username: "listener", role: "user" };

async function setup(t) {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const whole = await tagAlbum(path.join(folders.libraryFolder, "whole"), { id: 801, ...fifth() });
  const base = { settings: { mbMirror: await emptyMusicBrainz(t) }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder };
  await plugin.albumGroups({ ...base, user: ADMIN, album: whole });
  await waitForModel();
  const { DatabaseSync } = await import("node:sqlite");
  const db = () => new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  const page = (user = ADMIN, extra = {}) => ({ ...base, hostFeatures: FEATURES, user, page: "admin", ...extra });
  return { folders, base, whole, db, page };
}

const sectionOf = (page, id) => page.sections.find((section) => section.id === id);

test("only an admin sees the admin page", async (t) => {
  const { page } = await setup(t);
  assert.equal(await plugin.page(page(LISTENER)), null);
  assert.equal(await plugin.page(page({ id: 3 })), null, "no role, no page");
  const answer = await plugin.page(page());
  assert.equal(answer.header.title, "Classical catalogue");
  assert.equal(answer.header.detail, "1 work · 1 recording · 1 classical album");
  const facts = Object.fromEntries(sectionOf(answer, "catalogue").items.map((item) => [item.label, item.value]));
  assert.equal(facts["Albums read"], "1");
  assert.equal(facts["Classical albums"], "1");
  assert.equal(facts.Works, "1");
  assert.equal(facts.Recordings, "1");
  assert.match(facts["Last album read"], /^\d{4}-\d{2}-\d{2}$/);
  // Nothing undecided, out of a work or overridden: no lists.
  assert.deepEqual(answer.sections.map((section) => section.id), ["catalogue"]);
});

test("before there is a catalogue the admin page says what it waits for, and what went wrong", async (t) => {
  const { page, base, folders } = await setup(t);
  const empty = await tempFolders();
  t.after(() => fs.rm(empty.root, { recursive: true, force: true }));
  const early = { ...page(), dataFolder: empty.dataFolder };
  assert.equal(await plugin.page({ ...early, user: LISTENER }), null);
  const waiting = await plugin.page(early);
  assert.deepEqual(pageProblems(waiting), []);
  assert.deepEqual(waiting.sections.map((section) => section.id), ["waiting"]);
  assert.match(waiting.sections[0].body, /isn't made yet\. Without Aurral API access/);
  assert.match((await plugin.page({ ...early, api: { url: "http://aurral.test/api", key: "k" } })).sections[0].body, /starting within 15 minutes/);
  // An admin finds it from the home page.
  assert.ok(sectionOf(await plugin.page({ ...early, page: "home" }), "admin"));

  // A catalogue that can't be opened: the background work stops, and says so.
  const file = path.join(folders.dataFolder, "model", "classical.sqlite");
  for (const end of ["-wal", "-shm"]) await fs.rm(`${file}${end}`, { force: true });
  await fs.writeFile(file, "not a database ".repeat(100));
  await assert.rejects(modelJobs(makeContext(base), { budgetMs: 5000 }), /not a database/);
  const broken = await plugin.page(page());
  assert.deepEqual(pageProblems(broken), []);
  assert.deepEqual(broken.sections.map((section) => section.id), ["trouble", "waiting"]);
  assert.match(sectionOf(broken, "trouble").body, /^On \d{4}-\d\d-\d\d, with: file is not a database/);
  await assert.rejects(plugin.test({ ...base, user: ADMIN }), /background work stopped with: file is not a database/);
  // Once a run ends well there is nothing to say.
  await fs.rm(file);
  await modelJobs(makeContext(base), { budgetMs: 5000, crawl: false });
  const { sections } = await plugin.page(page());
  assert.ok(!sections.some((section) => ["trouble", "waiting"].includes(section.id)));
});

test("a record of the plugin's own that can't be read is said on the admin page and by Test", async (t) => {
  const { page, base, folders } = await setup(t);
  await fs.writeFile(path.join(folders.dataFolder, "originals.json"), '{"/music/old.flac":');
  await fs.writeFile(path.join(folders.dataFolder, "fills.json"), "");
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  const { body } = answer.sections[0];
  assert.match(body, /^originals\.json in the plugin's data folder is damaged\. Put back .* Tagging and undoing tags waits until then\.\n\nfills\.json /);
  await assert.rejects(plugin.test({ ...base, user: ADMIN }), /originals\.json in the plugin's data folder is damaged/);
});

test("the album menu opens the admin page, for admins on an Aurral with pages", async (t) => {
  const { page, whole } = await setup(t);
  const action = plugin.actions["classical-admin"];
  assert.deepEqual(await action({ ...page(), album: whole }), { destination: { type: "page", page: "admin" } });
  await assert.rejects(action({ ...page(LISTENER), album: whole }), /Only an admin/);
  assert.match((await action({ ...page(), hostFeatures: [], album: whole })).message, /no plugin pages/);
});

test("undecided tracks: an admin sends the album to Classical or not, and lets the rules decide again", async (t) => {
  const { page, db, whole } = await setup(t);
  // As if the rules couldn't call two of its tracks.
  const write = db();
  write
    .prepare(
      `UPDATE classification SET state='unsure', evidence=json('{"trackStates":["classical","classical","unsure","unsure"]}')
       WHERE target_id=(SELECT id FROM metadata_target WHERE json_extract(album_ref,'$[1]')='801')`,
    )
    .run();
  write.close();
  const answer = await plugin.page(page());
  const undecided = sectionOf(answer, "undecided");
  assert.equal(undecided.title, "Tracks the rules couldn't decide");
  assert.deepEqual(undecided.items, [
    {
      id: "album-801",
      title: whole.title,
      label: "Berliner Philharmoniker",
      detail: "2 tracks of 4 undecided, 2 classical",
      destination: { type: "album", albumId: 801 },
      actions: [
        { id: "classical-album-state", label: "All classical", payload: { album: "801", state: "classical" } },
        { id: "classical-album-state", label: "Not classical", payload: { album: "801", state: "not_classical" } },
      ],
    },
  ]);
  for (const item of undecided.items) assert.ok(item.actions.every((action) => PAGE_ACTIONS.includes(action.id)));

  // Not classical: the album is read again, and its work has no recording.
  const not = await plugin.actions["classical-album-state"]({ ...page(), payload: { album: "801", state: "not_classical" } });
  assert.match(not.message, /isn't classical now/);
  assert.equal(not.refresh, "page");
  await waitForModel();
  let after = await plugin.page(page());
  assert.equal(sectionOf(after, "undecided"), undefined);
  assert.deepEqual(sectionOf(after, "pinned").items.map((item) => [item.id, item.detail, item.actions[0].payload]), [
    ["album-801", "Not classical", { album: "801", state: "rules" }],
  ]);
  assert.equal(after.header.detail, "0 works · 0 recordings · 0 classical albums");
  const recent = sectionOf(after, "recent").items;
  assert.equal(recent[0].detail, "Set to not classical by an admin");
  assert.deepEqual(recent[0].destination, { type: "album", albumId: 801 });

  // The rules again: classical, as its tags say.
  await plugin.actions["classical-album-state"]({ ...page(), payload: { album: "801", state: "rules" } });
  await waitForModel();
  after = await plugin.page(page());
  assert.equal(sectionOf(after, "pinned"), undefined);
  assert.equal(after.header.detail, "1 work · 1 recording · 1 classical album");
  assert.equal(sectionOf(after, "recent").items[0].detail, "Left to the rules by an admin");

  // Only an admin, and only what the page offers.
  await assert.rejects(
    plugin.actions["classical-album-state"]({ ...page(LISTENER), payload: { album: "801", state: "classical" } }),
    /Only an admin/,
  );
  await assert.rejects(plugin.actions["classical-album-state"]({ ...page(), payload: { album: "801", state: "maybe" } }), /Choose/);
  await assert.rejects(plugin.actions["classical-album-state"]({ ...page(), payload: { album: "../x", state: "classical" } }), /Choose an album/);
});

test("classical tracks in no work are listed by album, with Rescan", async (t) => {
  const { page, db, folders } = await setup(t);
  const write = db();
  write.exec("DELETE FROM realization_item");
  // Applause is nothing to look into.
  write.exec("UPDATE track_link SET evidence=json_set(evidence,'$.hints.title','[Applause]') WHERE id=(SELECT id FROM track_link WHERE state='active' LIMIT 1)");
  write.close();
  const answer = await plugin.page(page());
  const unplaced = sectionOf(answer, "unplaced");
  assert.match(unplaced.detail, /^3 tracks on 1 album\./);
  assert.deepEqual(
    unplaced.items.map((item) => [item.id, item.detail, item.actions.map((action) => [action.id, action.payload])]),
    [["album-801", "3 tracks in no work", [["classical-album-rescan", { album: "801" }]]]],
  );
  const started = [];
  const result = await plugin.actions["classical-album-rescan"]({ ...page(), payload: { album: "801" } });
  assert.match(result.message, /Reading the album again/);
  started.push(result);
  // A forced scan and a MusicBrainz lookup wait for the worker.
  const requests = await fs.readdir(path.join(folders.dataFolder, "model", "requests"));
  const request = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "model", "requests", requests.find((name) => name.endsWith(".json"))), "utf8"));
  assert.equal(request.albumId, "801");
  assert.equal(request.force, true);
  assert.match(request.match, /^album_identify:/);
  assert.equal(request.files.length, 4);
  await waitForModel();
});

test("a conductor set by hand that every track's tags contradict, with Use the tags", async (t) => {
  const { page, db } = await setup(t);
  const write = db();
  // Karajan's recording, credited by hand to someone else.
  const performance = write.prepare("SELECT source_id AS id FROM relation WHERE kind='performance_work'").get().id;
  write.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.hints.conductor','Herbert von Karajan')").run();
  const person = write.prepare("SELECT id FROM entity WHERE kind IN ('person','ensemble') LIMIT 1").get().id;
  write.prepare("DELETE FROM credit WHERE target_id=? AND role='conductor'").run(performance);
  write
    .prepare("INSERT INTO credit(id,target_id,contributor_id,role,instrument,position,source,state) VALUES ('hand-credit',?,?,'conductor',NULL,1,'manual','active')")
    .run(performance, person);
  const work = write.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").get().id;
  write.close();
  const answer = await plugin.page(page());
  const conductors = sectionOf(answer, "conductors");
  assert.equal(conductors.items.length, 1);
  const [row] = conductors.items;
  assert.match(row.detail, /^Tags: Herbert von Karajan · Credited: /);
  assert.deepEqual(row.destination, { type: "page", page: workPageKey(work) });
  assert.deepEqual(row.actions, [{ id: "classical-conductor-tags", label: "Use the tags", payload: { performance } }]);
  await plugin.actions["classical-conductor-tags"]({ ...page(), payload: { performance } });
  await waitForModel();
  const read = db();
  assert.equal(read.prepare("SELECT state FROM credit WHERE id='hand-credit'").get().state, "removed");
  read.close();
  const after = await plugin.page(page());
  assert.equal(sectionOf(after, "conductors"), undefined);
  assert.equal(sectionOf(after, "recent").items[0].detail, "An admin let the tags name the conductor");
});

test("background work that failed is listed with its reason, and forgotten once it is done or a month old", async (t) => {
  const { page, db } = await setup(t);
  const open = db();
  const DAY = 86_400_000;
  const fail = (id, type, album, error, daysAgo) =>
    open
      .prepare("INSERT INTO model_job(id,type,key,input,state,error,attempt,max_attempts,next_run_at,created_at) VALUES (?,?,?,?,'failed',?,3,3,?,?)")
      .run(id, type, `${type}:${id}`, JSON.stringify(album ? { albumId: album } : {}), error, Date.now() - daysAgo * DAY, Date.now() - daysAgo * DAY);
  fail("cut", "album_identify", "801", "ATTEMPTS_EXHAUSTED", 1);
  fail("crawl", "library_crawl", null, "Aurral answered 500", 2);
  // Listed before the album was read, long ago, and done again since.
  fail("listed", "album_list", "801", "No answer", 3);
  fail("old", "composer_dates", null, "No answer", 40);
  fail("redone", "work_english", null, "No answer", 5);
  open.prepare("INSERT INTO model_job(id,type,key,input,state,max_attempts,created_at) VALUES ('again','work_english','x','{}','done',3,?)").run(Date.now() - DAY);
  assert.equal(new ModelJobs({ db: open }).forgetFailures(), 3);
  open.close();
  const { items } = sectionOf(await plugin.page(page()), "failed");
  assert.deepEqual(
    items.map((item) => [item.title, item.label, item.detail]),
    [
      [items[0].title, "Albums to look up on MusicBrainz", "It was cut off each time at the same place, by the plugin being turned off or restarted or by an error."],
      ["Library listings", undefined, "It stopped with: Aurral answered 500"],
    ],
  );
  assert.deepEqual(items[0].actions, [{ id: "classical-album-rescan", label: "Rescan", payload: { album: "801" } }]);
  assert.match(items[0].meta, /^\d{4}-\d{2}-\d{2}$/);
});

test("the admin page fits upstream's limits however much there is", () => {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const data = {
    status: { works: 9, recordings: 9, people: 9, albums: 120, lastRead: Date.now(), states: { classical: 60, unsure: 60 }, jobs: [{ type: "album_scan", n: 3 }] },
    undecided: many(80, (i) => ({ albumId: String(i + 1), unsure: 1, trackStates: ["unsure"] })),
    unplaced: many(70, (i) => ({ albumId: String(i + 1), n: 2 })),
    pinned: many(60, (i) => ({ albumId: String(i + 1), state: "classical" })),
    conductors: many(55, (i) => ({ performance: `p${i}`, work: null, title: "x".repeat(400), tagged: "y".repeat(400), credited: ["z"] })),
    failed: many(70, (i) => ({ id: `j${i}`, type: "album_identify", error: "e".repeat(500), albumId: String(i + 1), at: Date.now() })),
    recent: many(20, (i) => ({ id: i, title: "Work", detail: "Merged", at: Date.now() })),
    albums: new Map(many(80, (i) => [String(i + 1), { title: "t".repeat(300), artist: "a".repeat(200) }])),
  };
  const page = buildAdminPage(data, { actions: new Set(PAGE_ACTIONS) });
  assert.ok(page.sections.length <= LIMITS.sections);
  for (const section of page.sections) {
    if (section.items && section.type !== "text") assert.ok(section.items.length <= LIMITS.items, section.id);
    assert.ok(!section.detail || section.detail.length <= 300, section.id);
    for (const item of section.items || []) {
      if (section.type === "text") continue;
      assert.ok(item.title.length <= 200 && (!item.label || item.label.length <= 120) && (!item.detail || item.detail.length <= 300), section.id);
      assert.ok(!item.actions || item.actions.length <= LIMITS.rowActions);
    }
  }
  assert.match(sectionOf(page, "undecided").detail, /The first 50 of 80 albums\./);
  const facts = Object.fromEntries(sectionOf(page, "catalogue").items.map((item) => [item.label, item.value]));
  assert.equal(facts["Albums to read"], "3 waiting");
  assert.equal(facts["Classical albums"], "60, and 60 partly classical");
  // Without the host's buttons, no buttons.
  assert.ok(buildAdminPage(data).sections.every((section) => (section.items || []).every((item) => !item.actions)));
});
