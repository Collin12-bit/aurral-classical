// Set classical work…: a work named by hand for some tracks, read into
// their album's scans without touching the files.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, emptyMusicBrainz } from "./helpers.js";
import { tagAlbum } from "./library-album.js";
import { withManualWork } from "../src/model/manual-work-store.js";
import { CLEAR } from "../src/model/manual-works.js";
import { PRIORITY, requestAlbumScan } from "../src/model/album-scan.js";
import { runModelJobs } from "../src/model/runtime.js";
import plugin, { waitForModel } from "../src/index.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const RACH = "Sergei Rachmaninoff";
const CONCERTO = "Piano Concerto No. 1, Op. 1";

async function setup(t) {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  // Titles that name only the movement, and no WORK tag: nothing to group by.
  const album = await tagAlbum(path.join(folders.libraryFolder, "simon"), {
    id: 701,
    title: "Rachmaninoff: Piano Concertos",
    artist: "Abbey Simon",
    tracks: ["I. Vivace", "II. Andante", "III. Allegro vivace"].map((title) => ({ title, composer: [RACH] })),
  });
  const MB = await emptyMusicBrainz(t);
  const base = { settings: { mbMirror: MB }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder };
  const admin = { id: 1, role: "admin" };
  const set = (text, tracks = album.tracks, user = admin) => plugin.actions["classical-set-work"]({ ...base, user, tracks, input: text });
  const suggest = (query, tracks = album.tracks) => plugin.suggest["classical-set-work"]({ ...base, user: admin, tracks, query });
  const groups = async () => (await plugin.albumGroups({ ...base, user: admin, album }))?.groups ?? [];
  await plugin.albumGroups({ ...base, user: admin, album });
  await waitForModel();
  return { folders, album, set, suggest, groups, MB };
}

const shape = (groups) => groups.map((group) => [group.label ?? "", group.title, group.tracks.map((track) => `${track.number ?? "-"} ${track.title ?? ""}`)]);

test("the manifest offers Set classical work… on tracks, for admins, with suggestions", () => {
  const action = manifest.actions.find((a) => a.id === "classical-set-work");
  assert.equal(action.target, "track");
  assert.equal(action.admin, true);
  assert.equal(action.input.suggest, true);
  assert.ok(action.input.label.length <= 40 && action.input.placeholder.length <= 60);
  assert.equal(typeof plugin.suggest["classical-set-work"], "function");
});

test("a work named by hand groups the tracks, survives a rescan, and clears back to the tags", async (t) => {
  const { folders, album, set, suggest, groups, MB } = await setup(t);
  assert.ok(!(await groups()).some((group) => group.title === CONCERTO));
  await assert.rejects(set(`${CONCERTO} — ${RACH}`, album.tracks, { id: 2, role: "user" }), /admin/);
  const before = await Promise.all(album.tracks.map((track) => fs.readFile(track.path)));

  const message = await set(`${CONCERTO} — ${RACH}`);
  assert.match(message.message, /^These 3 tracks now belong to "Piano Concerto No\. 1, Op\. 1 — Sergei Rachmaninoff"\. Reload the album/);
  await waitForModel();
  assert.deepEqual(shape(await groups()), [[RACH, CONCERTO, ["I Vivace", "II Andante", "III Allegro vivace"]]]);
  assert.deepEqual(await Promise.all(album.tracks.map((track) => fs.readFile(track.path))), before, "the files are untouched");
  const saved = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "model", "manual-works.json"), "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), album.tracks.map((track) => track.path).sort());

  // The catalogue now suggests it, the tracks' composer first; and clearing
  // is offered for tracks that have a work set by hand.
  const offered = await suggest("concerto rach");
  assert.deepEqual(offered, [CLEAR, `${CONCERTO} — ${RACH}`]);
  assert.deepEqual(await suggest("symphony"), [CLEAR]);

  // A rescan of the unchanged album keeps it.
  await plugin.actions["classical-rescan"]({ settings: { mbMirror: MB }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 1, role: "admin" }, album });
  assert.equal((await groups()).find((group) => group.title === CONCERTO)?.tracks.length, 3);

  // Cleared for the last movement only: it goes back to what its tags say.
  const cleared = await set(CLEAR, [album.tracks[2]]);
  assert.match(cleared.message, /^This track now follows its tags again/);
  await waitForModel();
  const after = await groups();
  assert.deepEqual(after.find((group) => group.title === CONCERTO).tracks.map((track) => track.trackId), album.tracks.slice(0, 2).map((track) => track.id));
});

test("works set by hand stay while their list can't be read, and it is never written over", async (t) => {
  const { folders, album, set, groups } = await setup(t);
  await set(`${CONCERTO} — ${RACH}`);
  await waitForModel();
  const list = path.join(folders.dataFolder, "model", "manual-works.json");
  const whole = await fs.readFile(list, "utf8");
  await fs.writeFile(list, whole.slice(0, 40));
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null } };
  await requestAlbumScan(ctx, album, { priority: PRIORITY.action, force: true });
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  assert.deepEqual((await groups()).map((group) => group.title), [CONCERTO]);
  await assert.rejects(set("Something else"), /manual-works\.json in the plugin's data folder is damaged/);
  assert.equal(await fs.readFile(list, "utf8"), whole.slice(0, 40));
});

test("a suggestion picked from the list is the catalogue's work, with its composer", async (t) => {
  const { album, set, suggest, groups } = await setup(t);
  await set(`${CONCERTO} — ${RACH}`, album.tracks.slice(0, 2));
  await waitForModel();
  const [picked] = (await suggest("piano concerto", [album.tracks[2]])).filter((text) => text !== CLEAR);
  assert.equal(picked, `${CONCERTO} — ${RACH}`);
  await set(picked, [album.tracks[2]]);
  await waitForModel();
  assert.deepEqual(shape(await groups()), [[RACH, CONCERTO, ["I Vivace", "II Andante", "III Allegro vivace"]]]);
});

test("a work set by hand stands in for the tags, which come back when it's cleared", () => {
  const scanned = { path: "/a.flac", hints: { title: "Vivace", artist: "Abbey Simon", composer: ["X"], work: "Tagged", workId: "", composerDistinct: true } };
  const set = withManualWork(scanned, { work: CONCERTO, composer: [RACH], workId: "w1" });
  assert.equal(set.hints.work, CONCERTO);
  assert.equal(set.hints.workId, "w1");
  assert.deepEqual(set.hints.composer, [RACH]);
  // A reused reading carries the earlier choice; applying again replaces it.
  const again = withManualWork(set, { work: "Other" });
  assert.equal(again.hints.work, "Other");
  assert.deepEqual(again.hints.composer, ["X"], "no composer named: the tags' composer");
  assert.deepEqual(withManualWork(set, undefined).hints, scanned.hints);
});
