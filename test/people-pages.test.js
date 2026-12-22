// Performer pages, the recordings on a performer's Aurral artist page, and Go
// to work in a track's menu.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tempFolders } from "./helpers.js";
import { pageProblems } from "./page-schema.js";
import { library } from "./search-library.js";
import plugin from "../src/index.js";
import { parsePageKey, personComposerPageKey, personComposersPageKey, personPageKey } from "../src/model/page-keys.js";
import { performerOfArtist, readPerformer } from "../src/model/performers.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const LISTENER = { id: 2, username: "listener", role: "user" };
const sectionOf = (page, id) => page.sections.find((section) => section.id === id);

async function setup(t, listed) {
  const made = await library(t, listed);
  const base = { settings: {}, ...made.folders, hostFeatures: ["pages", "sections"], user: LISTENER };
  const open = async (page) => {
    const answer = await plugin.page({ ...base, page });
    if (answer) assert.deepEqual(pageProblems(answer), []);
    return answer;
  };
  const section = (artist, extra = {}) => plugin.sections.artist({ ...base, artist: { id: 1, name: "", mbid: null, albums: [], ...artist }, ...extra });
  const go = (ids, extra = {}) => plugin.actions["classical-go-to-work"]({ ...base, tracks: ids.map((id) => ({ id })), ...extra });
  const life = (name, years) => made.db.prepare("UPDATE entity SET data=json_set(data,'$.life',json(?)) WHERE id=?").run(JSON.stringify(years), made.person(name));
  const performanceOf = (title) => made.db.prepare("SELECT source_id AS id FROM relation WHERE kind='performance_work' AND target_id=? ORDER BY rowid LIMIT 1").get(made.works.get(title)).id;
  // `name` credited on the first recording of `title`.
  const credit = (title, name, role = "performer", source = "derived", instrument = null) =>
    made.c.credit(performanceOf(title), made.person(name), role, { position: 2, source, instrument });
  return { ...made, open, section, go, life, credit };
}

test("page keys: a performer, their composers, and one composer's recordings", () => {
  const [id, other] = [randomUUID(), randomUUID()];
  assert.deepEqual(parsePageKey(personPageKey(id)), { view: "person", personId: id });
  assert.deepEqual(parsePageKey(personComposersPageKey(id, 2)), { view: "person-composers", personId: id, number: 2 });
  assert.deepEqual(parsePageKey(personComposerPageKey(id, other, 3)), { view: "person-composer", personId: id, of: other, number: 3 });
  for (const key of ["people", "people/x", `people/${id}/works`, `people/${id}/composers`, `people/${id}/composers/0`, `people/${id}/composers/${other}`, `people/${id}/composers/x/1`, `people/${id}/composers/${other}/1/2`]) assert.equal(parsePageKey(key), null, key);
});

test("a performer's page: their recordings by composer, with who else plays", async (t) => {
  const { open, credit, person, works, db } = await setup(t);
  credit("Piano Concerto No. 5 in E-flat major, Op. 73", "Daniel Barenboim", "conductor", "provider");
  const page = await open(`people/${person("Igor Levit")}`);
  assert.deepEqual(page.header, { title: "Igor Levit", label: "Performer", detail: "2 recordings of 2 works" });
  assert.deepEqual(page.sections.map((section) => [section.title, section.more]), [["Ludwig van Beethoven", undefined]]);
  const emperor = works.get("Piano Concerto No. 5 in E-flat major, Op. 73");
  const recording = db.prepare("SELECT r.id FROM realization r JOIN relation p ON p.id=r.performance_work_id JOIN credit k ON k.target_id=p.source_id WHERE r.work_id=? AND k.contributor_id=?").get(emperor, person("Igor Levit")).id;
  assert.deepEqual(
    page.sections[0].items.map((item) => [item.title, item.detail]),
    [["Piano Sonata No. 14 in C-sharp minor", "Op. 27 No. 2 · “Moonlight”"], ["Piano Concerto No. 5 in E-flat major", "Op. 73 · “Emperor” · Daniel Barenboim"]],
    "by catalogue number",
  );
  assert.deepEqual(page.sections[0].items[1].destination, { type: "page", page: `works/${emperor}/recordings/${recording}` });
  // The recording's own page leads back.
  const people = sectionOf(await open(page.sections[0].items[1].destination.page), "people").items;
  assert.equal(people.find((item) => item.title === "Igor Levit").destination.page, `people/${person("Igor Levit")}`);
  // Nobody's page: a composer who plays nothing, someone unknown.
  assert.equal(await open(`people/${person("Ludwig van Beethoven")}`), null);
  assert.equal(await open(`people/${randomUUID()}`), null);
});

test("Play on each of a performer's recordings, beside its cover", async (t) => {
  const { folders, person, works } = await setup(t);
  const page = `people/${person("Igor Levit")}`;
  const base = { settings: {}, ...folders, hostFeatures: ["pages", "actionResults"], user: LISTENER, page };
  const shown = await plugin.page(base);
  assert.deepEqual(pageProblems(shown), []);
  const rows = shown.sections[0].items;
  assert.deepEqual(rows.map((row) => row.actions.map((action) => [action.id, action.label])), rows.map(() => [["work-play", "Play"]]));
  assert.equal(rows[1].trackIds, undefined);
  const { payload } = rows[1].actions[0];
  assert.deepEqual(payload, { work: works.get("Piano Concerto No. 5 in E-flat major, Op. 73"), recording: rows[1].id });
  const { playback } = await plugin.actions["work-play"]({ ...base, payload });
  assert.deepEqual([playback.mode, playback.trackIds, playback.label], ["play", [3], "Piano Concerto No. 5 in E-flat major, Op. 73"]);
  const list = await plugin.page({ ...base, page: `${page}/composers/${person("Ludwig van Beethoven")}/1` });
  assert.deepEqual(sectionOf(list, "recordings").items[1].actions, rows[1].actions);
  await assert.rejects(plugin.actions["work-play"]({ ...base, payload: { recording: payload.recording } }), /performer's page/);
  // An Aurral whose buttons can't play gets none.
  assert.equal((await plugin.page({ ...base, hostFeatures: ["pages"] })).sections[0].items[0].actions, undefined);
});

test("the label names the parts they take most", async (t) => {
  const { open, credit, person } = await setup(t);
  credit("Swan Lake, Op. 20", "Daniel Barenboim", "conductor", "provider");
  credit("The Bells, Op. 35", "Daniel Barenboim", "conductor", "provider");
  credit("Mazurkas, Op. 67", "Daniel Barenboim", "soloist", "provider", "piano");
  credit("24 Caprices, Op. 1", "Daniel Barenboim");
  assert.equal((await open(`people/${person("Daniel Barenboim")}`)).header.label, "Conductor · Piano");
});

test("a composer the tags list as an artist isn't performing", async (t) => {
  const { c, credit, life, person, open } = await setup(t);
  const recordings = (name) => readPerformer(c, person(name))?.recordings ?? 0;
  // Long dead, on another's work.
  credit("Goldberg Variations, BWV 988", "Franz Liszt");
  life("Franz Liszt", { born: "1811", died: "1886" });
  assert.equal(recordings("Franz Liszt"), 0);
  const gould = await open(`people/${person("Glenn Gould")}`);
  assert.equal(gould.sections[0].items[0].detail, "BWV 988", "nor named beside who does");
  // On their own work: beside others, or alone but dead, the tag is only its composer.
  credit("The Bells, Op. 35", "Sergei Rachmaninoff");
  assert.equal(recordings("Sergei Rachmaninoff"), 0);
  credit("Mazurkas, Op. 67", "Sergei Rachmaninoff");
  assert.equal(recordings("Sergei Rachmaninoff"), 1, "but another's work he plays");
  // MusicBrainz says so.
  credit("Rhapsody on a Theme of Paganini, Op. 43", "Sergei Rachmaninoff", "soloist", "provider");
  assert.equal(recordings("Sergei Rachmaninoff"), 2);
});

test("someone alone on their own work plays it, unless they are known to have died", async (t) => {
  const { c, life, person } = await setup(t, [
    { composer: "Daniil Trifonov", title: "Rachmaniana", by: ["Daniil Trifonov"] },
    { composer: "Frédéric Chopin", title: "Mazurkas, Op. 67", by: ["Daniil Trifonov"] },
  ]);
  const read = () => readPerformer(c, person("Daniil Trifonov")).recordings;
  assert.equal(read(), 2);
  life("Daniil Trifonov", { born: "1900", died: "1950" });
  assert.equal(read(), 1);
});

test("many recordings: five of each of ten composers, and the rest within reach", async (t) => {
  const listed = [
    ...Array.from({ length: 60 }, (_, i) => ({ composer: "Franz Liszt", title: `Piece, S. ${i + 1}`, by: ["Leslie Howard"] })),
    ...Array.from({ length: 65 }, (_, i) => ({ composer: `Other Composer${String(i).padStart(2, "0")}`, title: `Tune ${i}`, by: ["Leslie Howard"] })),
  ];
  const { open, person } = await setup(t, listed);
  const page = await open(`people/${person("Leslie Howard")}`);
  assert.equal(page.header.detail, "125 recordings of 125 works");
  assert.equal(page.sections.length, 11);
  assert.deepEqual(page.sections[0].more, { label: "See all 60", destination: { type: "page", page: `people/${person("Leslie Howard")}/composers/${person("Franz Liszt")}/1` } });
  const walk = async (first, id) => {
    const seen = [];
    for (let next = first; next; ) {
      const list = await open(next);
      assert.equal(list.header.destination.page, `people/${person("Leslie Howard")}`);
      seen.push(...sectionOf(list, id).items);
      next = sectionOf(list, "pages")?.items.find((item) => item.id === "next")?.destination.page;
    }
    return seen;
  };
  assert.deepEqual((await walk(page.sections[0].more.destination.page, "recordings")).map((item) => item.detail), Array.from({ length: 60 }, (_, i) => `S. ${i + 1}`));
  const more = sectionOf(page, "composers");
  assert.equal(more.items.length, 50);
  assert.equal((await walk(more.more.destination.page, "composers")).length, 66);
  assert.equal(await open(`people/${person("Leslie Howard")}/composers/3`), null);
  assert.equal(await open(`people/${person("Leslie Howard")}/composers/${randomUUID()}/1`), null);
});

test("one recording on two releases counts once", async (t) => {
  const { c, db, open, person, works } = await setup(t, [{ composer: "Ludwig van Beethoven", title: "Symphony No. 5, Op. 67", by: ["Carlos Kleiber", "Carlos Kleiber"] }]);
  const page = () => open(`people/${person("Carlos Kleiber")}`);
  assert.equal((await page()).header.detail, "2 recordings of 1 work");
  db.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.durationMs',600000)").run();
  assert.equal((await page()).header.detail, "1 recording of 1 work");
  assert.ok(c && works);
});

test("the artist page: a performer's composers, by name or ID; both sections for a composer who plays", async (t) => {
  const { c, section, credit, person } = await setup(t);
  const levit = await section({ name: "Igor Levit" });
  assert.deepEqual(pageProblems({ header: { title: "x" }, ...levit }), []);
  assert.deepEqual(levit.sections, [
    {
      type: "links",
      id: "recordings",
      title: "Classical recordings",
      items: [{ id: person("Ludwig van Beethoven"), title: "Ludwig van Beethoven", meta: "2 recordings", destination: { type: "page", page: `people/${person("Igor Levit")}/composers/${person("Ludwig van Beethoven")}/1` } }],
      more: { label: "See all 2", destination: { type: "page", page: `people/${person("Igor Levit")}` } },
    },
  ]);
  const unlinked = await section({ name: "Igor Levit" }, { hostFeatures: ["sections"] });
  assert.deepEqual([unlinked.sections[0].items[0].destination, unlinked.sections[0].more], [undefined, undefined]);
  credit("Mazurkas, Op. 67", "Sergei Rachmaninoff");
  assert.deepEqual((await section({ name: "Sergei Rachmaninoff" })).sections.map((one) => one.id), ["works", "recordings"]);
  assert.equal(await section({ name: "Someone Else" }), null);
  const MBID = "aaaaaaaa-1111-4000-8000-000000000001";
  c.externalIdentity(person("Igor Levit"), "musicbrainz", "artist", MBID, { evidence: {} });
  assert.equal(performerOfArtist(c, { name: "Levit", mbid: MBID }), person("Igor Levit"));
  assert.equal(performerOfArtist(c, { name: "Igor Levit", mbid: MBID.replace("1111", "2222") }), null, "another of that name");
});

test("Go to work opens the track's work, and names the others it plays", async (t) => {
  const { go, works, db } = await setup(t);
  const action = manifest.actions.find(({ id }) => id === "classical-go-to-work");
  assert.deepEqual(action, { id: "classical-go-to-work", label: "Go to work", target: "track" }, "for every listener");
  const page = (title) => ({ type: "page", page: `works/${works.get(title)}` });
  const [emperor, moonlight, fifth] = ["Piano Concerto No. 5 in E-flat major, Op. 73", "Piano Sonata No. 14 in C-sharp minor, Op. 27 No. 2", "Symphony No. 5 in C minor, Op. 67"];
  assert.deepEqual(await go([3]), { destination: page(emperor) });
  // Track 3 plays the Moonlight too, from its third minute.
  const segment = randomUUID();
  db.prepare("INSERT INTO segment VALUES (?,(SELECT id FROM track_link WHERE core_id='3'),180000,240000,'range')").run(segment);
  db.prepare("INSERT INTO realization_item VALUES (?,(SELECT id FROM realization WHERE work_id=?),NULL,?,2,1)").run(randomUUID(), works.get(moonlight), segment);
  assert.deepEqual(await go([3]), { destination: page(emperor), message: `Opened “${emperor}”. This track also plays “${moonlight}”.` });
  assert.deepEqual(await go([1, 2, 3]), { destination: page(fifth), message: `Opened “${fifth}”. These tracks also play “${emperor}” and “${moonlight}”.` });
  assert.match((await go([1, 3, 7, 8, 9, 10])).message, / and 3 more\.$/);
  assert.deepEqual(await go([999]), { message: "This track isn't in a classical work." });
  assert.deepEqual(await go([998, 999]), { message: "None of these tracks is in a classical work." });
  const old = await go([1], { hostFeatures: [] });
  assert.equal(old.destination, undefined);
  assert.match(old.message, /Update Aurral/);
});

test("Go to work before the Library is read says so", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const answer = await plugin.actions["classical-go-to-work"]({ settings: {}, ...folders, hostFeatures: ["pages"], user: LISTENER, tracks: [{ id: 1 }] });
  assert.match(answer.message, /isn't ready/);
});
