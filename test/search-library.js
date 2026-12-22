// A catalogue of a few works, with the search index built, for the search and
// home page tests. Each recording is on an album of its own, 1, 2, 3…
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tempFolders } from "./helpers.js";
import { catalogueInstance } from "../src/model/album-scan.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";
import { ensureSearchIndex } from "../src/search/engine.js";

// A small Library: each work has one recording for every name in `by`.
const LIBRARY = [
  { composer: "Ludwig van Beethoven", title: "Symphony No. 5 in C minor, Op. 67", by: ["Carlos Kleiber", "Herbert von Karajan"] },
  { composer: "Ludwig van Beethoven", title: "Piano Concerto No. 5 in E-flat major, Op. 73", nickname: "Emperor", by: ["Igor Levit", "Krystian Zimerman"] },
  { composer: "Ludwig van Beethoven", title: "Cello Sonata in F major, Op. 5 No. 1", by: ["Mischa Maisky"] },
  { composer: "Ludwig van Beethoven", title: "Piano Sonata No. 14 in C-sharp minor, Op. 27 No. 2", nickname: "Moonlight", by: ["Igor Levit"] },
  { composer: "Frédéric Chopin", title: "Mazurkas, Op. 67", by: ["Garrick Ohlsson"] },
  { composer: "Wolfgang Amadeus Mozart", title: "Piano Concerto No. 20 in D minor, K. 466", by: ["Martha Argerich"] },
  { composer: "Johann Sebastian Bach", title: "Goldberg Variations, BWV 988", by: ["Glenn Gould"] },
  { composer: "Johann Christian Bach", title: "Sinfonia in G minor, Op. 6 No. 6", by: ["Hanover Band"] },
  { composer: "Sergei Rachmaninoff", title: "Rhapsody on a Theme of Paganini, Op. 43", by: ["Daniil Trifonov", "Yuja Wang"] },
  { composer: "Sergei Rachmaninoff", title: "The Bells, Op. 35", by: ["Yevgeny Svetlanov"] },
  { composer: "Niccolò Paganini", title: "24 Caprices, Op. 1", by: ["Julia Fischer"] },
  { composer: "Pyotr Tchaikovsky", title: "Swan Lake, Op. 20", by: ["London Symphony Orchestra"] },
  { composer: "Claude Debussy", title: "Suite bergamasque, L. 75", movement: "Clair de lune", by: ["Seong-Jin Cho"] },
  { composer: "George Frideric Handel", title: "Messiah, HWV 56", movement: "Symphony", by: ["Trevor Pinnock"] },
  { composer: "Franz Schubert", title: "Winterreise, D. 911", by: [] },
];

export async function library(t, listed = LIBRARY) {
  const folders = await tempFolders();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  t.after(async () => {
    c.close();
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  const { db } = c;
  const metadata = new Metadata(c);
  const instance = catalogueInstance(c).id;
  const people = new Map();
  const person = (name) => {
    if (!people.has(name)) {
      people.set(name, c.createEntity("person", {}));
      metadata.derived(people.get(name), "name", name);
    }
    return people.get(name);
  };
  const works = new Map();
  let tracks = 0;
  for (const { composer, title, nickname, movement, by } of listed) {
    const work = c.createEntity("work", {});
    works.set(title, work);
    metadata.derived(work, "title", title);
    if (nickname) metadata.derived(work, "nickname", nickname);
    c.credit(work, person(composer), "composer", { position: 1, source: "derived" });
    let part = null;
    if (movement) {
      part = c.createEntity("movement", {});
      metadata.derived(part, "title", movement);
      c.relate("movement", work, part, { position: 1 });
    }
    for (const player of by) {
      const n = ++tracks;
      const [track, segment, realization] = Array.from({ length: 3 }, () => randomUUID());
      const evidence = { albumId: n, durationMs: n * 60_000, hints: { album: `Album ${n}`, title } };
      db.prepare("INSERT INTO track_link VALUES (?,?,?,?,'active',?,1,1,1)").run(track, instance, String(n), String(n), JSON.stringify(evidence));
      db.prepare("INSERT INTO metadata_target VALUES (?,NULL,?,NULL)").run(track, track);
      db.prepare("INSERT INTO classification VALUES (?,'classical',0,0,'{}',1,1)").run(track);
      db.prepare("INSERT INTO segment VALUES (?,?,0,NULL,'whole')").run(segment, track);
      const performance = c.createEntity("performance", {});
      c.relate("performance_work", performance, work, { position: 1 });
      c.credit(performance, person(player), "performer", { position: 1, source: "derived" });
      const link = db.prepare("SELECT id FROM relation WHERE kind='performance_work' AND source_id=?").get(performance).id;
      db.prepare("INSERT INTO realization VALUES (?,?,?,NULL)").run(realization, work, link);
      db.prepare("INSERT INTO realization_item VALUES (?,?,?,?,1,1)").run(randomUUID(), realization, part, segment);
    }
  }
  ensureSearchIndex(c);
  return { c, db, metadata, works, person, folders };
}
