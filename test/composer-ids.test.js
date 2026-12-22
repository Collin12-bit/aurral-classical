// Who a composer is on MusicBrainz: from a work's own entry, else by name.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { tempFolders } from "./helpers.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";
import { findComposer, identifyComposers } from "../src/model/composer-ids.js";

const asks = (artists) => ({ query: async () => artists && { artists } });
const person = (id, name, extra = {}) => ({ id, name, type: "Person", ...extra });

test("a composer found by name: exactly it, who composes, and only one", async () => {
  assert.equal(await findComposer(asks([person("a", "Joachim Raff", { disambiguation: "composer" }), person("b", "Joachim Raffin")]), "Joachim Raff"), "a");
  assert.equal(await findComposer(asks([person("a", "Frank Martin", { disambiguation: "Swiss composer" }), person("b", "Frank Martin", { disambiguation: "rock drummer" })]), "Frank Martin"), "a");
  assert.equal(await findComposer(asks([person("a", "Frank Martin", { disambiguation: "composer" }), person("b", "Frank Martin", { disambiguation: "film composer" })]), "Frank Martin"), null);
  assert.equal(await findComposer(asks([person("a", "Cesar Kjui", { aliases: [{ name: "César Cui" }] })]), "Cesar Cui"), "a");
  assert.equal(await findComposer(asks([person("a", "Jack Perla", { disambiguation: "rapper" })]), "Jack Perla"), null);
  assert.equal(await findComposer(asks([{ ...person("a", "William Byrd"), type: "Group" }]), "William Byrd"), null);
  assert.equal(await findComposer(asks([]), "Nobody Known"), null);
  assert.equal(await findComposer(asks(null), "Joachim Raff"), undefined, "no answer");
});

test("a work's entry gives its composer their ID, or shows two records to be one person", async (t) => {
  const folders = await tempFolders();
  const c = await openCatalogue(folders.dataFolder);
  t.after(async () => {
    c.close();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const metadata = new Metadata(c);
  const make = (kind, field, name) => {
    const id = c.createEntity(kind);
    metadata.derived(id, field, name);
    return id;
  };
  const compose = (work, by) => c.credit(work, by, "composer", { position: 1, source: "derived" });
  const [op9, op10] = ["Nocturnes, Op. 9", "Études, Op. 10"].map((title) => make("work", "title", title));
  const [first, second] = ["Fryderyk Chopin", "Frédéric Chopin"].map((name) => make("person", "name", name));
  compose(op9, first);
  compose(op10, second);
  const entry = (artist) => ({ id: "work", relations: [{ type: "composer", artist }] });
  const chopin = person("chopin", "Frédéric Chopin", { aliases: [{ name: "Fryderyk Chopin" }] });
  const idOf = (id) => c.db.prepare("SELECT record_id AS id FROM external_identity WHERE entity_id=? AND state='active'").get(id)?.id;
  assert.equal(identifyComposers(c, op9, entry(person("liszt", "Franz Liszt")), "x"), 0, "someone else's name");
  assert.equal(identifyComposers(c, op9, entry(chopin), "x"), 1);
  assert.equal(idOf(first), "chopin");
  const [quartet, cui] = [make("work", "title", "String Quartet No. 4"), make("person", "name", "César Cui")];
  compose(quartet, cui);
  assert.equal(identifyComposers(c, quartet, entry(person("cui", "Цезарь Антонович Кюи", { "sort-name": "Cui, César" })), "x"), 1);
  assert.equal(identifyComposers(c, op10, entry(chopin), "x"), 1);
  assert.equal(c.db.prepare("SELECT contributor_id AS id FROM credit WHERE target_id=? AND state='active'").get(op10).id, first);
});
