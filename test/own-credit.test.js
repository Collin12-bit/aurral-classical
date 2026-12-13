// The plugin's own artist credit is read back as its settings write it.
import assert from "node:assert/strict";
import test from "node:test";
import "../src/model/runtime.js";
import { creditParts, creditedComposer, useOwnCredit } from "../src/model/own-credit.js";
import { composersOf } from "../src/model/credits.js";
import { performerNames } from "../src/model/contributors.js";

const GENERIC = /\s+[—–]\s+|\s*;\s*/;
const byrd = (artist) => ({ title: "Mass for Three Voices: Kyrie", album: "Renaissance", albumArtist: "Various Artists", artist });

test("own credit: the default order names the composer first, between em dashes", (t) => {
  t.after(() => useOwnCredit({}));
  useOwnCredit({});
  assert.equal(creditedComposer("William Byrd — Pro Cantione Antiqua — Bruno Turner"), "William Byrd");
  assert.deepEqual(composersOf(byrd("William Byrd — Pro Cantione Antiqua — Bruno Turner")), ["William Byrd"]);
});

test("own credit: a changed separator splits the credit and finds the composer", (t) => {
  t.after(() => useOwnCredit({}));
  useOwnCredit({ separator: "|" });
  const artist = "William Byrd | Pro Cantione Antiqua | Bruno Turner";
  assert.deepEqual(creditParts(artist, GENERIC), ["William Byrd", "Pro Cantione Antiqua", "Bruno Turner"]);
  assert.deepEqual(composersOf(byrd(artist)), ["William Byrd"]);
  assert.deepEqual(performerNames(byrd(artist), ["William Byrd"]), ["Pro Cantione Antiqua", "Bruno Turner"]);
});

test("own credit: composers last in the order are the last name; in the middle, no place is assumed", (t) => {
  t.after(() => useOwnCredit({}));
  useOwnCredit({ nameOrder: "soloists, ensembles, conductors, credited, composers" });
  assert.equal(creditedComposer("Pro Cantione Antiqua — Bruno Turner — William Byrd"), "William Byrd");
  assert.equal(creditedComposer("William Byrd — Pro Cantione Antiqua"), "Pro Cantione Antiqua");
  // "credited" goes last unless placed: the composer isn't certainly last.
  useOwnCredit({ nameOrder: "soloists, composers" });
  assert.equal(creditedComposer("Bruno Turner — William Byrd"), "");
  useOwnCredit({ nameOrder: "soloists, composers, ensembles" });
  assert.equal(creditedComposer("Bruno Turner — William Byrd — Pro Cantione Antiqua"), "");
  // Composers left out of the credit: none to find.
  useOwnCredit({ nameOrder: "soloists, ensembles" });
  assert.equal(creditedComposer("Bruno Turner — Pro Cantione Antiqua"), "");
  assert.deepEqual(composersOf(byrd("William Byrd — Pro Cantione Antiqua — Bruno Turner")), []);
});

test("own credit: settings that don't parse fall back to the defaults", (t) => {
  t.after(() => useOwnCredit({}));
  useOwnCredit({ nameOrder: "nonsense" });
  assert.equal(creditedComposer("William Byrd — Bruno Turner"), "William Byrd");
});
