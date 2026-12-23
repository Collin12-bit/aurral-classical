// A composer's periods: by birth year where that is safe, else by name.
import assert from "node:assert/strict";
import test from "node:test";
import { periodsOf } from "../src/model/periods.js";

const born = (year, died) => periodsOf({ name: "Someone", mbid: "00000000-0000-4000-8000-000000000001", life: { born: String(year), died: died ? String(died) : null } });

test("a birth year places a composer only where it is clear", () => {
  assert.deepEqual(born(1300), ["medieval"]);
  assert.deepEqual(born(1525), ["renaissance"]);
  assert.deepEqual(born(1685), ["baroque"]);
  assert.deepEqual(born(1732), ["classical"]);
  assert.deepEqual(born(1840), ["romantic"]);
  assert.deepEqual(born(1891), ["early-20th"]);
  assert.deepEqual(born(1937), ["contemporary"]);
  for (const between of [1390, 1575, 1715, 1770, 1872]) assert.deepEqual(born(between), [], String(between));
});

test("one born 1905 to 1919 is in both, unless they died before 1950", () => {
  assert.deepEqual(born(1908, 1975), ["early-20th", "contemporary"]);
  assert.deepEqual(born(1912), ["early-20th", "contemporary"]);
  assert.deepEqual(born(1911, 1940), ["early-20th"]);
});

test("those between periods go by their MusicBrainz ID, or by name without one", () => {
  const beethoven = "1f9df192-a621-4f54-8850-2c5373b7eac9";
  assert.deepEqual(periodsOf({ name: "Бетховен", mbid: beethoven, life: { born: "1770" } }), ["classical", "romantic"]);
  assert.deepEqual(periodsOf({ name: "Franz Schubert" }), ["classical", "romantic"], "not Romantic alone, as 1797 would say");
  assert.deepEqual(periodsOf({ name: "Pérotin" }), ["medieval"]);
  assert.deepEqual(periodsOf({ name: "Traditional" }), []);
  assert.deepEqual(periodsOf({}), []);
});
