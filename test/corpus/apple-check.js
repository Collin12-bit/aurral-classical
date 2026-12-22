// Holds the line on the real releases in test/corpus/apple: an album whose
// blocks match Apple Music Classical's today must keep matching, no album may
// have fewer tracks in a work, no album's rows may read less like Apple's, and
// no album may gain a false join (two neighbouring tracks put in one block
// that Apple shows apart: an incorrect automatic match). Rows are compared only
// while as many tracks are in a work as before: an unmatched album's rows show
// its own titles, so matching it can change how they read. To save an
// improvement, update test/corpus/apple-baseline.json by hand.
// Six "messy" albums have false joins that are not: Apple's own data gives one
// movement of a symphony or quartet the whole title as its composer
// ("J. Haydn: Symphony in E-Flat"), and so shows it apart from the rest.
// "Rows read like Apple's" compares wording. Tracks filed on one movement all
// show that movement's name, whichever album gave it ("VI. Gigue" for "Gigue",
// "Mild und leise" without its singer), so filing more of them can lower it;
// check that every changed row still names the same movement before saving.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { baselineFile, scoreApple, summary } from "./apple.js";

// One tagging style; test/corpus-apple-*.test.js each run one, side by side.
export function checkStyle(style) {
  test(`corpus (${style}): real releases group no worse than the saved baseline`, async () => {
    const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
    const results = await scoreApple(undefined, [style]);
    const worse = [];
    let better = 0;
    for (const [style, albums] of Object.entries(baseline).filter(([name]) => name in results))
      for (const [id, before] of Object.entries(albums)) {
        const now = results[style]?.[id];
        if (!now) continue;
        if (before.grouping && !now.grouping) worse.push(`${style} ${id}: blocks no longer match Apple's`);
        if (before.matched != null && now.matched < before.matched)
          worse.push(`${style} ${id}: tracks in a work ${before.matched} -> ${now.matched}`);
        const sameMatch = before.matched == null || now.matched === before.matched;
        if (sameMatch && now.parts < before.parts) worse.push(`${style} ${id}: rows read like Apple's ${before.parts} -> ${now.parts}`);
        if (before.falseJoins != null && now.falseJoins > before.falseJoins)
          worse.push(`${style} ${id}: false joins ${before.falseJoins} -> ${now.falseJoins}`);
        if ((!before.grouping && now.grouping) || now.matched > (before.matched ?? 1) || (sameMatch && now.parts > before.parts) || now.falseJoins < (before.falseJoins ?? 0)) better++;
      }
    if (better) console.log(`${better} album results improved; save them with --update-baseline.\n${summary(results).join("\n")}`);
    assert.deepEqual(worse, []);
  });
}
