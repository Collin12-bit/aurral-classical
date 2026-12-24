// One composer under two spellings ("Sergei Rachmaninov" on one album,
// "Sergei Rachmaninoff" on another) is one composer, and their works are
// one work each: never two pages for one concerto.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders, emptyMusicBrainz } from "./helpers.js";
import { tagAlbum } from "./library-album.js";
import plugin, { waitForModel } from "../src/index.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { spellingsAgree } from "../src/model/matching/names.js";

const ADMIN = { id: 1, username: "admin", role: "admin" };
const SECOND = "Piano Concerto No. 2 in C minor, Op. 18";
const MOVEMENTS = ["Moderato", "Adagio sostenuto", "Allegro scherzando"];

const concerto = (composer, artist, title = SECOND) => ({
  title: `Rachmaninoff: ${title}`,
  artist,
  tracks: MOVEMENTS.map((movement, i) => ({ title: `${title}: ${["I", "II", "III"][i]}. ${movement}`, composer: [composer], work: title })),
});

async function library(t, albums) {
  const folders = await tempFolders();
  t.after(async () => {
    await waitForModel();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const base = { settings: { mbMirror: await emptyMusicBrainz(t) }, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder };
  for (const [i, album] of albums.entries()) {
    const tagged = await tagAlbum(path.join(folders.libraryFolder, `album-${i}`), { id: 1200 + i, ...album });
    await plugin.albumGroups({ ...base, user: ADMIN, album: tagged });
    await waitForModel();
  }
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  try {
    const name = (id, field) =>
      c.db
        .prepare("SELECT json_extract(a.value,'$') AS v FROM metadata_target m JOIN field_resolution f ON f.target_id=m.id AND f.field=? JOIN assertion a ON a.id=f.assertion_id WHERE m.entity_id=?")
        .get(field, id)?.v;
    const composers = c.db
      .prepare("SELECT DISTINCT k.contributor_id AS id FROM credit k JOIN entity e ON e.id=k.contributor_id AND e.deleted_at IS NULL WHERE k.role='composer' AND k.state='active'")
      .all()
      .map((row) => name(row.id, "name"));
    const works = c.db
      .prepare("SELECT e.id,(SELECT count(DISTINCT performance_work_id) FROM realization r WHERE r.work_id=e.id) AS n FROM entity e WHERE e.kind='work' AND e.deleted_at IS NULL")
      .all()
      .map((row) => [name(row.id, "title"), row.n]);
    return { composers, works };
  } finally {
    c.close();
  }
}

test("two spellings of one composer are one composer, with one work for both albums", async (t) => {
  const { composers, works } = await library(t, [concerto("Sergei Rachmaninoff", "Krystian Zimerman"), concerto("Sergei Rachmaninov", "Yuja Wang")]);
  assert.deepEqual(composers, ["Sergei Rachmaninoff"]);
  assert.equal(works.length, 1);
  assert.equal(works[0][1], 2, "both recordings on one work");
});

test("a bare surname is the one composer it names", async (t) => {
  const { composers, works } = await library(t, [concerto("Sergei Rachmaninoff", "Krystian Zimerman"), concerto("Rachmaninoff", "Yuja Wang")]);
  assert.deepEqual(composers, ["Sergei Rachmaninoff"]);
  assert.equal(works.length, 1);
});

test("spellings: transliterations agree; different people with one surname don't", () => {
  for (const [a, b] of [
    ["Sergei Rachmaninov", "Sergei Rachmaninoff"],
    ["Peter Ilich Tchaikovsky", "Pyotr Tchaikovsky"],
    ["Pyotr Ilyich Tchaikovsky", "Peter Tschaikowsky"],
    ["Antonín Dvořák", "Antonin Dvorak"],
    ["Chopin", "Frédéric Chopin"],
    ["Frédéric Chopin", "Fryderyk Chopin"],
    ["Pyotr Ilyich Tchaikovsky", "Peter Ilich Tchaikovsky"],
  ])
    assert.ok(spellingsAgree(a, b), `${a} / ${b}`);
  for (const [a, b] of [
    ["Johann Sebastian Bach", "Johann Christian Bach"],
    ["Clara Schumann", "Robert Schumann"],
    ["Johann Strauss II", "Johann Strauss"],
    ["Josef Strauss", "Richard Strauss"],
    ["Wolfgang Amadeus Mozart", "Franz Xaver Wolfgang Mozart"],
    ["Robert Schumann", "William Schuman"],
    ["Johann Christoph Friedrich Bach", "Johann Christian Bach"],
    ["Carl Philipp Emanuel Bach", "Johann Christian Bach"],
    ["Joseph Haydn", "Johann Michael Haydn"],
    ["J. S. Bach", "Johann Sebastian Bach"],
  ])
    assert.ok(!spellingsAgree(a, b), `${a} / ${b}`);
});

test("namesakes stay apart: Clara and Robert Schumann", async (t) => {
  const lied = (composer, opus) => ({
    title: "Lieder",
    artist: "Dietrich Fischer-Dieskau",
    tracks: ["In der Fremde", "Intermezzo"].map((song, i) => ({ title: `Liederkreis, Op. ${opus}: ${["I", "II"][i]}. ${song}`, composer: [composer], work: `Liederkreis, Op. ${opus}` })),
  });
  const { composers } = await library(t, [lied("Robert Schumann", 39), lied("Clara Schumann", 13)]);
  assert.deepEqual(composers.sort(), ["Clara Schumann", "Robert Schumann"]);
});

test("a whole work in one track joins the same work with movements, under another spelling", async (t) => {
  const PAGANINI = "Rhapsody on a Theme of Paganini, Op. 43";
  const whole = {
    title: "Rachmaninov: Rhapsody",
    artist: "Moscow State Symphony Orchestra",
    tracks: [
      { title: PAGANINI, composer: ["Sergei Rachmaninov"] },
      { title: "Vocalise, Op. 34 No. 14", composer: ["Sergei Rachmaninov"] },
    ],
  };
  const parts = {
    title: "Rachmaninoff: Rhapsody",
    artist: "Yuja Wang",
    tracks: ["Introduction: Allegro vivace", "Variation I", "Variation II"].map((part) => ({
      title: `${PAGANINI}: ${part}`,
      composer: ["Sergei Rachmaninoff"],
      work: PAGANINI,
    })),
  };
  const { works } = await library(t, [whole, parts]);
  const rhapsody = works.filter(([title]) => /paganini/i.test(title));
  assert.equal(rhapsody.length, 1, JSON.stringify(works));
  assert.equal(rhapsody[0][1], 2, "both recordings on one work");
});
