import { test } from "node:test";
import assert from "node:assert/strict";
import { clean, escapeRegex, fromRoman, plainWords, plural, roman, withoutAccents } from "../src/text.js";

test("two spellings of a name read as the same words", () => {
  assert.equal(plainWords("  Antonín  DVOŘÁK! "), "antonin dvorak");
  assert.equal(plainWords("Saint-Saëns, Camille"), "saint saens camille");
  // Decomposed, as a Mac writes file names.
  assert.equal(plainWords("Dvor\u030Ca\u0301k"), plainWords("Dvořák"));
  assert.equal(plainWords("Шостакович"), "шостакович", "other alphabets stay as they are");
  assert.equal(withoutAccents("Frühling"), "Fruhling");
  assert.equal(clean("  Op.  9 \n no. 2 "), "Op. 9 no. 2");
  for (const nothing of [null, undefined, ""]) assert.deepEqual([clean(nothing), withoutAccents(nothing), plainWords(nothing)], ["", "", ""]);
});

test("Roman numerals both ways, in either case", () => {
  for (let n = 1; n <= 200; n++) {
    assert.equal(fromRoman(roman(n)), n);
    assert.equal(fromRoman(roman(n).toLowerCase()), n);
  }
  assert.equal(roman(1949), "MCMXLIX");
  assert.equal(fromRoman("IIII"), 4, "as some old scores have it");
});

test("counts and patterns", () => {
  assert.deepEqual([plural(1, "track"), plural(0, "track"), plural(2, "entry", "entries")], ["1 track", "0 tracks", "2 entries"]);
  assert.ok(new RegExp(escapeRegex("R.E.M. (a+b)")).test("R.E.M. (a+b)"));
  assert.ok(!new RegExp(escapeRegex("R.E.M.")).test("RxExMx"));
});
