import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

// The parts of matching, each built only on those before it, so a rule's
// file says what it can depend on (AGENTS.md lists them).
const ORDER = ["titles", "names", "movements", "arrangements", "groups", "filing", "merges", "works", "repairs", "recordings", "tidy"];

test("the parts of matching only use the parts before them", async () => {
  const folder = new URL("../src/model/matching/", import.meta.url);
  assert.deepEqual((await fs.readdir(folder)).sort(), ORDER.map((name) => `${name}.js`).sort());
  for (const [at, name] of ORDER.entries()) {
    const source = await fs.readFile(new URL(`${name}.js`, folder), "utf8");
    const used = [...source.matchAll(/ from "\.\/(\w+)\.js"/g)].map((match) => match[1]);
    assert.deepEqual(used.filter((other) => !(ORDER.indexOf(other) >= 0 && ORDER.indexOf(other) < at)), [], name);
    assert.ok(!source.includes('from "../auto-match.js"'), name);
  }
});
