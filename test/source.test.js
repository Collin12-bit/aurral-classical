import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import plugin, { makeContext } from "../src/index.js";
import { readTags } from "../src/tags.js";
import { OutOfTime, polling, Slskd } from "../src/slskd.js";
import { searchLadder, scoreFolder } from "../src/slskd-ranking.js";
import { acquisitionIdentity, betterThan, classicalInfo, fileTier, searchQueries, performerMatches, discardDownload, downloadStatus, groupFolders, KEEP_FREE_BYTES, linesUp, retryCancellations, searchAlbum, searchTrack, trackCandidates } from "../src/source.js";
import { catalogueNumber, shortWorkTitle } from "../src/works.js";
import { baseSettings, copyFixture, FIXTURES, fakeFetch, json, MB, RECORDING, SLSKD, symphonyEntities, tempFolders } from "./helpers.js";

// The fake slskd answers at once: no need to wait a second between asks.
polling.searchMs = 20;
polling.finishMs = 20;

let folders;
const realFetch = globalThis.fetch;

const track = (recordingId, position, lengthMs, title) => ({
  position,
  number: String(position),
  title,
  length: lengthMs,
  recording: { id: recordingId, title, length: lengthMs },
  "artist-credit": [{ name: "Ludwig van Beethoven", artist: { id: "beet", name: "Ludwig van Beethoven" } }],
});

function entities() {
  const e = symphonyEntities();
  e["release:rel1"] = {
    id: "rel1",
    title: "Symphonies 5 & 7",
    date: "1963",
    "artist-credit": [
      { name: "Ludwig van Beethoven", joinphrase: "; ", artist: { id: "beet", name: "Ludwig van Beethoven" } },
      { name: "Berliner Philharmoniker", joinphrase: ", ", artist: { id: "bpo", name: "Berliner Philharmoniker" } },
      { name: "Herbert von Karajan", artist: { id: "kara", name: "Herbert von Karajan" } },
    ],
    "release-group": { id: "rg1" },
    media: [
      { position: 1, tracks: [track(RECORDING, 1, 2000, "Symphony No. 5: I. Allegro con brio"), track("r2", 2, 300_000, "Symphony No. 5: II. Andante")] },
      { position: 2, tracks: [track("r3", 1, 400_000, "Symphony No. 7: I."), track("r4", 2, 500_000, "Symphony No. 7: II.")] },
    ],
  };
  return e;
}

// Search results report the size of the fixture the tests download.
const SIZE = (await fs.stat(path.join(FIXTURES, "sine.flac"))).size;
const file = (dir, name, seconds, extra = {}) => ({ filename: `${dir}\\${name}`, size: SIZE, length: seconds, bitRate: 900, ...extra });
function responses() {
  return [
    { username: "alice", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 5000, files: [
      file("@@a\\Classical\\Beethoven - Karajan\\CD1", "01 Allegro.flac", 2), file("@@a\\Classical\\Beethoven - Karajan\\CD1", "02 Andante.flac", 300),
      file("@@a\\Classical\\Beethoven - Karajan\\CD1", "cover.jpg", undefined),
      file("@@a\\Classical\\Beethoven - Karajan\\CD2", "01.flac", 401), file("@@a\\Classical\\Beethoven - Karajan\\CD2", "02.flac", 499),
    ] },
    { username: "bob", hasFreeUploadSlot: true, queueLength: 2, uploadSpeed: 100, files: [
      file("@@b\\Karajan 1963", "1-01.mp3", 2), file("@@b\\Karajan 1963", "1-02.mp3", 301), file("@@b\\Karajan 1963", "2-01.mp3", 400), file("@@b\\Karajan 1963", "2-02.mp3", 500),
    ] },
    { username: "carol", files: [file("@@c\\Karajan Beethoven 5", "01.flac", 2), file("@@c\\Karajan Beethoven 5", "02.flac", 305)] },
    { username: "dave", files: [file("@@d\\B5", "01.flac", 2), file("@@d\\B5", "02.flac", 300), file("@@d\\B5", "03.flac", 100)] },
    { username: "erin", files: [file("@@e\\B5", "01.flac", undefined), file("@@e\\B5", "02.flac", undefined)] },
  ];
}

function fakeSlskd(state) {
  return (method, route, body) => {
    state.requests.push({ method, route, body });
    if (state.down) return json({ error: "Service Unavailable" }, 503);
    if (method === "POST" && route === "/searches") {
      state.searches.push(body.searchText);
      return json({ id: body.id, state: "InProgress" });
    }
    if (method === "GET" && /^\/searches\/[^/]+$/.test(route)) return json({ isComplete: true, state: "Completed" });
    if (method === "GET" && route.endsWith("/responses")) return json(state.responses);
    const user = decodeURIComponent(route.split("/")[3] || "");
    // `state.cancelDown`: slskd refuses cancels. `state.live`: slskd's own
    // list, which enqueues add to and cancels remove from.
    if (method === "DELETE" && state.cancelDown && route.startsWith("/transfers/")) return json({ error: "Service Unavailable" }, 503);
    // As slskd does: a cancel stops a running transfer afterwards (it lists
    // as cancelled from the next look on), and only a finished one is
    // removed from the list. `state.unstoppable` never stops.
    if (method === "DELETE" && route.startsWith("/transfers/")) {
      const tid = decodeURIComponent(route.split("/")[4].split("?")[0]);
      const listed = (state.live ?? state.transfers(user)).find((t) => String(t.id) === tid);
      if (!listed || state.stopped.has(tid) || /^Completed/i.test(listed.state || "")) state.stopped.set(tid, "removed");
      else if (!state.unstoppable) state.stopped.set(tid, "cancelled");
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "POST" && route.startsWith("/transfers/downloads/"))
      return (state.enqueueGate ?? Promise.resolve()).then(() => {
        if (state.live) for (const f of body) state.live.push({ id: `t${++state.made}`, user, filename: f.filename, size: f.size, state: "Queued, Remotely" });
        return new Response(null, { status: 201 });
      });
    if (method === "GET" && route.startsWith("/transfers/downloads/"))
      return json({ directories: [{ files: slskdView(state, state.live ? state.live.filter((t) => t.user === user && !state.hidden?.has(t.id)) : state.transfers(user)) }] });
    if (method === "GET" && route === "/application") return json({ version: { full: "0.22.0" } });
    return json({}, 404);
  };
}

// slskd's list after cancels: removed transfers gone, cancelled ones finished.
function slskdView(state, transfers) {
  return transfers
    .filter((t) => state.stopped.get(String(t.id)) !== "removed")
    .map((t) => (state.stopped.get(String(t.id)) === "cancelled" && !/^Completed/i.test(t.state || "") ? { ...t, state: "Completed, Cancelled" } : t));
}

let state;
beforeEach(async () => {
  folders = await tempFolders();
  state = { requests: [], searches: [], responses: responses(), transfers: () => [], made: 0, stopped: new Map() };
  globalThis.fetch = fakeFetch({ entities: entities(), slskd: fakeSlskd(state) });
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await fs.rm(folders.root, { recursive: true, force: true });
});

const settings = { ...baseSettings, slskdUrl: SLSKD, slskdApiKey: "key", slskdDownloadFolder: "" };
const input = (extra = {}) => ({ settings: { ...settings, slskdDownloadFolder: folders.downloads }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, ...extra });
const request = { artist: "Ludwig van Beethoven", title: "Symphony No. 5: I. Allegro con brio", album: "Symphonies 5 & 7", durationMs: 2000, trackMbid: RECORDING, releaseMbid: "rel1", trackNumber: 1, discNumber: 1, artistMbid: null, albumMbid: null, releaseYear: null };

test("Liszt display credit does not replace Trifonov as acquisition performer", async () => {
  const composer = { name: "Franz Liszt", sortName: "Liszt, Franz" };
  const soloist = { name: "Daniil Trifonov", sortName: "Trifonov, Daniil" };
  const conductor = { name: "Wrong priority conductor" };
  const fields = { artist: "Franz Liszt", work: "Transcendental Étude No. 4", people: { composers: [composer], soloists: [soloist], conductors: [conductor], ensembles: [] } };
  const ctx = { resolver: { resolve: async () => fields }, mb: { get: async () => null } };
  const info = await classicalInfo(ctx, "liszt-recording");
  assert.equal(info.performer, soloist);
  // Every step leads with the performer but the last, a broad work search,
  // whose results must still name the performer to be kept.
  const ladder = searchLadder(info, { albumTitle: "Transcendental" });
  assert.deepEqual(ladder.map((s) => s.step), [1, 2, 3, 4, 5]);
  assert.ok(ladder.filter((s) => [1, 2, 4].includes(s.step)).every((s) => s.query.startsWith("Trifonov ")), JSON.stringify(ladder));
  assert.ok(ladder.every((s) => s.step === 5 || !s.query.startsWith("Liszt")));
  assert.equal(ladder[2].query, "Wrong priority conductor Transcendental");
  assert.equal(scoreFolder({ directory: "Liszt - Transcendental Etudes (Horowitz)", files: [] }, info).rejected, "names the composer but none of the performers");
  assert.equal((await acquisitionIdentity(ctx, { artist: "Franz Liszt", trackMbid: "liszt-recording" })).artist, "Daniil Trifonov");
  assert.equal(performerMatches({ directory: "Liszt Horowitz", files: [] }, info), false);
  assert.equal(performerMatches({ directory: "Liszt Trifonov", files: [] }, info), true);
  fields.people.soloists = []; fields.people.conductors = [];
  const unknown = await classicalInfo(ctx, "liszt-recording");
  assert.deepEqual(searchQueries(unknown), []);
  assert.deepEqual(await acquisitionIdentity(ctx, { trackMbid: "liszt-recording" }), { blocked: true });
  ctx.resolver.resolve = async () => null;
  assert.equal(await acquisitionIdentity(ctx, { trackMbid: "rock" }), null);
});

test("catalogue numbers and short work titles", () => {
  assert.equal(catalogueNumber("Symphony No. 5 in C minor, op. 67"), "op 67");
  assert.equal(catalogueNumber("Étude in C minor, Op. 10 No. 12"), "op 10 no 12");
  assert.equal(catalogueNumber("Cello Suite No. 1 in G major, BWV 1007: I. Prélude"), "BWV 1007");
  assert.equal(catalogueNumber("Symphony No. 40 in G minor, K. 550"), "K 550");
  assert.equal(catalogueNumber("Piano Sonata in B-flat major, D. 960"), "D 960");
  assert.equal(catalogueNumber("Piano Sonata in E-flat major, Hob. XVI:52"), "Hob XVI:52");
  assert.equal(catalogueNumber("Nocturne"), "");
  assert.equal(shortWorkTitle("Symphony No. 5 in C minor, op. 67: I. Allegro con brio"), "Symphony 5");
  assert.equal(shortWorkTitle("Cello Suite No. 1 in G major, BWV 1007"), "Cello Suite 1");
});

test("a folder lines up only with the right count and lengths within 3 seconds, one outlier on 4+ tracks", () => {
  const tracks = [{ lengthMs: 2000 }, { lengthMs: 300_000 }];
  const folder = (lengths) => lengths.map((s) => ({ lengthMs: s == null ? null : s * 1000 }));
  assert.ok(linesUp(folder([2, 302.9]), tracks));
  assert.ok(!linesUp(folder([2, 303.5]), tracks), "two tracks: no outlier allowed");
  const four = [100, 200, 300, 400].map((s) => ({ lengthMs: s * 1000 }));
  assert.ok(linesUp(folder([100, 208, 300, 401]), four), "one track 8s off, the rest within 3s");
  assert.ok(!linesUp(folder([100, 211, 300, 400]), four), "an outlier over 10s");
  assert.ok(!linesUp(folder([104, 204, 300, 400]), four), "two tracks off");
  assert.ok(!linesUp(folder([2]), tracks));
  assert.ok(!linesUp(folder([2, null]), tracks));
  const groups = groupFolders(responses());
  assert.ok(groups.every((g) => g.files.every((f) => !f.filename.endsWith(".jpg"))));
});

test("a folder's one outlier track is never offered as that track", () => {
  const release = { discs: [{ position: 1, tracks: [100, 200, 300, 400].map((s, i) => ({ position: i + 1, lengthMs: s * 1000, lengthsMs: [s * 1000] })) }] };
  const folder = { username: "u", directory: "d", files: [100, 208, 300, 400].map((s, i) => ({ filename: `d\\0${i + 1}.flac`, lengthMs: s * 1000 })) };
  assert.equal(trackCandidates([folder], release, 1, 0).length, 1, "a track that lines up is offered");
  assert.equal(trackCandidates([folder], release, 1, 1).length, 0, "the outlier isn't");
});

test("track search returns files from folders that line up with the release", async () => {
  const wrong = JSON.parse(JSON.stringify(state.responses[0]));
  wrong.username = "wrong-performer";
  wrong.files = wrong.files.map((file) => ({ ...file, filename: file.filename.replaceAll("Karajan", "Horowitz") }));
  state.responses.push(wrong);
  const results = await plugin.downloadSource.search(input({ track: request }));
  assert.ok(!results.some((result) => result.data.username === "wrong-performer"));
  assert.deepEqual(results.map((r) => r.data.username).sort(), ["alice", "bob"]);
  for (const r of results) {
    assert.equal(r.title, request.title);
    assert.equal(r.durationMs, 2000);
    assert.equal(r.data.files[0].recordingId, RECORDING);
  }
  // The v0.2 ladder starts with performer + album.
  assert.equal(state.searches[0], "Karajan Symphonies 5 7");
});

test("words typed into Manual Search replace the ladder, and the search shows ambiguous folders", async () => {
  const results = await plugin.downloadSource.search(input({ track: request, input: "  Karajan: Beethoven 5!  " }));
  assert.deepEqual(state.searches, ["Karajan Beethoven 5"]);
  assert.deepEqual(results.map((r) => r.data.username).sort(), ["alice", "bob"]);
  const [latest] = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"));
  assert.equal(latest.manual, true);
  assert.deepEqual(latest.steps.map((s) => [s.label, s.query]), [["Your search", "Karajan Beethoven 5"]]);
  // Typed words still keep folders that name nobody who plays out.
  state.searches = [];
  const wrong = JSON.parse(JSON.stringify(state.responses[0]));
  state.responses = [{ ...wrong, username: "horowitz", files: wrong.files.map((f) => ({ ...f, filename: f.filename.replaceAll("Karajan", "Horowitz") })) }];
  assert.deepEqual(await plugin.downloadSource.search(input({ track: request, input: "Horowitz Beethoven" })), []);
  // Nothing searchable typed: the usual ladder.
  state.searches = [];
  state.responses = responses();
  await plugin.downloadSource.search(input({ track: request, input: " !! " }));
  assert.equal(state.searches[0], "Karajan Symphonies 5 7");
});

test("a request without a recording ID uses the release's track at its position", async () => {
  const results = await plugin.downloadSource.search(input({ track: { ...request, trackMbid: null } }));
  assert.deepEqual(results.map((r) => r.data.username).sort(), ["alice", "bob"]);
  assert.equal(results[0].data.files[0].recordingId, RECORDING);
});

function withEditions(releases) {
  const e = entities();
  e["release:rel1"].status = "Official";
  e["editions:rg1"] = { releases };
  return e;
}
// Another pressing of rel1: the same tracks, the second one 5 seconds longer.
const pressing = (extra = {}) => ({
  id: "other",
  status: "Official",
  media: [{ tracks: [
    { title: "Symphony No. 5: I. Allegro con brio", length: 2000, recording: { id: RECORDING } },
    { title: "Symphony No. 5: II. Andante", length: 305_000, recording: { id: "r2" } },
  ] }, { tracks: [
    { title: "Symphony No. 7: I.", length: 400_000, recording: { id: "r3" } },
    { title: "Symphony No. 7: II.", length: 500_000, recording: { id: "r4" } },
  ] }],
  ...extra,
});

const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
// carol shares one disc; this one has both discs, the second track 5s long.
const fullRip = { username: "frank", files: [
  file("@@f\\Karajan B57", "01.flac", 2), file("@@f\\Karajan B57", "02.flac", 305), file("@@f\\Karajan B57", "03.flac", 400), file("@@f\\Karajan B57", "04.flac", 500),
] };

test("an album folder may match another official pressing's lengths, as in Aurral", async () => {
  state.responses.push(fullRip);
  globalThis.fetch = fakeFetch({ entities: withEditions([pressing()]), slskd: fakeSlskd(state) });
  const results = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.ok(results.map((r) => r.data.username).includes("frank"));
});

test("an album folder matching only a pressing Aurral wouldn't count is left out", async () => {
  // Aurral judges a whole album against the pinned release and only official
  // pressings with the same titles in the same order, and would reject it.
  const unofficial = pressing({ status: null });
  const retitled = pressing();
  retitled.media[0].tracks[1].title = "Andante con moto";
  // Two tracks off the pinned edition, so only that pressing could match.
  const twoOff = { username: "frank", files: [...fullRip.files.slice(0, 3), file("@@f\\Karajan B57", "04.flac", 505)] };
  for (const r of [unofficial, retitled]) r.media[1].tracks[1].length = 505_000;
  for (const releases of [[unofficial], [retitled]]) {
    state.responses = [...responses(), twoOff];
    globalThis.fetch = fakeFetch({ entities: withEditions(releases), slskd: fakeSlskd(state) });
    const results = await plugin.downloadSource.searchAlbum(input({ album }));
    assert.ok(!results.map((r) => r.data.username).includes("frank"));
  }
});

test("a single track may come from any edition of the album", async () => {
  // Aurral checks single tracks by the recording ID the plugin tags them
  // with, and sends doubtful ones to review rather than dropping them.
  globalThis.fetch = fakeFetch({ entities: withEditions([pressing({ status: null, media: [{ tracks: [
    { title: "Allegro", length: 2000, recording: { id: RECORDING } }, { title: "Andante", length: 305_000, recording: { id: "r2" } },
  ] }] })]), slskd: fakeSlskd(state) });
  const results = await plugin.downloadSource.search(input({ track: request }));
  assert.ok(results.map((r) => r.data.username).includes("carol"));
});

test("searches return nothing for requests that aren't classical", async () => {
  const e = entities();
  e["work:mvt1"].relations = [];
  e["work:sym5"].relations = [];
  globalThis.fetch = fakeFetch({ entities: e, slskd: fakeSlskd(state) });
  assert.deepEqual(await plugin.downloadSource.search(input({ track: request })), []);
  assert.deepEqual(await plugin.downloadSource.searchAlbum(input({ album: { artist: "x", title: "y", releaseMbid: "rel1", tracks: [] } })), []);
  assert.deepEqual(await plugin.downloadSource.search(input({ track: { ...request, releaseMbid: null } })), []);
  assert.equal(state.searches.length, 0);
});

test("album search needs every disc, from one or several folders", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const results = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.deepEqual(results.map((r) => r.data.username), ["alice", "bob"]);
  assert.equal(results[0].trackCount, 4);
  assert.deepEqual(results[0].data.files.map((f) => f.disc), [1, 1, 2, 2]);
  assert.equal(results[0].title, album.title);
});

test("album search ranks by performer and release, keeps copies as fallbacks, and leaves ambiguous folders to a person", async () => {
  const bob = state.responses.find((r) => r.username === "bob");
  // The same folder shared by another user, and a folder that lines up but
  // names only the orchestra.
  state.responses.push({ ...JSON.parse(JSON.stringify(bob)), username: "frank", queueLength: 9 });
  state.responses.push({ username: "gina", hasFreeUploadSlot: true, files: bob.files.map((f) => ({ ...f, filename: f.filename.replace("@@b\\Karajan 1963", "@@g\\Berlin Philharmonic live") })) });
  // A folder naming only the composer is rejected with its reason.
  state.responses.push({ username: "hank", files: bob.files.map((f) => ({ ...f, filename: f.filename.replace("@@b\\Karajan 1963", "@@h\\Beethoven Symphonies") })) });
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const automatic = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.deepEqual(automatic.map((r) => r.data.username), ["alice", "bob", "frank"], "frank's copy follows bob's; gina's is left to a person");
  const manual = await plugin.downloadSource.searchAlbum(input({ album, manual: true }));
  assert.deepEqual(manual.map((r) => r.data.username), ["alice", "bob", "frank", "gina"]);
  const [latest] = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"));
  assert.equal(latest.manual, true);
  assert.equal(latest.steps[0].label, "Performer + album");
  assert.equal(latest.steps[0].query, "Karajan Symphonies 5 7");
  assert.ok(latest.steps[0].stopped, "a good, complete folder stops the ladder");
  const byUser = Object.fromEntries(latest.candidates.map((c) => [c.username, c]));
  assert.ok(byUser.alice.score > byUser.bob.score, "lossless and the release title rank alice first");
  assert.match(byUser.alice.reasons.join(", "), /performer Karajan.*every track lines up/);
  assert.equal(byUser.frank.duplicateOf, "bob:@@b\\Karajan 1963");
  assert.equal(byUser.gina.review, true);
  assert.deepEqual(latest.rejected.find((r) => r.username === "hank"), { username: "hank", directory: "@@h\\Beethoven Symphonies", reason: "names the composer but none of the performers", step: 1 });
});

test("a pending track download is copied in and tagged once slskd finishes", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const started = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "stage") }));
  assert.ok(started.pending);
  const remote = result.data.files[0].filename;
  const transfer = (s) => [{ filename: remote, state: s, requestedAt: "2026-01-01T00:00:00" }];
  state.transfers = () => transfer("InProgress");
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  assert.deepEqual(await plugin.downloadSource.status(input({ id: started.pending, directory })), { done: false });
  state.transfers = () => transfer("Completed, Succeeded");
  const remoteFolder = remote.split("\\").at(-2);
  await copyFixture("sine.flac", path.join(folders.downloads, remoteFolder, remote.split("\\").at(-1)));
  const done = await plugin.downloadSource.status(input({ id: started.pending, directory }));
  assert.equal(done.done, true);
  const tags = readTags(path.join(directory, done.path));
  assert.equal(tags.title, "Symphony No. 5: I. Allegro con brio");
  assert.equal(tags.artist, "Ludwig van Beethoven");
  assert.equal(tags.recordingMbid, RECORDING);
});

test("an album download tags the files it can vouch for and leaves the rest", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const started = await plugin.downloadSource.downloadAlbum(input({ result, album, directory }));
  state.transfers = () => result.data.files.map((f) => ({ filename: f.filename, state: "Completed, Succeeded" }));
  for (const f of result.data.files) {
    const parts = f.filename.split("\\");
    await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  }
  assert.deepEqual(await plugin.downloadSource.status(input({ id: started.pending, directory })), { done: true });
  const names = (await fs.readdir(directory)).sort();
  assert.equal(names.length, 4);
  const tagged = names.map((n) => readTags(path.join(directory, n)));
  // Only the first file is 2 seconds long, like its track on the release.
  assert.equal(tagged[0].recordingMbid, RECORDING);
  assert.equal(tagged[0].title, "Symphony No. 5: I. Allegro con brio");
  for (const t of tagged.slice(1)) assert.equal(t.title, "Symphony No. 5: I.");
});

async function finishedAlbum() {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const started = await plugin.downloadSource.downloadAlbum(input({ result, album, directory }));
  state.transfers = () => result.data.files.map((f) => ({ filename: f.filename, state: "Completed, Succeeded" }));
  for (const f of result.data.files) {
    const parts = f.filename.split("\\");
    await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  }
  return { directory, id: started.pending };
}

const noLinks = async () => {
  throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
};

test("a download that won't fit in Aurral's data folder is refused before copying", async () => {
  const { directory, id } = await finishedAlbum();
  const ctx = { ...makeContext(input()), linkFile: noLinks, freeBytes: async () => KEEP_FREE_BYTES + 1000 };
  await assert.rejects(downloadStatus(ctx, id, directory), /Not enough room for this download in Aurral's data folder/);
  assert.deepEqual(await fs.readdir(directory), [], "nothing was copied");
});

test("files are hard-linked when slskd's folder is on the same disk, and need no space", async () => {
  const { directory, id } = await finishedAlbum();
  const ctx = { ...makeContext(input()), freeBytes: async () => 0 };
  assert.deepEqual(await downloadStatus(ctx, id, directory), { done: true });
  assert.equal((await fs.readdir(directory)).length, 4);
});

test("a slow copy carries on across status calls instead of running past one", async () => {
  const { directory, id } = await finishedAlbum();
  let release;
  const gate = new Promise((r) => (release = r));
  const ctx = {
    ...makeContext(input()),
    finishWaitMs: 50,
    linkFile: async (...args) => {
      await gate;
      return noLinks(...args);
    },
  };
  assert.deepEqual(await downloadStatus(ctx, id, directory), { done: false });
  assert.deepEqual(await downloadStatus(ctx, id, directory), { done: false });
  release();
  assert.deepEqual(await downloadStatus({ ...ctx, finishWaitMs: 10_000 }, id, directory), { done: true });
  assert.equal((await fs.readdir(directory)).filter((n) => n.endsWith(".flac")).length, 4);
  assert.deepEqual((await fs.readdir(directory)).filter((n) => !n.endsWith(".flac")), [], "no partial copies left");
});

test("a failed transfer moves on to the next folder, and fails once every folder has", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const tries = [result.data, ...result.data.alternates];
  assert.ok(tries.length >= 2, "a result carries alternates");
  assert.ok(result.data.alternates.every((a) => a.files.length === 1 && !a.alternates));
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const lastEnqueued = () => decodeURIComponent(state.requests.filter((r) => r.method === "POST" && r.route.startsWith("/transfers/downloads/")).at(-1).route.split("/").pop());
  let current = 0;
  state.transfers = () => [{ id: `t${current}`, filename: tries[current].files[0].filename, state: "Completed, Rejected" }];
  for (; current < tries.length - 1; current++) {
    assert.deepEqual(await plugin.downloadSource.status(input({ id: started.pending, directory })), { done: false });
    assert.equal(lastEnqueued(), tries[current + 1].username, `folder ${current + 2} is asked for`);
    assert.ok(state.requests.some((r) => r.method === "DELETE" && r.route.endsWith(`/t${current}`)), "the failed transfer is removed from slskd");
  }
  await assert.rejects(plugin.downloadSource.status(input({ id: started.pending, directory })), new RegExp(`rejected \\(tried ${tries.length} folders\\)`));
});

test("a transfer with no progress for 15 minutes counts as failed; progress keeps it going", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  let bytes = 0;
  state.transfers = () => [{ id: "t1", filename: result.data.files[0].filename, state: "Queued, Remotely", bytesTransferred: bytes }];
  const ctx = (stallMs) => ({ ...makeContext(input()), stallMs });
  assert.deepEqual(await downloadStatus(ctx(60_000), started.pending, directory), { done: false }, "quiet, but not for long");
  bytes = 500;
  assert.deepEqual(await downloadStatus(ctx(0), started.pending, directory), { done: false }, "bytes arrived, so it isn't stalled");
  assert.equal(state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).length, 0);
  // Waiting behind this slskd's own downloads doesn't count.
  await new Promise((r) => setTimeout(r, 5));
  state.transfers = () => [{ id: "t1", filename: result.data.files[0].filename, state: "Queued, Locally", bytesTransferred: bytes }];
  assert.deepEqual(await downloadStatus(ctx(0), started.pending, directory), { done: false });
  assert.equal(state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).length, 0, "not stalled while queued locally");
  state.transfers = () => [{ id: "t1", filename: result.data.files[0].filename, state: "Queued, Remotely", bytesTransferred: bytes }];
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await downloadStatus(ctx(0), started.pending, directory), { done: false }, "stalled: the next folder starts");
  const enqueues = state.requests.filter((r) => r.method === "POST" && r.route.startsWith("/transfers/downloads/"));
  assert.equal(decodeURIComponent(enqueues.at(-1).route.split("/").pop()), result.data.alternates[0].username);
  assert.ok(state.requests.some((r) => r.method === "DELETE" && r.route === `/transfers/downloads/${encodeURIComponent(result.data.username)}/t1`));
});

test("a download that waits days for its turn in slskd isn't forgotten when another starts", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const file = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  const record = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ ...record, startedAt: Date.now() - 4 * 86_400_000 }));
  state.transfers = () => [{ id: "t1", filename: result.data.files[0].filename, state: "Queued, Locally", bytesTransferred: 0 }];
  assert.deepEqual(await plugin.downloadSource.status(input({ id: started.pending, directory })), { done: false });
  const other = { ...result, data: result.data.alternates[0] };
  await plugin.downloadSource.download(input({ result: other, directory }));
  assert.deepEqual(await plugin.downloadSource.status(input({ id: started.pending, directory })), { done: false });
  // One nothing was heard of for as long is cleared out.
  await fs.writeFile(file, JSON.stringify({ ...record, startedAt: Date.now() - 4 * 86_400_000, progressAt: Date.now() - 3 * 86_400_000 }));
  await plugin.downloadSource.download(input({ result, directory }));
  await assert.rejects(fs.access(file));
});

test("discard stops what slskd is still fetching and forgets the download", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  state.transfers = () => [{ id: "t9", filename: result.data.files[0].filename, state: "InProgress" }];
  await plugin.downloadSource.discard(input({ id: started.pending }));
  assert.ok(state.requests.some((r) => r.method === "DELETE" && r.route.includes("/t9")));
  assert.deepEqual(slskdView(state, state.transfers()), [], "slskd no longer lists it: stopped, then removed");
  await assert.rejects(plugin.downloadSource.status(input({ id: started.pending, directory })), /unknown to the plugin/);
});

test("a cancel slskd accepts but hasn't acted on yet is kept until the transfer stops, then removed", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const started = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "stage") }));
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  state.transfers = () => [{ id: "t9", filename: result.data.files[0].filename, state: "InProgress" }];
  // slskd answers the cancel (204, as it always does) but keeps going.
  state.unstoppable = true;
  await discardDownload({ ...makeContext(input()), cancelWaitMs: 0 }, started.pending);
  assert.equal(JSON.parse(await fs.readFile(recordPath, "utf8")).cancelling, true, "not taken as stopped on slskd's word");
  assert.equal(slskdView(state, state.transfers()).length, 1);
  // It stops: the schedule's next try removes it and forgets the download.
  state.unstoppable = false;
  assert.equal(await retryCancellations(makeContext(input())), 0);
  assert.deepEqual(slskdView(state, state.transfers()), []);
  await assert.rejects(fs.stat(recordPath), /ENOENT/);
});

test("quality tiers: lossless above lossy, hi-res above CD, and an upgrade must be better", () => {
  assert.equal(fileTier({ extension: "flac" }), "flac-standard");
  assert.equal(fileTier({ extension: "flac", bitDepth: 24, sampleRate: 96_000 }), "flac-hires");
  assert.equal(fileTier({ extension: "mp3", bitRate: 320 }), "mp3-320");
  assert.equal(fileTier({ extension: "m4a", bitRate: 260 }), "m4a-256");
  assert.equal(fileTier({ extension: "mp3", bitRate: 96 }), null);
  assert.equal(betterThan("flac-standard", null), true, "not an upgrade: anything");
  assert.equal(betterThan("flac-standard", { currentTier: "mp3-320" }), true);
  assert.equal(betterThan("m4a-320", { currentTier: "mp3-320" }), false, "the same tier is no upgrade");
  assert.equal(betterThan("flac-standard", { currentTier: "flac-standard" }), false);
  assert.equal(betterThan("flac-hires", { currentTier: "flac-standard" }), true);
  assert.equal(betterThan("mp3-320", { currentTier: null }), false, "quality unknown: lossless only");
  assert.equal(betterThan("flac-standard", { currentTier: null }), true);
});

test("an upgrade search offers only folders better than the file Aurral has", async () => {
  const plain = await plugin.downloadSource.search(input({ track: request }));
  assert.ok(plain.some((r) => r.format === "mp3") && plain.some((r) => r.format === "flac"), "both formats are found");
  const fromMp3 = await plugin.downloadSource.search(input({ track: request, upgrade: { currentTier: "mp3-320" } }));
  assert.ok(fromMp3.length && fromMp3.every((r) => r.format === "flac"), JSON.stringify(fromMp3.map((r) => r.format)));
  assert.ok(fromMp3.every((r) => r.data.alternates.every((a) => a.files.every((f) => f.filename.endsWith(".flac")))), "alternates are upgrades too");
  assert.deepEqual(await plugin.downloadSource.search(input({ track: request, upgrade: { currentTier: "flac-standard" } })), [], "nothing beats CD-quality FLAC here");
  // A hi-res folder is an upgrade from CD quality.
  state.responses = responses().map((r) => (r.username === "alice" ? { ...r, files: r.files.map((f) => ({ ...f, bitDepth: 24, sampleRate: 96_000 })) } : r));
  const fresh = path.join(folders.root, "fresh-hires");
  await fs.mkdir(fresh, { recursive: true });
  const hires = await plugin.downloadSource.search({ ...input({ track: request, upgrade: { currentTier: "flac-standard" } }), dataFolder: fresh });
  assert.ok(hires.length && hires.every((r) => r.id.startsWith("alice:")), JSON.stringify(hires.map((r) => r.id)));
});

test("a search Soulseek just answered is reused, and a track search runs at most two", async () => {
  const searchLog = async () => JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"))[0];
  await plugin.downloadSource.search(input({ track: request }));
  const first = state.searches.length;
  assert.ok(first >= 1 && first <= 2, `a track search ran ${first} searches`);
  const steps = (await searchLog()).steps.filter((s) => !s.skipped).map((s) => s.query);
  await plugin.downloadSource.search(input({ track: request }));
  const again = (await searchLog()).steps;
  assert.ok(steps.every((q) => again.find((s) => s.query === q)?.cached), "the steps already searched come from the cache");
  assert.ok(state.searches.length - first <= 2, "and at most two new ones run");
  // In a fresh data folder, with Soulseek answering nothing: at most two new
  // searches, the rest of the ladder skipped, and nothing empty kept, so the
  // next try searches again.
  state.responses = [];
  const fresh = path.join(folders.root, "fresh");
  await fs.mkdir(fresh, { recursive: true });
  const freshInput = () => input({ track: request, dataFolder: fresh });
  const freshLog = async () => JSON.parse(await fs.readFile(path.join(fresh, "slskd-searches.json"), "utf8"))[0];
  let before = state.searches.length;
  await plugin.downloadSource.search(freshInput());
  assert.equal(state.searches.length - before, 2, "two new searches");
  assert.ok((await freshLog()).steps.some((s) => s.skipped === "search limit"), JSON.stringify((await freshLog()).steps));
  before = state.searches.length;
  await plugin.downloadSource.search(freshInput());
  assert.equal(state.searches.length - before, 2, "the empty searches run again instead of coming from the cache");
});

test("an album without an edition is matched against the group's edition with that many tracks", async () => {
  const e = entities();
  e["editions:rg1"] = { releases: [
    { id: "short", status: "Official", media: [{ "track-count": 2 }] },
    { id: "rel1", status: "Official", media: [{ "track-count": 2 }, { "track-count": 2 }] },
  ] };
  globalThis.fetch = fakeFetch({ entities: e, slskd: fakeSlskd(state) });
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: null, releaseGroupMbid: "rg1", tracks: [{}, {}, {}, {}] };
  const results = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.ok(results.length >= 1, "the four-track edition was searched for");
  const log = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"));
  assert.equal(log[0].release.id, "rel1");
});

test("a search that never reaches Soulseek says why, and album searches outlast track searches in the log", async () => {
  const log = async () => JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"));
  assert.deepEqual(await plugin.downloadSource.searchAlbum(input({ album: { title: "No edition", releaseMbid: null, releaseGroupMbid: null } })), []);
  assert.equal((await log())[0].skipped, "Aurral named no edition of the album");
  assert.deepEqual(await plugin.downloadSource.searchAlbum(input({ album: { title: "Gone", releaseMbid: "missing" } })), []);
  assert.equal((await log())[0].skipped, "MusicBrainz doesn't have that edition");
  for (let i = 0; i < 30; i++) await plugin.downloadSource.search(input({ track: { ...request, releaseMbid: null } }));
  const kept = await log();
  assert.equal(kept.filter((r) => r.kind === "album").length, 2, "both album entries are still there");
  assert.equal(kept.filter((r) => r.kind === "track").length, 25);
  assert.equal(kept.find((r) => r.kind === "track").skipped, "Aurral named no edition for the track");
});

test("a folder holding another edition of the album is taken, its files going to the pinned tracks by recording", async () => {
  const e = entities();
  const t = (id, position, length, title) => ({ position, title, length, recording: { id, title, length } });
  // A one-disc reissue: the same four recordings, Symphony 7 first, lengths a
  // few seconds off the pinned edition's, and a bonus track.
  e["editions:rg1"] = { releases: [
    { id: "rel1", status: "Official", media: e["release:rel1"].media },
    { id: "reissue", status: "Official", media: [{ position: 1, tracks: [t("r3", 1, 406_000, "7: I"), t("r4", 2, 507_000, "7: II"), t(RECORDING, 3, 2000, "5: I"), t("r2", 4, 306_000, "5: II"), t("bonus", 5, 60_000, "Rehearsal")] }] },
  ] };
  globalThis.fetch = fakeFetch({ entities: e, slskd: fakeSlskd(state) });
  state.responses = [{ username: "dora", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 9000, files: [
    file("@@d\\Karajan Beethoven 7 & 5", "01.flac", 406), file("@@d\\Karajan Beethoven 7 & 5", "02.flac", 507), file("@@d\\Karajan Beethoven 7 & 5", "03.flac", 2),
    file("@@d\\Karajan Beethoven 7 & 5", "04.flac", 306), file("@@d\\Karajan Beethoven 7 & 5", "05 Rehearsal.flac", 60),
  ] }];
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.ok(result, "the reissue's folder is offered");
  assert.equal(result.data.username, "dora");
  const byRecording = Object.fromEntries(result.data.files.map((f) => [f.recordingId, f]));
  assert.deepEqual(Object.keys(byRecording).sort(), [RECORDING, "r2", "r3", "r4"].sort(), "four files, no bonus track");
  assert.match(byRecording.r3.filename, /01\.flac$/);
  assert.equal(byRecording.r3.disc, 2, "Symphony 7 goes to the pinned edition's second disc");
  assert.ok(byRecording.r3.lengthsMs.includes(406_000), "vouched for by its length on the reissue");
  const log = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"));
  assert.match(log[0].candidates[0].reasons.join(" "), /another edition of the album \(reissue\)/);
});

test("another edition missing one of the pinned tracks isn't taken", async () => {
  const e = entities();
  const t = (id, position, length) => ({ position, title: id, length, recording: { id, title: id, length } });
  e["editions:rg1"] = { releases: [{ id: "partial", status: "Official", media: [{ position: 1, tracks: [t("r3", 1, 406_000), t("r4", 2, 507_000), t(RECORDING, 3, 2000)] }] }] };
  globalThis.fetch = fakeFetch({ entities: e, slskd: fakeSlskd(state) });
  state.responses = [{ username: "dora", files: [file("@@d\\Karajan Beethoven", "01.flac", 406), file("@@d\\Karajan Beethoven", "02.flac", 507), file("@@d\\Karajan Beethoven", "03.flac", 2)] }];
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  assert.deepEqual(await plugin.downloadSource.searchAlbum(input({ album })), []);
});

test("a folder whose user went offline is skipped when the download starts", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const tries = [result.data, ...result.data.alternates];
  assert.ok(tries.length >= 2);
  const offline = new Set([tries[0].username]);
  const slskd = fakeSlskd(state);
  globalThis.fetch = fakeFetch({ entities: entities(), slskd: (method, route, body) => {
    const user = decodeURIComponent(route.split("/").pop());
    if (method === "POST" && route.startsWith("/transfers/downloads/") && offline.has(user)) return json(`User ${user} appears to be offline`, 500);
    return slskd(method, route, body);
  } });
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const record = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "downloads", `${started.pending}.json`), "utf8"));
  assert.equal(record.username, tries[1].username, "the next folder's user");
  assert.equal(record.tried, 2);
  // Everyone offline: the download fails and says how many it tried.
  for (const t of tries) offline.add(t.username);
  await fs.rm(path.join(folders.dataFolder, "downloads"), { recursive: true, force: true });
  await assert.rejects(plugin.downloadSource.download(input({ result, directory })), new RegExp(`offline.*\\(tried ${tries.length} folders\\)`));
});

test("an album whose tracks link no Work is searched for from its credit: composer, then who plays", async () => {
  const e = entities();
  for (const key of Object.keys(e)) if (key.startsWith("recording:")) e[key] = { ...e[key], relations: [] };
  globalThis.fetch = fakeFetch({ entities: e, slskd: fakeSlskd(state) });
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const results = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.ok(results.length, "searched and found");
  assert.ok(state.searches.every((q) => /Karajan|Berlin/.test(q)), `every search names who plays: ${state.searches}`);
  const log = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"))[0];
  assert.equal(log.performer, "Herbert von Karajan");
  assert.match(log.basis, /release's credit/);
  assert.match(log.misses, /folders/);
});

test("a credit that doesn't start with a classical composer searches nothing", async () => {
  const e = entities();
  for (const key of Object.keys(e)) if (key.startsWith("recording:")) e[key] = { ...e[key], relations: [] };
  e["release:rel1"] = { ...e["release:rel1"], "artist-credit": [{ name: "Herbert von Karajan", joinphrase: ", ", artist: { id: "kara", name: "Herbert von Karajan" } }, { name: "Berliner Philharmoniker", artist: { id: "bpo", name: "Berliner Philharmoniker" } }] };
  globalThis.fetch = fakeFetch({ entities: e, slskd: fakeSlskd(state) });
  const album = { artist: "Herbert von Karajan", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  assert.deepEqual(await plugin.downloadSource.searchAlbum(input({ album })), []);
  assert.equal(state.searches.length, 0);
  const log = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "slskd-searches.json"), "utf8"))[0];
  assert.match(log.skipped, /not searched as classical/);
});

test("a mistyped Name order doesn't stop the download source", async () => {
  const results = await plugin.downloadSource.search(input({ track: request, settings: { ...settings, slskdDownloadFolder: folders.downloads, nameOrder: "composser" } }));
  assert.ok(results.length > 0);
});

test("the settings test reports MusicBrainz and slskd", async () => {
  const answer = await plugin.test(input());
  assert.match(answer.message, /MusicBrainz answers at mb\.test/);
  assert.match(answer.message, /slskd 0\.22\.0 answers/);
  assert.ok(answer.message.length < 500);
});

test("searches started while slskd is busy wait and try again", async () => {
  let busy = 0;
  const inner = fakeSlskd(state);
  globalThis.fetch = fakeFetch({
    entities: entities(),
    slskd: (method, route, body) => (method === "POST" && route === "/searches" && busy++ % 2 === 0 ? json({ error: "Only one concurrent operation is permitted" }, 429) : inner(method, route, body)),
  });
  const results = await plugin.downloadSource.search(input({ track: request }));
  assert.ok(state.searches.length >= 1);
  assert.deepEqual(results.map((r) => r.data.username).sort(), ["alice", "bob"]);
});

test("an older cancelled request for a file doesn't fail a download slskd is still doing", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const filename = result.data.files[0].filename;
  state.transfers = () => [
    { filename, state: "Completed, Cancelled", requestedAt: "2026-01-01T00:00:00" },
    { filename, state: "InProgress", requestedAt: "2026-01-01T00:30:00" },
  ];
  assert.deepEqual(await plugin.downloadSource.status(input({ id: started.pending, directory })), { done: false });
  // ...and a finished earlier request is used, whatever came after it.
  state.transfers = () => [
    { filename, state: "Completed, Succeeded", requestedAt: "2026-01-01T00:00:00" },
    { filename, state: "Completed, Cancelled", requestedAt: "2026-01-01T00:30:00" },
  ];
  const parts = filename.split("\\");
  await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  assert.equal((await plugin.downloadSource.status(input({ id: started.pending, directory }))).done, true);
});

test("a second download of the same folder joins the first, and each job gets the files", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  const dirs = [path.join(folders.root, "job-a"), path.join(folders.root, "job-b")];
  for (const d of dirs) await fs.mkdir(d, { recursive: true });
  const first = await plugin.downloadSource.downloadAlbum(input({ result, album, directory: dirs[0] }));
  const enqueues = () => state.requests.filter((r) => r.method === "POST" && r.route.startsWith("/transfers/downloads/")).length;
  assert.equal(enqueues(), 1);
  const second = await plugin.downloadSource.downloadAlbum(input({ result, album, directory: dirs[1] }));
  assert.equal(second.pending, first.pending);
  assert.equal(enqueues(), 1, "slskd is asked once");
  state.transfers = () => result.data.files.map((f) => ({ filename: f.filename, state: "Completed, Succeeded" }));
  for (const f of result.data.files) {
    const parts = f.filename.split("\\");
    await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  }
  for (const d of dirs) {
    assert.deepEqual(await plugin.downloadSource.status(input({ id: first.pending, directory: d })), { done: true });
    assert.equal((await fs.readdir(d)).length, 4);
  }
});

// slskd cleared its transfers (or never queued them): the download fails
// instead of waiting a day, and the next try starts afresh instead of joining it.
async function clearedAlbum() {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const started = await plugin.downloadSource.downloadAlbum(input({ result, album, directory }));
  state.transfers = () => [];
  return { album, result, directory, id: started.pending };
}

test("a download slskd no longer lists moves on, then fails, and the next try doesn't join it", async () => {
  const { album, result, directory, id } = await clearedAlbum();
  const ctx = { ...makeContext(input()), missingGraceMs: 0 };
  for (let i = 0; i < result.data.alternates.length; i++) assert.deepEqual(await downloadStatus(ctx, id, directory), { done: false });
  await assert.rejects(downloadStatus(ctx, id, directory), /no longer has this transfer/);
  const enqueues = () => state.requests.filter((r) => r.method === "POST" && r.route.startsWith("/transfers/downloads/")).length;
  const before = enqueues();
  const again = await plugin.downloadSource.downloadAlbum(input({ result, album, directory }));
  assert.notEqual(again.pending, id, "a new download, not the failed one");
  assert.equal(enqueues(), before + 1, "the files were asked for again");
});

test("a just-queued download slskd doesn't list yet keeps waiting", async () => {
  const { directory, id } = await clearedAlbum();
  assert.deepEqual(await downloadStatus(makeContext(input()), id, directory), { done: false });
});

test("a finished download whose transfers slskd cleared is still picked up", async () => {
  const { result, directory, id } = await clearedAlbum();
  // A status call saw every transfer finish before the files were in place...
  state.transfers = () => result.data.files.map((f) => ({ id: `done-${f.filename}`, filename: f.filename, state: "Completed, Succeeded" }));
  assert.deepEqual(await downloadStatus(makeContext(input()), id, directory), { done: false });
  // ...then slskd cleared them, and the files turned up.
  state.transfers = () => [];
  for (const f of result.data.files) {
    const parts = f.filename.split("\\");
    await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  }
  const ctx = { ...makeContext(input()), missingGraceMs: 0 };
  assert.deepEqual(await downloadStatus(ctx, id, directory), { done: true });
  assert.equal((await fs.readdir(directory)).filter((n) => n.endsWith(".flac")).length, 4);
});

test("Ogg and Opus folders are never offered, since Aurral can't import them", () => {
  const folders = groupFolders([
    { username: "olga", files: [file("@@o\\B5", "01.ogg", 2), file("@@o\\B5", "02.ogg", 300)] },
    { username: "oscar", files: [file("@@p\\B5", "01.opus", 2), file("@@p\\B5", "02.opus", 300), file("@@p\\B5", "03.oga", 1)] },
    { username: "mia", files: [file("@@m\\B5", "01.mp3", 2), file("@@m\\B5", "02.mp3", 300)] },
  ]);
  assert.deepEqual(folders.map((f) => f.username), ["mia"]);
});

test("a same-name file of another size is never taken for the download or stamped with its recording", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const remote = result.data.files[0].filename;
  const parts = remote.split("\\");
  // Same name and length, 50,000 bytes off: another recording.
  const wrong = path.join(folders.downloads, parts.at(-2), parts.at(-1));
  await copyFixture("sine.flac", wrong);
  await fs.appendFile(wrong, Buffer.alloc(50_000));
  const wrongBytes = await fs.readFile(wrong);
  const ctx = { ...makeContext(input()), missingGraceMs: 0 };
  // slskd cleared the transfer: the wrong file doesn't count as finished.
  state.transfers = () => [];
  await assert.rejects(downloadStatus(ctx, started.pending, directory), /no longer has this transfer/);
  assert.deepEqual(await fs.readdir(directory), []);
  // slskd says it finished, but the file there has another size.
  const again = await plugin.downloadSource.download(input({ result, directory }));
  state.transfers = () => [{ filename: remote, size: SIZE, state: "Completed, Succeeded" }];
  await assert.rejects(downloadStatus(ctx, again.pending, directory), /finished, but no new file of that name and size/);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.deepEqual(await fs.readFile(wrong), wrongBytes, "the wrong file is left as it was");
});

test("a stale same-name, same-size file is never taken; slskd's fresh suffixed copy is", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const parts = result.data.files[0].filename.split("\\");
  // Already in slskd's folder before this download: same name and size.
  const stale = await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  const staleBytes = await fs.readFile(stale);
  const started = await plugin.downloadSource.download(input({ result, directory }));
  state.transfers = () => [{ filename: result.data.files[0].filename, state: "Completed, Succeeded" }];
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false }, "the stale file isn't taken; polling goes on");
  assert.deepEqual(await fs.readdir(directory), []);
  // slskd saves the new one beside it with its collision suffix.
  const fresh = parts.at(-1).replace(/(\.[^.]+)$/, "_639012345678901234$1");
  await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), fresh));
  const done = await downloadStatus(makeContext(input()), started.pending, directory);
  assert.equal(done.done, true);
  assert.equal(readTags(path.join(directory, done.path)).recordingMbid, RECORDING);
  assert.deepEqual(await fs.readFile(stale), staleBytes, "the stale file is left as it was");
});

test("several new files that could be the download are never stamped with its recording", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const parts = result.data.files[0].filename.split("\\");
  // Two new copies where slskd saves it: its name, and one with a suffix.
  for (const name of [parts.at(-1), parts.at(-1).replace(/(\.[^.]+)$/, "_639012345678901234$1")]) await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), name));
  state.transfers = () => [{ filename: result.data.files[0].filename, state: "Completed, Succeeded" }];
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false });
  await assert.rejects(downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, started.pending, directory), /several new files of that name and size/);
  assert.deepEqual(await fs.readdir(directory), [], "nothing was staged or tagged");
});
const enqueueCount = () => state.requests.filter((r) => r.method === "POST" && r.route.startsWith("/transfers/downloads/")).length;

test("two simultaneous starts of one album enqueue it once and share one download", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  const before = enqueueCount();
  let open;
  state.enqueueGate = new Promise((r) => (open = r));
  const dirs = [path.join(folders.root, "a"), path.join(folders.root, "b")];
  const starts = dirs.map((directory) => plugin.downloadSource.downloadAlbum(input({ result, album, directory })));
  await new Promise((r) => setTimeout(r, 100));
  // While slskd is still being asked, status waits instead of failing.
  const records = (await fs.readdir(path.join(folders.dataFolder, "downloads"))).filter((n) => n.endsWith(".json"));
  assert.equal(records.length, 1, "one download is reserved");
  assert.deepEqual(await plugin.downloadSource.status(input({ id: records[0].slice(0, -5), directory: dirs[0] })), { done: false });
  open();
  const [first, second] = await Promise.all(starts);
  assert.equal(first.pending, second.pending);
  assert.equal(enqueueCount() - before, 1, "slskd is asked once");
});

test("a download discarded while slskd is being asked is cancelled once queued", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  let open;
  state.enqueueGate = new Promise((r) => (open = r));
  const starting = plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "stage") }));
  await new Promise((r) => setTimeout(r, 100));
  const [name] = (await fs.readdir(path.join(folders.dataFolder, "downloads"))).filter((n) => n.endsWith(".json"));
  await plugin.downloadSource.discard(input({ id: name.slice(0, -5) }));
  state.transfers = () => [{ id: "t5", filename: result.data.files[0].filename, state: "Queued, Remotely" }];
  open();
  const { pending } = await starting;
  assert.ok(state.requests.some((r) => r.method === "DELETE" && r.route.endsWith("/t5")), "what was queued is cancelled");
  await assert.rejects(plugin.downloadSource.status(input({ id: pending, directory: path.join(folders.root, "stage") })), /unknown to the plugin/);
  // A new request starts afresh instead of joining the discarded one.
  const again = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "stage") }));
  assert.notEqual(again.pending, pending);
});

test("two status calls that see one failed folder move on to the next folder once", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  assert.ok(result.data.alternates.length >= 1);
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const before = enqueueCount();
  state.transfers = () => [{ id: "t0", filename: result.data.files[0].filename, state: "Completed, Rejected" }];
  const both = await Promise.all([0, 1].map(() => plugin.downloadSource.status(input({ id: started.pending, directory }))));
  assert.deepEqual(both, [{ done: false }, { done: false }]);
  assert.equal(enqueueCount() - before, 1, "one next folder, not two");
  const record = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "downloads", `${started.pending}.json`), "utf8"));
  assert.equal(record.username, result.data.alternates[0].username);
  assert.equal(record.tried, 2);
});

// A service that never answers: a request ends only when its signal aborts.
const never = (init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));

test("searches end by their deadline when MusicBrainz or slskd never answers, with other calls running", async () => {
  const keepAlive = setInterval(() => {}, 100);
  try {
    const base = fakeFetch({ entities: entities(), slskd: fakeSlskd(state) });
    const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
    const run = async (fetchImpl) => {
      globalThis.fetch = fetchImpl;
      const ctx = () => ({ ...makeContext(input()), searchDeadlineMs: 2500 });
      const started = Date.now();
      // An album search, a track search and a status call at once, as when
      // Aurral works through its queue.
      const [albums, tracks] = await Promise.all([
        searchAlbum(ctx(), album),
        searchTrack(ctx(), request),
        downloadStatus({ ...makeContext(input()), callDeadlineMs: 2000 }, "missing", folders.root).catch(() => null),
      ]);
      return { albums, tracks, took: Date.now() - started };
    };
    // MusicBrainz is down (a mirror, so no throttle).
    const mbDown = await run(async (url, init = {}) => (String(url).startsWith(MB) ? never(init) : base(url, init)));
    assert.deepEqual(mbDown.albums, []);
    assert.deepEqual(mbDown.tracks, []);
    assert.ok(mbDown.took < 3500, `ended in ${mbDown.took} ms`);
    // slskd is down: a search, its 429 retries and its clean-up keep to the deadline.
    const slskd = new Slskd({ url: SLSKD, apiKey: "key" }, async (url, init) => never(init), { deadline: Date.now() + 1500 });
    const at = Date.now();
    await assert.rejects(slskd.search("Karajan Beethoven", { searchTimeoutMs: 10_000, deadline: Date.now() + 20_000 }), OutOfTime);
    assert.ok(Date.now() - at < 2000, `slskd search ended in ${Date.now() - at} ms`);
    let busy = 0;
    const busySlskd = new Slskd({ url: SLSKD, apiKey: "key" }, async () => (busy++, json({}, 429)), { deadline: Date.now() + 800 });
    await assert.rejects(busySlskd.application(), OutOfTime);
    assert.ok(busy >= 1 && busy < 10, `${busy} tries while slskd was busy`);
  } finally {
    clearInterval(keepAlive);
  }
});

test("a status call slskd never answers ends in time and says the download is still going", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result: found, directory }));
  const keepAlive = setInterval(() => {}, 100);
  try {
    const base = globalThis.fetch;
    const ctx = { ...makeContext(input()), callDeadlineMs: 1500, fetch: async (url, init = {}) => (String(url).startsWith(SLSKD) ? never(init) : base(url, init)) };
    const at = Date.now();
    assert.deepEqual(await downloadStatus(ctx, started.pending, directory), { done: false });
    assert.ok(Date.now() - at < 2500);
    const record = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "downloads", `${started.pending}.json`), "utf8"));
    assert.equal(record.username, found.data.username, "the download wasn't moved to another folder");
    assert.ok(!record.failed);
  } finally {
    clearInterval(keepAlive);
  }
});

test("a link that fails after the first one copies only with room to spare", async () => {
  const { directory, id } = await finishedAlbum();
  let links = 0;
  const firstOnly = async (source, target) => {
    if (links++ === 0) return fs.link(source, target);
    return noLinks();
  };
  const ctx = { ...makeContext(input()), linkFile: firstOnly, freeBytes: async () => KEEP_FREE_BYTES + 1000 };
  await assert.rejects(downloadStatus(ctx, id, directory), /Not enough room for this download/);
  assert.equal((await fs.readdir(directory)).length, 1, "only the linked file is there; nothing was copied");
  links = 0;
  const roomy = { ...ctx, freeBytes: async () => KEEP_FREE_BYTES * 2 };
  assert.deepEqual(await downloadStatus(roomy, id, directory), { done: true });
  assert.equal((await fs.readdir(directory)).filter((n) => n.endsWith(".flac")).length, 4);
});

test("a linked download is tagged only when the tagged copy leaves room; untagged files still go to Aurral", async () => {
  const { directory, id } = await finishedAlbum();
  const ctx = { ...makeContext(input()), freeBytes: async () => KEEP_FREE_BYTES + 1000 };
  assert.deepEqual(await downloadStatus(ctx, id, directory), { done: true });
  const names = (await fs.readdir(directory)).sort();
  assert.equal(names.length, 4);
  // Still the hard links: no tagged copy was made.
  for (const name of names) assert.equal((await fs.stat(path.join(directory, name))).nlink, 2);
  assert.notEqual(readTags(path.join(directory, names[0])).title, "Symphony No. 5: I. Allegro con brio");
});

test("a one-track album and that track share one download, in either order, and each job finishes", async () => {
  for (const albumFirst of [true, false]) {
    state.requests = [];
    const data = { username: "alice", files: [{ filename: `@@a\\One\\Only ${albumFirst}.flac`, size: SIZE, title: "Symphony No. 5: I. Allegro con brio", artist: "Ludwig van Beethoven", recordingId: RECORDING, lengthMs: 2000 }] };
    const dirs = { album: path.join(folders.root, `album-${albumFirst}`), track: path.join(folders.root, `track-${albumFirst}`) };
    for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true });
    const startAlbum = () => plugin.downloadSource.downloadAlbum(input({ result: { data }, directory: dirs.album }));
    const startTrack = () => plugin.downloadSource.download(input({ result: { data }, directory: dirs.track }));
    const first = await (albumFirst ? startAlbum() : startTrack());
    const second = await (albumFirst ? startTrack() : startAlbum());
    assert.equal(second.pending, first.pending);
    assert.equal(enqueueCount(), 1, "slskd is asked once");
    state.transfers = () => [{ filename: data.files[0].filename, state: "Completed, Succeeded" }];
    await copyFixture("sine.flac", path.join(folders.downloads, "One", `Only ${albumFirst}.flac`));
    const track = await plugin.downloadSource.status(input({ id: first.pending, directory: dirs.track }));
    assert.equal(track.done, true);
    assert.ok(track.path, "the track job gets the file's path");
    assert.ok((await fs.stat(path.join(dirs.track, track.path))).isFile());
    const album = await plugin.downloadSource.status(input({ id: first.pending, directory: dirs.album }));
    assert.equal(album.done, true);
    assert.equal((await fs.readdir(dirs.album)).length, 1);
  }
});

test("a cancel while slskd is down is kept, and retried after a restart once slskd is back", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  state.transfers = () => [{ id: "t7", filename: result.data.files[0].filename, state: "InProgress" }];
  state.down = true;
  await plugin.downloadSource.discard(input({ id: started.pending }));
  const kept = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.equal(kept.cancelling, true, "the cancellation is kept while slskd can't confirm it");
  // A cancelled download is neither polled nor joined, and its files aren't
  // asked for again until slskd confirms the cancel.
  await assert.rejects(plugin.downloadSource.status(input({ id: started.pending, directory })), /cancelled/);
  const before = enqueueCount();
  await assert.rejects(plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "again") })), /earlier cancel of these files/);
  assert.equal(enqueueCount(), before);
  state.down = false;
  // A new process (as after a restart) retries on its schedule.
  state.requests = [];
  await plugin.scheduled(input({ settings: { ...settings, slskdDownloadFolder: folders.downloads, enableFileWrites: false } }));
  assert.ok(state.requests.some((r) => r.method === "DELETE" && r.route.endsWith("/t7")), "the active transfer is stopped");
  await assert.rejects(fs.stat(recordPath), "the record is cleared once slskd confirms");
});

test("a cancel whose transfer slskd refuses to stop is kept; a finished one is retired and its files stay", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const started = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "stage") }));
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  const parts = result.data.files[0].filename.split("\\");
  const finished = await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  state.transfers = () => [{ id: "t8", filename: result.data.files[0].filename, state: "InProgress" }];
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => ((init.method || "GET") === "DELETE" && String(url).includes("/transfers/") ? json({}, 503) : base(url, init));
  await plugin.downloadSource.discard(input({ id: started.pending }));
  globalThis.fetch = base;
  assert.equal(JSON.parse(await fs.readFile(recordPath, "utf8")).cancelling, true);
  // It finished meanwhile: nothing is left to stop.
  state.transfers = () => [{ id: "t8", filename: result.data.files[0].filename, state: "Completed, Succeeded" }];
  state.requests = [];
  assert.equal(await retryCancellations(makeContext(input())), 0);
  assert.ok(!state.requests.some((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")));
  await assert.rejects(fs.stat(recordPath));
  assert.ok((await fs.stat(finished)).isFile(), "the finished file stays");
});

test("a same-name, same-size file that turns up in another folder after the enqueue is never taken", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const started = await plugin.downloadSource.download(input({ result, directory }));
  // slskd lists no transfer, and an unrelated album's file of that name and
  // size arrives in another folder.
  state.transfers = () => [];
  const stray = await copyFixture("sine.flac", path.join(folders.downloads, "Another Album", result.data.files[0].filename.split("\\").at(-1)));
  const strayBytes = await fs.readFile(stray);
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false });
  await assert.rejects(downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, started.pending, directory), /no longer has this transfer/);
  assert.deepEqual(await fs.readdir(directory), [], "nothing was staged");
  assert.deepEqual(await fs.readFile(stray), strayBytes, "the stray file is untouched");
  // The same when slskd says the transfer finished.
  const again = await plugin.downloadSource.download(input({ result, directory }));
  state.transfers = () => [{ filename: result.data.files[0].filename, state: "Completed, Succeeded" }];
  await assert.rejects(downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, again.pending, directory), /no new file of that name and size/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("a cancel queued during an slskd outage never stops a later request for the same file", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const filename = result.data.files[0].filename;
  const first = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "a") }));
  let transfers = [{ id: "old", filename, state: "InProgress" }];
  state.transfers = () => transfers;
  state.down = true;
  await plugin.downloadSource.discard(input({ id: first.pending }));
  state.down = false;
  // Requested again once slskd is back: the earlier cancel is settled first
  // (it stops the old transfer), then the file is asked for.
  state.requests = [];
  const second = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "b") }));
  const deletes = () => state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).map((r) => r.route.split("/")[4].split("?")[0]).filter((v, i, a) => a.indexOf(v) === i);
  assert.deepEqual(deletes(), ["old"]);
  assert.equal(enqueueCount(), 1);
  transfers = [{ id: "old", filename, state: "Completed, Cancelled" }, { id: "new", filename, state: "InProgress" }];
  state.requests = [];
  assert.equal(await retryCancellations(makeContext(input())), 0);
  assert.deepEqual(await plugin.downloadSource.status(input({ id: second.pending, directory: path.join(folders.root, "b") })), { done: false });
  assert.deepEqual(deletes(), [], "the new transfer is left running");
});

test("a cancel stops only the transfers it saw, even when a newer one lists the same file", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const filename = result.data.files[0].filename;
  const started = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "a") }));
  state.transfers = () => [{ id: "mine", filename, state: "InProgress", bytesTransferred: 10 }];
  await plugin.downloadSource.status(input({ id: started.pending, directory: path.join(folders.root, "a") }));
  // Cancelled while slskd refuses deletes: the record keeps its own IDs.
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => ((init.method || "GET") === "DELETE" && String(url).includes("/transfers/") ? json({}, 503) : base(url, init));
  await plugin.downloadSource.discard(input({ id: started.pending }));
  globalThis.fetch = base;
  // Someone asks slskd for the file again outside the plugin meanwhile.
  state.transfers = () => [{ id: "mine", filename, state: "InProgress" }, { id: "theirs", filename, state: "InProgress" }];
  state.requests = [];
  assert.equal(await retryCancellations(makeContext(input())), 0);
  const deleted = state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).map((r) => r.route.split("/")[4].split("?")[0]).filter((v, i, a) => a.indexOf(v) === i);
  assert.deepEqual(deleted, ["mine"]);
});

test("retrying cancellations keeps to one shared deadline however many wait", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  state.transfers = () => [];
  // Four downloads, then cancelled while slskd is down.
  const ids = [];
  for (const dir of ["a", "b", "c", "d"]) {
    const started = await plugin.downloadSource.download(input({ result: { ...result, data: { ...result.data, files: [{ ...result.data.files[0], filename: `${result.data.files[0].filename}.${dir}` }] } }, directory: path.join(folders.root, dir) }));
    ids.push(started.pending);
  }
  state.down = true;
  for (const id of ids) await plugin.downloadSource.discard(input({ id }));
  const keepAlive = setInterval(() => {}, 100);
  try {
    const base = globalThis.fetch;
    const ctx = { ...makeContext(input()), fetch: async (url, init = {}) => (String(url).startsWith(SLSKD) ? never(init) : base(url, init)) };
    const at = Date.now();
    assert.equal(await retryCancellations(ctx, { budgetMs: 2500 }), 4);
    assert.ok(Date.now() - at < 3500, `ended in ${Date.now() - at} ms`);
  } finally {
    clearInterval(keepAlive);
  }
});

test("a file slskd lists no transfer for is never taken from another peer's same-named download", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const base = found.data.files[0];
  // Two peers whose folders both land in slskd's Album/01.flac.
  const peerA = { ...found, data: { ...found.data, username: "peerA", alternates: [], files: [{ ...base, filename: "@@a\\Music\\Album\\01.flac", recordingId: "rec-a" }] } };
  const peerB = { ...found, data: { ...found.data, username: "peerB", alternates: [], files: [{ ...base, filename: "@@b\\Album\\01.flac" }] } };
  const dirA = path.join(folders.root, "a");
  const dirB = path.join(folders.root, "b");
  for (const d of [dirA, dirB]) await fs.mkdir(d, { recursive: true });
  const a = await plugin.downloadSource.download(input({ result: peerA, directory: dirA }));
  const b = await plugin.downloadSource.download(input({ result: peerB, directory: dirB }));
  // Only B's transfer finished; slskd lists nothing for A.
  state.transfers = (user) => (user === "peerB" ? [{ id: "b1", filename: peerB.data.files[0].filename, state: "Completed, Succeeded" }] : []);
  await copyFixture("sine.flac", path.join(folders.downloads, "Album", "01.flac"));
  assert.deepEqual(await downloadStatus(makeContext(input()), a.pending, dirA), { done: false });
  await assert.rejects(downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, a.pending, dirA), /no longer has this transfer/);
  assert.deepEqual(await fs.readdir(dirA), [], "B's file was neither staged nor stamped as A's");
  const done = await downloadStatus(makeContext(input()), b.pending, dirB);
  assert.equal(done.done, true);
  assert.equal(readTags(path.join(dirB, done.path)).recordingMbid, RECORDING);
});

test("a download recorded before snapshots were kept never takes a file older than itself", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  const parts = result.data.files[0].filename.split("\\");
  const stale = await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  const past = new Date(Date.now() - 3600_000);
  await fs.utimes(stale, past, past);
  const started = await plugin.downloadSource.download(input({ result, directory }));
  // As an older version wrote it: no snapshot.
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  const { before, ...legacy } = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.ok(before);
  await fs.writeFile(recordPath, JSON.stringify(legacy));
  state.transfers = () => [{ filename: result.data.files[0].filename, state: "Completed, Succeeded" }];
  await assert.rejects(downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, started.pending, directory), /no new file of that name and size/);
  assert.deepEqual(await fs.readdir(directory), [], "the stale file wasn't taken");
});

test("cancelling a track leaves the transfers of an album that shares its file running", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [found] = await plugin.downloadSource.searchAlbum(input({ album }));
  const albumResult = { ...found, data: { ...found.data, alternates: [] } };
  const trackResult = { ...found, data: { ...found.data, alternates: [], files: [found.data.files[0]] } };
  state.live = [];
  const dirs = ["album", "track"].map((d) => path.join(folders.root, d));
  for (const d of dirs) await fs.mkdir(d, { recursive: true });
  const albumJob = await plugin.downloadSource.downloadAlbum(input({ result: albumResult, album, directory: dirs[0] }));
  const trackJob = await plugin.downloadSource.download(input({ result: trackResult, directory: dirs[1] }));
  const first = found.data.files[0].filename;
  assert.equal(state.live.filter((t) => t.filename === first).length, 2, "slskd holds two requests for the first file");
  const albumIds = state.live.filter((t) => t.id !== `t${state.made}`).map((t) => t.id);
  // Both jobs check in, each seeing both requests for the shared file.
  for (const [job, d] of [[albumJob, dirs[0]], [trackJob, dirs[1]]]) assert.deepEqual(await downloadStatus(makeContext(input()), job.pending, d), { done: false });
  const deletes = () => state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).map((r) => r.route.split("/")[4].split("?")[0]).filter((v, i, a) => a.indexOf(v) === i);
  state.requests = [];
  await plugin.downloadSource.discard(input({ id: trackJob.pending }));
  assert.deepEqual(deletes(), [`t${state.made}`], "only the track's own request is stopped");
  assert.deepEqual(slskdView(state, state.live).map((t) => t.id), albumIds);
  assert.deepEqual(await downloadStatus(makeContext(input()), albumJob.pending, dirs[0]), { done: false });
  // The album's own cancel then stops its own.
  state.requests = [];
  await plugin.downloadSource.discard(input({ id: albumJob.pending }));
  assert.deepEqual(deletes().sort(), albumIds.sort());
});

test("cancelling a track an album also counts on keeps that shared transfer for the album", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [found] = await plugin.downloadSource.searchAlbum(input({ album }));
  const albumResult = { ...found, data: { ...found.data, alternates: [] } };
  const trackResult = { ...found, data: { ...found.data, alternates: [], files: [found.data.files[0]] } };
  const dirs = ["album", "track"].map((d) => path.join(folders.root, d));
  for (const d of dirs) await fs.mkdir(d, { recursive: true });
  // slskd lists one request for the shared file, which both jobs use.
  const listed = () => found.data.files.map((f, i) => ({ id: `s${i}`, filename: f.filename, state: "InProgress" }));
  const albumJob = await plugin.downloadSource.downloadAlbum(input({ result: albumResult, album, directory: dirs[0] }));
  const trackJob = await plugin.downloadSource.download(input({ result: trackResult, directory: dirs[1] }));
  state.transfers = listed;
  for (const [job, d] of [[albumJob, dirs[0]], [trackJob, dirs[1]]]) await downloadStatus(makeContext(input()), job.pending, d);
  state.requests = [];
  await plugin.downloadSource.discard(input({ id: trackJob.pending }));
  const deletes = state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/"));
  assert.deepEqual(deletes, [], "the album still needs it");
  assert.equal(await retryCancellations(makeContext(input())), 0, "the track's cancel is settled");
});

test("once a download owns a transfer, another request's success for that file never imports a file", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const filename = result.data.files[0].filename;
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  state.live = [];
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const mine = state.live.find((t) => t.filename === filename);
  mine.state = "InProgress";
  // An older request for the same file, succeeded, outranks it by state...
  state.live.push({ id: "older", user: result.data.username, filename, size: SIZE, state: "Completed, Succeeded" });
  // ...and an unrelated FLAC of that name and size arrives.
  const parts = filename.split("\\");
  await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  const ctx = { ...makeContext(input()), missingGraceMs: 0 };
  assert.deepEqual(await downloadStatus(ctx, started.pending, directory), { done: false });
  assert.deepEqual(await fs.readdir(directory), [], "nothing was staged or stamped");
  // Its own transfer finishing is what lets the file in.
  mine.state = "Completed, Succeeded";
  assert.equal((await downloadStatus(ctx, started.pending, directory)).done, true);
});

test("a finished transfer slskd listed before the enqueue is never taken for the download", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const filename = result.data.files[0].filename;
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  state.live = [{ id: "older", user: result.data.username, filename, size: SIZE, state: "Completed, Succeeded" }];
  // slskd doesn't list the new request at all.
  state.hidden = new Set(["t1"]);
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const parts = filename.split("\\");
  await copyFixture("sine.flac", path.join(folders.downloads, parts.at(-2), parts.at(-1)));
  await assert.rejects(downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, started.pending, directory), /no longer has this transfer/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("a cancel that knows only some files' transfers keeps the record until it stops the rest", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [found] = await plugin.downloadSource.searchAlbum(input({ album }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  state.live = [];
  // slskd lists the last file's transfer only a while after the enqueue.
  const last = `t${result.data.files.length}`;
  state.hidden = new Set([last]);
  const started = await plugin.downloadSource.downloadAlbum(input({ result, album, directory: path.join(folders.root, "stage") }));
  const deletes = () => state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).map((r) => r.route.split("/")[4].split("?")[0]).filter((v, i, a) => a.indexOf(v) === i);
  state.requests = [];
  await plugin.downloadSource.discard(input({ id: started.pending }));
  assert.equal(deletes().length, result.data.files.length - 1, "the listed ones are stopped");
  assert.ok(!deletes().includes(last));
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  assert.ok(await fs.stat(recordPath), "the cancel is kept for the transfer it couldn't see");
  state.hidden = new Set();
  state.requests = [];
  assert.equal(await retryCancellations(makeContext(input())), 0);
  assert.deepEqual(deletes(), [last]);
  assert.deepEqual(slskdView(state, state.live), [], "nothing is left running");
  await assert.rejects(fs.stat(recordPath), /ENOENT/);
});

test("a cancelled download whose file slskd never lists is forgotten once it would have been", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const started = await plugin.downloadSource.download(input({ result, directory: path.join(folders.root, "stage") }));
  state.transfers = () => [];
  await plugin.downloadSource.discard(input({ id: started.pending }));
  assert.equal(await retryCancellations(makeContext(input())), 1, "kept while slskd may still list it");
  assert.equal(await retryCancellations({ ...makeContext(input()), missingGraceMs: 0 }), 0);
});

test("a folder slskd won't confirm stopping is cancelled on its own while the next folder downloads", async () => {
  const album = { artist: "Ludwig van Beethoven", title: "Symphonies 5 & 7", releaseMbid: "rel1", releaseGroupMbid: "rg1", tracks: [] };
  const [result] = await plugin.downloadSource.searchAlbum(input({ album }));
  assert.ok(result.data.alternates.length);
  const directory = path.join(folders.root, "stage");
  await fs.mkdir(directory, { recursive: true });
  state.live = [];
  const started = await plugin.downloadSource.downloadAlbum(input({ result, album, directory }));
  const firstIds = state.live.map((t) => t.id);
  // One file fails, the others are still coming, and slskd refuses cancels.
  state.live[0].state = "Completed, Errored";
  for (const t of state.live.slice(1)) t.state = "InProgress";
  state.cancelDown = true;
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false });
  assert.equal(enqueueCount(), 2, "the next folder was asked for");
  const nextIds = state.live.filter((t) => !firstIds.includes(t.id)).map((t) => t.id);
  assert.ok(nextIds.length);
  const records = await Promise.all((await fs.readdir(path.join(folders.dataFolder, "downloads"))).filter((n) => n.endsWith(".json")).map(async (n) => JSON.parse(await fs.readFile(path.join(folders.dataFolder, "downloads", n), "utf8"))));
  const left = records.filter((r) => r.cancelling);
  assert.equal(left.length, 1, "the old folder's cancel is kept");
  assert.equal(left[0].username, result.data.username);
  // Once slskd takes cancels, the schedule stops the old folder only.
  state.cancelDown = false;
  state.requests = [];
  assert.equal(await retryCancellations(makeContext(input())), 0);
  const deleted = state.requests.filter((r) => r.method === "DELETE" && r.route.startsWith("/transfers/")).map((r) => r.route.split("/")[4].split("?")[0]).filter((v, i, a) => a.indexOf(v) === i);
  assert.deepEqual(deleted.sort(), firstIds.sort());
  assert.deepEqual(slskdView(state, state.live).map((t) => t.id).sort(), nextIds.sort(), "the next folder keeps downloading");
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false });
});

test("a download carries on through an slskd outage, and fails only once it lasts too long", async () => {
  const [found] = await plugin.downloadSource.search(input({ track: request }));
  const result = { ...found, data: { ...found.data, alternates: [] } };
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  state.transfers = () => [{ id: "t1", filename: result.data.files[0].filename, state: "InProgress", bytesTransferred: 10 }];
  state.down = true;
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false }, "slskd restarting isn't a failed download");
  const down = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.ok(down.unreachableSince && !down.failed);
  assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false });
  // Back: the outage is over and its time isn't counted as a stall.
  state.down = false;
  assert.deepEqual(await downloadStatus({ ...makeContext(input()), stallMs: 60_000 }, started.pending, directory), { done: false });
  assert.equal(JSON.parse(await fs.readFile(recordPath, "utf8")).unreachableSince, null);
  // Down for longer than the grace period: the download fails.
  state.down = true;
  await downloadStatus(makeContext(input()), started.pending, directory);
  await assert.rejects(downloadStatus({ ...makeContext(input()), slskdDownGraceMs: 0 }, started.pending, directory), /slskd has been unreachable/);
});

test("a move to the next folder that meets slskd down waits for it instead of failing the download", async () => {
  const [result] = await plugin.downloadSource.search(input({ track: request }));
  assert.ok(result.data.alternates.length >= 1);
  const directory = path.join(folders.root, "stage");
  const started = await plugin.downloadSource.download(input({ result, directory }));
  const recordPath = path.join(folders.dataFolder, "downloads", `${started.pending}.json`);
  state.transfers = () => [{ id: "t0", filename: result.data.files[0].filename, state: "Completed, Rejected" }];
  const base = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => ((init.method || "GET") === "POST" && String(url).includes("/transfers/downloads/") ? json({}, 503) : base(url, init));
  try {
    assert.deepEqual(await downloadStatus(makeContext(input()), started.pending, directory), { done: false });
  } finally {
    globalThis.fetch = base;
  }
  const waiting = JSON.parse(await fs.readFile(recordPath, "utf8"));
  assert.equal(waiting.username, result.data.username, "still on the first folder");
  assert.ok(!waiting.failed, "the download isn't failed");
  assert.equal(waiting.alternates.length, result.data.alternates.length, "no folder was used up");
  // slskd is back: the next poll moves on to the next folder. (The failed
  // transfer was removed from slskd's list with the cancel, so it now counts
  // as one slskd no longer has.)
  assert.deepEqual(await downloadStatus({ ...makeContext(input()), missingGraceMs: 0 }, started.pending, directory), { done: false });
  assert.equal(JSON.parse(await fs.readFile(recordPath, "utf8")).username, result.data.alternates[0].username);
});
