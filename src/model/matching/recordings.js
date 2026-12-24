// Makes the parts of one recording that an album or an earlier pass divided
// one recording again.
import { transaction } from "../database.js";
import { catalogueOwner } from "../../works.js";
import { composersOf } from "../credits.js";
import { performerNames } from "../contributors.js";
import { fold } from "../../search/normalize.js";
import { clean } from "../../text.js";
import { MULTI_MOVEMENT, catalogueSubject, isCollectionLike, splitTitle, words } from "./titles.js";
import { resolvedName } from "./names.js";
import { albumOrder, workMovements } from "./movements.js";
import { PLACE, followsOn, recordingTitle } from "./groups.js";
import { hasManualEdits, shiftUp } from "./filing.js";
import { albumTracks } from "./repairs.js";

// Moves one realization's recordings, performers and contents to another
// performance of the same album, then drops what is left of it. Its items
// must already have moved.
function absorbPerformance(db, { targetPw, targetPerformance, other, pw, performance, now }) {
  db.prepare("UPDATE recording_content SET performance_work_id=? WHERE performance_work_id=?").run(targetPw, pw);
  for (const link of db.prepare("SELECT id,source_id FROM relation WHERE kind='recording_performance' AND target_id=?").all(performance)) {
    const already = db
      .prepare("SELECT 1 FROM relation WHERE kind='recording_performance' AND source_id=? AND target_id=?")
      .get(link.source_id, targetPerformance);
    if (already) db.prepare("DELETE FROM relation WHERE id=?").run(link.id);
    else db.prepare("UPDATE relation SET target_id=? WHERE id=?").run(targetPerformance, link.id);
  }
  // The performers each part credited, kept once.
  db.prepare(
    `UPDATE credit SET target_id=? WHERE target_id=? AND NOT EXISTS(SELECT 1 FROM credit c WHERE c.target_id=?
       AND c.contributor_id=credit.contributor_id AND c.role=credit.role AND c.instrument IS credit.instrument)`,
  ).run(targetPerformance, performance, targetPerformance);
  db.prepare("DELETE FROM credit WHERE target_id=?").run(performance);
  db.prepare("DELETE FROM realization WHERE id=?").run(other);
  if (!db.prepare("SELECT 1 FROM realization WHERE performance_work_id=?").get(pw)) {
    db.prepare("DELETE FROM relation WHERE id=?").run(pw);
    if (!db.prepare("SELECT 1 FROM relation WHERE source_id=? OR target_id=?").get(performance, performance))
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL").run(now, now, performance);
  }
}

// One performance of a catalogue-numbered work that an album's tracks split
// into several recordings, one per composer credited ("Hexaméron, S. 392":
// Liszt's introduction, then Thalberg's, Pixis's… variations), as matching
// before the owner of the number decided did. Joined in place, so the work
// and its MusicBrainz identity stay; only when the tracks follow one another
// on the album, no movement repeats, and no one picked, favourited or edited
// any of it.
export function joinSplitRecordings(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,r.performance_work_id AS pw,i.id,i.movement_id,i.sequence,t.evidence
       FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE r.work_id IN (SELECT r2.work_id FROM realization r2 JOIN realization_item i2 ON i2.realization_id=r2.id
         JOIN segment s2 ON s2.id=i2.segment_id JOIN track_link t2 ON t2.id=s2.track_link_id
         WHERE CAST(json_extract(t2.evidence,'$.albumId') AS TEXT)=?)`,
    )
    .all(String(albumId))
    .map((row) => {
      const evidence = JSON.parse(row.evidence);
      return {
        ...row,
        albumId: String(evidence.albumId),
        discNumber: Number(evidence.hints?.discNumber) || 1,
        trackNumber: Number(evidence.hints?.trackNumber),
        composers: [...(evidence.hints?.composer || [])].map((name) => String(name).trim().toLowerCase()).sort().join("|"),
      };
    });
  const byWork = new Map();
  for (const row of rows) byWork.set(row.work, [...(byWork.get(row.work) || []), row]);
  const picked = db.prepare(
    "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?",
  );
  const performanceOf = db.prepare("SELECT source_id FROM relation WHERE id=?");
  const favourite = db.prepare("SELECT 1 FROM user_recording_state WHERE performance_id=?");
  let repaired = 0;
  for (const [work, items] of byWork) {
    const realizations = [...new Set(items.map((item) => item.realization))];
    if (realizations.length < 2) continue;
    // Split by who is credited, not for some other reason: arias of one
    // opera on a highlights album stay the excerpts they are.
    const credits = new Set(realizations.map((id) => [...new Set(items.filter((item) => item.realization === id).map((item) => item.composers))].sort().join("/")));
    if (credits.size < 2) continue;
    const title = String(resolvedName(catalogue, work, "title") || "");
    if (!catalogueOwner(title).length) continue;
    // Every recording of the work on this one album, and nowhere else.
    const albums = new Set(items.map((item) => item.albumId));
    if (albums.size !== 1 || !albums.has(String(albumId))) continue;
    if (items.some((item) => !Number.isSafeInteger(item.trackNumber))) continue;
    const ordered = [...items].sort(albumOrder);
    if (ordered.some((item, i) => i && !followsOn(ordered[i - 1], item))) continue;
    const movements = ordered.map((item) => item.movement_id);
    if (movements.some((id) => id == null) || new Set(movements).size !== movements.length) continue;
    if (realizations.some((id) => picked.get(id, id))) continue;
    const performances = new Map(items.map((item) => [item.realization, performanceOf.get(item.pw)?.source_id]));
    if ([...performances.values()].some((id) => !id || favourite.get(id))) continue;
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (hasManualEdits(catalogue, ids)) continue;
    // The recording that holds the album's first track keeps the rest.
    const target = ordered[0].realization;
    const targetPw = ordered[0].pw;
    const targetPerformance = performances.get(target);
    const now = Date.now();
    transaction(db, () => {
      // Album order, through a gap so the unique sequence never collides.
      ordered.forEach((item, i) =>
        db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 2000000 + i + 1, item.id),
      );
      ordered.forEach((item, i) => db.prepare("UPDATE realization_item SET sequence=? WHERE id=?").run(i + 1, item.id));
      for (const other of realizations) {
        if (other === target) continue;
        const pw = items.find((item) => item.realization === other).pw;
        absorbPerformance(db, { targetPw, targetPerformance, other, pw, performance: performances.get(other), now });
      }
      catalogue.audit(
        "work.join_split_recordings",
        work,
        { albumId: ordered[0].albumId, joined: realizations.filter((id) => id !== target), into: target },
        actor,
      );
    });
    repaired++;
  }
  return repaired;
}

// One performance of a stage work (an opera, a ballet) that MusicBrainz
// splits: a track inside the run whose recording it links to a sibling
// version (Petrushka's 1946 revision, Aida in English) went to that
// version's work. Tracks that follow one another on an album under one
// title, by one composer, are one performance, so the stray tracks join the
// work most of the run belongs to, each after the movement before it.
// Only when both works came from MusicBrainz and no catalogue number tells
// them apart, and no one picked, favourited or edited the stray tracks.
export function joinSiblingRuns(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,r.performance_work_id AS pw,i.id,i.movement_id,t.evidence
       FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((row) => {
      const evidence = JSON.parse(row.evidence);
      return {
        ...row,
        albumId: String(evidence.albumId),
        discNumber: Number(evidence.hints?.discNumber) || 1,
        trackNumber: Number(evidence.hints?.trackNumber),
      };
    })
    .filter((row) => Number.isSafeInteger(row.trackNumber));
  const titles = new Map();
  const titleOf = (work) => {
    if (!titles.has(work)) titles.set(work, String(resolvedName(catalogue, work, "title") || ""));
    return titles.get(work);
  };
  // The whole title, less a trailing catalogue number ("Carmen, WD 31" is
  // Carmen); "Volume 1" and "Volume 2" stay apart, as do two numbers.
  const TRAILING_NUMBER = /,\s*([A-Z]{1,5}\.?\s*\d[\w./:-]*)\s*$/;
  const nameOf = (work) => words(titleOf(work).replace(TRAILING_NUMBER, ""));
  const numberOf = (work) => words(titleOf(work).match(TRAILING_NUMBER)?.[1] || "");
  const sameWork = (a, b) =>
    a === b || (nameOf(a) && nameOf(a) === nameOf(b) && (!numberOf(a) || !numberOf(b) || numberOf(a) === numberOf(b)));
  const composers = (work) =>
    db.prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'").all(work).map((row) => row.contributor_id);
  const identified = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND state='active'");
  const itemCount = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=?");
  const usedElsewhere = db.prepare("SELECT 1 FROM realization_item WHERE movement_id=? AND realization_id!=?");
  const picked = db.prepare(
    "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?",
  );
  const performanceOf = db.prepare("SELECT source_id FROM relation WHERE id=?");
  const favourite = db.prepare("SELECT 1 FROM user_recording_state WHERE performance_id=?");
  const byAlbum = new Map();
  for (const row of rows) byAlbum.set(row.albumId, [...(byAlbum.get(row.albumId) || []), row]);
  let repaired = 0;
  for (const items of byAlbum.values()) {
    const runs = [];
    for (const item of items.sort(albumOrder)) {
      const last = runs.at(-1)?.at(-1);
      if (last && followsOn(last, item) && sameWork(last.work, item.work)) runs.at(-1).push(item);
      else runs.push([item]);
    }
    for (const run of runs) {
      const sizes = new Map();
      for (const item of run) sizes.set(item.realization, (sizes.get(item.realization) || 0) + 1);
      if (sizes.size < 2) continue;
      const [target, most] = [...sizes].sort((a, b) => b[1] - a[1])[0];
      const work = run.find((item) => item.realization === target).work;
      // The run holds the whole of each recording, and the larger one is the
      // performance.
      if ([...sizes].some(([id, n]) => itemCount.get(id).n !== n)) continue;
      if ([...sizes].some(([id, n]) => id !== target && n >= most)) continue;
      const works = [...new Set(run.map((item) => item.work))];
      if (works.length < 2 || works.some((id) => !identified.get(id))) continue;
      const subjects = works.map((id) => catalogueSubject(titleOf(id))).filter(Boolean);
      if (new Set(subjects).size > 1) continue;
      const own = new Set(composers(work));
      if (works.some((id) => !composers(id).some((person) => own.has(person)))) continue;
      const strays = run.filter((item) => item.realization !== target);
      if (strays.some((item) => item.work === work || item.movement_id == null || usedElsewhere.get(item.movement_id, item.realization))) continue;
      const others = [...new Set(strays.map((item) => item.realization))];
      if (others.some((id) => picked.get(id, id))) continue;
      const performances = new Map(run.map((item) => [item.realization, performanceOf.get(item.pw)?.source_id]));
      if (others.some((id) => !performances.get(id) || favourite.get(performances.get(id)))) continue;
      const ids = works.flatMap((id) => [id, ...workMovements(catalogue, id).map((m) => m.id)]);
      if (hasManualEdits(catalogue, ids)) continue;
      const targetPw = run.find((item) => item.realization === target).pw;
      const now = Date.now();
      transaction(db, () => {
        // Each stray movement moves to the work, right after the movement
        // of the track before it.
        let after = null;
        for (const item of run) {
          if (item.realization === target) {
            after = item.movement_id;
            continue;
          }
          const position = after
            ? db.prepare("SELECT position FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").get(work, after).position + 1
            : 1;
          shiftUp(catalogue, "relation", "position", "kind='movement' AND source_id=?", [work], position);
          db.prepare("UPDATE relation SET source_id=?,position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(
            work,
            position,
            item.work,
            item.movement_id,
          );
          after = item.movement_id;
        }
        run.forEach((item, i) =>
          db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 2000000 + i + 1, item.id),
        );
        run.forEach((item, i) => db.prepare("UPDATE realization_item SET sequence=? WHERE id=?").run(i + 1, item.id));
        for (const other of others)
          absorbPerformance(db, {
            targetPw,
            targetPerformance: performances.get(target),
            other,
            pw: strays.find((item) => item.realization === other).pw,
            performance: performances.get(other),
            now,
          });
        catalogue.audit(
          "work.join_sibling_runs",
          work,
          { albumId: run[0].albumId, joined: [...new Set(strays.map((item) => item.work))], tracks: strays.length },
          actor,
        );
      });
      repaired++;
    }
  }
  return repaired;
}

// Same-titled tracks of a piece whose title names no form with movements
// ("The Bells, Op. 35" four times) are its parts, not takes of it: three or
// more, or two of clearly different lengths.
const partsNotTakes = (run) => {
  const lengths = run.map((item) => Number(item.evidence.durationMs) || 0);
  return run.length > 2 || Math.min(...lengths) < Math.max(...lengths) * 0.75;
};

// Different parts of a work with other pieces between them ("Les Boréades"
// here and there on a history of music, two of six songs without words) are
// one entry of the album, by the same people. Not where the album plays any
// part twice: which of them go together, nothing says.
const partsApart = (runs) => {
  const parts = runs.flat().map((item) => item.movement_id);
  return runs.length > 1 && parts.every(Boolean) && new Set(parts).size === parts.length;
};
// The same people: every name one track gives is on the other, or two are (an
// opera's scenes share the orchestra and conductor, not the singers). Tracks
// that name nobody could be anyone's.
const samePeople = (one, two) => {
  const [few, many] = [new Set(one), new Set(two)].sort((a, b) => a.size - b.size);
  const shared = [...few].filter((name) => many.has(name)).length;
  return shared > 0 && (shared === few.size || shared > 1);
};
const gathered = (runs, players) => {
  const groups = [];
  for (const run of runs) {
    const group = groups.find((other) => other.every((a) => run.every((b) => samePeople(players(a), players(b)))));
    if (group) group.push(...run);
    else groups.push([...run]);
  }
  return groups;
};

// One release Aurral lists as several albums (its artist twice in the
// Library, say), whose files share a folder, an album title and an album
// artist: a work whose tracks fall on both sides was two recordings of it.
// So was one whose files Aurral took in a few at a time (a copy replaced, a
// track found later), each lot matched on its own. Those are joined where the tracks follow one another in the folder, the
// same people play, and either no movement or title repeats or every track is
// titled with the same symphony (concerto…) alone; the latter take the work's
// movements in order once there are as many. A pick or favourite of one of
// them stands for the whole.
export function joinSplitAlbums(catalogue, albumId, actor) {
  const db = catalogue.db;
  const releaseOf = (evidence) =>
    evidence.path && evidence.hints?.album
      ? JSON.stringify([evidence.path.slice(0, evidence.path.lastIndexOf("/")), words(evidence.hints.album), words(evidence.hints.albumArtist || "")])
      : null;
  const placeOf = ({ id, evidence: text }) => {
    const evidence = JSON.parse(text);
    return { track: id, evidence, release: releaseOf(evidence), albumId: String(evidence.albumId), discNumber: Number(evidence.hints?.discNumber) || 1, trackNumber: Number(evidence.hints?.trackNumber) };
  };
  // One Aurral album is one release, wherever its files are: a replaced file
  // can land in another folder, under another album artist.
  const onRelease = (track) => track.albumId === String(albumId) || here.has(track.release);
  const here = new Set(albumTracks(catalogue, albumId).map(({ evidence }) => releaseOf(evidence)).filter(Boolean));
  if (!here.size) return;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,r.performance_work_id AS pw,i.id AS item,i.segment_id AS segment,i.movement_id,i.sequence,t.id,t.evidence
       FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       WHERE r.work_id IN (SELECT r2.work_id FROM realization r2 JOIN realization_item i2 ON i2.realization_id=r2.id
         JOIN segment s2 ON s2.id=i2.segment_id JOIN track_link t2 ON t2.id=s2.track_link_id
         WHERE CAST(json_extract(t2.evidence,'$.albumId') AS TEXT)=?)`,
    )
    .all(String(albumId))
    .map((row) => ({ ...row, ...placeOf(row) }));
  const inWork = [...Map.groupBy(rows.filter(onRelease), (row) => row.work).values()].filter(
    (items) => new Set(items.map((item) => item.realization)).size > 1,
  );
  if (!inWork.length) return;
  // Every place on the release, in order: a track missing from the Library
  // leaves no gap between those beside it.
  const folders = [...here].map((release) => `${JSON.parse(release)[0]}/`);
  const place = (track) => track.discNumber * 100000 + track.trackNumber;
  const places = [
    ...new Set(
      db
        .prepare(
          `SELECT DISTINCT id,evidence FROM track_link t WHERE state='active' AND (CAST(json_extract(evidence,'$.albumId') AS TEXT)=?
             OR EXISTS(SELECT 1 FROM json_each(?) f WHERE substr(json_extract(t.evidence,'$.path'),1,length(f.value))=f.value))`,
        )
        .all(String(albumId), JSON.stringify(folders))
        .map(placeOf)
        .filter((track) => onRelease(track) && Number.isSafeInteger(track.trackNumber))
        .map(place),
    ),
  ].sort((a, b) => a - b);
  const order = new Map(places.map((at, i) => [at, i]));
  const at = (item) => order.get(place(item));
  const filed = new Set(
    db
      .prepare(
        `SELECT DISTINCT t.id,t.evidence FROM track_link t JOIN segment s ON s.track_link_id=t.id JOIN realization_item i ON i.segment_id=s.id
         WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
      )
      .all(String(albumId))
      .map((row) => place(placeOf(row))),
  );
  const itemCount = db.prepare(
    `SELECT count(*) AS n FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
     WHERE i.realization_id=?`,
  );
  // Files that are gone, still in place on their recordings.
  const gone = db.prepare(
    `SELECT i.id AS item,i.movement_id,t.id,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
     JOIN track_link t ON t.id=s.track_link_id AND t.state!='active' WHERE i.realization_id=? ORDER BY i.sequence`,
  );
  const chosen = db.prepare(
    "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=? UNION SELECT 1 FROM user_recording_state WHERE performance_id=?",
  );
  const performanceOf = db.prepare("SELECT source_id FROM relation WHERE id=?");
  const composerNames = db.prepare(
    `SELECT json_extract(a.value,'$') AS name FROM credit k JOIN field_resolution f ON f.target_id=k.contributor_id AND f.field='name'
     JOIN assertion a ON a.id=f.assertion_id WHERE k.target_id=? AND k.role='composer' AND k.state='active'`,
  );
  // Who the tags say plays: none, for a file that names only its composer
  // (whose name the artist tag can spell another way than the composer tag).
  const players = ({ work, evidence: { hints } }) => {
    const names = [hints.conductor, ...(hints.performers || []).map((name) => String(name).replace(/\s*\([^()]*\)\s*$/, "")), ...performerNames(hints, composersOf(hints))];
    const wrote = new Set([...composersOf(hints), ...composerNames.all(work).map((row) => String(row.name))].map((name) => fold(name).split(" ").at(-1)));
    return names.filter((name) => typeof name === "string" && name.trim()).map((name) => fold(name).replace(/\bst\b/g, "saint")).filter((name) => !wrote.has(name.split(" ").at(-1)));
  };
  // An opera's scenes each name their singers.
  const scene = (item) => PLACE.test(splitTitle(clean(item.evidence.hints.title)).head || "");
  const together = (a, b) => {
    if (scene(a) && scene(b)) return true;
    const [one, two] = [players(a), players(b)];
    return !one.length || !two.length || one.some((name) => two.includes(name));
  };
  for (const items of inWork) {
    const { work } = items[0];
    // Two files at one place (two copies, say): which comes first is unclear.
    const held = new Map(items.map((item) => [item.track, at(item)]));
    if ([...held.values()].includes(undefined) || new Set(held.values()).size !== held.size) continue;
    items.sort((a, b) => at(a) - at(b) || a.sequence - b.sequence);
    // A track in between that no work has leaves no gap either.
    const between = (from, to) => places.slice(from + 1, to).some((spot) => filed.has(spot));
    const runs = [];
    for (const item of items) {
      const last = runs.at(-1)?.at(-1);
      const joins =
        last &&
        (runs.at(-1).some((other) => other.realization === item.realization) || (at(item) - at(last) <= 2 && !between(at(last), at(item)) && together(item, last)));
      if (joins) runs.at(-1).push(item);
      else runs.push([item]);
    }
    const title = String(resolvedName(catalogue, work, "title") || "");
    const movements = workMovements(catalogue, work);
    const ids = [work, ...movements.map((m) => m.id)];
    for (const run of partsApart(runs) ? gathered(runs, players) : runs) {
      const realizations = [...new Set(run.map((item) => item.realization))];
      if (realizations.length < 2) continue;
      // The whole of each recording, not its half in this run.
      if (realizations.some((id) => itemCount.get(id).n !== run.filter((item) => item.realization === id).length)) continue;
      const placed = run.filter((item) => item.movement_id);
      const titles = new Map(run.map((item) => [item.track, recordingTitle(item.evidence.hints.title)]));
      const different = new Set(titles.values()).size;
      const untitled = !placed.length && different === 1;
      if (untitled) {
        if (isCollectionLike(title) || (!MULTI_MOVEMENT.test(title) && !partsNotTakes(run))) continue;
        if (movements.length && run.length > movements.length) continue;
      } else if (new Set(placed.map((item) => item.movement_id)).size !== placed.length || (placed.length !== run.length && different !== titles.size)) continue;
      if (hasManualEdits(catalogue, ids)) continue;
      const performances = new Map(run.map((item) => [item.realization, performanceOf.get(item.pw).source_id]));
      const picks = realizations.filter((id) => chosen.get(id, id, performances.get(id)));
      if (picks.length > 1) continue;
      const target = picks[0] ?? realizations[0];
      const targetPw = run.find((item) => item.realization === target).pw;
      const inOrder = untitled && run.length === movements.length;
      const now = Date.now();
      transaction(db, () => {
        // A file here now takes the place of the one it replaced.
        const taken = new Set(run.flatMap((item) => [item.movement_id, place(item)]).filter(Boolean));
        const left = realizations.flatMap((id) => gone.all(id));
        const kept = left.filter((item) => {
          if (!taken.has(item.movement_id) && !taken.has(place(placeOf(item)))) return true;
          catalogue.detachItem(item.item, { dropRecording: true });
          return false;
        });
        kept.forEach((item, i) => db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 3000000 + i, item.item));
        run.forEach((item, i) => db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 2000000 + i, item.item));
        run.forEach((item, i) => {
          const movement = inOrder ? movements[i].id : item.movement_id;
          db.prepare("UPDATE realization_item SET sequence=?,movement_id=?,occurrence=? WHERE id=?").run(i + 1, movement, movement ? 1 : i + 1, item.item);
          if (inOrder) db.prepare("UPDATE recording_content SET movement_id=? WHERE id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(movement, item.segment);
        });
        kept.forEach((item, i) => db.prepare("UPDATE realization_item SET sequence=?,occurrence=? WHERE id=?").run(run.length + i + 1, item.movement_id ? 1 : run.length + i + 1, item.item));
        for (const other of realizations) {
          if (other === target) continue;
          const { pw } = run.find((item) => item.realization === other);
          absorbPerformance(db, { targetPw, targetPerformance: performances.get(target), other, pw, performance: performances.get(other), now });
        }
        catalogue.audit("work.join_split_albums", work, { albums: [...new Set(run.map((item) => item.albumId))], joined: realizations.filter((id) => id !== target), into: target }, actor);
      });
    }
  }
}
