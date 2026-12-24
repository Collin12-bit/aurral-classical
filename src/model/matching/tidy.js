// The titles works and movements are shown by, once their tracks are placed.
import { Metadata } from "../metadata.js";
import { transaction } from "../database.js";
import { tidyName, wholeWorkName } from "../../works.js";
import { corrected, publishedOrder } from "../corrections.js";
import { clean } from "../../text.js";
import { MOVEMENT_PREFIX, PIECE_OF_SET, WITH_FUGUE, catalogueSubject, movementParts, movementTitle, stripWorkPrefix, withoutComposer, words } from "./titles.js";
import { resolvedName } from "./names.js";
import { asVariation, loneMovement, movementPiece, namesWhole, partOf, pieceNumber, sameNameAbbreviated, sectionTitles, workMovements } from "./movements.js";
import { ARRANGED_NOTE, arrangedNote } from "./arrangements.js";
import { proposedWork, recordingTitle } from "./groups.js";
import { fullerTitle, hasManualEdits, placeTrack, transferIdentities } from "./filing.js";

export function repairMovementTitles(catalogue, { albumId }) {
  const metadata = new Metadata(catalogue);
  // One album's match repairs only the works that album realizes.
  const rows = catalogue.db
    .prepare(
      `SELECT r.source_id AS work,r.target_id AS movement,a.value,a.source
       FROM relation r JOIN field_resolution f ON f.target_id=r.target_id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id
       WHERE r.kind='movement' AND a.source='derived'
       AND r.source_id IN (SELECT re.work_id FROM realization re JOIN realization_item i ON i.realization_id=re.id
              JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
              WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)`,
    )
    .all(String(albumId));
  const titles = new Map();
  let repaired = 0;
  for (const row of rows) {
    if (!titles.has(row.work)) titles.set(row.work, resolvedName(catalogue, row.work, "title"));
    const workTitle = titles.get(row.work);
    const current = JSON.parse(row.value);
    if (typeof workTitle !== "string" || typeof current !== "string") continue;
    // "52: I. Allegro", cut from "Hob. XVI:52: I. Allegro" before L9 was
    // fixed: the number is the work's own catalogue number's.
    const cut = current.match(/^(\d+):\s*(\S.*)$/);
    if (cut && new RegExp(`\\b(?:[IVXLCDM]+[a-h]?|[A-Z]{1,3} ?\\d):${cut[1]}\\b`, "i").test(workTitle) && MOVEMENT_PREFIX.test(cut[2])) {
      metadata.derived(row.movement, "title", cut[2]);
      repaired++;
      continue;
    }
    // Only a title that still spells out its work ("Rachmaninoff: Piano
    // Concerto No. 1…: I. Vivace"); "IV. Menuet I - V. Menuet II" is
    // already the movement.
    if (!words(current).includes(words(workTitle)) && !PIECE_OF_SET.test(current)) continue;
    const stripped = stripWorkPrefix(current, workTitle);
    if (stripped && stripped !== current) {
      metadata.derived(row.movement, "title", stripped);
      repaired++;
    }
  }
  // Earlier repairs cut "I. Inferno: 1. Lento" to "1. Lento". Where the
  // album's track still spells out the longer path, it comes back.
  for (const row of catalogue.db
    .prepare(
      `SELECT DISTINCT i.movement_id AS movement,re.work_id AS work,t.evidence,a.value FROM realization_item i
       JOIN realization re ON re.id=i.realization_id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id
       JOIN field_resolution f ON f.target_id=i.movement_id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id AND a.source='derived'
       WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       -- A track holding several sections names none of them alone.
       AND NOT EXISTS(SELECT 1 FROM realization_item o WHERE o.segment_id=i.segment_id AND o.id!=i.id)`,
    )
    .all(String(albumId))) {
    const workTitle = resolvedName(catalogue, row.work, "title");
    const current = JSON.parse(row.value);
    if (typeof workTitle !== "string" || typeof current !== "string") continue;
    const hints = JSON.parse(row.evidence).hints || {};
    const fromTitle = movementTitle({ title: withoutComposer(hints.title, hints.composer), work: hints.work }, workTitle);
    const better = fullerTitle(fromTitle, current);
    if (better !== current) {
      metadata.derived(row.movement, "title", better);
      repaired++;
    }
  }
  return repaired;
}

// A movement named only by its form ("I. Prelude", "II. Fugue") of a
// prelude and fugue says which it is with the work's key, as Apple Music
// Classical writes "I. Prelude in C Minor": "I. Prelude in E minor". Only a
// title matching gave it, and only when the work's title names a key.
const FORM_ONLY = /^((?:[ivxlc]+|\d+)[.)]\s+)?(prelude|praeludium|präludium|prélude|preludio|fugue|fuga|fuge|fughetta|fantasia|fantasie|fantaisie|toccata)$/iu;
const KEY_NAME = /(?<!\p{L})in\s+([a-g](?:[-‐ ](?:flat|sharp))?\s+(?:major|minor))(?!\p{L})/iu;
export function keyMovementTitles(catalogue, { albumId }) {
  const metadata = new Metadata(catalogue);
  const rows = catalogue.db
    .prepare(
      `SELECT r.source_id AS work,r.target_id AS movement,a.value FROM relation r
       JOIN metadata_target m ON m.entity_id=r.target_id JOIN field_resolution f ON f.target_id=m.id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id AND a.source='derived'
       WHERE r.kind='movement'
       AND r.source_id IN (SELECT re.work_id FROM realization re JOIN realization_item i ON i.realization_id=re.id
              JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
              WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)`,
    )
    .all(String(albumId));
  let keyed = 0;
  for (const row of rows) {
    const current = JSON.parse(row.value);
    const form = typeof current === "string" && clean(current).match(FORM_ONLY);
    if (!form) continue;
    // Only a prelude-and-fugue kind of work: a suite's "I. Prélude" is told
    // apart by its suite, as Apple Music Classical leaves it.
    const workTitle = String(resolvedName(catalogue, row.work, "title") || "");
    const key = WITH_FUGUE.test(workTitle) && workTitle.match(KEY_NAME);
    if (!key) continue;
    metadata.derived(row.movement, "title", `${form[1] || ""}${form[2]} in ${clean(key[1])}`);
    keyed++;
  }
  return keyed;
}

// The movement lists of an album's works, once its tracks are filed. Only
// works matching made and nobody edited:
// - one movement listed twice (its number and name the same, no recording with
//   both) is one;
// - movements that are all numbered follow their numbers, whichever album
//   named them first;
// - a track on no movement goes on the one it names, though the rest of its
//   recording doesn't line up; and where a numbered list lacks its number
//   ("I., III., IV." and a track titled "II. Larghetto"), or only this release
//   has the work, the work takes the movement.
// Names an album gave a work and its movements, less what is the release's:
// "(Live)", "(2004 Remastered)", the work's own name again ("Chansons
// grises, 5. L'heure exquise"), and, where the Library has another
// recording, whose arrangement one album plays.
const ARRANGED_BY = /\s*(?:\s[-–—]\s*|[([]\s*)(?:arr\.|arranged|transcr\.|transcribed|\p{L}+ transcription)[^()[\]]*[)\]]?$/iu;
// A name with no Latin letter in it, for which MusicBrainz has no English one.
const unreadable = (name) => /\p{L}/u.test(name) && !/\p{Script=Latin}/u.test(name);
export function tidyTitles(catalogue, albumId) {
  const { db } = catalogue;
  const metadata = new Metadata(catalogue);
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
       CROSS JOIN realization r ON r.id=i.realization_id JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId));
  const recordings = db.prepare("SELECT count(DISTINCT realization_id) AS n FROM realization_item WHERE movement_id=?");
  for (const { id } of works) {
    const movements = workMovements(catalogue, id);
    const title = resolvedName(catalogue, id, "title");
    if (typeof title !== "string") continue;
    // "Я помню чудное мгновенье" goes by what its track is called: "I remember
    // the wonderful moment".
    const spelled = unreadable(title) && nameOnTracks(db, albumId, id);
    const name = wholeWorkName(spelled || title);
    if (name !== title && !hasManualEdits(catalogue, [id])) metadata.derived(id, "title", name);
    for (const movement of movements) {
      const given = String(movement.title || "");
      let part = tidyName(given);
      // The work's name, a comma, and what the movement is called.
      const own = name.split(/[,(:]/)[0].trim();
      if (words(own).length > 5 && words(part).startsWith(`${words(own)} `)) {
        const rest = part.slice(part.search(/[,:]/) + 1).replace(/^\s*(?:op\.?\s*\d+\w*|[A-Z][A-Za-z]{0,3}\.?\s*\d+\w*)\s*[,:]\s*/, "").trim();
        if (/[,:]/.test(part) && words(part.slice(0, part.search(/[,:]/))) === words(own) && MOVEMENT_NAME.test(rest)) part = rest;
      }
      if (ARRANGED_BY.test(part) && recordings.get(movement.id).n > 1) part = tidyName(part.replace(ARRANGED_BY, ""));
      // An arrangement's own name says it once, for all its movements.
      const note = words(arrangedNote(part));
      if (note && note === words(arrangedNote(name))) part = tidyName(part.replace(ARRANGED_NOTE, ""));
      if (part && part !== given && !hasManualEdits(catalogue, [movement.id])) metadata.derived(movement.id, "title", part);
    }
  }
}
function nameOnTracks(db, albumId, work) {
  const names = db
    .prepare(
      `SELECT DISTINCT i.movement_id AS movement,t.evidence FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id
       CROSS JOIN track_link t ON t.id=s.track_link_id WHERE t.state='active' AND r.work_id=? AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(work, String(albumId))
    .map((row) => {
      const { title, composer, work } = JSON.parse(row.evidence).hints || {};
      const own = withoutComposer(title, composer);
      // What a track says before its movement, or the title of one that is
      // the whole work.
      return [proposedWork({ title: own, work })?.title, row.movement ? null : own].find((name) => name && !unreadable(name) && /\p{L}/u.test(name));
    });
  return names.every((name) => name && name === names[0]) ? names[0] : null;
}
const MOVEMENT_NAME = /^(?:\d+[.)]\s*)?\p{Lu}[\p{L}'’ ]{3}/u;

// Another version of a movement ("VIII. Ihr Bild" twice, "IV. A major
// (alternative text)" after "VIII.") goes right after the one it is a version
// of, where that leaves the whole list in order. Movements that count from one
// again (a ballet's acts) stay as they are.
const VERSION_WORDS = /(?<!\p{L})(?:(?:first|second|third|alternative|other)\s+(?:version|text|setting)|no \d+)(?!\p{L})/giu;
export function besideTheirOriginals(movements, numberOf) {
  const numbers = movements.map(numberOf);
  if (!numbers.every(Boolean) || !numbers.some((n, i) => i && n < numbers[i - 1])) return movements;
  const core = (m) => clean(m.text.replace(VERSION_WORDS, " "));
  const versions = (a, b) => ` ${core(a)} `.startsWith(` ${core(b)} `) || ` ${core(b)} `.startsWith(` ${core(a)} `);
  const sorted = [];
  for (const m of movements) {
    const at = sorted.findLastIndex((other) => numberOf(other) === numberOf(m) && Boolean(core(m)) && versions(other, m));
    if (at < 0) sorted.push(m);
    else sorted.splice(at + 1, 0, m);
  }
  return sorted.every((m, i) => !i || numberOf(m) >= numberOf(sorted[i - 1])) ? sorted : movements;
}
// The movements only files since replaced played, where the new files have
// the movement of that name or number: the work lists them once. A file is
// replaced when it is gone and its album has another at its place.
const LETTERED = /^(?:[ivxlc]+|\d+)[a-d][.)]/i;
function mergeReplaced(db, work, movements) {
  const tracks = db.prepare(
    `SELECT i.id,t.state,json_extract(t.evidence,'$.albumId') AS album,json_extract(t.evidence,'$.hints.discNumber') AS disc,json_extract(t.evidence,'$.hints.trackNumber') AS track
     FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE i.movement_id=?`,
  );
  const held = new Map(movements.map((m) => [m.id, tracks.all(m.id)]));
  const isLive = (m) => held.get(m.id).some((row) => row.state === "active");
  const live = movements.filter(isLive);
  if (!live.length || live.length === movements.length) return movements;
  const places = new Map();
  const placesOf = (album) => {
    if (!places.has(album))
      places.set(
        album,
        new Set(
          db
            .prepare(
              `SELECT json_extract(evidence,'$.hints.discNumber')||'.'||json_extract(evidence,'$.hints.trackNumber') AS at FROM track_link
               WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
            )
            .all(String(album))
            .map((row) => row.at),
        ),
      );
    return places.get(album);
  };
  const numbers = live.map((m) => m.index).filter(Boolean);
  const byNumber = numbers.length === live.length && new Set(numbers).size === numbers.length && !movements.some((m) => LETTERED.test(m.title));
  const move = db.prepare("UPDATE realization_item SET movement_id=?,occurrence=? WHERE id=?");
  return movements.filter((m) => {
    const rows = held.get(m.id);
    if (!rows.length || isLive(m) || !rows.every((row) => row.state === "missing" && placesOf(row.album).has(`${row.disc}.${row.track}`))) return true;
    const twin = live.find((other) => words(other.title) === words(m.title)) || (byNumber && live.find((other) => other.index === m.index));
    if (!twin) return true;
    let occurrence = db.prepare("SELECT max(occurrence) AS n FROM realization_item WHERE movement_id=?").get(twin.id).n;
    for (const row of rows) move.run(twin.id, ++occurrence, row.id);
    db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(twin.id, m.id);
    db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, m.id);
    transferIdentities(db, twin.id, m.id);
    db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), m.id);
    return false;
  });
}

export function tidyMovements(catalogue, albumId, actor) {
  // Tracks all titled with the symphony alone, on the movements their places
  // on the disc give: all of them, or with one missing in between ("5, 6, 8" of
  // four). Where the first or last is missing, their lengths beside other
  // recordings' say which, if one way fits plainly better than the others.
  const untitledPlaces = (db, recording, movements, title) => {
    if (recording.length < 2 || movements.length < 2 || recording.some((item) => item.movement || !namesWhole(item.hints, title))) return [];
    if (new Set(recording.map((item) => `${item.release} ${Number(item.hints.discNumber) || 1} ${recordingTitle(item.hints.title)}`)).size > 1) return [];
    const spots = recording.map((item) => Number(item.hints.trackNumber));
    if (!spots.every(Number.isSafeInteger) || new Set(spots).size !== spots.length) return [];
    const first = Math.min(...spots);
    const spare = movements.length - (Math.max(...spots) - first + 1);
    if (spare < 0) return [];
    const from = (start) => recording.map((item, i) => [item, movements[spots[i] - first + start].id]);
    if (!spare) return from(0);
    const usual = movements.map((m) => {
      const lengths = db
        .prepare(
          `SELECT json_extract(t.evidence,'$.durationMs') AS ms FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
           WHERE i.movement_id=? AND (SELECT count(*) FROM realization_item o WHERE o.segment_id=i.segment_id)=1 AND ms>0 ORDER BY ms`,
        )
        .all(m.id);
      return lengths[lengths.length >> 1]?.ms;
    });
    if (!usual.every(Boolean) || !recording.every((item) => item.durationMs)) return [];
    const fits = Array.from({ length: spare + 1 }, (_, start) => ({
      start,
      off: recording.reduce((sum, item, i) => sum + Math.abs(Math.log(item.durationMs / usual[spots[i] - first + start])), 0) / recording.length,
    })).sort((a, b) => a.off - b.off);
    return fits[0].off < 0.2 && fits[1].off > fits[0].off * 2 ? from(fits[0].start) : [];
  };
  const db = catalogue.db;
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
       CROSS JOIN realization r ON r.id=i.realization_id JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       AND EXISTS(SELECT 1 FROM relation m WHERE m.kind='movement' AND m.source_id=r.work_id)
       AND EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=r.work_id AND x.record_kind='album-work')`,
    )
    .all(String(albumId))
    .map((row) => row.id);
  const holdsBoth = db.prepare(
    "SELECT 1 FROM realization_item a JOIN realization_item b ON b.realization_id=a.realization_id AND b.movement_id=? WHERE a.movement_id=? LIMIT 1",
  );
  const itemsOf = db.prepare(
    `SELECT i.id,i.realization_id AS realization,i.segment_id AS segment,i.movement_id AS movement,t.evidence FROM realization r
     CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
     WHERE r.work_id=? ORDER BY r.rowid,i.sequence`,
  );
  // The movements a correction names, by the words their titles begin or hold.
  // One of several spellings is enough; two movements are both the track's.
  const named = (names, movements) => {
    const found = [...new Set((names || []).flatMap((name) => movements.filter((m) => ` ${words(m.title)} `.includes(` ${words(name)} `)).slice(0, 1)))];
    return found.length ? found.sort((a, b) => movements.indexOf(a) - movements.indexOf(b)) : null;
  };
  // "I. Adagio – Allegro moderato – Poco adagio" is "1a. Adagio - Allegro
  // moderato" and "1b. Poco adagio" of another recording: every word of
  // movements that follow one another, none of them on another track.
  const inOneTrack = (part, movements, held) => {
    const text = movementParts(part || "").text;
    if (!text || movements.some((m) => m.text === text)) return null;
    for (let from = 0; from < movements.length; from++) {
      let joined = "";
      for (let to = from; to < movements.length && !held.has(movements[to].id) && movements[to].text; to++) {
        joined = joined ? `${joined} ${movements[to].text}` : movements[to].text;
        if (joined === text && to > from) return movements.slice(from, to + 1);
        if (!text.startsWith(`${joined} `)) break;
      }
    }
    return null;
  };
  // A track on one movement goes on the ones after it too.
  const alsoOn = (item, movements) => {
    const { performance_work_id: performanceWork } = db.prepare("SELECT performance_work_id FROM realization WHERE id=?").get(item.realization);
    const { recording } = db
      .prepare("SELECT c.recording_id AS recording FROM segment_content x JOIN recording_content c ON c.id=x.content_id WHERE x.segment_id=? AND c.performance_work_id=? LIMIT 1")
      .get(item.segment, performanceWork);
    placeTrack(catalogue, item.realization, performanceWork, recording, item.segment, movements, { more: true });
    // In playing order: each after the track's own place.
    const all = db.prepare("SELECT id,segment_id FROM realization_item WHERE realization_id=? ORDER BY sequence").all(item.realization);
    const extra = all.filter((row) => row.segment_id === item.segment && row.id !== item.id);
    const rest = all.filter((row) => !extra.includes(row));
    rest.splice(rest.findIndex((row) => row.id === item.id) + 1, 0, ...extra);
    const move = db.prepare("UPDATE realization_item SET sequence=? WHERE id=?");
    for (const shift of [1000000, 0]) rest.forEach((row, i) => move.run(shift + i + 1, row.id));
  };
  const place = db.prepare("UPDATE realization_item SET movement_id=?,occurrence=1 WHERE id=?");
  const placeContent = db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)");
  for (const work of works) {
    let movements = workMovements(catalogue, work);
    const ids = [work, ...movements.map((m) => m.id)];
    if (hasManualEdits(catalogue, ids)) continue;
    const title = String(resolvedName(catalogue, work, "title") || "");
    const setSubject = catalogueSubject(title);
    const numberOf = (m) => m.index ?? movementPiece(m, setSubject);
    transaction(db, () => {
      const listed = movements.length;
      movements = mergeReplaced(db, work, movements);
      let merged = listed - movements.length;
      const placesIn = (list) => publishedOrder(words(title), list.map((m) => m.text || words(m.title)));
      const spots = placesIn(movements);
      for (const [i, movement] of movements.entries()) {
        const spelled = spots && movements.slice(0, i).find((m, j) => m && spots[j] === spots[i]);
        const same = spelled || movement.index && movements.slice(0, i).find((m) => m && m.index === movement.index && Boolean(m.piece) === Boolean(movement.piece) && m.text && (m.text === movement.text || sameNameAbbreviated(m.title, movement.title)));
        if (!same || holdsBoth.get(same.id, movement.id)) continue;
        db.prepare("UPDATE realization_item SET movement_id=? WHERE movement_id=?").run(same.id, movement.id);
        db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(same.id, movement.id);
        db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, movement.id);
        transferIdentities(db, same.id, movement.id);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), movement.id);
        movements[i] = null;
        merged++;
      }
      movements = movements.filter(Boolean);
      const numbered = () => {
        const numbers = movements.map(numberOf);
        return numbers.every(Boolean) && new Set(numbers).size === numbers.length;
      };
      const before = movements.map((m) => m.id).join();
      if (numbered()) movements.sort((a, b) => numberOf(a) - numberOf(b));
      else movements = besideTheirOriginals(movements, numberOf);
      const published = placesIn(movements);
      if (published) {
        const at = new Map(movements.map((m, i) => [m.id, published[i]]));
        movements.sort((a, b) => at.get(a.id) - at.get(b.id));
      }
      const moved = movements.map((m) => m.id).join() !== before;
      const items = itemsOf.all(work).map((item) => {
        const evidence = corrected(JSON.parse(item.evidence));
        return { ...item, hints: evidence.hints || {}, durationMs: Number(evidence.durationMs) || 0, release: words(evidence.hints?.album) };
      });
      const oneRelease = new Set(items.map((item) => item.release)).size === 1;
      let placed = 0;
      let added = 0;
      for (const recording of Map.groupBy(items, (item) => item.realization).values()) {
        const run = untitledPlaces(db, recording, movements, title);
        for (const [item, movement] of run) {
          place.run(movement, item.id);
          placeContent.run(movement, item.segment);
          item.movement = movement;
          placed++;
        }
        const held = new Set(recording.map((item) => item.movement).filter(Boolean));
        for (const [i, item] of recording.entries()) {
          if (item.movement) continue;
          const part = partOf(withoutComposer(item.hints.title, item.hints.composer), title, item.hints.work);
          const covers = named(item.hints.movements, movements) || inOneTrack(part, movements, held);
          if (covers) {
            const { n } = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=? AND movement_id=?").get(item.realization, covers[0].id);
            place.run(covers[0].id, item.id);
            if (n) db.prepare("UPDATE realization_item SET occurrence=? WHERE id=?").run(n + 1, item.id);
            placeContent.run(covers[0].id, item.segment);
            if (covers.length > 1) alsoOn(item, covers.slice(1).map((m) => m.id));
            item.movement = covers[0].id;
            for (const m of covers) held.add(m.id);
            placed++;
            continue;
          }
          if (!part || sectionTitles(part).length > 1) continue;
          const free = movements.filter((m) => !held.has(m.id));
          // "1. Largo", "1. Allegro moderato": the first movement on two tracks.
          const before = recording[i - 1];
          const index = movementParts(part).index;
          const on = before?.movement && index && !movementParts(part).piece && movements.find((m) => m.id === before.movement && m.index === index);
          if (on && movements.filter((m) => m.index === index).length === 1 && movementParts(partOf(before.hints.title, title, before.hints.work)).index === index) {
            const { n } = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=? AND movement_id=?").get(item.realization, on.id);
            db.prepare("UPDATE realization_item SET movement_id=?,occurrence=? WHERE id=?").run(on.id, n + 1, item.id);
            db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(on.id, item.segment);
            item.movement = on.id;
            placed++;
            continue;
          }
          let movement = loneMovement(free, { movementTitle: part, title: part }, setSubject, title, movements);
          if (!movement) {
            const number = movementParts(part).index ?? pieceNumber(part, setSubject);
            // "IV. Fuga" after "III. Adagio ma non troppo - Fuga" divides that
            // movement and adds none.
            const name = movementParts(part).text;
            const known = movements.some((m) => m.text && ` ${m.text} `.includes(` ${name} `) && (m.text === name ? !number || !m.index : true));
            let at = -1;
            if (number && !known && !asVariation(part).variation && numbered() && !movements.some((m) => numberOf(m) === number)) {
              at = movements.findIndex((m) => numberOf(m) > number);
              if (at < 0) at = movements.length;
            } else if (!number && !known && oneRelease && !movements.some(numberOf)) {
              const last = recording.slice(0, i).findLast((other) => other.movement)?.movement;
              at = movements.findIndex((m) => m.id === last) + 1;
            }
            if (at < 0) continue;
            movement = catalogue.createEntity("movement");
            new Metadata(catalogue).derived(movement, "title", part);
            catalogue.relate("movement", work, movement, { position: 1000000 + added++ });
            movements.splice(at, 0, { id: movement, title: part, ...movementParts(part) });
          }
          place.run(movement, item.id);
          placeContent.run(movement, item.segment);
          item.movement = movement;
          held.add(movement);
          placed++;
        }
      }
      if (moved || added || merged) {
        db.prepare("UPDATE relation SET position=position+3000000 WHERE kind='movement' AND source_id=?").run(work);
        movements.forEach((m, i) => db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(i + 1, work, m.id));
      }
      if (moved || added || merged || placed) catalogue.audit("work.tidy_movements", work, { albumId, merged, moved, added, placed }, actor);
    });
  }
}
