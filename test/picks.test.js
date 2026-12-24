// A listener's pick, or the household's, names one recording. Taking its album
// out of the Library and adding it again gives every track a new ID, and the
// pick follows to the recording those tracks are now.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { fifth, tagAlbum } from "./library-album.js";
import { PRIORITY, enqueueAlbumScan, requestAlbumScan } from "../src/model/album-scan.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { runModelJobs } from "../src/model/runtime.js";

// The same work twice, on two albums, and album 801's recording picked.
async function picked(t) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null } };
  const run = () => runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const read = async (fn) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return await fn(c);
    } finally {
      c.close();
    }
  };
  const scan = async (album) => {
    await requestAlbumScan(ctx, album, { priority: PRIORITY.action });
    await run();
  };
  const remove = async (albumId) => {
    await read((c) => enqueueAlbumScan(c, { albumId: String(albumId), files: [], remove: true, force: true, priority: PRIORITY.action }));
    await run();
  };
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 801, ...fifth() });
  await scan(album);
  await scan(await tagAlbum(path.join(folders.libraryFolder, "b"), { id: 802, ...fifth(), title: "Another", artist: "Another Orchestra" }));
  await read((c) => {
    const { id, work } = recordingOf(c, 801);
    c.db.prepare("INSERT INTO user_work_state(user_id,work_id,favourite,picked_realization_id,updated_at) VALUES (1,?,1,?,1)").run(work, id);
    c.db.prepare("INSERT INTO admin_work_pick(work_id,realization_id,actor_id,updated_at) VALUES (?,?,1,1)").run(work, id);
  });
  const picks = () =>
    read((c) => [c.db.prepare("SELECT picked_realization_id AS id FROM user_work_state").get().id, c.db.prepare("SELECT realization_id AS id FROM admin_work_pick").get().id]);
  return { folders, album, scan, remove, read, picks };
}
const recordingOf = (c, albumId) =>
  c.db
    .prepare(
      `SELECT r.id,r.work_id AS work FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? LIMIT 1`,
    )
    .get(String(albumId));
// The album as Aurral lists it once it is added again.
const again = (album, { id = album.id, tracks = album.tracks } = {}) => ({ ...album, id, tracks: tracks.map((track) => ({ ...track, id: track.id + 5000 })) });

for (const first of [true, false])
  test(`a pick follows an album ${first ? "removed and then added again" : "added again before the old one is gone"}`, async (t) => {
    const { album, scan, remove, read, picks } = await picked(t);
    const [before] = await picks();
    if (first) {
      await remove(801);
      assert.deepEqual(await picks(), [before, before], "kept while there is nothing to follow to");
    }
    await scan(again(album, { id: 901 }));
    if (!first) await remove(801);
    const { id } = await read((c) => recordingOf(c, 901));
    assert.notEqual(id, before);
    assert.deepEqual(await picks(), [id, id]);
  });

test("a pick follows an album whose files moved, by its place on an album of that title", async (t) => {
  const { folders, album, scan, remove, read, picks } = await picked(t);
  await remove(801);
  await fs.rename(path.join(folders.libraryFolder, "a"), path.join(folders.libraryFolder, "moved"));
  await scan(again(album, { id: 901, tracks: album.tracks.map((track) => ({ ...track, path: track.path.replace(`${path.sep}a${path.sep}`, `${path.sep}moved${path.sep}`) })) }));
  const { id } = await read((c) => recordingOf(c, 901));
  assert.deepEqual(await picks(), [id, id]);
});

test("a pick doesn't go to another recording of the work", async (t) => {
  const { folders, scan, remove, picks } = await picked(t);
  const before = await picks();
  await remove(801);
  await scan(await tagAlbum(path.join(folders.libraryFolder, "c"), { id: 803, ...fifth(), title: "A third", artist: "Third Orchestra" }));
  assert.deepEqual(await picks(), before);
});
