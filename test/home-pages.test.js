// The plugin's home page, and the lists of composers and forms it opens.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import http from "node:http";
import { tempFolders } from "./helpers.js";
import { pageProblems } from "./page-schema.js";
import { library } from "./search-library.js";
import plugin from "../src/index.js";
import { sortName } from "../src/model/library-summary.js";
import { parsePageKey } from "../src/model/page-keys.js";

const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const LISTENER = { id: 2, username: "listener", role: "user" };
const ADMIN = { id: 1, username: "admin", role: "admin" };
const sectionOf = (page, id) => page.sections.find((section) => section.id === id);
const titles = (section) => section.items.map((item) => item.title);

async function setup(t, listed) {
  const made = await library(t, listed);
  const open = async (page, user = LISTENER, extra = {}) => {
    const answer = await plugin.page({ settings: {}, ...made.folders, hostFeatures: ["pages", "homePages"], user, page, ...extra });
    if (answer) assert.deepEqual(pageProblems(answer), []);
    return answer;
  };
  // Aurral added `album` on day `day`.
  const added = (album, day) => made.db.prepare("INSERT INTO album_source(album_id,added_at) VALUES (?,?)").run(String(album), day * 86_400_000);
  return { ...made, open, added };
}

test("the manifest puts the home page in the Library", () => {
  assert.equal(manifest.pages.home.page, "home");
  assert.deepEqual(parsePageKey(manifest.pages.home.page), { view: "home" });
});

test("home: recently added, composers by how much there is, and forms", async (t) => {
  const { open, added, works, person } = await setup(t);
  // Albums 1 and 2 are the Fifth's, 3 the Emperor's, 7 the Chopin's.
  added(1, 10);
  added(2, 30);
  added(3, 20);
  added(7, 40);
  const page = await open("home");
  assert.deepEqual(page.header, { title: "Classical", detail: "14 works by 10 composers" });
  assert.deepEqual(page.sections.map((section) => section.id), ["recent", "composers", "soloists", "periods", "instruments", "forms"], "no favourites, and no admin link");
  // By the newest album of each; one with no date isn't listed.
  assert.deepEqual(titles(sectionOf(page, "recent")), ["Mazurkas", "Symphony No. 5 in C minor", "Piano Concerto No. 5 in E-flat major"]);
  assert.deepEqual(sectionOf(page, "recent").items[1], {
    id: works.get("Symphony No. 5 in C minor, Op. 67"),
    title: "Symphony No. 5 in C minor",
    detail: "Ludwig van Beethoven",
    meta: "Op. 67",
    // Either of its two recordings: the one its page plays.
    trackIds: (await open(`works/${works.get("Symphony No. 5 in C minor, Op. 67")}`)).header.trackIds,
    destination: { type: "page", page: `works/${works.get("Symphony No. 5 in C minor, Op. 67")}` },
  });
  const composers = sectionOf(page, "composers");
  assert.equal(composers.shape, "round");
  assert.deepEqual(composers.items.slice(0, 3).map((item) => [item.title, item.meta]), [["Ludwig van Beethoven", "4 works"], ["Sergei Rachmaninoff", "2 works"], ["Johann Christian Bach", "1 work"]]);
  assert.equal(composers.items[0].destination.page, `composers/${person("Ludwig van Beethoven")}`);
  assert.equal(composers.more.destination.page, "browse/composers/1");
  assert.deepEqual(sectionOf(page, "forms").items.slice(0, 3).map((item) => [item.title, item.meta, item.destination.page]), [
    ["Concertos", "2 works", "browse/form/concerto"],
    ["Sonatas", "2 works", "browse/form/sonata"],
    ["Symphonies", "2 works", "browse/form/symphony"],
  ]);
  assert.deepEqual((await open("home", ADMIN)).sections.at(-1).items[0].destination, { type: "page", page: "admin" });
});

test("your favourites come first, the last marked leading; someone else's and a work that left the Library aren't there", async (t) => {
  const { open, db, works } = await setup(t);
  const favourite = (user, title, at) => db.prepare("INSERT INTO user_work_state(user_id,work_id,favourite,updated_at) VALUES (?,?,1,?)").run(user, works.get(title), at);
  favourite(LISTENER.id, "Swan Lake, Op. 20", 1);
  favourite(LISTENER.id, "The Bells, Op. 35", 2);
  favourite(LISTENER.id, "Winterreise, D. 911", 3);
  favourite(ADMIN.id, "Mazurkas, Op. 67", 4);
  const page = await open("home");
  assert.equal(page.sections[0].id, "favourites");
  assert.deepEqual(titles(page.sections[0]), ["The Bells", "Swan Lake"]);
});

test("a cover plays what Play on the work's page does: your recording, the household's, else a complete one", async (t) => {
  const { open, added, db, works } = await setup(t);
  added(2, 30);
  added(13, 20);
  const fifth = works.get("Symphony No. 5 in C minor, Op. 67");
  const second = db.prepare("SELECT r.id FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE t.core_id='2'").get().id;
  const plays = async (user) => {
    const { trackIds } = sectionOf(await open("home", user), "recent").items.find((item) => item.id === fifth);
    assert.deepEqual(trackIds, (await open(`works/${fifth}`, user)).header.trackIds);
    return trackIds;
  };
  const [before] = await plays(LISTENER);
  const [picked, other] = before === 2 ? [db.prepare("SELECT id FROM realization WHERE work_id=? AND id!=?").get(fifth, second).id, 1] : [second, 2];
  db.prepare("INSERT INTO admin_work_pick VALUES (?,?,1,1)").run(fifth, picked);
  assert.deepEqual(await plays(LISTENER), [other], "the household's");
  db.prepare("INSERT INTO user_work_state(user_id,work_id,favourite,picked_realization_id,updated_at) VALUES (?,?,1,?,1)").run(LISTENER.id, fifth, db.prepare("SELECT id FROM realization WHERE work_id=? AND id!=?").get(fifth, picked).id);
  assert.deepEqual(await plays(LISTENER), [before], "yours");
  assert.deepEqual(await plays(ADMIN), [other]);
  assert.deepEqual(sectionOf(await open("home"), "favourites").items[0].trackIds, [before]);
});

test("one large album doesn't fill Recently added", async (t) => {
  const { open, added, db } = await setup(t, Array.from({ length: 20 }, (_, i) => ({ composer: "Franz Liszt", title: `Piece ${i + 1}`, by: ["Leslie Howard"] })));
  // Works 1 to 15 on one box, newer than the rest.
  db.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.albumId',99) WHERE CAST(core_id AS INTEGER)<=15").run();
  added(99, 50);
  for (let album = 16; album <= 20; album++) added(album, album);
  const shown = titles(sectionOf(await open("home"), "recent"));
  assert.deepEqual(shown, [1, 2, 3, 20, 19, 18, 17, 16, 4, 5, 6, 7].map((n) => `Piece ${n}`));
});

test("every composer A to Z, and a form's works by composer: 50 a page, all of them reachable from home", async (t) => {
  const { open } = await setup(t, Array.from({ length: 70 }, (_, i) => ({ composer: `Ada van Name${String(70 - i).padStart(2, "0")}`, title: `Sonata No. ${i + 1}, op. ${i + 1}`, by: ["Someone Else"] })));
  const home = await open("home");
  assert.equal(sectionOf(home, "composers").items.length, 24);
  assert.equal(sectionOf(home, "composers").more.label, "See all 70");
  for (const [first, id] of [[sectionOf(home, "composers").more.destination.page, "composers"], [sectionOf(home, "forms").items[0].destination.page, "works"]]) {
    const seen = [];
    for (let next = first; next; ) {
      const page = await open(next);
      assert.deepEqual(page.header.destination, { type: "page", page: "home" });
      seen.push(...sectionOf(page, id).items);
      next = sectionOf(page, "pages").items.find((item) => item.id === "next")?.destination.page;
    }
    const names = seen.map((item) => (id === "composers" ? item.title : item.detail.split(" · ")[0]));
    assert.deepEqual(names, Array.from({ length: 70 }, (_, i) => `Ada van Name${String(i + 1).padStart(2, "0")}`));
  }
  assert.equal((await open("browse/form/sonata/2")).header.detail, "Works 51–70 of 70");
  for (const page of ["browse/form/sonata/3", "browse/composers/3", "browse/form/opera", "browse/form/nope", "browse/composers/0", "browse", "home/1"]) assert.equal(await open(page), null, page);
});

test("conductors, orchestras and soloists: most works first, each list A to Z", async (t) => {
  const { open, db, person } = await setup(t, [
    { composer: "Ludwig van Beethoven", title: "Symphony No. 5, Op. 67", by: ["Carlos Kleiber", "Daniel Barenboim"] },
    { composer: "Ludwig van Beethoven", title: "Symphony No. 7, Op. 92", by: ["Daniel Barenboim", "The Cleveland Orchestra"] },
    { composer: "Ludwig van Beethoven", title: "Piano Sonata No. 14", by: ["Daniel Barenboim", "Alban Berg Quartett", "Various Artists"] },
    { composer: "Franz Liszt", title: "Années de pèlerinage", by: ["Franz Liszt", "Alfred Brendel"] },
    { composer: "Frédéric Chopin", title: "Mazurkas, Op. 67", by: ["Daniel Barenboim", "Alfred Brendel", "Ada Alone"] },
    { composer: "Ada Alone", title: "Nocturne", by: ["Ada Alone"] },
    { composer: "Bea Alone", title: "Prelude", by: ["Bea Alone"] },
  ]);
  const role = (name, title, to, instrument = null) =>
    db.prepare("UPDATE credit SET role=?,instrument=? WHERE contributor_id=? AND role='performer' AND target_id IN (SELECT p.source_id FROM relation p JOIN field_resolution f ON f.target_id=p.target_id AND f.field='title' JOIN assertion a ON a.id=f.assertion_id WHERE p.kind='performance_work' AND json_extract(a.value,'$')=?)").run(to, instrument, person(name), title);
  for (const name of ["The Cleveland Orchestra", "Alban Berg Quartett"]) db.prepare("UPDATE entity SET kind='ensemble' WHERE id=?").run(person(name));
  role("Carlos Kleiber", "Symphony No. 5, Op. 67", "conductor");
  // He conducts two, plays one, and of the fourth the tags say only that he performs.
  role("Daniel Barenboim", "Symphony No. 5, Op. 67", "conductor");
  role("Daniel Barenboim", "Symphony No. 7, Op. 92", "conductor");
  role("Daniel Barenboim", "Piano Sonata No. 14", "soloist", "piano");
  const home = await open("home");
  assert.deepEqual(home.sections.map((section) => section.id), ["composers", "conductors", "orchestras", "soloists", "periods", "instruments", "forms"]);
  const shown = (id) => sectionOf(home, id).items.map((item) => [item.title, item.meta]);
  assert.deepEqual(shown("conductors"), [["Daniel Barenboim", "3 works"], ["Carlos Kleiber", "1 work"]]);
  assert.deepEqual(shown("orchestras"), [["Alban Berg Quartett", "1 work"], ["The Cleveland Orchestra", "1 work"]]);
  // Not Liszt, whom the tags list on his own work, nor "Various Artists".
  assert.deepEqual(shown("soloists"), [["Ada Alone", "2 works"], ["Alfred Brendel", "2 works"], ["Daniel Barenboim", "1 work"]]);
  assert.equal(sectionOf(home, "conductors").shape, "round");
  assert.equal(sectionOf(home, "conductors").items[0].destination.page, `people/${person("Daniel Barenboim")}`);
  for (const id of ["conductors", "orchestras", "soloists"]) {
    const { destination, label } = sectionOf(home, id).more;
    assert.deepEqual([label, destination.page], ["See all", `browse/${id}/1`]);
    const list = await open(destination.page);
    assert.equal(list.header.title, sectionOf(home, id).title);
    assert.deepEqual(titles(sectionOf(list, id)).sort(), titles(sectionOf(home, id)).sort());
    // Everyone listed has a page.
    for (const item of sectionOf(list, id).items) assert.ok(await open(item.destination.page), item.title);
  }
  assert.deepEqual(titles((await open("browse/soloists/1")).sections[0]), ["Ada Alone", "Daniel Barenboim", "Alfred Brendel"]);
});

test("more performers than a shelf or a page holds", async (t) => {
  const { open } = await setup(t, Array.from({ length: 60 }, (_, i) => ({ composer: "Ada van Name", title: `Sonata No. ${i + 1}, op. ${i + 1}`, by: [`Someone Else${String(i).padStart(2, "0")}`] })));
  const shelf = sectionOf(await open("home"), "soloists");
  assert.deepEqual([shelf.items.length, shelf.more.label], [12, "See all 60"]);
  assert.equal(sectionOf(await open("browse/soloists/1"), "pages").items[0].destination.page, "browse/soloists/2");
  assert.equal((await open("browse/soloists/2")).header.detail, "Soloists 51–60 of 60");
  for (const page of ["browse/soloists/3", "browse/conductors/1", "browse/soloists", "browse/soloists/0", "browse/violinists/1"]) assert.equal(await open(page), null, page);
});

test("A to Z goes by surname", () => {
  const names = ["Johann Strauss II", "Ludwig van Beethoven", "Richard Strauss", "Antonín Dvořák", "[anonymous]", "Johann Strauss I"];
  assert.deepEqual(names.sort((a, b) => sortName(a).localeCompare(sortName(b), "en")), ["[anonymous]", "Ludwig van Beethoven", "Antonín Dvořák", "Johann Strauss I", "Johann Strauss II", "Richard Strauss"]);
});

test("a hyphenated surname is one word, whichever hyphen; a ruler goes by the first name", () => {
  const names = ["Nikolai Rimsky\u2010Korsakov", "Joseph Joachim Raff", "Ermanno Wolf-Ferrari", "Hugo Wolf", "Ernst II von Sachsen\u2010Coburg und Gotha", "Edward Elgar"];
  assert.deepEqual(names.sort((a, b) => sortName(a).localeCompare(sortName(b), "en")), ["Edward Elgar", "Ernst II von Sachsen\u2010Coburg und Gotha", "Joseph Joachim Raff", "Nikolai Rimsky\u2010Korsakov", "Hugo Wolf", "Ermanno Wolf-Ferrari"]);
});

test("a composer without a MusicBrainz ID has the portrait of the Library's artist of that name", async (t) => {
  const { open } = await setup(t);
  const CHOPIN = "aaaaaaaa-1111-4000-8000-0000000000c1";
  const server = http.createServer((request, response) => {
    const answer = request.url.startsWith("/library/artists") ? [{ id: 5, name: "Fryderyk Chopin", mbid: CHOPIN }] : request.url === `/artists/${CHOPIN}/cover` ? { images: [{ front: true, image: "https://img.example/chopin.jpg" }] } : null;
    response.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const page = await open("home", LISTENER, { api: { url: `http://127.0.0.1:${server.address().port}`, key: "test-key" } });
  const pictures = Object.fromEntries(sectionOf(page, "composers").items.map((item) => [item.title, item.artworkUrl]));
  assert.equal(pictures["Frédéric Chopin"], "https://img.example/chopin.jpg");
  assert.equal(pictures["Ludwig van Beethoven"], undefined);
});

test("before the Library is read, home says so", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const page = await plugin.page({ settings: {}, ...folders, hostFeatures: ["pages"], user: ADMIN, page: "home" });
  assert.deepEqual(pageProblems(page), []);
  // An admin can still open the admin page, which says what it waits for.
  assert.deepEqual(page.sections.map((section) => section.id), ["empty", "admin"]);
  const listener = await plugin.page({ settings: {}, ...folders, hostFeatures: ["pages"], user: { ...ADMIN, role: "user" }, page: "home" });
  assert.deepEqual(listener.sections.map((section) => section.id), ["empty"]);
});

test("browse by period: its composers A to Z, one between two periods in both, one nothing places in none", async (t) => {
  const { open, db, person } = await setup(t);
  const life = (name, born, died) => db.prepare("UPDATE entity SET data=json_set(data,'$.life',json(?)) WHERE id=?").run(JSON.stringify({ born, died }), person(name));
  life("Johann Sebastian Bach", "1685", "1750");
  life("George Frideric Handel", "1685", "1759");
  life("Frédéric Chopin", "1810", "1849");
  const periods = sectionOf(await open("home"), "periods");
  // Beethoven, Debussy and Rachmaninoff have no dates or ID here, and go by name.
  assert.deepEqual(periods.items.map((item) => [item.title, item.detail, item.meta, item.destination.page]), [
    ["Baroque", "1600–1750", "2 composers", "browse/period/baroque"],
    ["Classical", "1730–1820", "1 composer", "browse/period/classical"],
    ["Romantic", "1800–1910", "4 composers", "browse/period/romantic"],
    ["Early 20th century", "1900–1945", "1 composer", "browse/period/early-20th"],
  ]);
  const baroque = await open("browse/period/baroque");
  assert.deepEqual(baroque.header, { title: "Baroque", detail: "2 composers", destination: { type: "page", page: "home" } });
  assert.deepEqual(sectionOf(baroque, "composers").items.map((item) => [item.title, item.detail, item.destination.page]), [
    ["Johann Sebastian Bach", "1685–1750", `composers/${person("Johann Sebastian Bach")}`],
    ["George Frideric Handel", "1685–1759", `composers/${person("George Frideric Handel")}`],
  ]);
  assert.deepEqual(titles(sectionOf(await open("browse/period/classical"), "composers")), ["Ludwig van Beethoven"]);
  assert.deepEqual(titles(sectionOf(await open("browse/period/romantic"), "composers")), ["Ludwig van Beethoven", "Frédéric Chopin", "Claude Debussy", "Sergei Rachmaninoff"]);
  for (const page of ["browse/period/medieval", "browse/period/nope", "browse/period/baroque/2", "browse/period"]) assert.equal(await open(page), null, page);
});

test("browse by instrument: works by composer, by title and by who plays them", async (t) => {
  const { open, db, person } = await setup(t);
  db.prepare("UPDATE credit SET instrument='Violin' WHERE contributor_id=? AND role='performer'").run(person("Julia Fischer"));
  db.prepare("UPDATE credit SET instrument='Piano' WHERE contributor_id=? AND role='performer'").run(person("Glenn Gould"));
  const home = sectionOf(await open("home"), "instruments");
  assert.deepEqual(home.items.map((item) => [item.title, item.meta, item.destination.page]), [
    ["Piano", "4 works", "browse/instrument/piano"],
    ["Cello", "1 work", "browse/instrument/cello"],
    ["Violin", "1 work", "browse/instrument/violin"],
  ]);
  const piano = await open("browse/instrument/piano");
  assert.equal(piano.header.title, "Piano");
  assert.deepEqual(titles(sectionOf(piano, "works")), ["Goldberg Variations", "Piano Sonata No. 14 in C-sharp minor", "Piano Concerto No. 5 in E-flat major", "Piano Concerto No. 20 in D minor"]);
  for (const page of ["browse/instrument/tuba", "browse/instrument/nope", "browse/instrument/piano/2"]) assert.equal(await open(page), null, page);
});
