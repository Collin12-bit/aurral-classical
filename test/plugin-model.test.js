// The By work catalogue as Aurral reaches it: the albumGroups export, the
// admin's album actions, and the model worker thread they start.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, emptyMusicBrainz } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import plugin, { waitForModel } from "../src/index.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));

async function setup(t) {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  // Every track is matched from its tags, so no MusicBrainz lookup is queued.
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 601, ...fifth() });
  const MB = await emptyMusicBrainz(t);
  const input = (user = { id: 1, role: "admin" }) => ({ settings: { mbMirror: MB }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user, album });
  return { folders, album, input };
}

test("the manifest offers album groups and the admin album action", () => {
  assert.equal(manifest.albumGroups, true);
  assert.equal(typeof plugin.albumGroups, "function");
  assert.ok(!manifest.actions.some((action) => action.id === "classical-english-names"), "English names run on their own");
  const actions = Object.fromEntries(manifest.actions.map((action) => [action.id, action]));
  assert.ok(!manifest.actions.some((action) => ["classical-model-scan", "classical-auto-match"].includes(action.id)), "one rescan item");
  for (const id of ["classical-rescan"]) {
    assert.equal(typeof plugin.actions[id], "function", id);
    assert.equal(actions[id].target, "album", id);
    assert.equal(actions[id].admin, true, id);
    assert.equal(actions[id].background, true, id);
  }
});

test("opening an album scans it on the worker thread; the next open shows it By work", async (t) => {
  const { album, input } = await setup(t);
  assert.equal(await plugin.albumGroups(input({ id: 2, role: "user" })), null);
  await waitForModel();
  const answer = await plugin.albumGroups(input({ id: 2, role: "user" }));
  assert.equal(answer.tab, "By work");
  assert.deepEqual(
    answer.groups.map((group) => [group.label, group.title, group.tracks.map((track) => `${track.number} ${track.title}`)]),
    [["Ludwig van Beethoven", "Symphony No. 5 in C minor, Op. 67", ["I Allegro con brio", "II Andante con moto", "III Scherzo. Allegro", "IV Allegro"]]],
  );
  assert.ok(answer.groups[0].tracks.every((track, i) => track.trackId === album.tracks[i].id));
});

test("Rescan classical works: admins only; it scans and matches the album before answering", async (t) => {
  const { input } = await setup(t);
  await assert.rejects(plugin.actions["classical-rescan"](input({ id: 2, role: "user" })), /admin/);
  const { message } = await plugin.actions["classical-rescan"](input());
  assert.match(message, /^Rescanned "Beethoven: Symphony No\. 5"\. (Matched 1 more work|Reload the album)/);
  assert.match(message, /Turn on Aurral API access/);
  assert.ok(message.length <= 500);
  const groups = (await plugin.albumGroups(input())).groups;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Symphony No. 5 in C minor, Op. 67");
});

test("Works on MusicBrainz: anyone; links to each work, or a search for one MusicBrainz doesn't link", async (t) => {
  const { folders, input } = await setup(t);
  const action = manifest.actions.find((a) => a.id === "classical-work-links");
  assert.deepEqual([action.target, action.admin ?? false, action.background ?? false], ["album", false, false]);
  const before = await plugin.actions["classical-work-links"](input({ id: 2, role: "user" }));
  assert.equal(before.links, undefined);
  assert.match(before.message, /isn't matched to MusicBrainz and has no works/);
  // The album's own entry needs no catalogue: Aurral's release for it, else
  // its release group.
  const ALBUM_RELEASE = "9f0e8d7c-0000-4000-8000-000000000009";
  const GROUP = "3c3c3c3c-0000-4000-8000-000000000003";
  const own = await plugin.actions["classical-work-links"]({ ...input({ id: 2, role: "user" }), album: { ...input().album, mbid: ALBUM_RELEASE.toUpperCase() } });
  assert.equal(own.message, "This album on MusicBrainz");
  assert.deepEqual(own.links, [{ title: "Beethoven: Symphony No. 5", url: `https://musicbrainz.org/release/${ALBUM_RELEASE}`, subtitle: "This album on MusicBrainz" }]);
  const grouped = await plugin.actions["classical-work-links"]({ ...input({ id: 2, role: "user" }), album: { ...input().album, releaseGroupMbid: GROUP } });
  assert.equal(grouped.links[0].url, `https://musicbrainz.org/release-group/${GROUP}`);
  await plugin.albumGroups(input());
  await waitForModel();
  const unlinked = await plugin.actions["classical-work-links"](input({ id: 2, role: "user" }));
  assert.equal(unlinked.message, "This album and its works on MusicBrainz");
  assert.deepEqual(unlinked.links.map((l) => l.title), ["Ludwig van Beethoven: Symphony No. 5 in C minor, Op. 67"]);
  assert.match(unlinked.links[0].url, /^https:\/\/musicbrainz\.org\/search\?type=work&.*query=Symphony%20No\.%205/);
  // Once the work is linked to MusicBrainz, its page; the release the files
  // are tagged with comes first.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(folders.dataFolder, "model", "classical.sqlite"));
  const work = db.prepare("SELECT id FROM entity WHERE kind='work'").get().id;
  const WORK = "e2b8f1a4-0000-4000-8000-000000000005";
  const RELEASE = "1a2b3c4d-0000-4000-8000-000000000001";
  db.prepare("INSERT INTO external_identity(entity_id,provider,record_kind,record_id,state,evidence) VALUES (?,'musicbrainz','work',?,'active','{}')").run(work, WORK);
  db.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.hints.releaseMbid',?)").run(RELEASE);
  db.close();
  const linked = await plugin.actions["classical-work-links"](input({ id: 2, role: "user" }));
  assert.deepEqual(linked.links.map((l) => l.url), [`https://musicbrainz.org/release/${RELEASE}`, `https://musicbrainz.org/work/${WORK}`]);
  assert.equal(linked.links[1].subtitle, "4 of 4 movements on this album");
  // Aurral's own release for the album comes before the files' tags.
  const matched = await plugin.actions["classical-work-links"]({ ...input({ id: 2, role: "user" }), album: { ...input().album, mbid: ALBUM_RELEASE } });
  assert.deepEqual(matched.links.map((l) => l.url), [`https://musicbrainz.org/release/${ALBUM_RELEASE}`, `https://musicbrainz.org/work/${WORK}`]);
  assert.ok(linked.links.every((l) => l.title.length <= 300 && (l.subtitle ?? "").length <= 100));
});

test("a finished download asks the next run to read the Library again", async (t) => {
  const { folders } = await setup(t);
  const flag = path.join(folders.dataFolder, "model", "sync-requested");
  await plugin.events["download.finished"]({ settings: {}, dataFolder: folders.dataFolder, libraryFolder: folders.libraryFolder, track: {} });
  await assert.rejects(fs.access(flag));
  await plugin.events["download.finished"]({ settings: {}, dataFolder: folders.dataFolder, libraryFolder: folders.libraryFolder, api: { url: "http://aurral.test/api", key: "k" }, track: {} });
  await fs.access(flag);
});

