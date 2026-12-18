// identifyTrack when MusicBrainz has no work for a WORK ID tag, or doesn't answer.
import assert from "node:assert/strict";
import test from "node:test";
import { identifyTrack } from "../src/model/runtime.js";

const ctxWith = (lastResult) => ({
  mb: {
    lastResult: "ok",
    async get() {
      this.lastResult = lastResult;
      return null;
    },
  },
  resolver: { resolve: async () => null },
});

test("identifyTrack: a work MusicBrainz no longer has is no match", async () => {
  const hints = { workId: "00000000-0000-0000-0000-000000000000", title: "Sextet: IV. Allegro vivace", composer: ["Felix Mendelssohn"] };
  assert.equal(await identifyTrack(ctxWith("missing"), hints), null);
});

test("identifyTrack: a work MusicBrainz didn't answer for is tried again later", async () => {
  const hints = { workId: "00000000-0000-0000-0000-000000000000", title: "Sextet: IV. Allegro vivace", composer: ["Felix Mendelssohn"] };
  await assert.rejects(identifyTrack(ctxWith("failed"), hints), /didn't answer/);
});

// MusicBrainz's own shapes, cut down: a movement of a translated opera, the
// opera's original, a catch-all for arrangements, and a revision.
const WORKS = {
  "prelude-en": { id: "prelude-en", title: "La traviata: Act III: Prelude", relations: [{ type: "parts", direction: "backward", work: { id: "traviata-en" } }] },
  "traviata-en": {
    id: "traviata-en", title: "La traviata", disambiguation: "english lyrics",
    relations: [{ type: "other version", direction: "backward", attributes: ["translated"], work: { id: "traviata" } }],
  },
  traviata: { id: "traviata", title: "La traviata", relations: [{ type: "composer", artist: { id: "verdi", name: "Giuseppe Verdi" } }] },
  "ballet-en": { id: "ballet-en", title: "Aida: Ballet Music", relations: [{ type: "parts", direction: "backward", work: { id: "aida-en" } }] },
  "aida-en": { id: "aida-en", title: "Aida", disambiguation: "English lyrics", relations: [] },
  "adagio-arr": { id: "adagio-arr", title: "Symphony no. 2 in E minor, op. 27: III. Adagio", relations: [{ type: "parts", direction: "backward", work: { id: "sym2-arr" } }] },
  "sym2-arr": {
    id: "sym2-arr", title: "Symphony no. 2 in E minor, op. 27", disambiguation: "catch-all for arrangements",
    relations: [{ type: "arrangement", direction: "backward", work: { id: "sym2" } }],
  },
  sym2: { id: "sym2", title: "Symphony no. 2 in E minor, op. 27", relations: [] },
  "fair-1946": { id: "fair-1946", title: "Pétrouchka: Tableau IV", relations: [{ type: "parts", direction: "backward", work: { id: "petrushka-1946" } }] },
  "petrushka-1946": {
    id: "petrushka-1946", title: "Pétrouchka", disambiguation: "1946 revised version",
    relations: [{ type: "revision of", direction: "backward", work: { id: "petrushka" } }],
  },
};
const mbOf = () => ({
  mb: { lastResult: "ok", async get(kind, id) { return WORKS[id] || null; } },
  resolver: { resolve: async () => null },
});

test("identifyTrack: a movement of a translated work is the original's", async () => {
  const traviata = await identifyTrack(mbOf(), { workId: "prelude-en", title: "La traviata: Atto III. Preludio", composer: ["Giuseppe Verdi"] });
  assert.equal(traviata.workId, "traviata");
});

test("identifyTrack: an arrangement's catch-all, an unlinked translation and a revision are works of their own", async () => {
  // Trifonov and Babayan's two-piano Adagio is not the orchestral symphony.
  const twoPianos = await identifyTrack(mbOf(), { workId: "adagio-arr", title: "Symphony No. 2: III. Adagio", composer: ["Sergei Rachmaninoff"] });
  assert.equal(twoPianos.workId, "sym2-arr");
  const aida = await identifyTrack(mbOf(), { workId: "ballet-en", title: "Aida: Atto II. Ballet Music", composer: ["Giuseppe Verdi"] });
  assert.equal(aida.workId, "aida-en");
  const petrushka = await identifyTrack(mbOf(), { workId: "fair-1946", title: "Petrushka: Scene IV", composer: ["Igor Stravinsky"] });
  assert.equal(petrushka.workId, "petrushka-1946");
});

test("a work identified as a translation takes its original's identity, or none when another work holds it", async (t) => {
  const { tempFolders } = await import("./helpers.js");
  const { openCatalogue } = await import("../src/model/catalogue.js");
  const { retireVersion } = await import("../src/model/runtime.js");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const folders = await tempFolders();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  t.after(async () => {
    c.close();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const identities = (work) =>
    c.db.prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND state='active'").all(work).map((row) => row.record_id);
  const english = c.createEntity("work");
  c.externalIdentity(english, "musicbrainz", "work", "traviata-en");
  retireVersion(c, english, "traviata-en", "traviata");
  assert.deepEqual(identities(english), ["traviata"]);
  // The original already on another work: this one keeps none, so the two
  // are no longer kept apart.
  const other = c.createEntity("work"), original = c.createEntity("work");
  c.externalIdentity(other, "musicbrainz", "work", "aida-en-2");
  c.externalIdentity(original, "musicbrainz", "work", "sym2");
  retireVersion(c, other, "aida-en-2", "sym2");
  assert.deepEqual(identities(other), []);
  assert.deepEqual(identities(original), ["sym2"]);
});
