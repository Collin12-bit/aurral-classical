// Who plays each recording, asked of MusicBrainz once in the background:
// conductors, orchestras and soloists with their instruments, in place of
// the tags' "performer" for everyone.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import { albumGroups } from "../src/model/album-groups.js";
import { runModelJobs } from "../src/model/runtime.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { ownedRecordings } from "../src/search/engine.js";
import { recordingPerformers, uncheckedPerformances } from "../src/model/performer-lookup.js";

const RECORDING = "00000000-0000-4000-8000-000000000001";
const KLEIBER = "aaaaaaaa-1111-4000-8000-000000000001";
const VIENNA = "aaaaaaaa-1111-4000-8000-000000000002";
const BEETHOVEN = "1f9df192-a621-4f54-8850-2c5373b7eac9";

function fakeResolver({ relations }) {
  const resolver = {
    calls: 0,
    down: false,
    async getRecording(id) {
      resolver.calls++;
      if (resolver.down) {
        mb.lastResult = "failed";
        return null;
      }
      mb.lastResult = "ok";
      return id === RECORDING ? { id, relations, "artist-credit": [], "first-release-date": "1975-06-01" } : null;
    },
    async person(artist) {
      return { id: artist.id, name: artist.name, sortName: artist.name };
    },
  };
  const mb = { lastResult: null };
  return { resolver, mb };
}

async function setup(t, relations) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const { resolver, mb } = fakeResolver({ relations });
  const ctx = { ...folders, settings: {}, log: () => {}, resolver, mb };
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 901, ...fifth(), artist: "Wiener Philharmoniker, Carlos Kleiber" });
  await albumGroups({ settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, album }, { startWorker: () => {} });
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const credits = async () => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return c.db
        .prepare(
          `SELECT k.role,k.instrument,k.source,json_extract(a.value,'$') AS name,
             (SELECT record_id FROM external_identity x WHERE x.entity_id=k.contributor_id AND x.provider='musicbrainz' AND x.state='active') AS mbid
           FROM credit k JOIN entity p ON p.id=k.target_id AND p.kind='performance'
           JOIN metadata_target m ON m.entity_id=k.contributor_id JOIN field_resolution f ON f.target_id=m.id AND f.field='name' JOIN assertion a ON a.id=f.assertion_id
           WHERE k.state='active' ORDER BY k.position`,
        )
        .all()
        .map((row) => ({ ...row }));
    } finally {
      c.close();
    }
  };
  const unchecked = async () => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return uncheckedPerformances(c).length;
    } finally {
      c.close();
    }
  };
  return { ctx, resolver, credits, unchecked };
}

const KLEIBER_CONDUCTS = [
  { type: "conductor", artist: { id: KLEIBER, name: "Carlos Kleiber", type: "Person" } },
  { type: "performing orchestra", artist: { id: VIENNA, name: "Wiener Philharmoniker", type: "Orchestra" } },
];

test("a recording's tag credits give way to MusicBrainz's, asked once", async (t) => {
  const { ctx, resolver, credits, unchecked } = await setup(t, KLEIBER_CONDUCTS);
  const before = await credits();
  assert.ok(before.every((credit) => credit.source === "derived"), "the scan's reading of the tags");
  assert.ok(before.some((credit) => credit.name === "Carlos Kleiber" && credit.role === "performer"), "a conductor the tags call a performer");
  assert.equal(await unchecked(), 1);
  // The background run asks MusicBrainz.
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual(
    (await credits()).map(({ role, instrument, source, name, mbid }) => [name, role, instrument, source, mbid]),
    [
      ["Carlos Kleiber", "conductor", null, "provider", KLEIBER],
      ["Wiener Philharmoniker", "orchestra", null, "provider", VIENNA],
    ],
  );
  assert.equal(await unchecked(), 0);
  // And when it was first out, over the album's own year (a reissue's).
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  c.db.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.hints.year',2003)").run();
  const years = () => ownedRecordings(c).map((recording) => recording.year);
  assert.deepEqual(years(), [1975]);
  c.db.prepare("UPDATE entity SET data=json_remove(data,'$.firstReleased')").run();
  assert.deepEqual(years(), [2003]);
  c.close();
  // Stored: later runs don't ask again.
  const asked = resolver.calls;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(resolver.calls, asked);
});

test("a recording MusicBrainz didn't answer for keeps its tag credits until a later run", async (t) => {
  const { ctx, resolver, credits, unchecked } = await setup(t, KLEIBER_CONDUCTS);
  resolver.down = true;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.ok((await credits()).every((credit) => credit.source === "derived"));
  assert.equal(await unchecked(), 1, "not marked as asked");
  // Not asked again within the hour.
  const asked = resolver.calls;
  resolver.down = false;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(resolver.calls, asked);
});

test("an admin's own credits are never replaced", async (t) => {
  const { ctx, credits } = await setup(t, KLEIBER_CONDUCTS);
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  try {
    const { id } = c.db.prepare("SELECT k.id FROM credit k JOIN entity p ON p.id=k.target_id AND p.kind='performance' WHERE k.state='active' LIMIT 1").get();
    c.removeCredit(id);
  } finally {
    c.close();
  }
  const before = await credits();
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual(await credits(), before);
});

test("MusicBrainz relations read as parts: instruments, voices, soloists; composers only when they play", () => {
  const performers = recordingPerformers(
    {
      relations: [
        { type: "instrument", attributes: ["piano", "solo"], artist: { id: "p", name: "Martha Argerich", type: "Person" } },
        { type: "instrument", attributes: ["violin"], artist: { id: "v", name: "Gidon Kremer", type: "Person" } },
        { type: "vocal", attributes: ["soprano vocals"], artist: { id: "s", name: "Anna Netrebko", type: "Person" } },
        { type: "vocal", attributes: ["choir vocals"], artist: { id: "c", name: "Rundfunkchor Berlin", type: "Choir" } },
        { type: "performer", artist: { id: "q", name: "Emerson String Quartet", type: "Group" } },
        { type: "composer", artist: { id: BEETHOVEN, name: "Ludwig van Beethoven", type: "Person" } },
      ],
      "artist-credit": [{ artist: { id: BEETHOVEN, name: "Ludwig van Beethoven" } }],
    },
    { composerIds: [BEETHOVEN] },
  );
  assert.deepEqual(
    performers.map(({ artist, kind, role, instrument }) => [artist.name, kind, role, instrument]),
    [
      ["Martha Argerich", "person", "soloist", "Piano"],
      ["Gidon Kremer", "person", "performer", "Violin"],
      ["Anna Netrebko", "person", "performer", "Soprano"],
      ["Rundfunkchor Berlin", "ensemble", "choir", null],
      ["Emerson String Quartet", "ensemble", "ensemble", null],
    ],
  );
  // No relations: the artist credit, less the composer.
  assert.deepEqual(
    recordingPerformers(
      { relations: [], "artist-credit": [{ artist: { id: BEETHOVEN, name: "Ludwig van Beethoven", type: "Person" } }, { artist: { id: "l", name: "Igor Levit", type: "Person" } }] },
      { composerIds: [BEETHOVEN] },
    ).map((entry) => [entry.artist.name, entry.role]),
    [["Igor Levit", "performer"]],
  );
  // A composer at the piano is credited for playing it.
  assert.deepEqual(
    recordingPerformers(
      {
        relations: [
          { type: "conductor", artist: { id: "s", name: "Leopold Stokowski", type: "Person" } },
          { type: "instrument", attributes: ["piano", "solo"], artist: { id: BEETHOVEN, name: "Ludwig van Beethoven", type: "Person" } },
          { type: "performing orchestra", artist: { id: "o", name: "The Philadelphia Orchestra", type: "Orchestra" } },
        ],
      },
      { composerIds: [BEETHOVEN] },
    ).map((entry) => [entry.artist.name, entry.role, entry.instrument]),
    [["Leopold Stokowski", "conductor", null], ["Ludwig van Beethoven", "soloist", "Piano"], ["The Philadelphia Orchestra", "orchestra", null]],
  );
});
