// The library crawl: every album in the catalogue before anyone opens it,
// read from Aurral's own API, asking only about what changed.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, json } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { renderAlbumPresentation } from "../src/model/presentation.js";
import { runModelJobs } from "../src/model/runtime.js";
import { albumGroups } from "../src/model/album-groups.js";
import { ALBUM_LIST, CRAWL, requestModelSync } from "../src/model/crawl.js";
import { migrations } from "../src/model/schema.js";
import { requestAlbumListing } from "../src/model/album-scan.js";

const API = "http://aurral.test/api";

// Aurral's Library routes as upstream answers them: ids are strings, and
// tracks come without paths (those need the admin-only files route).
function fakeAurral(library) {
  const routes = [];
  const fetch = async (url, init) => {
    const u = new URL(String(url));
    if (!String(url).startsWith(API)) throw new Error(`Unexpected request to ${u.host}`);
    assert.equal(init.headers["X-Api-Key"], "test-key");
    const route = u.pathname.slice(new URL(API).pathname.length);
    routes.push(`${route}${u.search}`);
    if (route === "/library/files/read-only-folders") return json({ folders: [], scanning: false });
    if (route === "/library/artists") {
      const offset = Number(u.searchParams.get("offset")), limit = Number(u.searchParams.get("limit"));
      return json(
        library.artists.slice(offset, offset + limit).map((artist) => ({
          id: artist.id,
          name: artist.name,
          statistics: {
            albumCount: artist.albums.length,
            trackCount: artist.albums.reduce((n, album) => n + album.tracks.length, 0),
            sizeOnDisk: artist.albums.reduce((n, album) => n + album.tracks.reduce((m, track) => m + track.size, 0), 0),
          },
        })),
      );
    }
    if (route === "/library/albums") {
      const artist = library.artists.find((entry) => entry.id === u.searchParams.get("artistId"));
      return json(
        (artist?.albums || []).map((album) => ({
          id: album.id,
          title: album.title,
          artistId: artist.id,
          artistName: artist.name,
          addedAt: album.addedAt ?? null,
          statistics: { trackCount: album.tracks.length, trackFileCount: album.tracks.length, sizeOnDisk: album.tracks.reduce((n, track) => n + track.size, 0) },
        })),
      );
    }
    if (route === "/library/tracks") {
      const album = library.artists.flatMap((artist) => artist.albums).find((entry) => entry.id === u.searchParams.get("albumId"));
      return json(
        (album?.tracks || []).map((track) => ({
          id: track.id,
          albumId: album.id,
          title: track.title,
          trackName: track.title,
          mbid: track.mbid,
          length: track.durationMs,
          trackNumber: track.trackNumber,
          discNumber: track.discNumber,
          hasFile: true,
          source: "library",
          size: track.size,
        })),
      );
    }
    const one = route.match(/^\/library\/albums\/([^/]+)$/);
    if (one) {
      const artist = library.artists.find((entry) => entry.albums.some((album) => album.id === decodeURIComponent(one[1])));
      const album = artist?.albums.find((entry) => entry.id === decodeURIComponent(one[1]));
      return album ? json({ id: album.id, title: album.title, artistId: artist.id, artistName: artist.name }) : json({ error: "Album not found" }, 404);
    }
    const files = route.match(/^\/library\/tracks\/([^/]+)\/files$/);
    if (files) {
      const track = library.artists.flatMap((artist) => artist.albums.flatMap((album) => album.tracks)).find((entry) => entry.id === decodeURIComponent(files[1]));
      return json({ paths: track ? [track.path] : [] });
    }
    return json({ error: "not found" }, 404);
  };
  return { fetch, routes };
}

// An album on disk, as the fake Aurral lists it.
async function hosted(folder, album) {
  const tagged = await tagAlbum(folder, album);
  const tracks = await Promise.all(
    tagged.tracks.map(async (track) => ({ ...track, id: String(track.id), size: (await fs.stat(track.path)).size })),
  );
  return { ...tagged, id: String(tagged.id), tracks };
}

async function setup(t) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const fifthAlbum = await hosted(path.join(folders.libraryFolder, "fifth"), { id: 11, ...fifth() });
  const pop = await hosted(path.join(folders.libraryFolder, "pop"), {
    id: 12,
    title: "Discovery",
    artist: "Daft Punk",
    tracks: ["One More Time", "Aerodynamic"].map((title) => ({ title, genres: ["Electronic"] })),
  });
  const library = {
    artists: [
      { id: "1", name: "Berliner Philharmoniker", albums: [fifthAlbum] },
      { id: "2", name: "Daft Punk", albums: [pop] },
    ],
  };
  const aurral = fakeAurral(library);
  const ctx = {
    ...folders,
    settings: {},
    log: () => {},
    api: { url: API, key: "test-key" },
    fetch: aurral.fetch,
    resolver: { resolve: async () => null },
    mb: { get: async () => null },
  };
  const run = () => runModelJobs(ctx, { budgetMs: 60_000 });
  const read = async (fn) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return fn(c);
    } finally {
      c.close();
    }
  };
  return { folders, library, aurral, ctx, run, read, fifthAlbum, pop };
}
const crawlState = (c) => {
  const row = c.db.prepare("SELECT state,progress FROM model_job WHERE key=?").get(CRAWL);
  return { state: row.state, ...JSON.parse(row.progress) };
};

test("the crawl indexes every album before anyone opens it, from Aurral alone", async (t) => {
  const { folders, aurral, run, read, fifthAlbum } = await setup(t);
  await run();
  await read((c) => {
    assert.equal(crawlState(c).state, "done");
    assert.deepEqual(renderAlbumPresentation(c, "11").groups.map((group) => group.title), ["Symphony No. 5 in C minor, Op. 67"]);
    assert.equal(renderAlbumPresentation(c, "12"), null);
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM album_source WHERE scanned_at IS NOT NULL").get().n, 2);
  });
  const kinds = new Set(aurral.routes.map((route) => route.replace(/\?.*/, "").replace(/\/tracks\/[^/]+\/files/, "/tracks/:id/files")));
  assert.deepEqual([...kinds].sort(), ["/library/albums", "/library/artists", "/library/files/read-only-folders", "/library/tracks", "/library/tracks/:id/files"]);
  // Opening the album now asks for nothing: the crawl's listing is the page's.
  const started = [];
  const page = { ...fifthAlbum, id: 11, tracks: fifthAlbum.tracks.map(({ size, ...track }) => ({ ...track, id: Number(track.id) })) };
  const answer = await albumGroups({ dataFolder: folders.dataFolder, album: page }, { startWorker: () => started.push(page.id) });
  assert.equal(answer.groups[0].tracks.length, 4);
  assert.deepEqual(started, []);
});

test("when Aurral added each album is kept, and a later crawl fills in what an upgrade left out", async (t) => {
  const { library, aurral, run, read, fifthAlbum } = await setup(t);
  fifthAlbum.addedAt = "2026-11-02T08:50:14.987Z";
  await run();
  const dates = () => read((c) => Object.fromEntries(c.db.prepare("SELECT album_id,added_at FROM album_source").all().map((row) => [row.album_id, row.added_at])));
  assert.deepEqual(await dates(), { 11: Date.parse(fifthAlbum.addedAt), 12: null });
  // As the upgrade to version 8 finds and leaves it.
  await read((c) => {
    c.db.exec("ALTER TABLE album_source DROP COLUMN added_at");
    c.db.exec(migrations.find((migration) => migration.version === 8).sql);
  });
  aurral.routes.length = 0;
  await run();
  assert.deepEqual(await dates(), { 11: Date.parse(fifthAlbum.addedAt), 12: null });
  assert.deepEqual(aurral.routes.filter((route) => /albums|tracks/.test(route)), ["/library/albums?artistId=1"], "only the artist with a classical album, and no track again");
  assert.ok(library);
});

test("a second crawl asks only about what changed", async (t) => {
  const { folders, library, aurral, ctx, run, read } = await setup(t);
  await run();
  // Nothing changed: one page of artists.
  aurral.routes.length = 0;
  await requestModelSync(ctx);
  await run();
  assert.deepEqual(aurral.routes, ["/library/artists?limit=1000&offset=0"]);
  // A track added to the Fifth's album: that artist's albums, that album's
  // tracks and the new track's file.
  const added = await hosted(path.join(folders.libraryFolder, "coriolan"), {
    id: 13,
    title: "x",
    tracks: [{ title: "Coriolan Overture, Op. 62", composer: ["Ludwig van Beethoven"], work: "Coriolan Overture, Op. 62", number: 5 }],
  });
  library.artists[0].albums[0].tracks.push({ ...added.tracks[0], id: "9001" });
  aurral.routes.length = 0;
  await requestModelSync(ctx);
  await run();
  assert.deepEqual(aurral.routes.filter((route) => !route.includes("read-only-folders")), [
    "/library/artists?limit=1000&offset=0",
    "/library/albums?artistId=1",
    "/library/tracks?albumId=11",
    "/library/tracks/9001/files",
  ]);
  await read((c) => {
    assert.deepEqual(renderAlbumPresentation(c, "11").groups.map((group) => group.title), ["Symphony No. 5 in C minor, Op. 67", "Coriolan Overture, Op. 62"]);
  });
});

test("an album Aurral no longer lists is removed once a crawl has read every artist", async (t) => {
  const { library, ctx, run, read } = await setup(t);
  await run();
  library.artists[0].albums = [];
  await requestModelSync(ctx);
  await run();
  await read((c) => {
    assert.equal(crawlState(c).removed, 1);
    assert.equal(renderAlbumPresentation(c, "11"), null);
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM album_source WHERE album_id='11'").get().n, 0);
    // The other artist's album stays.
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM album_source WHERE album_id='12'").get().n, 1);
  });
});

test("tracks an album left before the crawl kept records are removed once a crawl has read every artist", async (t) => {
  const { library, ctx, run, read } = await setup(t);
  await run();
  // As an early version left them: numeric album IDs, no album_source row.
  const age = (c, album) => {
    c.db.prepare("DELETE FROM album_source WHERE album_id=?").run(album);
    c.db.prepare("UPDATE track_link SET updated_at=1,evidence=json_set(evidence,'$.albumId',CAST(? AS INTEGER)) WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)=?").run(album, album);
  };
  const states = (c, album) => c.db.prepare("SELECT DISTINCT state FROM track_link WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)=?").all(album).map((row) => row.state);
  // Aurral still lists 12, under an artist whose counts changed; not 11.
  await read((c) => ["11", "12"].forEach((album) => age(c, album)));
  library.artists[0].albums = [];
  await read((c) => c.db.prepare("UPDATE crawl_artist SET stats='old'").run());
  await requestModelSync(ctx);
  await run();
  await read((c) => {
    assert.equal(crawlState(c).removed, 1);
    assert.deepEqual(states(c, "11"), ["missing"]);
    assert.equal(renderAlbumPresentation(c, "11"), null);
    assert.deepEqual(states(c, "12"), ["active"]);
  });
  // Once is enough.
  await requestModelSync(ctx);
  await run();
  await read((c) => assert.equal(crawlState(c).removed, 0));
});

test("a crawl stopped by an error resumes where it stopped", async (t) => {
  const { aurral, ctx, run, read } = await setup(t);
  let failing = true;
  const fetch = ctx.fetch;
  ctx.fetch = async (url, init) => {
    if (failing && String(url).includes("albumId=12")) throw new Error("connection reset");
    return fetch(url, init);
  };
  await run();
  await read((c) => {
    const crawl = crawlState(c);
    assert.equal(crawl.state, "retry");
    assert.equal(crawl.phase, "albums");
    assert.equal(crawl.cursor, 1);
    // The first artist's album was scanned meanwhile.
    assert.ok(renderAlbumPresentation(c, "11"));
    c.db.prepare("UPDATE model_job SET next_run_at=0 WHERE key=?").run(CRAWL);
  });
  failing = false;
  aurral.routes.length = 0;
  await run();
  assert.ok(!aurral.routes.some((route) => route.startsWith("/library/artists")), aurral.routes.join(", "));
  await read((c) => assert.equal(crawlState(c).state, "done"));
});

test("without an API key there is no crawl", async (t) => {
  const { ctx, aurral, read } = await setup(t);
  await runModelJobs({ ...ctx, api: null }, { budgetMs: 60_000 });
  assert.deepEqual(aurral.routes, []);
  await read((c) => assert.equal(c.db.prepare("SELECT count(*) AS n FROM model_job WHERE key=?").get(CRAWL).n, 0));
});

test("an admin's button lists the album again from Aurral, so files moved since are read where they are now", async (t) => {
  const { folders, library, run, read, fifthAlbum } = await setup(t);
  await run();
  // The album's folder is renamed; Aurral lists its files there.
  const moved = path.join(folders.libraryFolder, "fifth (2011)");
  await fs.rename(path.join(folders.libraryFolder, "fifth"), moved);
  for (const track of fifthAlbum.tracks) track.path = path.join(moved, path.basename(track.path));
  library.artists[0].albums[0] = fifthAlbum;
  await requestAlbumListing({ dataFolder: folders.dataFolder }, "11", { match: "album_identify:r3:manual:11:test" });
  await requestAlbumListing({ dataFolder: folders.dataFolder }, "99");
  await run();
  await read((c) => {
    const jobs = Object.fromEntries(
      c.db.prepare("SELECT key,state,progress FROM model_job WHERE type=?").all(ALBUM_LIST).map((row) => [row.key, [row.state, JSON.parse(row.progress).found]]),
    );
    assert.deepEqual(jobs, { "album_list:11": ["done", true], "album_list:99": ["done", false] }, "an album Aurral doesn't have is left alone");
    const paths = c.db
      .prepare("SELECT json_extract(evidence,'$.path') AS path FROM track_link WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)='11'")
      .all()
      .map((row) => row.path)
      .sort();
    assert.deepEqual(paths, fifthAlbum.tracks.map((track) => track.path).sort());
    assert.deepEqual(renderAlbumPresentation(c, "11").groups.map((group) => group.title), ["Symphony No. 5 in C minor, Op. 67"]);
    assert.ok(c.db.prepare("SELECT 1 FROM model_job WHERE key='album_identify:r3:manual:11:test'").get(), "looked up after its scan");
  });
});

test("Aurral too busy to answer (429): the listing waits as long as it says, then goes on from the file it stopped at", async (t) => {
  const { folders, ctx, aurral, run, read, fifthAlbum } = await setup(t);
  await run();
  // Read afresh: no file is known.
  await read((c) => c.db.prepare("UPDATE album_source SET files='[]' WHERE album_id='11'").run());
  await requestAlbumListing({ dataFolder: folders.dataFolder }, "11");
  const { fetch } = ctx;
  const state = () => read((c) => c.db.prepare("SELECT id,state,attempt,next_run_at AS at FROM model_job WHERE key='album_list:11'").get());
  const asked = () => aurral.routes.filter((route) => route.endsWith("/files") && !route.includes("read-only"));
  // Two files found, then refused more often than a job has attempts.
  aurral.routes.length = 0;
  for (let refusals = 0; refusals < 5; refusals++) {
    let left = refusals === 0 ? 2 : 0;
    ctx.fetch = async (url, init) => {
      if (String(url).endsWith("/files") && left-- <= 0) return new Response("Too many requests", { status: 429, headers: { "retry-after": "600" } });
      return fetch(url, init);
    };
    await run();
    const job = await state();
    assert.equal(job.state, "queued");
    assert.equal(job.attempt, 0, "waiting uses up no attempt");
    assert.ok(job.at > Date.now() + 500_000 && job.at <= Date.now() + 600_000);
    await read((c) => c.db.prepare("UPDATE model_job SET next_run_at=0 WHERE id=?").run(job.id));
  }
  assert.equal(asked().length, 2);
  ctx.fetch = fetch;
  await run();
  assert.equal((await state()).state, "done");
  assert.equal(asked().length, fifthAlbum.tracks.length);
  assert.equal(new Set(asked()).size, fifthAlbum.tracks.length, "each file asked for once");
  await read((c) => assert.equal(JSON.parse(c.db.prepare("SELECT progress FROM model_job WHERE key='album_list:11'").get().progress).listing, undefined));
});
