// Work pages: Aurral's `page` capability (lklynet/aurral#3011), their
// buttons, and the album group headings that link to them.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, emptyMusicBrainz } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import { pageProblems } from "./page-schema.js";
import plugin, { waitForModel } from "../src/index.js";
import {
  ADMIN_PAGE_ACTIONS,
  FILL_PAGE_ACTIONS,
  PAGE_ACTIONS,
  WORK_PAGE_ACTIONS,
} from "../src/page-actions.js";
import {
  LIMITS,
  applyQueuedMutations,
  buildRecordingsPage,
  buildWorkPage,
  parsePageKey,
  workAction,
  workIdOf,
  workPage,
  workPageKey,
  writeWorkMutation,
} from "../src/model/work-pages.js";
import {
  composerPageKey,
  composerWorksPageKey,
} from "../src/model/page-keys.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";

const manifest = JSON.parse(
  await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"),
);
const ALL = WORK_PAGE_ACTIONS.map((action) => action.id);
const FEATURES = [
  "pages",
  "albumGroupPages",
  "actionResults",
  "sections",
  "search",
  "homePages",
];
const ADMIN = { id: 1, username: "admin", role: "admin" };
const LISTENER = { id: 2, username: "listener", role: "user" };

// Two recordings of Beethoven's Fifth: one whole, one missing its Scherzo.
async function setup(t) {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const whole = await tagAlbum(path.join(folders.libraryFolder, "whole"), {
    id: 701,
    ...fifth(),
  });
  const part = fifth();
  part.artist = "Wiener Philharmoniker";
  part.tracks.splice(2, 1);
  const partial = await tagAlbum(path.join(folders.libraryFolder, "partial"), {
    id: 702,
    ...part,
  });
  const base = {
    settings: { mbMirror: await emptyMusicBrainz(t) },
    libraryFolder: folders.libraryFolder,
    dataFolder: folders.dataFolder,
  };
  for (const album of [whole, partial]) {
    await plugin.albumGroups({ ...base, user: ADMIN, album });
    await waitForModel();
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(
    path.join(folders.dataFolder, "model", "classical.sqlite"),
  );
  const work = db
    .prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL")
    .get().id;
  // Both albums are copies of one sine file, which carries a MusicBrainz
  // recording ID, so matching takes them for one recording on two releases.
  // Here they are two.
  db.prepare("DELETE FROM relation WHERE kind='same_recording'").run();
  db.prepare(
    "UPDATE track_link SET evidence=json_remove(evidence,'$.hints.recordingMbid') WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)='702'",
  ).run();
  db.close();
  const page = (user = LISTENER, extra = {}) => ({
    ...base,
    hostFeatures: FEATURES,
    user,
    page: workPageKey(work),
    ...extra,
  });
  return { folders, base, whole, partial, work, page };
}

const recordingsOf = (page) =>
  page.sections.find((section) => section.type === "recordings").items;

test("the manifest stays on plugin API 1 and declares the pages' buttons, for the Aurral after 3.4.x", () => {
  assert.equal(manifest.api, 1);
  assert.ok(manifest.actions.length <= 20, "Aurral loads no plugin with more");
  assert.ok(manifest.pages.home);
  assert.equal(typeof plugin.page, "function");
  const declared = manifest.actions.filter(
    (action) => action.target === "page",
  );
  assert.deepEqual(
    declared,
    [...WORK_PAGE_ACTIONS, ...ADMIN_PAGE_ACTIONS, ...FILL_PAGE_ACTIONS],
    "src/page-actions.js lists what the manifest declares",
  );
  assert.deepEqual(
    declared.map((action) => action.id),
    PAGE_ACTIONS,
  );
  // Every button has its handler.
  for (const action of declared)
    assert.equal(typeof plugin.actions[action.id], "function", action.id);
  assert.deepEqual(
    declared.filter((action) => action.admin).map((action) => action.id),
    [
      "work-default",
      ...ADMIN_PAGE_ACTIONS.map((action) => action.id),
      ...FILL_PAGE_ACTIONS.map((action) => action.id),
    ],
  );
});

test("page keys: a work, its recordings, one recording, its about page; nothing else", () => {
  const id = "8e99e0ef-ae85-4ac0-aa24-4ed2c9f50016";
  const rec = "0fd88b17-0219-4082-8bda-99ed8545656e";
  assert.equal(workPageKey(id), `works/${id}`);
  assert.deepEqual(parsePageKey(`works/${id}`), { view: "work", workId: id });
  assert.deepEqual(parsePageKey(`works/${id}/recordings`), {
    view: "recordings",
    workId: id,
  });
  assert.deepEqual(parsePageKey(`works/${id}/recordings/${rec}`), {
    view: "recording",
    workId: id,
    recordingId: rec,
  });
  assert.deepEqual(parsePageKey(`works/${id}/about`), {
    view: "about",
    workId: id,
  });
  assert.equal(workIdOf(`works/${id}/recordings/${rec}`), id);
  for (const key of [
    "works/",
    "works/x",
    `works/${id}/more`,
    `works/${id}/recordings/x`,
    `works/${id}/recordings/${rec}/x`,
    `composers/x`,
    `composers/${id}/works`,
    `composers/${id}/works/0`,
    `composers/${id}/works/01`,
    `composers/${id}/works/x`,
    `composers/${id}/more/1`,
    `composers/${id}/albums`,
    `composers/${id}/about/1`,
    "elsewhere",
    "",
    null,
    undefined,
    3,
  ])
    assert.equal(parsePageKey(key), null, String(key));
  assert.equal(workPageKey("not-a-uuid"), null);
  assert.deepEqual(parsePageKey(composerPageKey(id)), {
    view: "composer",
    composerId: id,
  });
  assert.deepEqual(parsePageKey(composerWorksPageKey(id, 7)), {
    view: "composer-works",
    composerId: id,
    number: 7,
  });
  assert.equal(workIdOf(`composers/${id}`), null);
});

const sectionOf = (page, id) =>
  page.sections.find((section) => section.id === id);
// Every page of a work, checked against upstream's schema.
async function everyPage(page, work, user = LISTENER, declared = ALL) {
  const open = (key) => workPage(page(user, { page: key }), { declared });
  const main = await open(`works/${work}`);
  const all = await open(`works/${work}/recordings`);
  const one = await open(
    `works/${work}/recordings/${all.sections[0].items[0].id}`,
  );
  for (const answer of [main, all, one])
    assert.deepEqual(pageProblems(answer), []);
  return { main, all, one, open };
}

test("a work's page: its pick, a few of your recordings each opening its own page, and related works", async (t) => {
  const { page, whole, partial, work } = await setup(t);
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  assert.equal(answer.header.title, "Symphony No. 5 in C minor, Op. 67");
  assert.equal(answer.header.label, "Ludwig van Beethoven");
  assert.equal(answer.header.detail, "4 movements");
  // No pick: the header plays the first complete recording.
  assert.deepEqual(
    answer.header.trackIds,
    whole.tracks.map((track) => track.id),
  );
  assert.deepEqual(
    answer.header.actions.map((action) => action.id),
    ["work-favourite"],
    "a listener's button: no pick to make from the header",
  );
  assert.equal(sectionOf(answer, "pick"), undefined);
  const rows = sectionOf(answer, "recordings").items;
  assert.equal(sectionOf(answer, "recordings").title, "In your Library");
  assert.deepEqual(rows.map((row) => row.title).sort(), [
    "Berliner Philharmoniker",
    "Wiener Philharmoniker",
  ]);
  const vienna = rows.find((row) => row.title === "Wiener Philharmoniker");
  assert.equal(vienna.meta, "3 tracks · 3 of 4 movements");
  assert.equal(
    vienna.trackIds,
    undefined,
    "no play button in place of its cover",
  );
  assert.equal(vienna.detail, undefined);
  assert.deepEqual(vienna.destination, {
    type: "page",
    page: `works/${work}/recordings/${vienna.id}`,
  });
  assert.deepEqual(
    rows.map((row) => row.actions?.map((action) => action.label)),
    [["Play"], ["Play"]],
    "one button on a row of the work page",
  );
  assert.equal(
    sectionOf(answer, "recordings").more,
    undefined,
    "all of them fit",
  );
  assert.equal(sectionOf(answer, "about"), undefined, "no description");
  assert.equal(sectionOf(answer, "related"), undefined, "no other works");
  assert.equal(
    await plugin.page({ ...page(), page: `works/${work}/about` }),
    null,
    "no About without a description",
  );

  // One recording: its movements, each playing alone, and its album.
  const one = await plugin.page({ ...page(), page: vienna.destination.page });
  assert.deepEqual(pageProblems(one), []);
  // Headed as Apple Music Classical heads one: composer, work, performers.
  assert.equal(one.header.label, "Ludwig van Beethoven");
  assert.equal(one.header.title, "Symphony No. 5 in C minor, Op. 67");
  assert.equal(one.header.detail, "Wiener Philharmoniker · 3 of 4 movements");
  assert.deepEqual(one.header.destination, {
    type: "page",
    page: `works/${work}`,
  });
  assert.deepEqual(
    one.header.trackIds,
    partial.tracks.map((track) => track.id),
  );
  const tracks = sectionOf(one, "tracks");
  assert.deepEqual(
    tracks.items.map((item) => [item.title, item.trackIds]),
    [
      ["I. Allegro con brio", [partial.tracks[0].id]],
      ["II. Andante con moto", [partial.tracks[1].id]],
      ["IV. Allegro", [partial.tracks[2].id]],
    ],
  );
  assert.equal(tracks.detail, "Missing III. Scherzo. Allegro");
  assert.equal(sectionOf(one, "albums").title, "From the album");
  assert.deepEqual(sectionOf(one, "albums").items, [
    {
      id: "album-702",
      title: "Beethoven: Symphony No. 5",
      destination: { type: "album", albumId: 702 },
    },
  ]);
  assert.deepEqual(sectionOf(one, "facts").items, [
    { label: "Length", value: "3 tracks" },
  ]);
  const people = sectionOf(one, "people");
  assert.equal(people.title, "On this recording");
  assert.deepEqual(people.items[0].title, "Ludwig van Beethoven");
  assert.deepEqual(people.items[0].meta, "Composer");

  // Pages this plugin doesn't have.
  assert.equal(await plugin.page({ ...page(), page: "elsewhere" }), null);
  assert.equal(
    await plugin.page({
      ...page(),
      page: "works/00000000-0000-4000-8000-000000000000",
    }),
    null,
  );
  assert.equal(
    await plugin.page({
      ...page(),
      page: `works/${work}/recordings/00000000-0000-4000-8000-000000000000`,
    }),
    null,
  );
  // No catalogue yet: no page, and none is made.
  const empty = await tempFolders();
  t.after(() => fs.rm(empty.root, { recursive: true, force: true }));
  assert.equal(
    await plugin.page({ ...page(), dataFolder: empty.dataFolder }),
    null,
  );
  await assert.rejects(
    fs.access(path.join(empty.dataFolder, "model", "classical.sqlite")),
  );
});

test("related works: the composer's other works you own, with how many recordings of each", async (t) => {
  const { page, base, work } = await setup(t);
  const SEVENTH = "Symphony No. 7 in A major, Op. 92";
  const seventh = await tagAlbum(path.join(base.libraryFolder, "seventh"), {
    id: 703,
    title: "Beethoven: Symphony No. 7",
    artist: "Royal Concertgebouw Orchestra",
    tracks: [
      "Poco sostenuto – Vivace",
      "Allegretto",
      "Presto",
      "Allegro con brio",
    ].map((movement, i) => ({
      title: `${SEVENTH}: ${["I", "II", "III", "IV"][i]}. ${movement}`,
      composer: ["Ludwig van Beethoven"],
      work: SEVENTH,
    })),
  });
  await plugin.albumGroups({ ...base, user: ADMIN, album: seventh });
  await waitForModel();
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  const related = sectionOf(answer, "related");
  assert.equal(related.title, "Related works");
  assert.equal(related.type, "links");
  assert.equal(related.items.length, 1);
  const [entry] = related.items;
  assert.deepEqual(
    [entry.detail, entry.title, entry.meta],
    ["Ludwig van Beethoven", SEVENTH, "1 recording"],
  );
  assert.equal(entry.destination.type, "page");
  assert.notEqual(entry.destination.page, `works/${work}`);
  // And the Seventh's page names the Fifth, with its two recordings.
  const back = await plugin.page({ ...page(), page: entry.destination.page });
  assert.deepEqual(
    sectionOf(back, "related").items.map((item) => [item.title, item.meta]),
    [["Symphony No. 5 in C minor, Op. 67", "2 recordings"]],
  );
});

test("related works: then the same form by other composers", async (t) => {
  const { page, base } = await setup(t);
  for (const [id, composer, title] of [
    [720, "Johannes Brahms", "Symphony No. 1 in C minor, Op. 68"],
    [721, "Antonín Dvořák", "Sinfonie Nr. 8 G-Dur, op. 88"],
    [722, "Johannes Brahms", "Violin Concerto in D major, Op. 77"],
  ]) {
    const album = await tagAlbum(path.join(base.libraryFolder, String(id)), {
      id,
      title,
      artist: "Royal Concertgebouw Orchestra",
      tracks: ["I. Allegro", "II. Andante"].map((movement) => ({
        title: `${title}: ${movement}`,
        composer: [composer],
        work: title,
      })),
    });
    await plugin.albumGroups({ ...base, user: ADMIN, album });
  }
  await waitForModel();
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  assert.deepEqual(
    sectionOf(answer, "related")
      .items.map((item) => item.title)
      .sort(),
    ["Sinfonie Nr. 8 G-Dur, op. 88", "Symphony No. 1 in C minor, Op. 68"],
  );
});

test("related works leave out this work and any work standing twice under one title", async (t) => {
  const { page, base, work, folders } = await setup(t);
  // The Fifth again, credited to another spelling of its composer: a
  // second work in the catalogue with this work's title.
  const twin = fifth();
  twin.artist = "Royal Concertgebouw Orchestra";
  twin.tracks = twin.tracks.map((track) => ({
    ...track,
    composer: ["L. v. Beethoven"],
  }));
  const again = await tagAlbum(path.join(base.libraryFolder, "twin"), {
    id: 704,
    ...twin,
  });
  await plugin.albumGroups({ ...base, user: ADMIN, album: again });
  await waitForModel();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  let works;
  try {
    works = c.db
      .prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL")
      .all()
      .map((row) => row.id);
    for (const id of works)
      new Metadata(c).manual(id, "form", "symphony", { actor: "1" });
  } finally {
    c.close();
  }
  assert.equal(works.length, 2, "two works with one title");
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  assert.equal(
    sectionOf(answer, "related"),
    undefined,
    "not itself under another name",
  );
  const other = works.find((id) => id !== work);
  const back = await plugin.page({ ...page(), page: `works/${other}` });
  assert.equal(sectionOf(back, "related"), undefined);
});

test("related works: rows with the composer's portrait, as Aurral's artist pages have it", async (t) => {
  const { page, base, folders } = await setup(t);
  const SEVENTH = "Symphony No. 7 in A major, Op. 92";
  const seventh = await tagAlbum(path.join(base.libraryFolder, "seventh"), {
    id: 703,
    title: "Beethoven: Symphony No. 7",
    artist: "Royal Concertgebouw Orchestra",
    tracks: [
      "Poco sostenuto – Vivace",
      "Allegretto",
      "Presto",
      "Allegro con brio",
    ].map((movement, i) => ({
      title: `${SEVENTH}: ${["I", "II", "III", "IV"][i]}. ${movement}`,
      composer: ["Ludwig van Beethoven"],
      work: SEVENTH,
    })),
  });
  await plugin.albumGroups({ ...base, user: ADMIN, album: seventh });
  await waitForModel();
  const BEETHOVEN = "1f9df192-a621-4f54-8850-2c5373b7eac9";
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    const composer = c.db
      .prepare(
        "SELECT contributor_id AS id FROM credit WHERE role='composer' AND state='active' LIMIT 1",
      )
      .get().id;
    c.db
      .prepare(
        "DELETE FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist'",
      )
      .run(composer);
    c.db
      .prepare(
        "INSERT INTO external_identity VALUES (?,'musicbrainz','artist',?,'active','{}')",
      )
      .run(composer, BEETHOVEN);
  } finally {
    c.close();
  }
  const PORTRAIT = "https://assets.fanart.tv/fanart/beethoven.jpg";
  const http = await import("node:http");
  const server = http.createServer((request, response) => {
    const found = request.url === `/api/artists/${BEETHOVEN}/cover`;
    // Albums are another test's: unanswered here, so nothing is kept.
    response.writeHead(request.url.startsWith("/api/artists/") ? 200 : 503, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify({
        images: found
          ? [
              {
                image: "https://assets.fanart.tv/fanart/wide.jpg",
                front: false,
              },
              { image: PORTRAIT, front: true },
            ]
          : [],
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const api = {
    url: `http://127.0.0.1:${server.address().port}/api`,
    key: "test-key",
  };
  const answer = await plugin.page(page(LISTENER, { api }));
  assert.deepEqual(pageProblems(answer), []);
  const [entry] = sectionOf(answer, "related").items;
  assert.equal(entry.title, SEVENTH);
  assert.equal(entry.artworkUrl, PORTRAIT, "the front picture");
});

test("covers: each recording's album art, from the release group Aurral has for it", async (t) => {
  const { page, work } = await setup(t);
  const RG = "f5093c06-23e3-404f-aeaa-40f72885ee3a";
  const RELEASE = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
  const VIENNA = "dea28aa9-1086-4ffa-8739-0ccc759de1ce";
  const asked = [];
  const http = await import("node:http");
  const server = http.createServer((request, response) => {
    asked.push([request.url, request.headers["x-api-key"]]);
    const albums = {
      "/api/library/albums/701": {
        id: 701,
        releaseGroupMbid: RG,
        mbid: RELEASE,
      },
      "/api/library/albums/702": {
        id: 702,
        releaseGroupMbid: null,
        mbid: RELEASE,
      },
    };
    // Performers the catalogue has no MusicBrainz ID for are found by name
    // among the Library's artists.
    albums["/api/library/artists"] = [
      { id: 55, name: "Wiener Philharmoniker", mbid: VIENNA },
      { id: 56, name: "Berliner Philharmoniker", mbid: null },
    ];
    albums[`/api/artists/${VIENNA}/cover`] = {
      images: [
        { image: "https://assets.fanart.tv/fanart/vienna.jpg", front: true },
      ],
    };
    const album = albums[request.url];
    response.writeHead(album ? 200 : 404, {
      "content-type": "application/json",
    });
    response.end(JSON.stringify(album ?? { error: "Album not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const api = {
    url: `http://127.0.0.1:${server.address().port}/api`,
    key: "test-key",
  };
  const answer = await plugin.page(page(LISTENER, { api }));
  assert.deepEqual(pageProblems(answer), []);
  const rows = sectionOf(answer, "recordings").items;
  const art = Object.fromEntries(
    rows.map((row) => [row.title, row.artworkUrl]),
  );
  assert.deepEqual(art, {
    "Berliner Philharmoniker": `https://coverartarchive.org/release-group/${RG}/front-500`,
    "Wiener Philharmoniker": `https://coverartarchive.org/release/${RELEASE}/front-500`,
  });
  assert.ok(asked.every(([, key]) => key === "test-key"));
  // Asked once: the next page has them already.
  const count = asked.length;
  const one = await plugin.page(
    page(LISTENER, { api, page: rows[0].destination.page }),
  );
  assert.equal(one.header.artworkUrl, rows[0].artworkUrl);
  const people = sectionOf(one, "people").items;
  const players = people.find((person) => person.title === rows[0].title);
  assert.ok(players, "the orchestra is on its recording");
  if (rows[0].title === "Wiener Philharmoniker") {
    assert.equal(
      players.artworkUrl,
      "https://assets.fanart.tv/fanart/vienna.jpg",
    );
  }
  assert.match(players.destination.page, /^people\//);
  const theirs = await plugin.page(
    page(LISTENER, { api, page: players.destination.page }),
  );
  assert.deepEqual(
    theirs.header.destination,
    rows[0].title === "Wiener Philharmoniker"
      ? { type: "artist", mbid: VIENNA }
      : { type: "artist", artistId: 56 },
    "by Library artist where it has no MBID",
  );
  assert.equal(
    asked.filter(([url]) => url.startsWith("/api/library/albums/")).length,
    count,
    "no album asked twice",
  );
  // Without API access, no covers and no error.
  const bare = await plugin.page(page());
  assert.ok(
    sectionOf(bare, "recordings").items.every((row) => !row.artworkUrl),
  );
  assert.ok(work);
});

test("a recording known to be complete is listed before tracks that name no movement", async (t) => {
  const { folders, page } = await setup(t);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(
    path.join(folders.dataFolder, "model", "classical.sqlite"),
  );
  t.after(() => db.close());
  const realizationOf = (album) =>
    db
      .prepare(
        "SELECT DISTINCT i.realization_id AS id FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?",
      )
      .get(album).id;
  // Vienna's tracks as a box set titles them, all with the symphony's name.
  // Equals are listed by ID, so give it the lowest.
  const vienna = realizationOf("702");
  const lowest = "00000000-0000-4000-8000-000000000000";
  db.exec("PRAGMA foreign_keys=OFF");
  db.prepare("UPDATE realization SET id=? WHERE id=?").run(lowest, vienna);
  db.prepare(
    "UPDATE realization_item SET movement_id=NULL,realization_id=? WHERE realization_id=?",
  ).run(lowest, vienna);
  const answer = await plugin.page(page());
  const { meta, destination } = recordingsOf(answer)[1];
  assert.doesNotMatch(meta, /movement/, "none is known to be missing");
  const own = await plugin.page(page(LISTENER, { page: destination.page }));
  assert.doesNotMatch(JSON.stringify(own), /Missing/);
  assert.deepEqual(
    recordingsOf(answer).map((row) => row.title),
    ["Berliner Philharmoniker", "Wiener Philharmoniker"],
  );
  assert.equal(answer.header.trackIds.length, 4, "Play plays the complete one");
});

test("a description: its first paragraph under the header, all of it with the facts on About", async (t) => {
  const { page, work, folders } = await setup(t);
  const first =
    "Beethoven's Fifth opens with four notes that everyone knows. It was first played in Vienna in 1808, in a concert that ran four hours in a cold hall.";
  const description = `${first}\n\nThe second paragraph goes on about the finale.`;
  // As an editor's field edit stores it.
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    new Metadata(c).manual(work, "description", description, { actor: "1" });
  } finally {
    c.close();
  }
  const answer = await plugin.page(page());
  assert.deepEqual(pageProblems(answer), []);
  assert.equal(answer.sections[0].id, "about", "right under the header");
  assert.equal(answer.sections[0].body, first);
  assert.deepEqual(answer.sections[0].more, {
    label: "More",
    destination: { type: "page", page: `works/${work}/about` },
  });
  const about = await plugin.page({ ...page(), page: `works/${work}/about` });
  assert.deepEqual(pageProblems(about), []);
  assert.equal(about.sections[0].body, description);
  assert.deepEqual(about.sections[0].items, [
    { label: "Catalogue", value: "Op. 67" },
    { label: "Key", value: "C minor" },
    { label: "Form", value: "Symphonies" },
    { label: "Period", value: "Classical, Romantic" },
    { label: "Movements", value: "4" },
  ]);
});

test("picks: buttons on each recording's page and the full list, each with its undo; admins alone set the household pick", async (t) => {
  const { page, base, whole, partial, work } = await setup(t);
  const open = (user, key = `works/${work}`, features = FEATURES) =>
    workPage(page(user, { page: key, hostFeatures: features }), {
      declared: ALL,
    });
  // Without the host's pages and action results, no buttons.
  assert.equal(
    (await open(LISTENER, `works/${work}`, ["pages"])).header.actions,
    undefined,
  );
  const { main, all } = await everyPage(page, work);
  assert.deepEqual(main.header.actions, [
    { id: "work-favourite", label: "Add to favourites" },
  ]);
  const play = (recording) => ({
    id: "work-play",
    label: "Play",
    payload: { recording },
  });
  for (const row of sectionOf(main, "recordings").items) {
    assert.deepEqual(row.actions, [play(row.id)], "Play on each row");
    assert.equal(row.trackIds, undefined, "which keeps its cover");
  }
  const vienna = all.sections[0].items.find(
    (row) => row.title === "Wiener Philharmoniker",
  );
  assert.deepEqual(vienna.actions, [
    play(vienna.id),
    {
      id: "work-pick",
      label: "Make this my recording",
      payload: { recording: vienna.id },
    },
  ]);
  const viennaPage = `works/${work}/recordings/${vienna.id}`;
  assert.deepEqual(
    (await open(LISTENER, viennaPage)).header.actions,
    vienna.actions.slice(1),
  );

  // The buttons send the recording's page; the work is read from it.
  const act = (id, user, recording, key = viennaPage, payload = recording ? { recording } : undefined) =>
    plugin.actions[id]({
      ...page(user),
      page: key,
      itemId: recording,
      payload,
    });
  assert.deepEqual(
    await act("work-play", LISTENER, vienna.id, `works/${work}`),
    {
      playback: {
        mode: "play",
        trackIds: partial.tracks.map((track) => track.id),
        label: main.header.title,
      },
    },
    "that recording's tracks, in order",
  );
  assert.deepEqual(await act("work-play", LISTENER, work, `works/${work}`), {
    message: "That recording isn't in your Library any more.",
    refresh: "page",
  });
  await assert.rejects(act("work-play", LISTENER, "x", `works/${work}`), /Choose a recording/);
  assert.deepEqual(
    await act("work-favourite", LISTENER, undefined, `works/${work}`),
    { message: "Added to your favourites", refresh: "page" },
  );
  assert.equal(
    (await act("work-pick", LISTENER, vienna.id)).message,
    "This is now your recording of this work",
  );
  const picked = await open(LISTENER);
  assert.deepEqual(pageProblems(picked), []);
  assert.deepEqual(picked.header.actions, [
    { id: "work-unfavourite", label: "Remove from favourites" },
  ]);
  assert.deepEqual(
    picked.header.trackIds,
    partial.tracks.map((track) => track.id),
    "the header plays your recording",
  );
  const pick = sectionOf(picked, "pick");
  assert.deepEqual(
    pick.items.map((item) => [item.label, item.title, item.meta, item.actions]),
    [
      [
        "Your recording",
        "Wiener Philharmoniker",
        "3 of 4 movements",
        undefined,
      ],
    ],
  );
  assert.deepEqual(
    sectionOf(picked, "recordings").items.map((row) => row.title),
    ["Berliner Philharmoniker"],
    "the rest, not the pick again",
  );
  const mine = await open(LISTENER, viennaPage);
  assert.equal(
    mine.header.detail,
    "Wiener Philharmoniker · Your recording · 3 of 4 movements",
  );
  assert.deepEqual(
    mine.header.actions,
    [{ id: "work-pick", label: "Clear my recording", payload: { clear: true } }],
  );
  // Another listener's page is their own.
  const other = await open({ id: 3, role: "user" });
  assert.deepEqual(
    other.header.trackIds,
    whole.tracks.map((track) => track.id),
  );
  assert.equal(sectionOf(other, "pick"), undefined);

  // The household pick plays for anyone without a pick of their own.
  const berlin = all.sections[0].items.find(
    (row) => row.title === "Berliner Philharmoniker",
  );
  await assert.rejects(
    act("work-default", LISTENER, berlin.id),
    /Only an admin/,
  );
  assert.equal(
    (await act("work-default", ADMIN, vienna.id)).message,
    "This is now the default recording for everyone",
  );
  const household = await open({ id: 3, role: "user" });
  assert.equal(sectionOf(household, "pick").items[0].label, "Household pick");
  assert.deepEqual(
    household.header.trackIds,
    partial.tracks.map((track) => track.id),
  );
  assert.deepEqual(
    (await open(ADMIN, viennaPage)).header.actions.map((action) => [action.id, action.label]),
    [["work-pick", "Make this my recording"], ["work-default", "Clear the default"]],
  );
  await act("work-default", ADMIN, undefined, viennaPage, { clear: true });
  await act("work-pick", LISTENER, undefined, viennaPage, { clear: true });
  await act("work-unfavourite", LISTENER, undefined, `works/${work}`);
  const after = await open(LISTENER);
  assert.deepEqual(
    after.header.trackIds,
    whole.tracks.map((track) => track.id),
  );
  assert.equal(after.header.actions[0].id, "work-favourite");
  assert.equal(sectionOf(after, "pick"), undefined);

  // A recording of another work, or none, is refused; so is a listener Aurral didn't name.
  await assert.rejects(
    act("work-pick", LISTENER, "00000000-0000-4000-8000-000000000000"),
    /does not belong/,
  );
  await assert.rejects(act("work-pick", LISTENER), /Choose a recording/);
  await assert.rejects(act("work-favourite", null), /who is listening/);
  await assert.rejects(
    plugin.actions["work-favourite"]({ ...base, user: LISTENER, page: "elsewhere" }),
    /work's page/,
  );
  // A host without action results gets no refresh hint.
  assert.deepEqual(
    await plugin.actions["work-favourite"]({
      ...page(LISTENER),
      hostFeatures: ["pages"],
    }),
    { message: "Added to your favourites" },
  );
});

test("a change the busy catalogue can't take is left for the model worker, which applies it in order", async (t) => {
  const { page, work, folders } = await setup(t);
  const { DatabaseSync } = await import("node:sqlite");
  // A scan holds the write lock.
  const scan = new DatabaseSync(
    path.join(folders.dataFolder, "model", "classical.sqlite"),
  );
  scan.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  const state = await writeWorkMutation(
    folders.dataFolder,
    { workId: work, command: "favourite", value: true, user: LISTENER },
    { waitMs: 300, tryMs: 50 },
  );
  assert.equal(state, "queued");
  assert.ok(Date.now() - started < 2000);
  // While one waits, later changes queue behind it, even with the lock free.
  scan.exec("ROLLBACK");
  scan.close();
  assert.equal(
    await writeWorkMutation(folders.dataFolder, {
      workId: work,
      command: "favourite",
      value: false,
      user: LISTENER,
    }),
    "queued",
  );
  assert.equal(
    await writeWorkMutation(folders.dataFolder, {
      workId: work,
      command: "favourite",
      value: true,
      user: LISTENER,
    }),
    "queued",
  );
  // The album scan requests beside them are left alone, and these aren't read as scans.
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    assert.equal(
      await applyQueuedMutations({ dataFolder: folders.dataFolder }, c),
      3,
    );
  } finally {
    c.close();
  }
  assert.deepEqual(
    await fs.readdir(path.join(folders.dataFolder, "model", "requests")),
    [],
  );
  const answer = await workPage(page(), { declared: ALL });
  assert.equal(
    answer.header.actions[0].id,
    "work-unfavourite",
    "the last change wins",
  );
  // Now nothing waits, so the next change is written at once.
  assert.equal(
    await writeWorkMutation(folders.dataFolder, {
      workId: work,
      command: "favourite",
      value: false,
      user: LISTENER,
    }),
    "saved",
  );
  // The worker applies queued changes on its own run too.
  const busy = new DatabaseSync(
    path.join(folders.dataFolder, "model", "classical.sqlite"),
  );
  busy.exec("BEGIN IMMEDIATE");
  const queued = await workAction(page(), "favourite", true, {
    startWorker: () => {},
  });
  busy.exec("ROLLBACK");
  busy.close();
  assert.match(
    queued.message,
    /^Added to your favourites\. The catalogue is busy/,
  );
});

test("the model worker leaves no work change behind", async (t) => {
  const { page, work, folders, base, whole } = await setup(t);
  const { DatabaseSync } = await import("node:sqlite");
  const scan = new DatabaseSync(
    path.join(folders.dataFolder, "model", "classical.sqlite"),
  );
  scan.exec("BEGIN IMMEDIATE");
  await writeWorkMutation(
    folders.dataFolder,
    { workId: work, command: "favourite", value: true, user: LISTENER },
    { waitMs: 0, tryMs: 20 },
  );
  scan.exec("ROLLBACK");
  scan.close();
  // An album opened meanwhile asks for a scan; the worker run takes both.
  await plugin.albumGroups({
    ...base,
    user: ADMIN,
    album: { ...whole, tracks: whole.tracks.slice(0, 3) },
  });
  await waitForModel();
  assert.deepEqual(
    await fs.readdir(path.join(folders.dataFolder, "model", "requests")),
    [],
  );
  assert.equal(
    (await workPage(page(), { declared: ALL })).header.actions[0].id,
    "work-unfavourite",
  );
});

// A big work, as the catalogue would give it.
const WORK = "b0000000-0000-4000-8000-00000000000b";
function bigWork({ recordings = 80, tracks = 20, long = false } = {}) {
  const name = (text) => (long ? `${text} ${"x".repeat(400)}` : text);
  const movements = Array.from({ length: tracks }, (_, i) => ({
    id: `m${i}`,
    title: name(`Prelude and Fugue No. ${i + 1}`),
    position: i + 1,
  }));
  let trackId = 1;
  return {
    work: {
      id: WORK,
      title: name("The Well-Tempered Clavier, Book I"),
      nickname: "",
      description: long ? "y".repeat(9000) : "",
      credits: [{ role: "composer", name: "Johann Sebastian Bach", id: "c" }],
      movements,
      collections: [],
    },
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
      items: movements
        .map((movement) => ({
          trackId: String(trackId++),
          movementIds: [movement.id],
        }))
        .reverse(),
      missing: [],
      complete: true,
    })),
  };
}

test("a big work stays within Aurral's limits and says what didn't fit", () => {
  const data = bigWork();
  const page = buildWorkPage(data, ADMIN, { actions: new Set(ALL) });
  assert.deepEqual(pageProblems(page), []);
  assert.equal(
    page.header.detail,
    "BWV 846–869 · 20 movements",
    "a catalogue number the title doesn't give",
  );
  assert.equal(
    buildWorkPage(
      {
        ...data,
        work: {
          ...data.work,
          title: "The Well-Tempered Clavier, Book I, BWV 846–869",
        },
      },
      ADMIN,
    ).header.detail,
    "20 movements",
    "not twice",
  );
  // The work page shows six, and links to them all.
  const short = sectionOf(page, "recordings");
  assert.equal(short.items.length, 6);
  assert.deepEqual(short.more, {
    label: "See all 80",
    destination: { type: "page", page: `works/${WORK}/recordings` },
  });
  assert.equal(short.items[0].trackIds, undefined, "rows open their page");
  assert.match(short.items[0].meta, /20 tracks/);
  // The full list: 50 recordings a page.
  const all = buildRecordingsPage(data, ADMIN, { actions: new Set(ALL) });
  assert.deepEqual(pageProblems(all), []);
  assert.equal(all.sections[0].items.length, 50);
  // Rows as on the work page: no play button in place of the cover.
  assert.equal(all.sections[0].items[0].trackIds, undefined);
  assert.equal(all.sections[0].items[0].detail, undefined);
  assert.match(all.sections[0].items[0].meta, /20 tracks/);
  assert.equal(
    all.sections[0].detail,
    "Showing 50 of 80; 30 more didn't fit on one page.",
  );
  // Long names and a long description are cut to fit.
  const long = bigWork({ recordings: 60, tracks: 60, long: true });
  for (const answer of [
    buildWorkPage(long, ADMIN, { actions: new Set(ALL) }),
    buildRecordingsPage(long, ADMIN, { actions: new Set(ALL) }),
  ])
    assert.deepEqual(pageProblems(answer), []);
  assert.ok(buildWorkPage(long, ADMIN).sections[0].body.length <= 281);
  // Seven long recordings on the work page stay within 1,000 track IDs;
  // those past it still link to their own page.
  const heavy = bigWork({ recordings: 8, tracks: 190 });
  heavy.pickedRealizationId = heavy.recordings[7].id;
  heavy.pickScope = "user";
  const answer = buildWorkPage(heavy, LISTENER);
  assert.deepEqual(pageProblems(answer), []);
  assert.ok(
    sectionOf(answer, "recordings").items.some(
      (item) => !item.trackIds && item.destination,
    ),
  );
  // A recording past 200 tracks is listed too: rows open its page, where
  // it plays.
  const huge = buildRecordingsPage(
    bigWork({ recordings: 2, tracks: 250 }),
    LISTENER,
  );
  assert.deepEqual(pageProblems(huge), []);
  assert.equal(huge.sections[0].items.length, 2);
});

test("album group headings link to work pages only on a host that opens them", async (t) => {
  const { base, whole, work } = await setup(t);
  const groups = async (hostFeatures) =>
    (
      await plugin.albumGroups({
        ...base,
        user: LISTENER,
        album: whole,
        hostFeatures,
      })
    ).groups;
  assert.equal(
    (await groups(["pages", "albumGroupPages"]))[0].page,
    `works/${work}`,
  );
  for (const features of [undefined, [], ["pages"], ["albumGroupPages"]])
    assert.equal(
      (await groups(features))[0].page,
      undefined,
      JSON.stringify(features),
    );
});

test("a recording of untitled movements lists its tracks and plays them in order", async (t) => {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const symphony = "Symphony No. 1 in D Minor, Op. 13";
  // A box set that titles each movement with the symphony alone.
  const set = fifth();
  set.title = "Rachmaninov: Complete Symphonies";
  set.artist = "Moscow State Symphony Orchestra";
  set.tracks = set.tracks.slice(0, 3).map((track) => ({ ...track, title: symphony, work: "", composer: ["Sergei Rachmaninov"] }));
  const album = await tagAlbum(path.join(folders.libraryFolder, "set"), { id: 711, ...set });
  const base = { settings: { mbMirror: await emptyMusicBrainz(t) }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder };
  await plugin.albumGroups({ ...base, user: ADMIN, album });
  await waitForModel();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  let work, realization;
  try {
    ({ work_id: work, id: realization } = c.db.prepare("SELECT work_id,id FROM realization").get());
    assert.equal(c.db.prepare("SELECT count(*) AS n FROM realization").get().n, 1, "one recording");
  } finally {
    c.close();
  }
  const answer = await plugin.page({ ...base, hostFeatures: FEATURES, user: LISTENER, page: `works/${work}/recordings/${realization}` });
  assert.deepEqual(pageProblems(answer), []);
  assert.equal(answer.header.trackIds.length, 3);
  const movements = answer.sections.find((section) => section.id === "movements" || section.title === "Movements");
  assert.deepEqual(movements.items.map((item) => item.title), ["Part 1", "Part 2", "Part 3"]);
  const work_ = await plugin.page({ ...base, hostFeatures: FEATURES, user: LISTENER, page: workPageKey(work) });
  assert.deepEqual(pageProblems(work_), []);
  assert.equal(recordingsOf(work_).length, 1);
});
