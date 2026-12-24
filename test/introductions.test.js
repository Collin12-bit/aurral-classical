// Introductions on work pages: the opening of the Wikipedia article that
// Wikidata links to a work's MusicBrainz ID, asked for in the background,
// credited, and left out whenever the article may be about something else.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { json, tempFolders } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import { pageProblems } from "./page-schema.js";
import { albumGroups } from "../src/model/album-groups.js";
import { runModelJobs } from "../src/model/runtime.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";
import { workPage } from "../src/model/work-pages.js";
import { byComposer, isPieceOf, sameWork, wholeWorkId, worksToIntroduce } from "../src/model/introductions.js";
import { WIKIDATA, Wikimedia } from "../src/wikimedia.js";

const WORK = "bbbbbbbb-1111-4000-8000-000000000001";
const BEETHOVEN = "1f9df192-a621-4f54-8850-2c5373b7eac9";
const LISZT = "2cd475bb-1abd-40c4-9904-6d4b691c752c";
const ARTICLE = "https://en.wikipedia.org/wiki/Symphony_No._5_(Beethoven)";
const TEXT = "The Symphony No. 5 in C minor, Op. 67, is a symphony composed by Ludwig van Beethoven between 1804 and 1808.";

const binding = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, { value }]));
const linked = (extra = {}) => ({ work: WORK, item: "http://www.wikidata.org/entity/Q5", article: ARTICLE, composer: BEETHOVEN, ...extra });
const summary = (extra = {}) => ({
  type: "standard",
  title: "Symphony No. 5 (Beethoven)",
  wikibase_item: "Q5",
  extract: TEXT,
  description: "1808 symphony by Ludwig van Beethoven",
  content_urls: { desktop: { page: ARTICLE } },
  ...extra,
});

// Wikidata and Wikipedia, which answer what `net` holds.
function fakeWikimedia({ rows = [linked()], page = summary() } = {}) {
  const net = { rows, page, down: false, calls: [] };
  const fetchImpl = async (url, init) => {
    net.calls.push({ url: String(url), body: init.body, headers: init.headers });
    if (net.down) return json({}, 503);
    if (url === WIKIDATA) return json({ results: { bindings: net.rows.map(binding) } });
    return net.page ? json(net.page) : json({}, 404);
  };
  return { net, wikimedia: new Wikimedia({ fetchImpl, intervalMs: 0 }) };
}

// Beethoven's Fifth in the Library, with its MusicBrainz ID unless `identified`
// is false. `entry` is what MusicBrainz says of the tracks' Work ID tag.
async function setup(t, { identified = true, title = null, entry = null, ...answers } = {}) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const { net, wikimedia } = fakeWikimedia(answers);
  const mb = { lastResult: "missing", get: async (_, id) => (id === WORK ? entry : null) };
  const ctx = { ...folders, settings: {}, log: () => {}, mb, wikimedia };
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 901, ...fifth() });
  await albumGroups({ settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, album }, { startWorker: () => {} });
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const open = async (use) => {
    const c = await openCatalogue(path.join(folders.dataFolder, "model"));
    try {
      return use(c);
    } finally {
      c.close();
    }
  };
  const work = await open((c) => {
    const { id } = c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").get();
    const composer = c.db.prepare("SELECT contributor_id AS id FROM credit WHERE target_id=? AND role='composer'").get(id).id;
    c.externalIdentity(composer, "musicbrainz", "artist", BEETHOVEN, { evidence: {} });
    if (identified) c.externalIdentity(id, "musicbrainz", "work", WORK, { evidence: {} });
    else c.db.prepare("UPDATE track_link SET evidence=json_set(evidence,'$.hints.workId',?)").run(WORK);
    if (title) new Metadata(c).manual(id, "title", title, { actor: "1" });
    return id;
  });
  const page = (key = `works/${work}`) => workPage({ dataFolder: folders.dataFolder, settings: {}, user: { id: 2, role: "user" }, hostFeatures: ["pages"], page: key });
  const run = () => runModelJobs(ctx, { budgetMs: 60_000 });
  const about = async () => (await page()).sections.find((section) => section.id === "about");
  return { work, net, run, open, page, about };
}

test("a work's page opens with its Wikipedia article, credited and linked, asked for once in the background", async (t) => {
  const { work, net, run, page, about } = await setup(t);
  assert.equal(await about(), undefined, "nothing until it was asked for");
  assert.equal(net.calls.length, 0, "a page never asks");
  await run();
  const main = await page();
  assert.deepEqual(pageProblems(main), []);
  assert.deepEqual(main.sections[0], {
    type: "text",
    id: "about",
    detail: "From Wikipedia, CC BY-SA 4.0",
    body: TEXT,
    more: { label: "More", destination: { type: "page", page: `works/${work}/about` } },
  });
  const more = await page(`works/${work}/about`);
  assert.deepEqual(pageProblems(more), []);
  assert.deepEqual(more.sections[0].more, { label: "Read on Wikipedia", destination: { type: "url", url: ARTICLE } });
  assert.equal(more.sections[0].body, TEXT);
  assert.deepEqual(more.sections[0].items.slice(-2), [
    { label: "Text", value: "The opening of “Symphony No. 5 (Beethoven)” on Wikipedia, by its contributors" },
    { label: "Licence", value: "CC BY-SA 4.0 (creativecommons.org/licenses/by-sa/4.0)" },
  ]);
  // One question for each service, which say who asks; then never again.
  assert.equal(net.calls.length, 2);
  assert.ok(net.calls.every((call) => /^AurralClassical\//.test(call.headers["User-Agent"])));
  assert.ok(new URLSearchParams(net.calls[0].body).get("query").includes(WORK));
  await run();
  assert.equal(net.calls.length, 2);
});

test("an editor's description comes before Wikipedia's, without its credit", async (t) => {
  const { work, run, open, about } = await setup(t);
  await run();
  await open((c) => new Metadata(c).manual(work, "description", "Our own words.", { actor: "1" }));
  assert.deepEqual(await about(), { type: "text", id: "about", body: "Our own words." });
});

for (const [name, answers] of Object.entries({
  "Wikidata knows no article": { rows: [] },
  "Wikidata gives it another composer": { rows: [linked({ composer: LISZT })] },
  "two items have its ID": { rows: [linked(), linked({ item: "http://www.wikidata.org/entity/Q6" })] },
  "the link leads on to an article about something else": { page: summary({ wikibase_item: "Q99" }) },
  "the article is a list of namesakes": { page: summary({ type: "disambiguation" }) },
  "the article is gone": { page: null },
  "it is an arrangement": { title: "Symphony No. 5 in C minor, Op. 67 (Arr. Liszt)" },
}))
  test(`no introduction when ${name}`, async (t) => {
    const { net, run, open, about } = await setup(t, answers);
    await run();
    assert.equal(await about(), undefined);
    assert.equal(await open((c) => worksToIntroduce(c).length), 0, "and it isn't asked about again");
    const asked = net.calls.length;
    await run();
    assert.equal(net.calls.length, asked);
  });

test("no answer: the work waits for a later run, and nothing is kept", async (t) => {
  const { net, run, open, about } = await setup(t);
  net.down = true;
  await run();
  assert.equal(await about(), undefined);
  assert.equal(await open((c) => worksToIntroduce(c).length), 1);
  // Not before an hour has passed.
  net.down = false;
  const asked = net.calls.length;
  await run();
  assert.equal(net.calls.length, asked);
  await open((c) => c.db.prepare("UPDATE model_job SET lease_until=lease_until-3700000 WHERE type='work_introductions'").run());
  await run();
  assert.equal((await about()).body, TEXT);
});

test("asked again under a new title, and after half a year; an article since gone goes from the page", async (t) => {
  const { work, net, run, open, about } = await setup(t);
  await run();
  await open((c) => {
    assert.equal(worksToIntroduce(c).length, 0);
    assert.equal(worksToIntroduce(c, Date.now() + 181 * 24 * 60 * 60 * 1000).length, 1);
    new Metadata(c).manual(work, "title", "Fifth Symphony", { actor: "1" });
    assert.equal(worksToIntroduce(c).length, 1);
  });
  net.page = null;
  await run();
  assert.equal(await about(), undefined);
});

const entry = (extra = {}) => ({
  id: WORK,
  title: "Sinfonie Nr. 5 c-Moll, op. 67",
  relations: [{ type: "composer", artist: { id: BEETHOVEN, name: "Ludwig van Beethoven" } }],
  ...extra,
});

test("a work with no ID of its own is known by its tracks' Work ID tags, when the entry is surely it", async (t) => {
  const { run, about } = await setup(t, {
    identified: false,
    entry: entry({ relations: [...entry().relations, { type: "parts", direction: "backward", work: { id: WORK } }] }),
  });
  await run();
  assert.equal((await about())?.body, TEXT);
});

test("whether a tagged entry is the work: the same composer, and the same number or title", () => {
  const beethoven = [{ name: "Ludwig van Beethoven", mbid: BEETHOVEN }];
  assert.ok(sameWork(entry(), "Symphony No. 5 in C minor, Op. 67", beethoven));
  assert.ok(!sameWork(entry(), "Symphony No. 6 in F major, Op. 68", beethoven), "another number");
  assert.ok(!sameWork(entry(), "Symphony No. 5", beethoven), "no number, and another title");
  assert.ok(sameWork(entry({ aliases: [{ name: "Symphony no. 5" }] }), "Symphony No. 5", beethoven), "one of its names");
  assert.ok(!sameWork(entry(), "Symphony No. 5 in C minor, Op. 67", [{ name: "Franz Liszt", mbid: LISZT }]), "Liszt's transcription");
});

test("a movement's entry stands for its work, but not for a set the work is in", () => {
  const title = "Symphony No. 5 in C minor, Op. 67";
  const part = (above) => entry({ id: "movement", title: `${title}: I. Allegro`, relations: [{ type: "parts", direction: "backward", work: { id: "above", title: above } }] });
  assert.equal(wholeWorkId(part("Symphony no. 5 in C minor, op. 67"), title), "above");
  assert.equal(wholeWorkId(part("The Nine Symphonies"), title), "movement");
  assert.equal(wholeWorkId(entry(), title), WORK);
});

test("an article about the set or the larger work isn't about its piece", () => {
  assert.ok(isPieceOf("Après un rêve, op. 7 no. 1", "Trois Mélodies, Op. 7 (Fauré)"));
  assert.ok(isPieceOf("Jesu, Joy of Man’s Desire, from BWV 147", "Herz und Mund und Tat und Leben, BWV 147"));
  assert.ok(!isPieceOf("10 Preludes, op. 23", "Preludes, Op. 23 (Rachmaninoff)"));
  assert.ok(!isPieceOf("Polonaise no. 6 in A‐flat major “Heroic”, op. 53", "Polonaise in A-flat major, Op. 53"));
  assert.ok(!isPieceOf("Four Dance Episodes from Rodeo", "Rodeo (ballet)"));
  assert.ok(!isPieceOf("Symphony no. 5 in C minor, op. 67", "Symphony No. 5 (Beethoven)"));
});

test("whose article it is: Wikidata's composer, else the surname in the text", () => {
  const strauss = [{ name: "Johann Strauss II", mbid: "" }];
  assert.ok(byComposer(strauss, [BEETHOVEN], { text: "A waltz by Johann Strauss II.", about: "" }));
  assert.ok(!byComposer(strauss, [], { text: "The ii chord.", about: "" }));
  assert.ok(!byComposer([{ name: "Franz Liszt", mbid: LISZT }], [BEETHOVEN], { text: "Transcribed by Franz Liszt.", about: "" }));
  assert.ok(byComposer([{ name: "Henryk Górecki", mbid: LISZT }], [], { text: "", about: "Symphony by Henryk Gorecki" }));
});
