// What a work's title says of it: catalogue numbers, key, nickname and form,
// read when they are shown; and the numbers that aren't catalogue numbers.
import assert from "node:assert/strict";
import test from "node:test";
import { catalogueNumber } from "../src/works.js";
import { catalogueSubject } from "../src/model/matching/titles.js";
import { artistCredits } from "../src/model/credits.js";
import { factsIn, workFacts } from "../src/model/work-facts.js";
import { catalogueKeys } from "../src/search/normalize.js";

test("catalogue numbers, key and nickname, however a title writes them", () => {
  const read = (title) => {
    const { catalogue, key, nickname } = factsIn(title);
    return [catalogue.join(", "), key, nickname];
  };
  const cases = {
    'Piano Sonata no. 14 in C-sharp minor, op. 27 no. 2 "Moonlight"': ["Op. 27 No. 2", "C-sharp minor", "Moonlight"],
    "Symphony No. 3 in E♭ major, Op. 55 „Eroica“": ["Op. 55", "E-flat major", "Eroica"],
    "Impromptu in G flat major, Op. 90 No. 3, D. 899": ["Op. 90 No. 3, D. 899", "G-flat major", ""],
    "Lullaby, Opus 16 Nr. 1": ["Op. 16 No. 1", "", ""],
    "Prelude and Fugue in A Minor, S. 543bis": ["S. 543bis", "A minor", ""],
    "Boléro, M. 81": ["M. 81", "", ""],
    "Symphony No. 5 in E minor, Op. 64, TH 29": ["Op. 64, TH 29", "E minor", ""],
    '"Die Lotosblume", Op. 25, No. 7': ["Op. 25 No. 7", "", ""],
    "La mer": ["", "", ""],
    "": ["", "", ""],
  };
  for (const [title, facts] of Object.entries(cases)) assert.deepEqual(read(title), facts, title);
});

test("what the catalogue holds for a work comes before what its title says", () => {
  const title = "Piano Sonata No. 8 in C minor, Op. 13";
  assert.deepEqual(workFacts(title), { catalogue: ["Op. 13"], key: "C minor", nickname: "", form: "Sonatas" });
  assert.deepEqual(workFacts(title, { catalogue: ["Hess 1"], key: "C-Moll", nickname: "Pathétique", form: "Ballet" }), {
    catalogue: ["Hess 1"],
    key: "C-Moll",
    nickname: "Pathétique",
    form: "Ballets",
  });
});

test("a key and the next movement's number aren't one of Schubert's", () => {
  for (const title of ["Symphony No. 104 in D: 2. Andante", "Suite in D 2. Air", "Trio in D, 3. Satz", "Sonata in D - 1. Allegro"]) {
    assert.equal(catalogueNumber(title), "", title);
    assert.equal(catalogueSubject(title), "", title);
    assert.deepEqual(catalogueKeys(title), [], title);
  }
  for (const [title, number] of [["Sonata in D, D. 850", "850"], ["Piano Sonata in D 850", "850"], ["Sonata in D, D 53: II. Con moto", "53"], ["Impromptus, D 90", "90"]]) {
    assert.equal(catalogueNumber(title), `D ${number}`, title);
    assert.equal(catalogueSubject(title), `cat:d:${number}`, title);
    assert.deepEqual(catalogueKeys(title).map(({ key }) => key), [`d:${number}`], title);
  }
});

test("a catalogue tied to one composer says who wrote a track", () => {
  const said = (artist, title) => artistCredits({ artist, title, albumArtist: "" })?.evidence.includes("catalogue number") ?? false;
  assert.ok(said("Johann Sebastian Bach; English Concert", "Orchestral Suite No. 3, BWV 1068: II. Air"));
  assert.ok(said("Maurice Ravel; Boston Symphony Orchestra", "Boléro, M. 81"));
  assert.ok(said("Dieterich Buxtehude; Ton Koopman & Amsterdam Baroque Orchestra", "Prelude, BuxWV 137"));
  assert.ok(!said("Maurice Ravel; Boston Symphony Orchestra", "Boléro"));
  assert.ok(!said("Franz Schubert; Vienna Philharmonic", "Symphony in D: 2. Andante"));
});
