// Aurral's albumGroups capability: the By work tab on a Library album.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { tagAlbum, fifth } from "./library-album.js";
import { TAB, albumGroups, openForPage, taggedPlaces, toAlbumGroups } from "../src/model/album-groups.js";
import { roman } from "../src/text.js";
import { runModelJobs } from "../src/model/runtime.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { reconcileAlbum, classify } from "../src/model/reconcile.js";
import { autoMatchTaggedWorks } from "../src/model/auto-match.js";
import { openDatabase } from "../src/model/database.js";
import { migrations } from "../src/model/schema.js";
import { catalogueInstance } from "../src/model/album-scan.js";

// Upstream's answer schema (backend/services/plugins/pluginAlbumGroups.ts,
// valibot), checked the same way: strings trimmed, then measured.
const MAX_TRACKS = 5000;
function upstreamProblems(answer) {
  if (answer === null) return [];
  const problems = [];
  const line = (value, where, { min = 0, max = 200, optional = true } = {}) => {
    if (value === undefined && optional) return;
    if (typeof value !== "string") return problems.push(`${where}: not a string`);
    const length = value.trim().length;
    if (length < min || length > max) problems.push(`${where}: length ${length}`);
  };
  line(answer?.tab, "tab", { min: 1, max: 30, optional: false });
  if (!Array.isArray(answer?.groups) || answer.groups.length > MAX_TRACKS) return [...problems, "groups"];
  answer.groups.forEach((group, g) => {
    line(group.label, `groups[${g}].label`);
    line(group.title, `groups[${g}].title`, { min: 1, optional: false });
    line(group.detail, `groups[${g}].detail`);
    if (!Array.isArray(group.tracks) || group.tracks.length < 1 || group.tracks.length > MAX_TRACKS) return problems.push(`groups[${g}].tracks`);
    group.tracks.forEach((track, t) => {
      const where = `groups[${g}].tracks[${t}]`;
      if (!Number.isInteger(track.trackId)) problems.push(`${where}.trackId`);
      line(track.title, `${where}.title`, { min: 1 });
      line(track.number, `${where}.number`, { max: 12 });
      line(track.artist, `${where}.artist`);
    });
  });
  return problems;
}

async function setup(t) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  // Identification finds nothing: no request leaves the test.
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null } };
  const started = [];
  const call = (album) =>
    albumGroups({ settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, album }, { startWorker: () => started.push(album.id) });
  const work = () => runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  const requests = () => fs.readdir(path.join(folders.dataFolder, "model", "requests")).catch(() => []);
  return { folders, ctx, call, work, started, requests };
}

test("By work: each work under its composer, movements numbered in Roman numerals and credited to the performers", async (t) => {
  const { folders, call, work, started } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 501, ...fifth() });
  // First open: nothing yet; the scan starts at once in the background.
  assert.equal(await call(album), null);
  assert.deepEqual(started, [501]);
  await work();
  const answer = await call(album);
  assert.deepEqual(upstreamProblems(answer), []);
  assert.equal(answer.tab, TAB);
  assert.deepEqual(answer.groups, [
    {
      label: "Ludwig van Beethoven",
      title: "Symphony No. 5 in C minor, Op. 67",
      tracks: [
        { trackId: album.tracks[0].id, title: "Allegro con brio", number: "I", artist: "Berliner Philharmoniker" },
        { trackId: album.tracks[1].id, title: "Andante con moto", number: "II", artist: "Berliner Philharmoniker" },
        { trackId: album.tracks[2].id, title: "Scherzo. Allegro", number: "III", artist: "Berliner Philharmoniker" },
        { trackId: album.tracks[3].id, title: "Allegro", number: "IV", artist: "Berliner Philharmoniker" },
      ],
    },
  ]);
  // Scanned and unchanged: no new scan is asked for.
  assert.deepEqual(started, [501]);
});

test("By work: two works on one album are two headings, in album order", async (t) => {
  const { folders, call, work } = await setup(t);
  const coriolan = "Coriolan Overture, Op. 62";
  const album = await tagAlbum(path.join(folders.libraryFolder, "two"), {
    id: 502,
    title: "Beethoven",
    artist: "Wiener Philharmoniker",
    tracks: [
      { title: coriolan, composer: ["Ludwig van Beethoven"], work: coriolan },
      ...fifth().tracks,
    ],
  });
  await call(album);
  await work();
  const answer = await call(album);
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(
    answer.groups.map((group) => [group.label, group.title, group.tracks.map((track) => track.number ?? "-").join(" ")]),
    [
      ["Ludwig van Beethoven", coriolan, ""],
      ["Ludwig van Beethoven", "Symphony No. 5 in C minor, Op. 67", "I II III IV"],
    ],
  );
  // A one-track piece keeps Aurral's own title and shows no number: on a
  // second disc its track number ("14") would read as a movement's.
  assert.deepEqual(answer.groups[0].tracks, [{ trackId: album.tracks[0].id, number: "", artist: "Wiener Philharmoniker" }]);
});

test("By work: an album that isn't classical has no By work tab", async (t) => {
  const { folders, call, work } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "pop"), {
    id: 503,
    title: "Random Access Memories",
    artist: "Daft Punk",
    tracks: ["Give Life Back to Music", "The Game of Love", "Giorgio by Moroder"].map((title) => ({ title, genres: ["Electronic"] })),
  });
  await call(album);
  await work();
  assert.equal(await call(album), null);
});

test("By work: a changed listing asks for a rescan and keeps showing the works it has", async (t) => {
  const { folders, call, work, started, requests } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 504, ...fifth() });
  await call(album);
  await work();
  started.length = 0;
  // Aurral renamed a track.
  const renamed = { ...album, tracks: album.tracks.map((track, i) => (i ? track : { ...track, title: `${track.title} (live)` })) };
  const answer = await call(renamed);
  assert.equal(answer.groups[0].tracks.length, 4);
  assert.deepEqual(started, [504]);
  assert.deepEqual(await requests(), ["album-504.json"]);
  await work();
  assert.deepEqual(await requests(), []);
  started.length = 0;
  await call(renamed);
  assert.deepEqual(started, []);
});

test("By work: tracks without a file, and albums with none, ask for nothing", async (t) => {
  const { folders, call, started, requests } = await setup(t);
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 505, ...fifth() });
  const missing = { ...album, tracks: album.tracks.map((track) => ({ ...track, path: null })) };
  assert.equal(await call(missing), null);
  assert.equal(await call({ id: 506, title: "Empty", tracks: [] }), null);
  assert.deepEqual(started, []);
  assert.deepEqual(await requests(), []);
});

test("By work: no catalogue, or one of another schema, is read as nothing and never created or upgraded", async (t) => {
  const { folders, call } = await setup(t);
  const model = path.join(folders.dataFolder, "model");
  assert.equal(await openForPage(model), null);
  await assert.rejects(fs.access(path.join(model, "classical.sqlite")));
  const { db } = await openDatabase(model, { migrations: migrations.filter((m) => m.version <= 5), maxVersion: 5 });
  db.close();
  const file = path.join(model, "classical.sqlite");
  const before = await fs.readFile(file);
  assert.equal(await openForPage(model), null);
  const album = await tagAlbum(path.join(folders.libraryFolder, "fifth"), { id: 507, ...fifth() });
  assert.equal(await call(album), null);
  assert.ok(before.equals(await fs.readFile(file)));
});

// --- the mapping on its own ---------------------------------------------------

const item = (trackId, extra = {}) => ({ trackId: String(trackId), title: `Movement ${trackId}`, performer: "Quartet", ...extra });
const albumOf = (...ids) => ({ id: 1, tracks: ids.map((id) => ({ id, title: `Track ${id}` })) });

test("mapping: only this album's tracks, each once, with integer ids", () => {
  const presentation = {
    groups: [
      { workId: "w1", title: "Quartet No. 1", composer: "Composer", movementCount: 2, items: [item(1, { movementNumbers: [1] }), item(99, { movementNumbers: [2] })] },
      { workId: "w2", title: "Quartet No. 2", composer: "Composer", movementCount: 1, items: [item(1), item("x"), item(2)] },
      { workId: "w3", title: "Gone", composer: "Composer", movementCount: 1, items: [item(98)] },
    ],
  };
  const answer = toAlbumGroups(presentation, albumOf(1, 2));
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(
    answer.groups.map((group) => [group.title, group.tracks.map((track) => track.trackId)]),
    [
      ["Quartet No. 1", [1]],
      ["Quartet No. 2", [2]],
    ],
  );
  // Track 99 isn't on the album; track 1 is still the work's first movement.
  assert.equal(answer.groups[0].tracks[0].number, "I");
  assert.equal(toAlbumGroups(presentation, albumOf(5)), null);
  assert.equal(toAlbumGroups(null, albumOf(1)), null);
});

test("mapping: Roman numerals only where every track of a work has its place in it", () => {
  assert.deepEqual([1, 4, 9, 14, 40, 90, 400, 1994].map(roman), ["I", "IV", "IX", "XIV", "XL", "XC", "CD", "MCMXCIV"]);
  const presentation = {
    groups: [
      { workId: "w", title: "Suite", composer: "Bach", movementCount: 6, missing: [{}, {}], items: [
        item(1, { title: "I. Prélude", movementNumbers: [1] }),
        item(2, { title: "II. Allemande / III. Courante", movementNumbers: [2, 3] }),
        item(3, { title: "VI. Gigue", movementNumbers: [6] }),
      ] },
      { workId: "v", title: "Partita", composer: "Bach", movementCount: 3, items: [item(4, { title: "I. Allemande", movementNumbers: [1] }), item(5, { title: "Corrente" })] },
      { title: "Encore", items: [item(6, { title: "Encore" }), item(7)] },
    ],
  };
  const answer = toAlbumGroups(presentation, albumOf(1, 2, 3, 4, 5, 6, 7));
  assert.deepEqual(upstreamProblems(answer), []);
  const [suite, partita, encore] = answer.groups;
  assert.deepEqual(suite.tracks.map((track) => [track.number, track.title]), [
    ["I", "Prélude"],
    ["II–III", "Allemande / Courante"],
    ["VI", "Gigue"],
  ]);
  assert.equal(suite.detail, "4 of 6 movements");
  assert.deepEqual(partita.tracks.map((track) => [track.number, track.title]), [
    ["", "I. Allemande"],
    ["", "Corrente"],
  ]);
  assert.equal(partita.detail, undefined);
  // Never Aurral's track number in its place: it would read as a movement's.
  assert.deepEqual(encore.tracks.map((track) => track.number), ["", ""]);
  // The tracks' titles never set a number on their own: here the model
  // agrees, so the count stays.
  const places = (title) => taggedPlaces(title)?.map((p) => `${p.n}${p.part}`) ?? null;
  assert.deepEqual(places("Suite: II. Allemande / III. Courante"), ["2", "3"]);
  assert.deepEqual(places("Requiem in D minor, K 626: III. Sequentia: Tuba mirum"), ["3"]);
  assert.deepEqual(places("Die Schöpfung Hob. XXI:2: Erster Teil. Ia. Einleitung. Die Vorstellung des Chaos"), ["1a"]);
  assert.deepEqual(places("Symphony no. 6 in F major, op. 68: V. Allegretto “Shepherds’ song: Cheerful and thankful feelings”"), ["5"]);
  assert.deepEqual(places("Symphony no. 45 in F‐sharp minor “Farewell”, Hob. I:45: I. Allegro assai"), ["1"]);
  assert.deepEqual(places("String Quintet no. 4 in G minor, K 516: 2. Minuetto. Allegretto"), ["2"]);
  assert.equal(places("Corrente"), null);
  assert.equal(places("Préludes, op. 28: no. 1 C-dur: Agitato"), null);
  assert.equal(places("Piano Sonata no. 6, op. 62: Modéré"), null);
  assert.equal(places("4 Impromptus, D.899 no. 3 in G‐flat major: Andante"), null);
  assert.equal(places("Serenade: Menuetto. Allegretto"), null);
  assert.equal(places("IIII. Not a numeral"), null);
  assert.equal(encore.label, undefined);
});

test("mapping: the tracks' own numerals win over a count that took sections for movements", () => {
  // MusicBrainz parts of a concerto's slow movement, catalogued as movements
  // of their own: seven in all, the finale seventh.
  const presentation = {
    groups: [
      { workId: "w", title: "Piano Concerto in F-sharp minor, op. 20", composer: "Scriabin", movementCount: 7, missing: [{}, {}, {}, {}], items: [
        item(1, { title: "Allegro", movementNumbers: [1] }),
        item(2, { title: "Andante", movementNumbers: [2] }),
        item(3, { title: "Allegro moderato", movementNumbers: [7] }),
      ] },
    ],
  };
  const album = { id: 1, tracks: [1, 2, 3].map((id, i) => ({ id, title: `Piano Concerto in F-sharp minor, op. 20: ${["I. Allegro", "II. Andante", "III. Allegro moderato"][i]}` })) };
  const answer = toAlbumGroups(presentation, album);
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(answer.groups[0].tracks.map((track) => [track.number, track.title]), [
    ["I", "Allegro"],
    ["II", "Andante"],
    ["III", "Allegro moderato"],
  ]);
  assert.equal(answer.groups[0].detail, undefined);
  // Without numerals in the titles the catalogue's places stand.
  const plain = toAlbumGroups(presentation, albumOf(1, 2, 3));
  assert.deepEqual(plain.groups[0].tracks.map((track) => track.number), ["I", "II", "VII"]);
  assert.equal(plain.groups[0].detail, "3 of 7 movements");
});

test("mapping: a movement in several tracks repeats its numeral; a part keeps its letter", () => {
  const titles = [
    "Symphony no. 9 in D minor, op. 125: III. Adagio molto e cantabile",
    "Symphony no. 9 in D minor, op. 125: IV. Presto",
    "Symphony no. 9 in D minor, op. 125: IV. “O Freunde, nicht diese Töne!”. Allegro assai",
  ];
  const presentation = { groups: [{ workId: "w", title: "Symphony no. 9", composer: "Beethoven", movementCount: 9, missing: [{}], items: [1, 2, 3].map((id) => item(id, { title: `Movement ${id}` })) }] };
  const answer = toAlbumGroups(presentation, { id: 1, tracks: titles.map((title, i) => ({ id: i + 1, title })) });
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(answer.groups[0].tracks.map((track) => track.number), ["III", "IV", "IV"]);
  const creation = ["Erster Teil. Ia. Einleitung", "Erster Teil. Ib. Rezitativ", "Erster Teil. II. Arie mit Chor"].map((t) => `Die Schöpfung Hob. XXI:2: ${t}`);
  const oratorio = toAlbumGroups({ groups: [{ workId: "c", title: "Die Schöpfung", movementCount: 3, items: [1, 2, 3].map((id) => item(id, { movementNumbers: [id] })) }] }, { id: 1, tracks: creation.map((title, i) => ({ id: i + 1, title })) });
  assert.deepEqual(oratorio.groups[0].tracks.map((track) => track.number), ["Ia", "Ib", "II"]);
  // A typo in a title doesn't override a catalogue that has the whole work.
  const quintet = ["I. Allegro", "II. Larghetto", "II. Minuetto", "IV. Allegretto con variazioni"].map((t) => `Clarinet Quintet in A major, K 581: ${t}`);
  const numbered = toAlbumGroups({ groups: [{ workId: "q", title: "Clarinet Quintet", movementCount: 4, items: [1, 2, 3, 4].map((id) => item(id, { movementNumbers: [id] })) }] }, { id: 1, tracks: quintet.map((title, i) => ({ id: i + 1, title })) });
  assert.deepEqual(numbered.groups[0].tracks.map((track) => track.number), ["I", "II", "III", "IV"]);
});

test("mapping: a selection the catalogue counts in album order keeps the titles' own numbers", () => {
  const titles = ["Symphony", "2. Air: “Ev’ry Valley”", "3. Chorus: “And The Glory Of The Lord”", "5. Air: “But who may abide”"].map((t) => `Messiah, HWV 56, part I: ${t}`);
  const presentation = { groups: [{ workId: "m", title: "Messiah", movementCount: 4, items: [1, 2, 3, 4].map((id) => item(id, { movementNumbers: [id] })) }] };
  const answer = toAlbumGroups(presentation, { id: 1, tracks: titles.map((title, i) => ({ id: i + 1, title })) });
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(answer.groups[0].tracks.map((track) => track.number), ["", "II", "III", "V"]);
});

test("mapping: places that are only this album's order give way to the titles' numbers", () => {
  // Works the catalogue knows only from this box set: its movements are the
  // album's own tracks, counted 1, 2 in album order.
  const presentation = {
    groups: [
      { workId: "swan", title: "Le Carnaval des animaux", movementCount: 2, items: [item(1, { title: "XIII. Le Cygne", movementNumbers: [1] })] },
      { workId: "op45", title: "Cello Sonata no. 1, op. 45", movementCount: 2, items: [item(2, { title: "I. Allegro vivace", movementNumbers: [1] })] },
      { workId: "x", title: "Something else", movementCount: 1, items: [item(3)] },
      { workId: "op45", title: "Cello Sonata no. 1, op. 45", movementCount: 2, items: [item(4, { title: "III. Allegro assai", movementNumbers: [2] })] },
      { workId: "op34", title: "6 Gesänge, op. 34", movementCount: 2, items: [item(5, { title: "Auf Flügeln", movementNumbers: [1] }), item(6, { title: "Suleika", movementNumbers: [2] })] },
      { workId: "op60", title: "12 Romances, op. 60", movementCount: 2, items: [item(7, { title: "No. 6: Sleepless Nights", movementNumbers: [1] }), item(8, { title: "No. 9. Night", movementNumbers: [2] })] },
      { workId: "op21", title: "12 Romances, op. 21", movementCount: 2, items: [item(9, { title: "no. 7 “How Fair This Spot”", movementNumbers: [1] })] },
      { workId: "untitled", title: "Concerto", movementCount: 3, items: [10, 11].map((id, i) => item(id, { title: ["Largo", "Allegretto"][i], movementNumbers: [i + 1] })) },
      { workId: "swan", title: "Le Carnaval des animaux", movementCount: 2, items: [item(12, { title: "XIII. Le Cygne", movementNumbers: [2] })] },
      { workId: "untitled", title: "Concerto", movementCount: 3, items: [item(13, { title: "Allegretto", movementNumbers: [3] })] },
    ],
  };
  const own = { 5: "Auf Flügeln des Gesanges, Op.34, No.2", 6: "Suleika, Op.34/4" };
  const album = { id: 1, tracks: Array.from({ length: 13 }, (_, i) => ({ id: i + 1, title: own[i + 1] ?? `Track ${i + 1}` })) };
  const answer = toAlbumGroups(presentation, album);
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(
    answer.groups.map((group) => group.tracks.map((track) => [track.number, track.title ?? null])),
    [
      [["XIII", "Le Cygne"]],
      [["I", "Allegro vivace"]],
      [["", "Movement 3"]],
      [["III", "Allegro assai"]],
      [["II", "Auf Flügeln"], ["IV", "Suleika"]],
      [["VI", "Sleepless Nights"], ["IX", "Night"]],
      [["VII", "no. 7 “How Fair This Spot”"]],
      [["", "Largo"], ["", "Allegretto"]],
      [["XIII", "Le Cygne"]],
      [["", "Allegretto"]],
    ],
  );
});

test("mapping: named sections beside numbered variations add no number", () => {
  const rhapsody = ["Introduction: Allegro vivace / I. (Precedente)", "Theme: L'istesso tempo / II. L'istesso tempo / III. Più vivo", "IV. Meno mosso", "V. Agitato / Intermezzo: A tempo rubato / VI. Andante", "VII. Più mosso / Coda: Andante", "Thema: Andante"].map((t) => `Rhapsody, op. 43: ${t}`);
  const known = [[1, 2], [3, 4, 5], [6], [7, 8, 9], [10, 11], [12]];
  const presentation = { groups: [{ workId: "r", title: "Rhapsody, op. 43", movementCount: 12, items: known.map((numbers, i) => item(i + 1, { title: `Part ${i + 1}`, movementNumbers: numbers })) }] };
  const answer = toAlbumGroups(presentation, { id: 1, tracks: rhapsody.map((title, i) => ({ id: i + 1, title })) });
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(answer.groups[0].tracks.map((track) => track.number), ["I", "II–III", "IV", "V–VI", "VII", ""]);
  // "Introduction and Rondo capriccioso" is a work's name, not a section.
  assert.deepEqual(taggedPlaces("Introduction and Rondo capriccioso, op. 28: I. Andante"), [{ n: 1, part: "" }]);
  // Variations named "Var. 1": the theme, then I, II.
  const twinkle = ["Tema", "Var. 1", "Var. 2"];
  const ah = { groups: [{ workId: "a", title: "12 Variations on “Ah, vous dirai-je, maman”", movementCount: 3, items: [1, 2, 3].map((id) => item(id, { title: twinkle[id - 1], movementNumbers: [id] })) }] };
  assert.deepEqual(toAlbumGroups(ah, { id: 1, tracks: twinkle.map((title, i) => ({ id: i + 1, title })) }).groups[0].tracks.map((track) => track.number), ["", "I", "II"]);
  // A ballet numbering its pieces: "No. 12a" is XIIa, and a variation inside
  // the Pas de deux is no number of the ballet's.
  const ballet = ["Miniature Overture", "Act I: No. 1, The Decoration of the Christmas Tree", "Act II: No. 12a, Divertissement. Chocolate", "Act II: No. 14, Pas de deux", "Act II: Variation I. Tarantella"].map((t) => `The Nutcracker, Op. 71, ${t}`);
  const nutcracker = { groups: [{ workId: "n", title: "The Nutcracker, Op. 71", movementCount: 5, items: [1, 2, 3, 4, 5].map((id) => item(id, { title: `Part ${id}`, movementNumbers: [id] })) }] };
  assert.deepEqual(toAlbumGroups(nutcracker, { id: 1, tracks: ballet.map((title, i) => ({ id: i + 1, title })) }).groups[0].tracks.map((track) => track.number), ["", "I", "XIIa", "XIV", ""]);
  // Chopin variations with the theme on its own track: the titles' numbers,
  // as they're tagged (here "XII" where XXII was meant).
  const chopin = ["Theme: Largo", "XIX. Allegro vivace", "XXI. Andante", "XII. Maestoso"].map((t) => `Variations on a Theme of Chopin, op. 22: ${t}`);
  const variations = { groups: [{ workId: "c", title: "Variations on a Theme of Chopin, op. 22", movementCount: 4, items: [1, 2, 3, 4].map((id) => item(id, { title: `Part ${id}`, movementNumbers: [id] })) }] };
  const shown = toAlbumGroups(variations, { id: 1, tracks: chopin.map((title, i) => ({ id: i + 1, title })) });
  assert.deepEqual(shown.groups[0].tracks.map((track) => track.number), ["", "XIX", "XXI", "XII"]);
});

test("mapping: a work on one track shows no number, one movement of a larger work shows its own", () => {
  const presentation = {
    groups: [
      { workId: "s", title: "Piano Sonata no. 6, op. 62", composer: "Scriabin", movementCount: 1, items: [item(14, { title: "Modéré" })] },
      { title: "Sonate-fantaisie", items: [item(15)] },
      { workId: "c", title: "Cello Concerto", composer: "Elgar", movementCount: 4, missing: [{}, {}, {}], items: [item(16, { title: "Adagio", movementNumbers: [3] })] },
    ],
  };
  const answer = toAlbumGroups(presentation, { id: 1, tracks: [14, 15, 16].map((id) => ({ id, title: `Track ${id}`, discNumber: 2, trackNumber: id })) });
  assert.deepEqual(upstreamProblems(answer), []);
  assert.deepEqual(answer.groups.map((group) => group.tracks[0].number), ["", "", "III"]);
});

test("mapping: long names are cut to upstream's limits and blank ones fall back", () => {
  const long = "Grande ".repeat(60);
  const presentation = {
    groups: [
      { workId: "w", title: long, composer: `  ${long}  `, movementCount: 1, items: [item(1, { title: long, performer: long })] },
      { workId: "v", title: "   ", composer: "", movementCount: 1, items: [item(2, { title: "Only movement" })] },
      { workId: "u", title: "", composer: "", movementCount: 1, items: [item(3, { title: "" })] },
    ],
  };
  const answer = toAlbumGroups(presentation, albumOf(1, 2, 3));
  assert.deepEqual(upstreamProblems(answer), []);
  const [first, second, third] = answer.groups;
  assert.ok(first.title.length <= 200 && first.label.length <= 200 && first.tracks[0].title.length <= 200 && first.tracks[0].artist.length <= 200);
  assert.equal(first.title, first.title.trim());
  assert.equal(second.title, "Only movement");
  assert.equal(third.title, "Untitled work");
  assert.equal(third.tracks[0].title, undefined);
});

test("mapping: a box set past upstream's 5000 tracks is cut at 5000", () => {
  const ids = Array.from({ length: 5100 }, (_, i) => i + 1);
  const presentation = { groups: ids.map((id) => ({ title: `Piece ${id}`, items: [item(id)] })) };
  const answer = toAlbumGroups(presentation, albumOf(...ids));
  assert.deepEqual(upstreamProblems(answer), []);
  assert.equal(answer.groups.reduce((n, group) => n + group.tracks.length, 0), 5000);
});

// --- time ---------------------------------------------------------------------

test("perf: a 1200-track box set answers well inside upstream's 5 seconds", async (t) => {
  const { folders, call } = await setup(t);
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  const instance = catalogueInstance(c);
  const albumId = "box";
  const movements = ["I. Allegro", "II. Adagio", "III. Menuetto", "IV. Presto"];
  const tracks = [];
  for (let w = 0; w < 300; w++)
    for (const [m, movement] of movements.entries()) {
      const n = w * 4 + m;
      tracks.push({
        coreId: String(n + 1),
        fileId: `box:${n}`,
        path: `/library/box/${n}.flac`,
        size: 1000,
        durationMs: 60_000,
        fingerprint: `audio-sha256-v2:box-${n}`,
        albumId,
        hints: { title: `String Quartet No. ${w + 1}: ${movement}`, album: "Complete Quartets", albumArtist: "Quartet", artist: "Quartet", composer: ["Joseph Haydn"], genres: ["Classical"], work: `String Quartet No. ${w + 1}`, trackNumber: n + 1, discNumber: 1 },
      });
    }
  const rows = reconcileAlbum(c, { instanceId: instance.id, epoch: instance.epoch, albumId, tracks });
  for (const row of rows) classify(c, row.id, row.hints);
  autoMatchTaggedWorks(c, { albumId, actor: "test" });
  // As a finished scan leaves it, so the page asks for nothing.
  const album = { id: albumId, title: "Complete Quartets", tracks: tracks.map((track) => ({ id: Number(track.coreId), path: track.path, title: track.hints.title, trackNumber: track.hints.trackNumber, discNumber: 1, durationMs: 60_000 })) };
  const { albumFiles, albumSignature } = await import("../src/model/album-scan.js");
  c.db.prepare("INSERT INTO album_source(album_id,files,signature,scanned_at) VALUES (?,?,?,?)").run(albumId, "[]", albumSignature(albumFiles(album)), Date.now());
  c.close();
  const started = performance.now();
  const answer = await call(album);
  const elapsed = performance.now() - started;
  assert.deepEqual(upstreamProblems(answer), []);
  assert.equal(answer.groups.length, 300);
  assert.ok(answer.groups.every((group) => group.tracks.map((track) => track.number).join(" ") === "I II III IV"));
  assert.ok(elapsed < 2000, `${Math.round(elapsed)} ms`);
});
