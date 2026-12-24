// Composer pages, the works on a composer's Aurral artist page, and the
// years they lived.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tempFolders } from "./helpers.js";
import { fifth, tagAlbum } from "./library-album.js";
import { pageProblems } from "./page-schema.js";
import plugin from "../src/index.js";
import { albumGroups } from "../src/model/album-groups.js";
import { runModelJobs } from "../src/model/runtime.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";
import { byCatalogue, byForm, composerOfArtist, listedAs, withoutComposers } from "../src/model/composers.js";
import { aboutArtist, withoutPronunciation } from "../src/model/composer-pages.js";
import { scoringsOf } from "../src/model/scoring.js";
import { lifeOf, lifeText, undatedComposers } from "../src/model/composer-dates.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const LISTENER = { id: 2, username: "listener", role: "user" };
const BEETHOVEN = "1f9df192-a621-4f54-8850-2c5373b7eac9";
const OTHER = "aaaaaaaa-1111-4000-8000-000000000001";
const sectionOf = (page, id) => page.sections.find((section) => section.id === id);

// A catalogue read from real files (two recordings of Beethoven's Fifth, by
// the Berliner Philharmoniker and the Wiener Philharmoniker), then changed
// by `change`.
async function setup(t, change = () => {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const asked = [];
  const mb = { lastResult: null, down: false };
  const resolver = {
    async getArtist(id) {
      asked.push(id);
      mb.lastResult = mb.down ? "failed" : id === BEETHOVEN ? "ok" : "missing";
      return mb.lastResult === "ok" ? { id, type: "Person", "life-span": { begin: "1770-12-17", end: "1827-03-26", ended: true } } : null;
    },
  };
  const ctx = { ...folders, settings: {}, log: () => {}, resolver, mb };
  const base = { settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: LISTENER, hostFeatures: ["pages", "sections", "actionResults"] };
  for (const [id, artist] of [[801, "Berliner Philharmoniker"], [802, "Wiener Philharmoniker"]]) {
    const album = await tagAlbum(path.join(folders.libraryFolder, String(id)), { id, ...fifth(), artist });
    await albumGroups({ ...base, album }, { startWorker: () => {} });
    await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  }
  const model = async (work) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return await work(c);
    } finally {
      c.close();
    }
  };
  const ids = await model(async (c) => {
    // One sine file: told apart, as in work-pages.test.js.
    c.db.prepare("DELETE FROM relation WHERE kind='same_recording'").run();
    c.db.prepare("UPDATE track_link SET evidence=json_remove(evidence,'$.hints.recordingMbid') WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)='802'").run();
    const found = {
      work: c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").get().id,
      composer: c.db.prepare("SELECT contributor_id AS id FROM credit WHERE role='composer' AND state='active' LIMIT 1").get().id,
    };
    c.db.prepare("DELETE FROM external_identity WHERE entity_id=? AND record_kind='artist'").run(found.composer);
    await change(c, found);
    return found;
  });
  const open = (page, extra = {}) => plugin.page({ ...base, page, ...extra });
  const section = (artist, extra = {}) => plugin.sections.artist({ ...base, artist: { id: 1, name: "", mbid: null, albums: [], ...artist }, ...extra });
  return { ...ids, ctx, asked, model, open, section };
}

const identify = (c, id, mbid) => c.externalIdentity(id, "musicbrainz", "artist", mbid, { evidence: {} });
function person(c, name, { mbid, kind = "person" } = {}) {
  const id = c.createEntity(kind, {});
  new Metadata(c).derived(id, "name", name);
  if (mbid) identify(c, id, mbid);
  return id;
}
// Another work by `composer`, on the tracks of the Fifth's first recording.
function addWork(c, composer, title, from) {
  const work = c.createEntity("work", {});
  new Metadata(c).derived(work, "title", title);
  c.credit(work, composer, "composer", { position: 1, source: "derived" });
  if (!from) return work;
  const performance = c.createEntity("performance", {});
  c.relate("performance_work", performance, work, { position: 1 });
  const link = c.db.prepare("SELECT id FROM relation WHERE kind='performance_work' AND source_id=?").get(performance).id;
  const realization = randomUUID();
  c.db.prepare("INSERT INTO realization VALUES (?,?,?,NULL)").run(realization, work, link);
  const { segment } = c.db.prepare("SELECT i.segment_id AS segment FROM realization_item i JOIN realization r ON r.id=i.realization_id WHERE r.work_id=? ORDER BY r.id,i.sequence LIMIT 1").get(from);
  c.db.prepare("INSERT INTO realization_item VALUES (?,?,NULL,?,1,1)").run(randomUUID(), realization, segment);
  return work;
}

test("the manifest declares the artist section, with its handler", () => {
  assert.deepEqual(manifest.sections, ["artist"]);
  assert.equal(typeof plugin.sections.artist, "function");
});

test("a composer's page: your favourites, then their works, most recordings first", async (t) => {
  let unowned;
  let für;
  const { work, composer, open } = await setup(t, (c, ids) => {
    identify(c, ids.composer, BEETHOVEN);
    für = addWork(c, ids.composer, "Für Elise, WoO 59", ids.work);
    unowned = addWork(c, ids.composer, "Fidelio, op. 72", null);
    c.db.prepare("INSERT INTO user_work_state(user_id,work_id,favourite,updated_at) VALUES (?,?,1,1),(9,?,1,1)").run(LISTENER.id, für, ids.work);
  });
  const page = await open(`composers/${composer}`);
  assert.deepEqual(pageProblems(page), []);
  assert.deepEqual(page.header, { title: "Ludwig van Beethoven", label: "Composer", detail: "2 works", destination: { type: "artist", mbid: BEETHOVEN } }, "no dates until they're known");
  assert.deepEqual(page.sections.map((section) => section.title), ["Your favourites", "Works", "Albums"]);
  assert.deepEqual(sectionOf(page, "favourites").items.map((item) => item.id), [für], "yours alone");
  assert.deepEqual(
    sectionOf(page, "works").items.map((item) => [item.title, item.detail, item.meta, item.destination.page]),
    [
      ["Symphony No. 5 in C minor", "Op. 67", "2 recordings", `works/${work}`],
      ["Für Elise", "WoO 59", "1 recording", `works/${für}`],
    ],
  );
  const albums = sectionOf(page, "albums");
  assert.equal(albums.type, "cards");
  assert.deepEqual(
    albums.items.map((item) => [item.title, item.detail, item.destination]),
    [
      ["Beethoven: Symphony No. 5", "Berliner Philharmoniker", { type: "album", albumId: 801 }],
      ["Beethoven: Symphony No. 5", "Wiener Philharmoniker", { type: "album", albumId: 802 }],
    ],
  );
  assert.equal(albums.more, undefined);
  assert.ok(!JSON.stringify(page).includes(unowned), "a work not in the Library is left out");
  assert.equal(sectionOf(page, "works").more, undefined, "all of them are here");
  // Someone with no favourites sees no such section.
  const other = await open(`composers/${composer}`, { user: { id: 5, role: "user" } });
  assert.deepEqual(other.sections.map((section) => section.id), ["works", "albums"]);
});

test("a composer's page is only for a composer with music in the Library", async (t) => {
  let player;
  let unplayed;
  const { ctx, composer, model, open } = await setup(t, (c) => {
    player = person(c, "Wilhelm Kempff");
    unplayed = person(c, "Hildegard von Bingen");
    addWork(c, unplayed, "Ordo Virtutum", null);
  });
  for (const id of [player, unplayed, randomUUID()]) assert.equal(await open(`composers/${id}`), null);
  assert.ok(await open(`composers/${composer}`));
  // Tracks no longer classical, or gone, take the page with them.
  await model((c) => c.db.prepare("UPDATE classification SET state='not_classical'").run());
  assert.equal(await open(`composers/${composer}`), null);
  await fs.rm(path.join(ctx.dataFolder, "model"), { recursive: true });
  assert.equal(await open(`composers/${composer}`), null, "no catalogue yet");
});

test("all of a big composer's works: 50 a page by catalogue number, every one reachable", async (t) => {
  const { composer, open } = await setup(t, (c, ids) => {
    for (let n = 120; n > 0; n--) if (n !== 67) addWork(c, ids.composer, `Opus, op. ${n}`, ids.work);
  });
  const main = await open(`composers/${composer}`);
  assert.deepEqual(pageProblems(main), []);
  const works = sectionOf(main, "works");
  assert.equal(works.items.length, 5);
  assert.equal(works.items[0].meta, "2 recordings");
  assert.deepEqual(works.more, { label: "See all 120", destination: { type: "page", page: `composers/${composer}/works/1` } });
  const seen = [];
  let next = works.more.destination.page;
  const headers = [];
  while (next) {
    const page = await open(next);
    assert.deepEqual(pageProblems(page), []);
    assert.deepEqual(page.header.destination, { type: "page", page: `composers/${composer}` });
    headers.push(page.header.detail);
    seen.push(...sectionOf(page, "works").items.map((item) => Number(item.detail.match(/op\. (\d+)/i)[1])));
    next = sectionOf(page, "pages").items.find((item) => item.id === "next")?.destination.page;
  }
  assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => i + 1));
  assert.deepEqual(headers, ["Works 1–50 of 120", "Works 51–100 of 120", "Works 101–120 of 120"]);
  const second = await open(`composers/${composer}/works/2`);
  assert.deepEqual(sectionOf(second, "pages").items.map((item) => [item.title, item.meta]), [["Next page", "Works 101–120"], ["Previous page", "Works 1–50"]]);
  assert.equal(await open(`composers/${composer}/works/4`), null);
});

test("ten works or more are listed by form, the largest first and what is left last", async (t) => {
  const { composer, open } = await setup(t, (c, ids) => {
    for (const title of ["Bagatelle, op. 33", "Egmont, op. 84", "Mass, op. 86", ...[3, 1, 2].map((n) => `Symphony No. ${n}, op. ${n}`), ...[9, 8, 7, 6, 5].map((n) => `Sonata, op. ${n}`)]) addWork(c, ids.composer, title, ids.work);
  });
  const page = await open(`composers/${composer}/works/1`);
  assert.deepEqual(pageProblems(page), []);
  assert.equal(page.header.detail, "12 works");
  assert.deepEqual(page.sections.map((section) => [section.id, section.title, section.items.map((item) => item.detail.match(/\d+/)[0])]), [
    ["works-sonata", "Sonatas", ["5", "6", "7", "8", "9"]],
    ["works-symphony", "Symphonies", ["1", "2", "3", "67"]],
    ["works-other", "Other works", ["33", "84", "86"]],
  ]);
});

test("a work whose title names no form is grouped by who plays it, after the forms", async (t) => {
  let made;
  await setup(t, (c, ids) => {
    const [pianist, singer, maestro, orchestra, quartet] = ["Pia Nist", "Sol Prano", "Con Ductor", "Example Philharmonic Orchestra", "Example Quartet"].map((name) => person(c, name, { kind: /Orchestra|Quartet/.test(name) ? "ensemble" : "person" }));
    const played = (title, credits) => {
      const work = addWork(c, ids.composer, title, ids.work);
      const { target } = c.db.prepare("SELECT p.source_id AS target FROM realization r JOIN relation p ON p.id=r.performance_work_id WHERE r.work_id=?").get(work);
      credits.forEach(([id, role, instrument]) => c.credit(target, id, role, { instrument }));
      return work;
    };
    const ids2 = {
      "piano-works": played("La plus que lente", [[pianist, "performer", "piano"]]),
      "orchestral-works": played("La Mer", [[maestro, "conductor"], [orchestra, "orchestra"]]),
      "vocal-works": played("Clair de lune", [[singer, "performer", "soprano"], [pianist, "performer", "piano"]]),
      "chamber-works": played("Quiet Evening", [[quartet, "ensemble"]]),
      "": played("Unknown Hands", []),
    };
    // Credited without an instrument here, a pianist everywhere else.
    ids2.usual = played("Estampe", [[pianist, "performer"]]);
    made = { c, ids: ids2, groups: scoringsOf(c, Object.values(ids2)) };
  });
  for (const key of ["piano-works", "orchestral-works", "vocal-works", "chamber-works"]) assert.equal(made.groups.get(made.ids[key]), key);
  assert.equal(made.groups.get(made.ids.usual), "piano-works");
  assert.equal(made.groups.has(made.ids[""]), false);
  const works = [...Array(5).fill("piano-works"), ...Array(3).fill("sonata"), ...Array(2).fill("")].map((form, id) => ({ id, form }));
  assert.deepEqual(byForm(works).map((group) => group.form), ["sonata", "piano-works", ""]);
});

test("catalogue-number order: by number, in the catalogue most works share, unnumbered last", () => {
  const order = (...titles) => byCatalogue(titles.map((title, id) => ({ id: String(id), title, catalogue: [] }))).map((work) => work.title);
  assert.deepEqual(order("Sonata, Op. 10 No. 3", "Sonata, Op. 2/1", "Études, op. 10", "Sonata, Op. 10 No. 1"), ["Sonata, Op. 2/1", "Études, op. 10", "Sonata, Op. 10 No. 1", "Sonata, Op. 10 No. 3"]);
  assert.deepEqual(order("Song", "Ungarischer Romanzero, S241a", "Bunte Reihe, S484", "Fantasy, S241", "Aria"), ["Fantasy, S241", "Ungarischer Romanzero, S241a", "Bunte Reihe, S484", "Aria", "Song"]);
  assert.deepEqual(order("Impromptus, Op. 90, D 899", "Trout, D 667", "Mass, D 950", "March, Op. 1"), ["Trout, D 667", "Impromptus, Op. 90, D 899", "Mass, D 950", "March, Op. 1"]);
  assert.deepEqual(order("Sonata, Hob. XVI:52", "Sonata, Hob. IX:3", "Sonata, Hob. XVI:6"), ["Sonata, Hob. IX:3", "Sonata, Hob. XVI:6", "Sonata, Hob. XVI:52"]);
});

test("a work's header and its composer's row open the composer's page", async (t) => {
  const { work, composer, open } = await setup(t, (c, ids) => identify(c, ids.composer, BEETHOVEN));
  const page = await open(`works/${work}`);
  const theirs = { type: "page", page: `composers/${composer}` };
  assert.deepEqual(page.header.destination, theirs);
  const recording = await open(sectionOf(page, "recordings").items[0].destination.page);
  const [first, ...players] = sectionOf(recording, "people").items;
  assert.equal(first.meta, "Composer");
  assert.deepEqual(first.destination, theirs);
  assert.ok(players.length && players.every((item) => /^people\//.test(item.destination?.page)), "performers open theirs");
  assert.deepEqual(recording.header.destination, { type: "page", page: `works/${work}` });
});

test("the artist section: a composer's works by MusicBrainz ID or name, with a way to their page", async (t) => {
  const { work, composer, section, model } = await setup(t, (c, ids) => identify(c, ids.composer, BEETHOVEN));
  const answer = await section({ name: "Beethoven, L. van", mbid: BEETHOVEN.toUpperCase() });
  assert.deepEqual(pageProblems({ header: { title: "x" }, ...answer }), []);
  assert.equal(answer.sections.length, 1);
  assert.equal(answer.sections[0].title, "Works");
  assert.deepEqual(answer.sections[0].items.map((item) => [item.id, item.meta, item.destination.page]), [[work, "2 recordings", `works/${work}`]]);
  assert.deepEqual(answer.sections[0].more, { label: "See all", destination: { type: "page", page: `composers/${composer}` } });
  assert.ok(await section({ id: null, name: "Ludwig van Beethoven" }), "by name, without an ID");
  assert.equal(await section({ name: "Ludwig van Beethoven", mbid: OTHER }), null, "another artist of that name");
  assert.deepEqual((await section({ name: "Berliner Philharmoniker" })).sections.map((one) => one.id), ["recordings"], "a performer who isn't a composer");
  assert.equal(await section({ name: "Someone Else" }), null);
  // A host without plugin pages has nothing to open.
  const unlinked = await section({ name: "Ludwig van Beethoven" }, { hostFeatures: ["sections"] });
  assert.equal(unlinked.sections[0].more, undefined);
  assert.equal(unlinked.sections[0].items[0].destination, undefined);
  // Up to 10, then the rest on the composer's page.
  await model((c) => {
    for (let n = 1; n <= 11; n++) addWork(c, composer, `Bagatelle, op. ${n}`, work);
  });
  const many = await section({ mbid: BEETHOVEN });
  assert.equal(many.sections[0].items.length, 10);
  assert.equal(many.sections[0].more.label, "See all 12");
});

test("which composer an artist is: one alone has the name, by the spelling rules", async (t) => {
  await setup(t, (c, ids) => {
    const composer = (name, options) => {
      const id = person(c, name, options);
      addWork(c, id, `Work of ${name}`, ids.work);
      return id;
    };
    const chopin = composer("Frédéric Chopin");
    composer("Johann Strauss II");
    composer("Johann Christian Bach");
    composer("Johann Sebastian Bach");
    composer("Philip Glass");
    composer("Carl Bohm");
    composer("John Williams");
    composer("John Williams");
    person(c, "Karl Böhm", { mbid: OTHER });
    const is = (name, mbid = null) => composerOfArtist(c, { name, mbid });
    assert.equal(is("Frédéric Chopin"), chopin);
    assert.equal(is("Fryderyk Chopin"), chopin);
    assert.equal(is("Fryderyk Chopin", "09ff1fe8-d61c-4b98-bb82-18487c74d7b7"), chopin, "a composer whose own ID isn't known");
    for (const name of ["Glass", "Bach", "Johann Bach", "Johann Strauss", "John Williams", "Fryderyk Chopin; Maurizio Pollini", "Chopin", ""]) assert.equal(is(name), null, name);
    assert.equal(is("Karl Böhm"), null, "the conductor, whom the catalogue has as someone else");
    assert.equal(is("K. Böhm", OTHER), null);
  });
});

test("a composer without a MusicBrainz ID gets what Aurral knows of the Library's artist, however it spells them", async (t) => {
  const CHOPIN = "09ff1fe8-d61c-4b98-bb82-18487c74d7b7";
  const PORTRAIT = "https://assets.fanart.tv/fanart/chopin.jpg";
  const COVER = "f36c2cfa-e6f0-4e9b-9d0b-3c4d1f2a5b6c";
  let chopin;
  const { composer, open } = await setup(t, (c, ids) => {
    identify(c, ids.composer, BEETHOVEN);
    chopin = person(c, "Frédéric Chopin");
    addWork(c, chopin, "Ballade, op. 23", ids.work);
  });
  const server = http.createServer((request, response) => {
    const answers = {
      "/api/library/artists": [{ id: "7", name: "Fryderyk Chopin", mbid: CHOPIN }, { id: "8", name: "Frédéric Chopin; Ingrid Fliter", mbid: null }],
      [`/api/artists/${CHOPIN}/cover`]: { images: [{ image: PORTRAIT, front: true }] },
      [`/api/artists/${CHOPIN}`]: { bio: `Frédéric François Chopin (Polish: [ʂɔˈpɛn(s)]; 1 March 1810 – 17 October 1849) was a Polish composer and virtuoso pianist. ${"He wrote primarily for solo piano. ".repeat(12)}\n\nHe left Warsaw.`, similar: [{ id: OTHER, name: "Martha Argerich" }, { id: CHOPIN, name: "Fryderyk Chopin" }, { id: BEETHOVEN, name: "Ludwig van Beethoven", image: PORTRAIT }] },
      "/api/library/albums/801": { releaseGroupMbid: COVER },
      "/api/library/albums/802": { releaseGroupMbid: COVER },
    };
    response.writeHead(answers[request.url] ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(answers[request.url] ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const api = { url: `http://127.0.0.1:${server.address().port}/api`, key: "k" };
  const page = await open(`composers/${chopin}`, { api });
  assert.deepEqual(pageProblems(page), []);
  assert.equal(page.header.artworkUrl, PORTRAIT);
  assert.deepEqual(page.header.destination, { type: "artist", mbid: CHOPIN });
  assert.match(sectionOf(page, "albums").items[0].artworkUrl, new RegExp(COVER));
  // Aurral's biography, its start, with a page for the rest.
  const about = sectionOf(page, "biography");
  assert.match(about.body, /^Frédéric François Chopin was a Polish composer and virtuoso pianist\. He wrote .*piano\.$/);
  assert.ok(about.body.length <= 280);
  assert.deepEqual(about.more, { label: "More", destination: { type: "page", page: `composers/${chopin}/about` } });
  // Of the artists Aurral finds similar, the composers in the Library.
  const related = sectionOf(page, "related");
  assert.equal(related.shape, "round");
  assert.deepEqual(related.items, [{ id: composer, title: "Ludwig van Beethoven", artworkUrl: PORTRAIT, destination: { type: "page", page: `composers/${composer}` } }]);
  const whole = await open(about.more.destination.page, { api });
  assert.deepEqual(pageProblems(whole), []);
  assert.match(whole.sections[0].body, /He left Warsaw\.$/);
  assert.deepEqual(whole.header.destination, { type: "page", page: `composers/${chopin}` });
});

test("a biography: a slow one is left out and there on the next page; a failed one is asked for again", async () => {
  const api = { url: "http://aurral.test/api", key: "k" };
  const id = randomUUID();
  let answer;
  let calls = 0;
  const slow = () => (calls++, new Promise((resolve) => (answer = resolve)));
  assert.equal((await aboutArtist(api, id, { waitMs: 5, fetchImpl: slow })).bio, "");
  answer(new Response(JSON.stringify({ bio: "A composer." })));
  assert.equal((await aboutArtist(api, id, { fetchImpl: slow })).bio, "A composer.");
  assert.equal(calls, 1);
  const failed = randomUUID();
  assert.equal((await aboutArtist(api, failed, { fetchImpl: async () => new Response("", { status: 500 }) })).bio, "");
  assert.equal((await aboutArtist(api, failed, { fetchImpl: async () => new Response(JSON.stringify({ bio: "Back." })) })).bio, "Back.");
  assert.equal((await aboutArtist(undefined, id)).bio, "", "without API access");
});

test("a work in a list: its number and nickname beneath its title", () => {
  const read = (title, extra) => Object.values(listedAs({ title, ...extra }));
  assert.deepEqual(read("Symphony no. 8 in B minor, D. 759 “Unfinished”"), ["Symphony no. 8 in B minor", "D. 759 · “Unfinished”"]);
  assert.deepEqual(read("4 Impromptus, op. 90, D. 899"), ["4 Impromptus", "op. 90, D. 899"]);
  assert.deepEqual(read("Piano Sonata No. 14 in C-sharp minor, Op. 27 No. 2", { nickname: "Moonlight" }), ["Piano Sonata No. 14 in C-sharp minor", "Op. 27 No. 2 · “Moonlight”"]);
  assert.deepEqual(read("Swan Lake", { catalogue: ["Op. 20"] }), ["Swan Lake", "Op. 20"]);
  // More after the number, or nothing before it: whole.
  for (const title of ["4 Impromptus, D.899 no. 2 in E-flat major", "Fantasie (Wanderer), Op. 15 Franz Schubert {Instructiv-Ausgabe}, S565a", "Op. 118", "Swan Lake"]) assert.deepEqual(read(title), [title, ""]);
});

test("albums: newest first, live ones on a shelf of their own, all of them a page away", async (t) => {
  const { composer, model, open } = await setup(t);
  await model((c) => {
    // The Fifth's first recording, as 14 albums would hold it.
    const { id, evidence } = c.db.prepare("SELECT id,evidence FROM track_link WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)='801' LIMIT 1").get();
    const row = c.db.prepare("SELECT * FROM track_link WHERE id=?").get(id);
    const { work } = c.db.prepare("SELECT work_id AS work FROM realization LIMIT 1").get();
    const insert = (table, values) => c.db.prepare(`INSERT INTO ${table}(${Object.keys(values)}) VALUES (${Object.keys(values).map(() => "?")})`).run(...Object.values(values));
    for (let n = 1; n <= 12; n++) {
      const data = JSON.parse(evidence);
      data.albumId = 900 + n;
      data.hints = { ...data.hints, album: n === 3 ? "Beethoven Live in Vienna" : `Album ${n}`, year: 2000 + n, recordingMbid: randomUUID() };
      const target = randomUUID();
      insert("track_link", { ...row, id: target, core_id: 9000 + n, file_id: `f${n}`, evidence: JSON.stringify(data) });
      insert("metadata_target", { id: target, track_link_id: target });
      insert("classification", { ...c.db.prepare("SELECT * FROM classification WHERE target_id=?").get(id), target_id: target });
      const segment = randomUUID();
      insert("segment", { ...c.db.prepare("SELECT * FROM segment WHERE track_link_id=?").get(id), id: segment, track_link_id: target });
      const performance = c.createEntity("performance", {});
      c.relate("performance_work", performance, work, { position: 1 });
      const realization = randomUUID();
      insert("realization", { id: realization, work_id: work, performance_work_id: c.db.prepare("SELECT id FROM relation WHERE source_id=? AND kind='performance_work'").get(performance).id });
      insert("realization_item", { id: randomUUID(), realization_id: realization, segment_id: segment, sequence: 1, occurrence: 1 });
    }
  });
  const page = await open(`composers/${composer}`);
  assert.deepEqual(pageProblems(page), []);
  const albums = sectionOf(page, "albums");
  assert.equal(albums.items.length, 12);
  assert.deepEqual(albums.items.slice(0, 2).map((item) => [item.title, item.meta]), [["Album 12", "2012"], ["Album 11", "2011"]]);
  assert.deepEqual(sectionOf(page, "live").items.map((item) => item.title), ["Beethoven Live in Vienna"]);
  assert.equal(albums.more.label, "See all 14");
  const all = await open(albums.more.destination.page);
  assert.deepEqual(pageProblems(all), []);
  assert.equal(all.header.detail, "14 albums");
  assert.equal(all.sections[0].items.length, 14);
  assert.equal(await open(`composers/${composer}/albums/2`), null);
});

test("an album has its own year, not one of its recordings'", async (t) => {
  const { composer, model, open } = await setup(t);
  const yearOf = async () => sectionOf(await open(`composers/${composer}`), "albums").items.find((item) => item.id === "album-801").meta;
  const setYears = (years) =>
    model((c) => {
      for (const { id, evidence } of c.db.prepare("SELECT id,evidence FROM track_link WHERE CAST(json_extract(evidence,'$.albumId') AS TEXT)='801' ORDER BY id").all()) {
        const data = JSON.parse(evidence);
        delete data.hints.year;
        const year = years.shift() ?? years.last;
        c.db.prepare("UPDATE track_link SET evidence=? WHERE id=?").run(JSON.stringify({ ...data, hints: { ...data.hints, ...(year && { year }) } }), id);
      }
      c.db.prepare("UPDATE entity SET data=json_set(data,'$.firstReleased',1962) WHERE kind='performance'").run();
    });
  await setYears(Object.assign([1999], { last: 2013 }));
  assert.equal(await yearOf(), "2013");
  // Files that don't say.
  await setYears([]);
  assert.equal(await yearOf(), "1962");
});

test("an album's performers leave out the composers on it", async (t) => {
  const { model } = await setup(t);
  const [album] = await model((c) => withoutComposers(c, [{ id: "801", performers: ["Ludwig van Beethoven", "Berliner Philharmoniker"] }]));
  assert.deepEqual(album.performers, ["Berliner Philharmoniker"]);
  // Several people in one tag, and one written surname first.
  const [joined] = await model((c) => withoutComposers(c, [{ id: "801", performers: ["Daniil Trifonov", "Daniil Trifonov, Ludwig van Beethoven", "Mork, Truls"] }]));
  assert.deepEqual(joined.performers, ["Daniil Trifonov", "Mork, Truls"]);
});

test("a biography opens without its pronunciation and dates", () => {
  for (const [bio, read] of [
    ["Edvard Grieg ( GREEG; Norwegian: [ˈɛdvaʁd]; 15 June 1843 – 4 September 1907) was a Norwegian composer.", "Edvard Grieg was a Norwegian composer."],
    ["Orazio Vecchi (6 December 1550 (baptized) in Modena – 19 February 1605) was an Italian composer.", "Orazio Vecchi was an Italian composer."],
    ["The Mighty Handful (a circle of five) met in St Petersburg.", "The Mighty Handful (a circle of five) met in St Petersburg."],
    ["Someone (born 1961", "Someone (born 1961"],
    ["", ""],
  ])
    assert.equal(withoutPronunciation(bio), read);
});

test("life dates: asked of MusicBrainz once per composer, then shown", async (t) => {
  let unknown;
  const { ctx, asked, composer, model, open } = await setup(t, (c, ids) => {
    identify(c, ids.composer, BEETHOVEN);
    unknown = person(c, "Anonymous", { mbid: OTHER });
    addWork(c, unknown, "Salve Regina", ids.work);
    // Neither a performer nor a composer without music here is asked about.
    person(c, "Wilhelm Kempff", { mbid: "aaaaaaaa-1111-4000-8000-000000000002" });
    addWork(c, person(c, "Clara Schumann", { mbid: "aaaaaaaa-1111-4000-8000-000000000003" }), "Trio", null);
  });
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.deepEqual([...asked].sort(), [BEETHOVEN, OTHER].sort());
  assert.equal((await open(`composers/${composer}`)).header.label, "Composer · 1770–1827");
  assert.equal((await open(`composers/${unknown}`)).header.label, "Composer", "one MusicBrainz doesn't have");
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(asked.length, 2, "kept");
  // Another ID is another person: asked again.
  await model((c) => {
    c.db.prepare("DELETE FROM external_identity WHERE entity_id=?").run(unknown);
    identify(c, unknown, "aaaaaaaa-1111-4000-8000-000000000004");
    assert.deepEqual(undatedComposers(c).map((row) => row.composer), [unknown]);
  });
});

test("a composer MusicBrainz didn't answer for is asked again an hour later", async (t) => {
  const { ctx, asked, model } = await setup(t, (c, ids) => identify(c, ids.composer, BEETHOVEN));
  ctx.mb.down = true;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  ctx.mb.down = false;
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(asked.length, 1, "not within the hour");
  await model((c) => {
    assert.equal(undatedComposers(c).length, 1);
    c.db.prepare("UPDATE model_job SET lease_until=lease_until-3600001 WHERE type='composer_dates'").run();
  });
  await runModelJobs(ctx, { budgetMs: 60_000 });
  assert.equal(asked.length, 2);
  await model((c) => assert.equal(undatedComposers(c).length, 0));
});

test("life dates read as a book gives them", () => {
  const read = (span, type = "Person") => lifeText(lifeOf({ type, "life-span": span }));
  assert.equal(read({ begin: "1873-04-01", end: "1943-03-28", ended: true }), "1873–1943");
  assert.equal(read({ begin: "1947-02-15", end: null, ended: false }), "born 1947");
  assert.equal(read({ begin: null, end: "1594", ended: true }), "died 1594");
  assert.equal(read({ begin: null, end: null }), "");
  assert.equal(read({ begin: "1825", end: "1900" }, "Group"), "", "a group's years aren't a life");
  assert.equal(lifeText(lifeOf(null)), "");
  assert.equal(lifeText(null), "");
});
