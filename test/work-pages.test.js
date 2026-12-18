// Work pages: Aurral's `page` capability (lklynet/aurral#3011), their
// buttons, and the album group headings that link to them.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, MB } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import plugin, { waitForModel } from "../src/index.js";
import { PAGE_ACTIONS, WORK_PAGE_ACTIONS } from "../src/page-actions.js";
import { LIMITS, applyQueuedMutations, buildWorkPage, workAction, workIdOf, workPage, workPageKey, writeWorkMutation } from "../src/model/work-pages.js";
import { openCatalogue } from "../src/model/catalogue.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const ALL = WORK_PAGE_ACTIONS.map((action) => action.id);
const FEATURES = ["pages", "albumGroupPages", "actionResults", "sections", "search", "homePages"];
const ADMIN = { id: 1, username: "admin", role: "admin" };
const LISTENER = { id: 2, username: "listener", role: "user" };

// Upstream's page schema (backend/services/plugins/pluginContract.ts),
// checked as it checks: strings trimmed, then measured.
function pageProblems(page) {
  const problems = [];
  const text = (value, where, max, optional = true) => {
    if (value === undefined && optional) return;
    if (typeof value !== "string" || !value.trim() || value.trim().length > max) problems.push(`${where}: ${JSON.stringify(value)}`);
  };
  const ids = (list, where) => {
    if (list === undefined) return;
    if (!Array.isArray(list) || list.length > LIMITS.itemTrackIds || !list.every((id) => Number.isSafeInteger(id) && id > 0)) problems.push(`${where}.trackIds`);
  };
  const actions = (list, where) => {
    if (list === undefined) return;
    if (!Array.isArray(list) || list.length > LIMITS.rowActions) return problems.push(`${where}.actions`);
    list.forEach((action, i) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(action.id)) problems.push(`${where}.actions[${i}].id`);
      text(action.label, `${where}.actions[${i}].label`, 40, false);
    });
  };
  const { header, sections } = page;
  text(header.title, "header.title", 200, false);
  text(header.label, "header.label", 120);
  text(header.detail, "header.detail", 400);
  ids(header.trackIds, "header");
  actions(header.actions, "header");
  if (sections.length > LIMITS.sections) problems.push("sections");
  const unique = new Set(header.trackIds || []);
  sections.forEach((section, s) => {
    const where = `sections[${s}]`;
    text(section.id, `${where}.id`, 120);
    text(section.title, `${where}.title`, 120);
    text(section.detail, `${where}.detail`, 300);
    if (section.type === "text") return text(section.body, `${where}.body`, 4000);
    const max = section.type === "featured" ? LIMITS.featured : LIMITS.items;
    if (!Array.isArray(section.items) || section.items.length > max) return problems.push(`${where}.items`);
    section.items.forEach((item, i) => {
      const at = `${where}.items[${i}]`;
      text(item.id, `${at}.id`, 120, false);
      text(item.title, `${at}.title`, 200, false);
      text(item.label, `${at}.label`, 120);
      text(item.detail, `${at}.detail`, 300);
      text(item.meta, `${at}.meta`, 120);
      ids(item.trackIds, at);
      actions(item.actions, at);
      for (const id of item.trackIds || []) unique.add(id);
    });
  });
  if (unique.size > LIMITS.pageTrackIds) problems.push(`${unique.size} track IDs`);
  if (Buffer.byteLength(JSON.stringify(page)) > LIMITS.bytes) problems.push("size");
  return problems;
}

// Two recordings of Beethoven's Fifth: one whole, one missing its Scherzo.
async function setup(t) {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const whole = await tagAlbum(path.join(folders.libraryFolder, "whole"), { id: 701, ...fifth() });
  const part = fifth();
  part.artist = "Wiener Philharmoniker";
  part.tracks.splice(2, 1);
  const partial = await tagAlbum(path.join(folders.libraryFolder, "partial"), { id: 702, ...part });
  const base = { settings: { mbMirror: MB }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder };
  for (const album of [whole, partial]) {
    await plugin.albumGroups({ ...base, user: ADMIN, album });
    await waitForModel();
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  const work = db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").get().id;
  // Both albums are copies of one sine file, which carries a MusicBrainz
  // recording ID, so matching takes them for one recording on two releases.
  // Here they are two.
  db.prepare("DELETE FROM relation WHERE kind='same_recording'").run();
  db.prepare("UPDATE track_link SET evidence=json_remove(evidence,'$.hints.recordingMbid') WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)='702'").run();
  db.close();
  const page = (user = LISTENER, extra = {}) => ({ ...base, hostFeatures: FEATURES, user, page: workPageKey(work), ...extra });
  return { folders, base, whole, partial, work, page };
}

const recordingsOf = (page) => page.sections.find((section) => section.type === "recordings").items;

test("the manifest stays on plugin API 1 and declares no page actions, which Aurral 3.4.x rejects", () => {
  assert.equal(manifest.api, 1);
  assert.equal(manifest.pages, true);
  assert.equal(typeof plugin.page, "function");
  const declared = manifest.actions.filter((action) => action.target === "page").map((action) => action.id);
  assert.deepEqual(declared, PAGE_ACTIONS, "src/page-actions.js lists what the manifest declares");
  assert.ok(declared.every((id) => ALL.includes(id)));
  // Every button has its handler, declared or not.
  for (const action of WORK_PAGE_ACTIONS) assert.equal(typeof plugin.actions[action.id], "function", action.id);
  assert.deepEqual(WORK_PAGE_ACTIONS.filter((action) => action.admin).map((action) => action.id), ["work-default", "work-undefault"]);
});

test("page keys: works/<uuid> and nothing else", () => {
  const id = "8e99e0ef-ae85-4ac0-aa24-4ed2c9f50016";
  assert.equal(workPageKey(id), `works/${id}`);
  assert.equal(workIdOf(`works/${id}`), id);
  for (const key of ["works/", "works/x", `works/${id}/more`, `composers/${id}`, "home", "", null, undefined, 3]) assert.equal(workIdOf(key), null, String(key));
  assert.equal(workPageKey("not-a-uuid"), null);
});

test("a work's page: its composer, movements, and each recording playing in movement order", async (t) => {
  const { page, whole, partial, base } = await setup(t);
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  assert.equal(answer.header.title, "Symphony No. 5 in C minor, Op. 67");
  assert.equal(answer.header.label, "Ludwig van Beethoven");
  assert.equal(answer.header.detail, "4 movements");
  // No pick: the header plays the first complete recording.
  assert.deepEqual(answer.header.trackIds, whole.tracks.map((track) => track.id));
  assert.equal(answer.header.actions, undefined, "no buttons while the manifest declares none");
  assert.equal(answer.sections.some((section) => section.type === "featured"), false);
  const rows = recordingsOf(answer);
  assert.deepEqual(rows.map((row) => row.title).sort(), ["Berliner Philharmoniker", "Wiener Philharmoniker"]);
  const vienna = rows.find((row) => row.title === "Wiener Philharmoniker");
  assert.equal(vienna.meta, "3 of 4 movements");
  assert.deepEqual(vienna.trackIds, partial.tracks.map((track) => track.id));
  assert.deepEqual(vienna.destination, { type: "album", albumId: 702 });
  assert.ok(rows.every((row) => row.actions === undefined));
  const movements = answer.sections.find((section) => section.id === "movements");
  assert.deepEqual(movements.items.map((item) => item.title), ["I. Allegro con brio", "II. Andante con moto", "III. Scherzo. Allegro", "IV. Allegro"]);
  assert.equal(answer.sections.some((section) => section.type === "text"), false, "no description, no About");
  // Pages this plugin doesn't have.
  assert.equal(await plugin.page({ ...page(), page: "home" }), null);
  assert.equal(await plugin.page({ ...page(), page: "works/00000000-0000-4000-8000-000000000000" }), null);
  // No catalogue yet: no page, and none is made.
  const empty = await tempFolders();
  t.after(() => fs.rm(empty.root, { recursive: true, force: true }));
  assert.equal(await plugin.page({ ...page(), dataFolder: empty.dataFolder }), null);
  await assert.rejects(fs.access(path.join(empty.dataFolder, "model", "classical.sqlite")));
  assert.ok(base);
});

test("favourites and picks: buttons on a host with pages, each with its undo, admins alone set the default", async (t) => {
  const { page, base, whole, partial } = await setup(t);
  const open = (user, features = FEATURES) => workPage(page(user, { hostFeatures: features }), { declared: ALL });
  // Without the host's pages and action results, no buttons.
  assert.equal((await open(LISTENER, ["pages"])).header.actions, undefined);
  const first = await open(LISTENER);
  assert.deepEqual(first.header.actions, [{ id: "work-favourite", label: "Add to favourites" }]);
  const vienna = recordingsOf(first).find((row) => row.title === "Wiener Philharmoniker");
  assert.deepEqual(vienna.actions, [{ id: "work-pick", label: "Make this my recording", payload: { recording: vienna.id } }]);
  assert.deepEqual(pageProblems(first), []);

  const act = (id, user, recording) => plugin.actions[id]({ ...page(user), itemId: recording, payload: recording ? { recording } : undefined });
  assert.deepEqual(await act("work-favourite", LISTENER), { message: "Added to your favourites", refresh: "page" });
  assert.equal((await act("work-pick", LISTENER, vienna.id)).message, "This is now your recording of this work");
  const picked = await open(LISTENER);
  assert.deepEqual(picked.header.actions, [{ id: "work-unfavourite", label: "Remove from favourites" }]);
  assert.deepEqual(picked.header.trackIds, partial.tracks.map((track) => track.id), "the header plays your recording");
  const featured = picked.sections.find((section) => section.type === "featured");
  assert.equal(featured.title, "Your recording");
  assert.deepEqual(featured.items.map((item) => [item.title, item.meta]), [["Wiener Philharmoniker", "3 of 4 movements · Your recording"]]);
  assert.equal(recordingsOf(picked)[0].id, vienna.id, "your recording leads the list");
  assert.deepEqual(recordingsOf(picked)[0].actions.map((action) => action.id), ["work-unpick"]);
  // Another listener's page is their own.
  const other = await open({ id: 3, role: "user" });
  assert.deepEqual(other.header.trackIds, whole.tracks.map((track) => track.id));
  assert.equal(other.header.actions[0].id, "work-favourite");

  // The admin's default plays for anyone without a pick of their own.
  const berlin = recordingsOf(first).find((row) => row.title === "Berliner Philharmoniker");
  await assert.rejects(act("work-default", LISTENER, berlin.id), /Only an admin/);
  assert.equal((await act("work-default", ADMIN, vienna.id)).message, "This is now the default recording for everyone");
  const adminView = await open(ADMIN);
  assert.equal(adminView.sections.find((section) => section.type === "featured").title, "Default recording");
  assert.deepEqual(recordingsOf(adminView)[0].actions.map((action) => action.id), ["work-pick", "work-undefault"]);
  assert.deepEqual((await open({ id: 3, role: "user" })).header.trackIds, partial.tracks.map((track) => track.id));
  await act("work-undefault", ADMIN);
  await act("work-unpick", LISTENER);
  await act("work-unfavourite", LISTENER);
  const after = await open(LISTENER);
  assert.deepEqual(after.header.trackIds, whole.tracks.map((track) => track.id));
  assert.equal(after.header.actions[0].id, "work-favourite");
  assert.equal(after.sections.some((section) => section.type === "featured"), false);

  // A recording of another work, or none, is refused; so is a listener Aurral didn't name.
  await assert.rejects(act("work-pick", LISTENER, "00000000-0000-4000-8000-000000000000"), /does not belong/);
  await assert.rejects(act("work-pick", LISTENER), /Choose a recording/);
  await assert.rejects(act("work-favourite", null), /who is listening/);
  await assert.rejects(plugin.actions["work-favourite"]({ ...base, user: LISTENER, page: "home" }), /work's page/);
  // A host without action results gets no refresh hint.
  assert.deepEqual(await plugin.actions["work-favourite"]({ ...page(LISTENER), hostFeatures: ["pages"] }), { message: "Added to your favourites" });
});

test("a change the busy catalogue can't take is left for the model worker, which applies it in order", async (t) => {
  const { page, work, folders } = await setup(t);
  const { DatabaseSync } = await import("node:sqlite");
  // A scan holds the write lock.
  const scan = new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  scan.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  const state = await writeWorkMutation(folders.dataFolder, { workId: work, command: "favourite", value: true, user: LISTENER }, { waitMs: 300, tryMs: 50 });
  assert.equal(state, "queued");
  assert.ok(Date.now() - started < 2000);
  // While one waits, later changes queue behind it, even with the lock free.
  scan.exec("ROLLBACK");
  scan.close();
  assert.equal(await writeWorkMutation(folders.dataFolder, { workId: work, command: "favourite", value: false, user: LISTENER }), "queued");
  assert.equal(await writeWorkMutation(folders.dataFolder, { workId: work, command: "favourite", value: true, user: LISTENER }), "queued");
  // The album scan requests beside them are left alone, and these aren't read as scans.
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    assert.equal(await applyQueuedMutations({ dataFolder: folders.dataFolder }, c), 3);
  } finally {
    c.close();
  }
  assert.deepEqual(await fs.readdir(path.join(folders.dataFolder, "model", "requests")), []);
  const answer = await workPage(page(), { declared: ALL });
  assert.equal(answer.header.actions[0].id, "work-unfavourite", "the last change wins");
  // Now nothing waits, so the next change is written at once.
  assert.equal(await writeWorkMutation(folders.dataFolder, { workId: work, command: "favourite", value: false, user: LISTENER }), "saved");
  // The worker applies queued changes on its own run too.
  const busy = new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  busy.exec("BEGIN IMMEDIATE");
  const queued = await workAction(page(), "favourite", true, { startWorker: () => {} });
  busy.exec("ROLLBACK");
  busy.close();
  assert.match(queued.message, /^Added to your favourites\. The catalogue is busy/);
});

test("the model worker leaves no work change behind", async (t) => {
  const { page, work, folders, base, whole } = await setup(t);
  const { DatabaseSync } = await import("node:sqlite");
  const scan = new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  scan.exec("BEGIN IMMEDIATE");
  await writeWorkMutation(folders.dataFolder, { workId: work, command: "favourite", value: true, user: LISTENER }, { waitMs: 0, tryMs: 20 });
  scan.exec("ROLLBACK");
  scan.close();
  // An album opened meanwhile asks for a scan; the worker run takes both.
  await plugin.albumGroups({ ...base, user: ADMIN, album: { ...whole, tracks: whole.tracks.slice(0, 3) } });
  await waitForModel();
  assert.deepEqual(await fs.readdir(path.join(folders.dataFolder, "model", "requests")), []);
  assert.equal((await workPage(page(), { declared: ALL })).header.actions[0].id, "work-unfavourite");
});

// A big work, as the catalogue would give it.
function bigWork({ recordings = 80, tracks = 20, long = false } = {}) {
  const name = (text) => (long ? `${text} ${"x".repeat(400)}` : text);
  const movements = Array.from({ length: tracks }, (_, i) => ({ id: `m${i}`, title: name(`Prelude and Fugue No. ${i + 1}`), position: i + 1 }));
  let trackId = 1;
  return {
    work: { id: "w", title: name("The Well-Tempered Clavier, Book I"), nickname: "", description: long ? "y".repeat(9000) : "", credits: [{ role: "composer", name: "Johann Sebastian Bach", id: "c" }], movements, collections: [] },
    catalogue: ["BWV 846–869"],
    favourite: false,
    pickedRealizationId: null,
    adminPickId: null,
    pickScope: null,
    recordings: Array.from({ length: recordings }, (_, r) => ({
      id: `00000000-0000-4000-8000-${String(r).padStart(12, "0")}`,
      label: name(`Pianist ${r}`),
      performer: name(`Pianist ${r}`),
      albumId: String(r + 1),
      year: 2000,
      recordLabel: name("Label"),
      releases: [],
      // Listed backwards: the page plays them in movement order.
      items: movements.map((movement) => ({ trackId: String(trackId++), movementIds: [movement.id] })).reverse(),
      missing: [],
      complete: true,
    })),
  };
}

test("a big work stays within Aurral's limits and says what didn't fit", () => {
  const data = bigWork();
  const page = buildWorkPage(data, ADMIN, { actions: new Set(ALL) });
  assert.deepEqual(pageProblems(page), []);
  assert.equal(page.header.detail, "BWV 846–869 · 20 movements", "a catalogue number the title doesn't give");
  assert.equal(buildWorkPage({ ...data, work: { ...data.work, title: "The Well-Tempered Clavier, Book I, BWV 846–869" } }, ADMIN).header.detail, "20 movements", "not twice");
  const rows = recordingsOf(page);
  // 1,000 track IDs a page: 50 recordings of 20 tracks.
  assert.equal(rows.length, 50);
  assert.equal(recordingsOf(page).at(-1).trackIds.length, 20);
  assert.equal(page.sections.find((section) => section.id === "recordings").detail, "Showing 50 of 80 recordings; 30 more didn't fit on one page.");
  assert.deepEqual(rows[0].trackIds, Array.from({ length: 20 }, (_, i) => i + 1), "in movement order, though listed backwards");
  // Long names and a long description are cut to fit.
  const long = buildWorkPage(bigWork({ recordings: 60, tracks: 60, long: true }), ADMIN, { actions: new Set(ALL) });
  assert.deepEqual(pageProblems(long), []);
  assert.equal(long.sections.find((section) => section.id === "movements").items.length, 50);
  assert.equal(long.sections.find((section) => section.id === "movements").detail, "The first 50 of 60 movements");
  assert.equal(long.sections.find((section) => section.type === "text").body.length, 4000);
  // A recording past 200 tracks would not play whole: it is left out.
  const huge = buildWorkPage(bigWork({ recordings: 2, tracks: 250 }), LISTENER);
  assert.deepEqual(pageProblems(huge), []);
  assert.equal(recordingsOf(huge).length, 0);
  assert.equal(huge.header.trackIds.length, 200);
});

test("album group headings link to work pages only on a host that opens them", async (t) => {
  const { base, whole, work } = await setup(t);
  const groups = async (hostFeatures) => (await plugin.albumGroups({ ...base, user: LISTENER, album: whole, hostFeatures })).groups;
  assert.equal((await groups(["pages", "albumGroupPages"]))[0].page, `works/${work}`);
  for (const features of [undefined, [], ["pages"], ["albumGroupPages"]]) assert.equal((await groups(features))[0].page, undefined, JSON.stringify(features));
});
