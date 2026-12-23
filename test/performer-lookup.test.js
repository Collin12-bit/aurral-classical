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
import { writeTags } from "../src/tags.js";
import { runModelJobs } from "../src/model/runtime.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";
import { ownedRecordings } from "../src/search/engine.js";
import { ModelJobs } from "../src/model/jobs.js";
import { library } from "./search-library.js";
import { enqueuePerformersIfIdle, recordingPerformers, replacePerformers, runPerformerLookup, uncheckedPerformances } from "../src/model/performer-lookup.js";
import { performerFound, performersByPart } from "../src/model/performers.js";

const RECORDING = "00000000-0000-4000-8000-000000000001";
const KLEIBER = "aaaaaaaa-1111-4000-8000-000000000001";
const VIENNA = "aaaaaaaa-1111-4000-8000-000000000002";
const BEETHOVEN = "1f9df192-a621-4f54-8850-2c5373b7eac9";

function fakeResolver({ relations, works = {} }) {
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
  const mb = {
    lastResult: null,
    asked: [],
    async get(kind, id) {
      mb.asked.push(id);
      mb.lastResult = works[id] ? "ok" : "missing";
      return works[id] ?? null;
    },
  };
  return { resolver, mb };
}

async function setup(t, relations, { works, artist = "Wiener Philharmoniker, Carlos Kleiber", workId } = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const { resolver, mb } = fakeResolver({ relations, works });
  const ctx = { ...folders, settings: {}, log: () => {}, resolver, mb };
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 901, ...fifth(), artist });
  if (workId) for (const track of album.tracks) await writeTags(track.path, { workId: [workId] });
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
  const page = async () =>
    [...new Set((await albumGroups({ settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, album }, { startWorker: () => {} })).groups.flatMap((group) => group.tracks.map((track) => track.artist)))];
  const unchecked = async () => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return uncheckedPerformances(c).length;
    } finally {
      c.close();
    }
  };
  return { ctx, mb, resolver, credits, page, unchecked };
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
  // A choir with its orchestra's name is a choir, by its type or its name.
  assert.deepEqual(
    recordingPerformers({
      relations: [
        { type: "vocal", attributes: ["choir vocals"], artist: { id: "c", name: "Stockholm Philharmonic Choir", type: "Choir" } },
        { type: "vocal", attributes: ["choir vocals"], artist: { id: "d", name: "Chicago Symphony Chorus", type: "Group" } },
        { type: "performer", artist: { id: "e", name: "Orchestra and Chorus of the Opera", type: "Group" } },
      ],
    }).map((entry) => entry.role),
    ["choir", "choir", "orchestra"],
  );
});

test("whoever only arranged or completed the music isn't shown playing it", async (t) => {
  const person = (id, name) => ({ id, name, type: "Person", "sort-name": name.replace(/(\S+) (\S+)/, "$2, $1") });
  const works = {
    movement: { id: "movement", relations: [{ type: "composer", artist: person(BEETHOVEN, "Ludwig van Beethoven") }, { type: "composer", artist: person("sus", "Franz Süßmayr") }, { type: "parts", direction: "backward", work: { id: "whole" } }] },
    whole: { id: "whole", relations: [{ type: "arranger", artist: person("bagge", "Selmar Bagge") }, { type: "arranger", artist: person(KLEIBER, "Carlos Kleiber") }] },
  };
  const { ctx, mb, credits, page } = await setup(t, KLEIBER_CONDUCTS, { works, workId: "movement", artist: "Ludwig van Beethoven — Selmar Bagge — Franz Süßmayr — Anna Example — Wiener Philharmoniker — Carlos Kleiber" });
  assert.deepEqual(await page(), ["Selmar Bagge, Franz Süßmayr, Anna Example, Wiener Philharmoniker, Carlos Kleiber"]);
  mb.asked.length = 0;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  // The singer MusicBrainz's recording leaves out stays; the arranger who
  // conducts it too.
  assert.deepEqual(await page(), ["Anna Example, Wiener Philharmoniker, Carlos Kleiber"]);
  assert.deepEqual((await credits()).map(({ name, role }) => [name, role]).sort(), [["Carlos Kleiber", "conductor"], ["Selmar Bagge", "arranger"], ["Wiener Philharmoniker", "orchestra"]]);
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  assert.deepEqual(ownedRecordings(c).map((recording) => recording.performerNames), [["Carlos Kleiber", "Wiener Philharmoniker"]]);
  // Nor in the home page's lists, or found by a search as a performer.
  assert.deepEqual(Object.values(performersByPart(c)).map((people) => people.map((person) => person.name)), [["Carlos Kleiber"], ["Wiener Philharmoniker"], []]);
  const id = (name) => c.db.prepare("SELECT entity_id AS id FROM metadata_target m JOIN field_resolution f ON f.target_id=m.id AND f.field='name' JOIN assertion a ON a.id=f.assertion_id WHERE json_extract(a.value,'$')=?").get(name).id;
  assert.equal(performerFound(c, id("Selmar Bagge")), null);
  assert.equal(performerFound(c, id("Carlos Kleiber")).works, 1);
  c.close();
});

test("an arranger the tags have playing is taken off where MusicBrainz names no player", async (t) => {
  const works = { whole: { id: "whole", relations: [{ type: "arranger", artist: { id: "bagge", name: "Selmar Bagge", type: "Person" } }] } };
  const { ctx, credits } = await setup(t, [], { works, workId: "whole", artist: "Ludwig van Beethoven — Selmar Bagge — Anna Example" });
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual((await credits()).map(({ name, role }) => [name, role]).sort(), [["Anna Example", "performer"], ["Selmar Bagge", "arranger"]]);
});

test("a track whose tags name only the composer, in other letters, shows the catalogue's name for them", async (t) => {
  const { ctx, page } = await setup(t, [], { artist: "Людвиг ван Бетховен" });
  assert.deepEqual(await page(), ["Людвиг ван Бетховен"]);
  const c = await openCatalogue(path.join(ctx.dataFolder, "model"));
  c.alias(c.db.prepare("SELECT contributor_id AS id FROM credit WHERE role='composer' AND state='active' LIMIT 1").get().id, "Людвиг ван Бетховен");
  c.close();
  assert.deepEqual(await page(), ["Ludwig van Beethoven"]);
});

test("a run that stops goes on with the next recording, passing over none", async (t) => {
  const { c, db } = await library(t, Array.from({ length: 6 }, (_, i) => ({ composer: "Ada van Name", title: `Sonata No. ${i + 1}, op. ${i + 1}`, by: ["Someone Else"] })));
  db.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.hints.recordingMbid','rec-'||core_id)").run();
  const asked = [];
  const { resolver, mb } = fakeResolver({ relations: [] });
  resolver.getRecording = async (id) => (asked.push(id), (mb.lastResult = "ok"), { id, relations: [] });
  const jobs = new ModelJobs(c);
  assert.ok(enqueuePerformersIfIdle(c));
  // Each run is stopped after one recording.
  for (let run = 0; run < 7; run++) {
    const job = jobs.claim("test");
    if (!job) break;
    let checks = 0;
    await runPerformerLookup({ resolver, mb, log: () => {} }, c, jobs, job, Infinity, async () => checks++ > 0);
  }
  assert.equal(new Set(asked).size, 6);
  assert.equal(asked.length, 6);
  assert.equal(uncheckedPerformances(c).length, 0);
});

test("a part an earlier lookup got wrong gives way, and nobody else's does", async (t) => {
  const { c, db, person } = await library(t, [{ composer: "Ada van Name", title: "Requiem", by: ["Someone Else"] }]);
  const performance = db.prepare("SELECT id FROM entity WHERE kind='performance'").get().id;
  const choir = c.createEntity("ensemble", {});
  new Metadata(c).derived(choir, "name", "Stockholm Philharmonic Choir");
  c.credit(performance, choir, "orchestra", { position: 2, source: "provider" });
  c.credit(performance, person("Other Singer"), "performer", { instrument: "Tenor", position: 3, source: "provider" });
  replacePerformers(c, performance, [{ name: "Stockholm Philharmonic Choir", kind: "ensemble", role: "choir", instrument: null }]);
  const roles = db.prepare("SELECT contributor_id AS id,role FROM credit WHERE target_id=? AND state='active' ORDER BY position").all(performance).map((row) => [row.id, row.role]);
  assert.deepEqual(roles, [[person("Other Singer"), "performer"], [choir, "choir"]]);
});
