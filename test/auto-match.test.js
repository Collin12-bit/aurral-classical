import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { matchAllAlbums } from "./match-all.js";
import { openCatalogue } from "../src/model/catalogue.js";
import { Metadata } from "../src/model/metadata.js";
import { reconcile, classify } from "../src/model/reconcile.js";
import { workKey } from "../src/model/matching/titles.js";
import { resolvedName } from "../src/model/matching/names.js";
import { mergeDuplicateAutoWorks } from "../src/model/matching/merges.js";
import { autoMatchTaggedWorks } from "../src/model/auto-match.js";
import { workData } from "../src/model/presentation.js";

async function setup(t) {
  const folders = await tempFolders();
  const c = await openCatalogue(path.join(folders.dataFolder, "model"));
  t.after(async () => {
    try {
      c.close();
    } catch {}
    await fs.rm(folders.root, { recursive: true, force: true });
  });
  return c;
}
let generation = 0;
const movements = ["I. Allegro con brio", "II. Andante con moto", "III. Scherzo. Allegro", "IV. Allegro"];
function album(albumId, base, work, { titles = movements, composer = "Ludwig van Beethoven" } = {}) {
  return titles.map((title, i) => ({
    coreId: `${albumId}-${i}`,
    fileId: `${albumId}-${i}`,
    path: `/library/${albumId}/${i}.flac`,
    size: 1000,
    durationMs: 60000,
    fingerprint: `audio-sha256-v2:${albumId}-${i}`,
    albumId,
    hints: {
      title,
      album: `Album ${albumId}`,
      composer: [composer],
      work: `${work}: ${title}`,
      trackNumber: i + 1,
      discNumber: 1,
      genres: ["Classical"],
    },
  }));
}
function scan(c, tracks) {
  if (!generation) c.db.prepare("INSERT INTO core_instance VALUES ('i','e',0)").run();
  const rows = reconcile(c, {
    version: 1,
    complete: true,
    instanceId: "i",
    epoch: "e",
    generation: ++generation,
    tracks,
  });
  for (const row of rows) classify(c, row.id, row.hints);
}
const count = (c, kind) =>
  c.db
    .prepare("SELECT count(*) AS n FROM entity WHERE kind=? AND deleted_at IS NULL")
    .get(kind).n;

test("work keys ignore spelling, key phrases and catalogue punctuation", () => {
  const b = ["Ludwig van Beethoven"];
  assert.equal(
    workKey("Symphony No. 5 in C minor, Op. 67", b),
    workKey("Symphony No.5, op.67", b),
  );
  assert.equal(workKey("Cello Suite No. 1 in G major, BWV 1007", ["J. S. Bach"]), workKey("Suite BWV 1007", ["J S Bach"]));
  assert.notEqual(workKey("String Quartet, Op. 18 No. 1", b), workKey("String Quartet, Op. 18 No. 2", b));
  assert.notEqual(workKey("Symphony No. 5, Op. 67", b), workKey("Symphony No. 5, Op. 67", ["Someone Else"]));
});

test("two albums of the same work share one work, one composer and its movements", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, [
    ...album("A", 0, "Symphony No. 5 in C minor, Op. 67"),
    ...album("B", 0, "Symphony No.5, Op.67"),
  ]);
  assert.deepEqual(matchAllAlbums(c, { actor: "model-scan" }), { created: 2, candidates: 2 });
  assert.equal(count(c, "work"), 1);
  assert.equal(count(c, "person"), 1);
  assert.equal(count(c, "movement"), 4);
  const work = c.db.prepare("SELECT id FROM entity WHERE kind='work'").get().id;
  const view = workData(c, work, { id: 1, role: "user" });
  assert.equal(view.recordings.length, 2);
  assert.ok(view.recordings.every((r) => r.complete));
  assert.deepEqual(
    view.work.movements.map((m) => m.title),
    movements,
    "movement titles drop the work prefix",
  );
  const m = new Metadata(c);
  const recording = c.db.prepare("SELECT id FROM entity WHERE kind='recording' LIMIT 1").get().id;
  assert.notEqual(m.resolve(recording, "title").value ?? null, null, "recordings are titled");
  // A third album, scanned later, attaches too; repeating is idempotent.
  scan(c, [
    ...album("A", 0, "Symphony No. 5 in C minor, Op. 67"),
    ...album("B", 0, "Symphony No.5, Op.67"),
    ...album("C", 0, "Symphony No. 5 in C minor, Op. 67"),
  ]);
  assert.equal(matchAllAlbums(c).created, 1);
  assert.equal(matchAllAlbums(c).created, 0);
  assert.equal(count(c, "work"), 1);
  assert.equal(workData(c, work, { id: 1, role: "user" }).recordings.length, 3);
});

test("an album whose movements can't be mapped is a recording of the work on no movement, not duplicated", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, [
    ...album("A", 0, "Symphony No. 5, Op. 67"),
    ...album("B", 0, "Symphony No. 5, Op. 67", { titles: ["Excerpt one", "Excerpt two"] }),
  ]);
  matchAllAlbums(c);
  assert.equal(count(c, "work"), 1);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM review_item WHERE kind='auto_match' AND status='open'").get().n, 0);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM realization").get().n, 2);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM realization_item WHERE movement_id IS NULL").get().n, 2);
});

test("different composers or works never merge", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, [
    ...album("A", 0, "Symphony No. 5, Op. 67"),
    ...album("B", 0, "Symphony No. 5, Op. 64", { composer: "Pyotr Ilyich Tchaikovsky" }),
    ...album("C", 0, "Symphony No. 7, Op. 92"),
  ]);
  matchAllAlbums(c);
  assert.equal(count(c, "work"), 3);
  assert.equal(count(c, "person"), 2);
});

test("duplicates created by the old per-album rule are merged without losing picks", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, [...album("A", 0, "Symphony No. 5, Op. 67"), ...album("B", 0, "Symphony No. 5, Op. 67")]);
  // Reproduce the old behaviour: separate work, composer and movements per album.
  const m = new Metadata(c);
  const works = [];
  for (const albumId of ["A", "B"]) {
    const work = c.createEntity("work");
    m.derived(work, "title", "Symphony No. 5, Op. 67");
    const person = c.createEntity("person");
    m.derived(person, "name", "Ludwig van Beethoven");
    c.credit(work, person, "composer");
    c.externalIdentity(work, "embedded-tags", "album-work", `old-${albumId}`);
    const performance = c.createEntity("performance");
    const pw = c.relate("performance_work", performance, work);
    const realization = c.realization(work, pw, `Album ${albumId}`);
    const links = c.db
      .prepare("SELECT id FROM track_link WHERE json_extract(evidence,'$.albumId')=? ORDER BY core_id")
      .all(albumId);
    links.forEach(({ id }, i) => {
      const movement = c.createEntity("movement");
      m.derived(movement, "title", movements[i]);
      c.relate("movement", work, movement, { position: i + 1 });
      const recording = c.createEntity("recording");
      c.relate("recording_performance", recording, performance);
      const content = c.recordingContent(recording, pw, { movement });
      const segment = c.segment(id, { kind: "whole" });
      c.segmentContent(segment, content);
      c.realizationItem(realization, segment, { movement, sequence: i + 1 });
    });
    works.push({ work, realization });
  }
  c.db
    .prepare("INSERT INTO user_work_state VALUES (1,?,1,?,?)")
    .run(works[1].work, works[1].realization, Date.now());
  assert.deepEqual(mergeDuplicateAutoWorks(c), { people: 1, works: 1 });
  assert.equal(count(c, "work"), 1);
  assert.equal(count(c, "person"), 1);
  assert.equal(count(c, "movement"), 4);
  const view = workData(c, works[0].work, { id: 1, role: "user" });
  assert.equal(view.recordings.length, 2);
  assert.ok(view.recordings.every((r) => r.complete));
  assert.equal(view.favourite, true);
  assert.equal(view.pickedRealizationId, works[1].realization);
  assert.deepEqual(mergeDuplicateAutoWorks(c), { people: 0, works: 0 });
});

const people = (c) => c.db.prepare("SELECT id FROM entity WHERE kind='person' AND deleted_at IS NULL ORDER BY rowid").all().map((p) => p.id);

test("Other spellings match without guessing initials or resolving shared aliases", async (t) => {
  generation = 0;
  const c = await setup(t), m = new Metadata(c);
  const one = c.createEntity("person", { roles: ["composer"] });
  m.manual(one, "name", "Johann Sebastian Bach", { actor: "1" });
  m.manual(one, "aliases", ["Bach, Johann Sebastian"], { actor: "1" });
  scan(c, album("A", 0, "Concerto BWV 1048", { composer: "Bach, Johann Sebastian" }));
  matchAllAlbums(c);
  assert.equal(count(c, "person"), 1);
  scan(c, [...album("A", 0, "Concerto BWV 1048", { composer: "Bach, Johann Sebastian" }), ...album("B", 0, "Concerto BWV 1048", { composer: "J.S. Bach" })]);
  matchAllAlbums(c);
  assert.equal(count(c, "person"), 2);
  const two = people(c).find((id) => id !== one);
  c.alias(one, "Shared spelling"); c.alias(two, "Shared spelling");
  mergeDuplicateAutoWorks(c);
  assert.equal(count(c, "person"), 2);
});

test("MusicBrainz IDs override an alias and conflicting IDs stay separate", async (t) => {
  generation = 0;
  const c = await setup(t), m = new Metadata(c);
  const person = c.createEntity("person", { roles: ["composer"] });
  m.manual(person, "name", "Canonical Composer", { actor: "1" });
  c.alias(person, "Old spelling");
  c.externalIdentity(person, "musicbrainz", "artist", "artist-one");
  const tracks = album("A", 0, "Concerto BWV 1048", { composer: "Old spelling" });
  scan(c, tracks); matchAllAlbums(c);
  tracks.push(...album("B", 0, "Concerto BWV 1048", { composer: "Old spelling" }));
  scan(c, tracks);
  const providerMatches = new Map(c.db.prepare("SELECT id FROM track_link WHERE json_extract(evidence,'$.albumId')='B'").all()
    .map(({ id }) => [id, { work: "Concerto BWV 1048", composers: ["Old spelling"], composerIds: { "Old spelling": "artist-two" } }]));
  autoMatchTaggedWorks(c, { albumId: "B", providerMatches });
  assert.equal(count(c, "person"), 2);
  assert.equal(count(c, "work"), 2);
  const other = people(c).find((id) => id !== person);
  tracks.push(...album("C", 0, "Concerto BWV 1048", { composer: "Another spelling" }));
  scan(c, tracks);
  const identified = new Map(c.db.prepare("SELECT id FROM track_link WHERE json_extract(evidence,'$.albumId')='C'").all()
    .map(({ id }) => [id, { work: "Concerto BWV 1048", composers: ["Another spelling"], composerIds: { "Another spelling": "artist-two" } }]));
  autoMatchTaggedWorks(c, { albumId: "C", providerMatches: identified });
  assert.equal(count(c, "person"), 2);
  assert.equal(count(c, "work"), 2);
  assert.equal(c.db.prepare("SELECT entity_id FROM external_identity WHERE record_id='artist-two'").get().entity_id, other);
});

// Review L12 (#23): once two people share a composer's name, matching makes
// no third, and asks about it once.
test("L12: a movement composer whose name two people share is never made again, nor credited, and nothing is asked", async (t) => {
  generation = 0;
  const c = await setup(t);
  const m = new Metadata(c);
  const twins = [1, 2].map(() => {
    const id = c.createEntity("person");
    m.manual(id, "name", "Franz Xaver Süßmayr", { actor: "admin" });
    return id;
  });
  const requiem = (albumId) =>
    album(albumId, "", "Requiem in D minor, K. 626", { titles: ["I. Introitus", "II. Kyrie", "III. Lacrimosa"], composer: "Wolfgang Amadeus Mozart" }).map((track, i) =>
      i === 2 ? { ...track, hints: { ...track.hints, composer: ["Wolfgang Amadeus Mozart", "Franz Xaver Süßmayr"] } } : track,
    );
  scan(c, [...requiem("a"), ...requiem("b")]);
  for (const albumId of ["a", "b"]) autoMatchTaggedWorks(c, { albumId, actor: "test" });
  matchAllAlbums(c, { actor: "test" });
  const named = c.db
    .prepare("SELECT e.id FROM entity e JOIN field_resolution f ON f.target_id=e.id AND f.field='name' JOIN assertion a ON a.id=f.assertion_id WHERE e.kind='person' AND e.deleted_at IS NULL AND a.value=?")
    .all(JSON.stringify("Franz Xaver Süßmayr"))
    .map((row) => row.id)
    .sort();
  assert.deepEqual(named, [...twins].sort(), "no third Süßmayr");
  // The work is made, with Mozart; the Lacrimosa's extra composer is neither Süßmayr.
  assert.equal(count(c, "work"), 1);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM credit WHERE role='composer' AND contributor_id IN (?,?)").get(...twins).n, 0);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM review_item WHERE status='open'").get().n, 0);
  // Matching again makes no one.
  matchAllAlbums(c, { actor: "test" });
  assert.equal(count(c, "person"), 3, "Mozart and the two Süßmayrs");
});

test("a work recorded only in whole-work tracks folds into the same work with movements, never the reverse", async (t) => {
  generation = 0;
  const c = await setup(t);
  const rhapsody = "Rhapsody on a Theme of Paganini, Op. 43";
  const whole = album("A", 0, "unused", { titles: [rhapsody, "Vocalise, Op. 34 No. 14"], composer: "Serge Rachmaninov" }).map((track) => ({
    ...track,
    hints: { ...track.hints, work: track.hints.title },
  }));
  const parts = album("B", 0, rhapsody, { titles: ["Introduction: Allegro vivace", "Variation I", "Variation II"], composer: "Sergei Rachmaninoff" });
  scan(c, [...whole, ...parts]);
  matchAllAlbums(c);
  const works = c.db
    .prepare(
      `SELECT id,(SELECT count(*) FROM relation r WHERE r.kind='movement' AND r.source_id=e.id) AS movements,
       (SELECT count(*) FROM realization r WHERE r.work_id=e.id) AS recordings FROM entity e WHERE kind='work' AND deleted_at IS NULL`,
    )
    .all()
    .map((row) => [new Metadata(c).resolve(row.id, "title").value, row.movements, row.recordings]);
  assert.deepEqual(works.sort(), [
    [rhapsody, 3, 2],
    ["Vocalise, Op. 34 No. 14", 0, 1],
  ]);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM review_item WHERE status='open'").get().n, 0);
});

test("an arrangement stays a work of its own, with no question asked", async (t) => {
  generation = 0;
  const c = await setup(t);
  const dances = "Symphonic Dances, Op. 45";
  const titles = ["I. Non allegro", "II. Andante con moto", "III. Lento assai"];
  scan(c, [...album("A", 0, dances, { titles, composer: "Serge Rachmaninov" }), ...album("B", 0, `${dances} (version for 2 pianos)`, { titles, composer: "Sergei Rachmaninoff" })]);
  matchAllAlbums(c);
  const person = c.db.prepare("SELECT DISTINCT contributor_id AS id FROM credit WHERE role='composer' AND state='active'").all();
  for (const { id } of person) new Metadata(c).derived(id, "name", "Sergei Rachmaninoff");
  mergeDuplicateAutoWorks(c);
  const works = c.db.prepare("SELECT e.id FROM entity e WHERE kind='work' AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM realization r WHERE r.work_id=e.id)").all();
  assert.equal(works.length, 2);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM review_item WHERE kind='identity' AND status='open'").get().n, 0);
});

// Named by the WORK tag alone, each track's title only its movement.
test("an arrangement the WORK tag names stays off the original's page, whichever comes first", async (t) => {
  const dances = "Symphonic Dances, Op. 45";
  const titles = ["I. Non allegro", "II. Andante con moto", "III. Lento assai"];
  const composer = "Sergei Rachmaninoff";
  const titlesOf = (c) =>
    c.db
      .prepare("SELECT DISTINCT r.work_id AS id FROM realization r JOIN entity e ON e.id=r.work_id WHERE e.deleted_at IS NULL")
      .all()
      .map(({ id }) => new Metadata(c).resolve(id, "title").value)
      .sort();
  for (const order of [["original", "arranged"], ["arranged", "original"]]) {
    generation = 0;
    const c = await setup(t);
    const tracks = {
      original: album("original", 0, dances, { titles, composer }),
      arranged: album("arranged", 0, `${dances} (version for 2 pianos)`, { titles, composer }),
    };
    for (const id of order) {
      scan(c, order.slice(0, order.indexOf(id) + 1).flatMap((name) => tracks[name]));
      autoMatchTaggedWorks(c, { albumId: id });
    }
    assert.deepEqual(titlesOf(c), [dances, `${dances} (version for 2 pianos)`], order.join());
  }
});

test("an arrangement an earlier version filed under the original by its WORK tag gets its own page", async (t) => {
  generation = 0;
  const c = await setup(t);
  const dances = "Symphonic Dances, Op. 45";
  const titles = ["I. Non allegro", "II. Andante con moto", "III. Lento assai"];
  const composer = "Sergei Rachmaninoff";
  const original = album("original", 0, dances, { titles, composer });
  scan(c, [...original, ...album("arranged", 0, dances, { titles, composer })]);
  matchAllAlbums(c);
  assert.equal(c.db.prepare("SELECT count(DISTINCT work_id) AS n FROM realization").get().n, 1);
  // The tag as it is on the file; that version read past the note.
  scan(c, [...original, ...album("arranged", 0, `${dances} (version for 2 pianos)`, { titles, composer })]);
  matchAllAlbums(c);
  assert.equal(c.db.prepare("SELECT count(DISTINCT work_id) AS n FROM realization").get().n, 2);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM audit_event WHERE action='work.separate_arrangements'").get().n, 1);
});

// A box set that titles every movement with the symphony alone.
const untitledSymphony = (albumId, base = 0, { count = 4, title = "Symphony No. 1 in D Minor, Op. 13", composer = "Sergei Rachmaninoff", first = 1 } = {}) =>
  album(albumId, base, "unused", { titles: Array(count).fill(title), composer }).map((track, i) => ({
    ...track,
    // No work tag: the title alone names the symphony, as on the real set.
    hints: { ...track.hints, work: "", trackNumber: first + i },
  }));
const realizationsOf = (c) =>
  c.db
    .prepare(
      `SELECT r.id,(SELECT count(*) FROM realization_item i WHERE i.realization_id=r.id) AS items,
        (SELECT count(*) FROM realization_item i WHERE i.realization_id=r.id AND i.movement_id IS NOT NULL) AS placed
       FROM realization r ORDER BY r.rowid`,
    )
    .all();

test("back-to-back tracks titled only with a symphony are one recording of its movements", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, untitledSymphony("A"));
  matchAllAlbums(c);
  assert.equal(count(c, "work"), 1);
  // No movements are made up: four tracks of one recording, none named.
  assert.deepEqual(realizationsOf(c).map(({ items, placed }) => [items, placed]), [[4, 0]]);
  assert.equal(count(c, "movement"), 0);
});

test("untitled movements join a work with movements by position when every one lines up, else as one unnamed recording", async (t) => {
  generation = 0;
  const c = await setup(t);
  const named = album("A", 0, "Symphony No. 1 in D Minor, Op. 13", {
    titles: ["I. Grave – Allegro ma non troppo", "II. Allegro animato", "III. Larghetto", "IV. Allegro con fuoco"],
    composer: "Sergei Rachmaninoff",
  });
  scan(c, [...named, ...untitledSymphony("B"), ...untitledSymphony("C", 0, { count: 3 })]);
  matchAllAlbums(c);
  assert.equal(count(c, "work"), 1);
  assert.deepEqual(realizationsOf(c).map(({ items, placed }) => [items, placed]).sort(), [[3, 0], [4, 4], [4, 4]]);
  assert.equal(count(c, "movement"), 4);
});

test("whole pieces apart on an album, and short pieces, stay separate recordings", async (t) => {
  generation = 0;
  const c = await setup(t);
  // Two whole sonatas, one at each end of the album.
  const sonata = "Piano Sonata No. 14 in C-sharp minor, Op. 27 No. 2";
  const tracks = album("A", 0, "unused", { titles: [sonata, "Für Elise, WoO 59", sonata] }).map((track) => ({
    ...track,
    hints: { ...track.hints, work: track.hints.title },
  }));
  scan(c, tracks);
  matchAllAlbums(c);
  const sonatas = c.db.prepare("SELECT r.id FROM realization r JOIN realization_item i ON i.realization_id=r.id GROUP BY r.id HAVING count(*)=1").all();
  assert.ok(sonatas.length >= 2, JSON.stringify(realizationsOf(c)));
  assert.ok(realizationsOf(c).every(({ items }) => items === 1));
});

test("a symphony an older version split into one recording per untitled movement is put back together", async (t) => {
  generation = 0;
  const c = await setup(t);
  // Read apart first (other pieces between), each track a whole symphony.
  const spread = untitledSymphony("A").map((track, i) => ({ ...track, hints: { ...track.hints, trackNumber: 1 + i * 2 } }));
  const between = album("A", 0, "unused", { titles: ["Vocalise, Op. 34 No. 14", "Lilacs, Op. 21 No. 5", "Daisies, Op. 38 No. 3"], composer: "Sergei Rachmaninoff" }).map((track, i) => ({
    ...track,
    coreId: `between-${i}`,
    fileId: `between-${i}`,
    path: `/library/A/between-${i}.flac`,
    fingerprint: `audio-sha256-v2:between-${i}`,
    hints: { ...track.hints, work: "", trackNumber: 2 + i * 2 },
  }));
  scan(c, [...spread, ...between]);
  matchAllAlbums(c);
  assert.deepEqual(realizationsOf(c).map(({ items }) => items), [1, 1, 1, 1, 1, 1, 1]);
  // The same files, now numbered one after another.
  scan(c, [...untitledSymphony("A"), ...between.map((track, i) => ({ ...track, hints: { ...track.hints, trackNumber: 5 + i } }))]);
  autoMatchTaggedWorks(c, { albumId: "A" });
  assert.deepEqual(realizationsOf(c).map(({ items }) => items).sort(), [1, 1, 1, 4]);
  assert.equal(count(c, "work"), 4);
});

// Leslie Howard's Liszt as MusicBrainz tags it: each number credited to the
// composer of its tune, Liszt only in the artist credit.
const romanzero = (albumId, { liszt = true } = {}) =>
  // Interleaved on the disc, as on Hyperion's.
  [["Csermák Antal György", "F minor"], ["Janós Bihari", "A minor"], ["Csermák Antal György", "A minor"], ["[traditional]", "A major"], ["Janós Bihari", "D minor"], ["[traditional]", "G minor"]].map(([composer, key], i) => ({
    ...album(albumId, 0, "unused", { titles: ["x"] })[0],
    coreId: `${albumId}-${i}`,
    fileId: `${albumId}-${i}`,
    path: `/library/${albumId}/${i}.flac`,
    fingerprint: `audio-sha256-v2:${albumId}-${i}`,
    hints: {
      title: `Ungarischer Romanzero, S241a: No ${String(i + 1).padStart(2, "0")}, ${key}`,
      album: "The Complete Liszt Piano Music",
      artist: liszt ? `${composer} — Franz Liszt — Leslie Howard` : `${composer} — Leslie Howard`,
      composer: [composer],
      work: "",
      trackNumber: i + 1,
      discNumber: 1,
      genres: ["Classical"],
    },
  }));
const composersOfWorks = (c) =>
  c.db
    .prepare(
      `SELECT e.id,(SELECT group_concat(k.contributor_id) FROM credit k WHERE k.target_id=e.id AND k.role='composer' AND k.state='active') AS people
       FROM entity e WHERE e.kind='work' AND e.deleted_at IS NULL AND EXISTS (SELECT 1 FROM realization r WHERE r.work_id=e.id)`,
    )
    .all()
    .map((row) => (row.people || "").split(",").map((id) => resolvedName(c, id, "name")));

test("a work numbered in Liszt's catalogue is Liszt's when the track credits him, whoever wrote the tune", async (t) => {
  generation = 0;
  const c = await setup(t);
  scan(c, romanzero("A"));
  autoMatchTaggedWorks(c, { albumId: "A" });
  assert.deepEqual(composersOfWorks(c), [["Franz Liszt"]]);
  assert.deepEqual(c.db.prepare("SELECT (SELECT count(*) FROM realization_item i WHERE i.realization_id=r.id) AS n FROM realization r").all().map((r) => r.n), [6]);
});

test("Liszt transcriptions an older version filed under each tune's composer are made again as one work of his", async (t) => {
  generation = 0;
  const c = await setup(t);
  // Before the artist credit named Liszt, as the works were first made.
  scan(c, romanzero("A", { liszt: false }));
  autoMatchTaggedWorks(c, { albumId: "A" });
  assert.ok(composersOfWorks(c).length > 1, "split by composer");
  scan(c, romanzero("A"));
  autoMatchTaggedWorks(c, { albumId: "A" });
  assert.deepEqual(composersOfWorks(c), [["Franz Liszt"]]);
  assert.deepEqual(c.db.prepare("SELECT (SELECT count(*) FROM realization_item i WHERE i.realization_id=r.id) AS n FROM realization r").all().map((r) => r.n), [6], "one recording");
});

test("a catalogue number never changes the composer unless the track credits its owner: Scarlatti's K. numbers stay his", async (t) => {
  generation = 0;
  const c = await setup(t);
  const tracks = album("A", 0, "unused", { titles: ["Sonata in D minor, K. 141", "Sonata in E major, K. 380"], composer: "Domenico Scarlatti" }).map((track) => ({
    ...track,
    hints: { ...track.hints, work: track.hints.title, artist: "Domenico Scarlatti — Yuja Wang" },
  }));
  scan(c, tracks);
  autoMatchTaggedWorks(c, { albumId: "A" });
  assert.ok(composersOfWorks(c).every((names) => names.join() === "Domenico Scarlatti"), JSON.stringify(composersOfWorks(c)));
});

test("a question asked about two works MusicBrainz tells apart is answered: they stay two works", async (t) => {
  generation = 0;
  const c = await setup(t);
  const verdi = c.createEntity("person", { roles: ["composer"] });
  new Metadata(c).derived(verdi, "name", "Giuseppe Verdi");
  const [italian, english] = ["aida", "aida-en"].map((mbid, i) => {
    const id = c.createEntity("work");
    new Metadata(c).derived(id, "title", "Aida");
    c.credit(id, verdi, "composer", { position: 1 });
    c.externalIdentity(id, "embedded-tags", "album-work", `aida-${i}`, { evidence: { albumId: `aida-${i}` } });
    c.externalIdentity(id, "musicbrainz", "work", mbid, { evidence: {} });
    return id;
  });
  c.review("identity", english, { reason: "duplicate-work", keep: italian, evidence: "same title, no number" });
  mergeDuplicateAutoWorks(c);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM review_item WHERE status='open'").get().n, 0);
  assert.equal(count(c, "work"), 2);
});

// From the 3.0 catalogue: two Gershwin albums waited on "which Catfish
// Row?" between "Catfish Row" and "Catfish Row (Suite from Porgy and
// Bess)", the same suite, and a Liszt track between the early Dante
// Sonata (S158c) and the Années book that holds the later one.
test("ambiguous works: copies of one work merge, else the one titled as the album titles it is chosen, and nothing is asked", async (t) => {
  generation = 0;
  const c = await setup(t);
  const metadata = new Metadata(c);
  const titleOf = (id) => c.db.prepare("SELECT a.value FROM metadata_target m JOIN field_resolution f ON f.target_id=m.id AND f.field='title' JOIN assertion a ON a.id=f.assertion_id WHERE m.entity_id=?").get(id)?.value;
  const suite = ["I. Introduction", "II. Porgy Sings", "III. Fugue", "IV. Hurricane", "V. Good Mornin', Brother"];
  const scenes = ["I. Introduction - Act 1, Scene 1", "II. Porgy Sings", "III. Fugue", "IV. Hurricane - Act 2, Scene 3", "V. Good Mornin', Brother - Act 3, Scene 3"];
  scan(c, [
    ...album("a", 0, "Catfish Row", { titles: suite, composer: "George Gershwin" }),
    ...album("b", 0, "Catfish Row", { titles: scenes, composer: "George Gershwin" }),
    ...album("c", 0, "Catfish Row", { titles: suite, composer: "George Gershwin" }),
  ]);
  autoMatchTaggedWorks(c, { albumId: "a", actor: "test" });
  const first = c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").get().id;
  // Two copies under one name, as two albums once made them.
  metadata.derived(first, "title", "Catfish Row (Suite)");
  autoMatchTaggedWorks(c, { albumId: "b", actor: "test" });
  metadata.derived(first, "title", "Catfish Row");
  assert.equal(count(c, "work"), 2);
  autoMatchTaggedWorks(c, { albumId: "c", actor: "test" });
  assert.equal(count(c, "work"), 1, "the copies merged");
  const work = c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").get().id;
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM realization WHERE work_id=?").get(work).n, 3);

  // A copy titled with a subtitle in brackets, its movements named with
  // their scenes, is the same suite; "(1947 version)" names another piece.
  scan(c, [
    ...album("g", 0, "Catfish Row (Suite from Porgy and Bess)", { titles: scenes, composer: "George Gershwin" }),
    ...album("h", 0, "Petrushka (1947 version)", { titles: ["I. The Shrovetide Fair", "II. Petrushka's Room"], composer: "Igor Stravinsky" }),
    ...album("i", 0, "Petrushka", { titles: ["I. The Shrovetide Fair", "II. Petrushka's Room"], composer: "Igor Stravinsky" }),
  ]);
  for (const albumId of ["g", "h", "i"]) autoMatchTaggedWorks(c, { albumId, actor: "test" });
  const titles = () => c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all().map((row) => JSON.parse(titleOf(row.id))).sort();
  assert.deepEqual(titles(), ["Catfish Row", "Petrushka", "Petrushka (1947 version)"]);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM realization WHERE work_id=?").get(work).n, 4);

  // A single early version, and the book whose alias names it too.
  scan(c, [
    ...album("d", 0, "Années de pèlerinage, deuxième année", { titles: ["I. Sposalizio", "II. Il pensero"], composer: "Franz Liszt" }),
    ...album("e", 0, "", { titles: ["Après une lecture du Dante, Fantasia quasi Sonata, S158c"], composer: "Franz Liszt" }).map((track) => ({ ...track, hints: { ...track.hints, work: "" } })),
    ...album("f", 0, "", { titles: ["Après une lecture du Dante, Fantasia quasi Sonata, S158c"], composer: "Franz Liszt" }).map((track) => ({ ...track, hints: { ...track.hints, work: "" } })),
  ]);
  for (const albumId of ["d", "e"]) autoMatchTaggedWorks(c, { albumId, actor: "test" });
  const book = c.db.prepare("SELECT e.id FROM entity e WHERE e.kind='work' AND e.deleted_at IS NULL AND e.id IN (SELECT source_id FROM relation WHERE kind='movement')").all().map((row) => row.id).find((id) => JSON.parse(titleOf(id)).startsWith("Années"));
  const dante = c.db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all().map((row) => row.id).find((id) => JSON.parse(titleOf(id)).startsWith("Après"));
  assert.ok(book && dante, "both works made");
  metadata.derived(book, "aliases", ["Après une lecture du Dante, Fantasia quasi Sonata, S158c"]);
  autoMatchTaggedWorks(c, { albumId: "f", actor: "test" });
  const onto = c.db
    .prepare("SELECT DISTINCT r.work_id AS work FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE t.core_id='f-0'")
    .all()
    .map((row) => row.work);
  assert.deepEqual(onto, [dante]);
  assert.equal(c.db.prepare("SELECT count(*) AS n FROM review_item WHERE status='open'").get().n, 0);
});
