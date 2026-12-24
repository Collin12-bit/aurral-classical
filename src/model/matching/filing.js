// Files tracks under a work's movements, and works in their collections.
import { Metadata } from "../metadata.js";
import { transaction } from "../database.js";
import { composersOf } from "../credits.js";
import { bookName, catalogueSubject, movementParts, movementTitle, namesWithin, normalized, splitTitle, twinName, withoutComposer, words } from "./titles.js";
import { composerEntity, resolvedName } from "./names.js";
import { combined, mapToMovements, movementPiece, namedMovement, pieceNumber, sectionTitles, workMovements } from "./movements.js";

// Moves rows at or after `from` up one, through a gap, so unique positions
// never collide mid-update.
export function shiftUp(catalogue, table, column, where, args, from, by = 1) {
  catalogue.db
    .prepare(`UPDATE ${table} SET ${column}=${column}+1000000 WHERE ${where} AND ${column}>=?`)
    .run(...args, from);
  catalogue.db
    .prepare(`UPDATE ${table} SET ${column}=${column}-${1000000 - by} WHERE ${where} AND ${column}>=1000000`)
    .run(...args);
}

// A movement's own composers beyond the work's, such as Süßmayr on the
// Lacrimosa, stay on that movement's recording.
export function creditMovementComposers(catalogue, metadata, index, recording, track, group) {
  const work = new Set(group.composers.map(normalized));
  (track.composers || [])
    .filter((name) => !work.has(normalized(name)))
    .forEach((name, i) => {
      const person = composerEntity(catalogue, metadata, index, name, group.composerIds?.[name]);
      // Several people have this name and nothing tells which wrote it:
      // no one is credited.
      if (!person) return;
      if (!catalogue.db.prepare("SELECT 1 FROM credit WHERE target_id=? AND contributor_id=? AND role='composer' AND state='active'").get(recording, person))
        catalogue.credit(recording, person, "composer", { position: i + 1 });
    });
}

// A track's recording and segment on its movements: one, or each section
// it names in turn ("Theme / II. / III." on one track). The next sequence
// in the realization; a movement it already has is its next part.
export function placeTrack(catalogue, realization, performanceWork, recording, segment, movement, { more = false } = {}) {
  const db = catalogue.db;
  const list = Array.isArray(movement) ? movement : [movement];
  let sequence = db.prepare("SELECT coalesce(max(sequence),0) AS n FROM realization_item WHERE realization_id=?").get(realization).n;
  let position = db.prepare("SELECT coalesce(max(position),0) AS n FROM recording_content WHERE recording_id=?").get(recording).n;
  list.forEach((id, j) => {
    const content = catalogue.recordingContent(recording, performanceWork, { movement: id, position: ++position });
    catalogue.segmentContent(segment, content);
    // Untitled tracks of one recording (no movement) count up the same way.
    const occurrence = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=? AND movement_id IS ?").get(realization, id ?? null).n + 1;
    catalogue.realizationItem(realization, segment, { movement: id, sequence: ++sequence, occurrence, intentionalOverlap: more || j > 0 });
  });
}
export function joinCollection(catalogue, metadata, work, { id: mbid, title }, actor) {
  const db = catalogue.db;
  if (!title || db.prepare("SELECT 1 FROM relation WHERE kind='collection_member' AND target_id=?").get(work)) return;
  let collection = mbid
    ? db.prepare("SELECT entity_id AS id FROM external_identity WHERE provider='musicbrainz' AND record_kind='collection' AND record_id=? AND state='active'").get(mbid)?.id
    : null;
  if (!collection)
    collection = db
      .prepare("SELECT id FROM entity WHERE kind='collection' AND deleted_at IS NULL ORDER BY created_at")
      .all()
      .map((row) => row.id)
      .find((id) => bookName(resolvedName(catalogue, id, "title")) === bookName(title));
  if (!collection) {
    collection = catalogue.createEntity("collection");
    metadata.derived(collection, "title", title);
    if (mbid) catalogue.externalIdentity(collection, "musicbrainz", "collection", mbid, { evidence: { source: "parent-work" } });
  } else if (mbid && !db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='collection'").get(collection))
    catalogue.externalIdentity(collection, "musicbrainz", "collection", mbid, { evidence: { source: "parent-work" } });
  const position = (db.prepare("SELECT max(position) AS n FROM relation WHERE kind='collection_member' AND source_id=?").get(collection).n || 0) + 1;
  catalogue.relate("collection_member", collection, work, { position });
  catalogue.audit("work.join_collection", work, { collection, title }, actor);
}

// A movement's own MusicBrainz work, so another album's recording of
// "Nessun dorma" finds it whatever its title says.
const LEAF = "movement-work";
function movementWithLeaf(catalogue, work, leaf) {
  if (!leaf) return null;
  return (
    catalogue.db
      .prepare(
        `SELECT x.entity_id AS id FROM external_identity x JOIN relation r ON r.kind='movement' AND r.target_id=x.entity_id AND r.source_id=?
         WHERE x.provider='musicbrainz' AND x.record_kind='${LEAF}' AND x.record_id=? AND x.state='active'`,
      )
      .get(work, leaf)?.id ?? null
  );
}
export function recordLeaf(catalogue, movement, leaf, source = "recording") {
  if (!movement || !leaf) return false;
  const held = catalogue.db.prepare(`SELECT entity_id FROM external_identity WHERE provider='musicbrainz' AND record_kind='${LEAF}' AND record_id=? AND state='active'`).get(leaf);
  const own = catalogue.db.prepare(`SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='${LEAF}' AND state='active'`).get(movement);
  if (held || own) return false;
  catalogue.externalIdentity(movement, "musicbrainz", LEAF, leaf, { evidence: { source } });
  return true;
}
// Tracks already in works carry their movement's MusicBrainz work in their
// tags (MusicBrainz Work Id): it becomes the movement's, so excerpts and
// recordings matched later find that movement. Only a track on one movement,
// a tag that isn't the work's own MusicBrainz work, and an ID no other
// movement holds; a movement keeps the first it gets. No lookups.
export function recordTaggedLeaves(catalogue, { albumId, strays = new Map() }) {
  const rows = catalogue.db
    .prepare(
      `SELECT i.movement_id AS movement,r.work_id AS work,t.id AS track,json_extract(t.evidence,'$.hints.workId') AS leaf
       FROM realization_item i JOIN realization r ON r.id=i.realization_id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       WHERE i.movement_id IS NOT NULL AND coalesce(json_extract(t.evidence,'$.hints.workId'),'')!=''
       AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       AND NOT EXISTS(SELECT 1 FROM realization_item o WHERE o.segment_id=i.segment_id AND o.id!=i.id)
       AND NOT EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=i.movement_id AND x.provider='musicbrainz' AND x.record_kind='${LEAF}' AND x.state='active')
       AND NOT EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=r.work_id AND x.provider='musicbrainz' AND x.record_kind='work' AND x.record_id=json_extract(t.evidence,'$.hints.workId'))`,
    )
    .all(String(albumId));
  let recorded = 0;
  for (const { movement, leaf, track } of rows) if (!strays.has(track) && recordLeaf(catalogue, movement, String(leaf), "work-id-tag")) recorded++;
  return recorded;
}

// A work made only from excerpts (an overture here, an aria there), or
// whose every movement carries its MusicBrainz work: its movements are what
// albums happened to play, in no settled order, and a MusicBrainz work none
// of them has is certainly one it lacks.
function excerptsOnly(catalogue, work) {
  const records = catalogue.db.prepare("SELECT evidence FROM external_identity WHERE entity_id=? AND record_kind='album-work' AND state='active'").all(work);
  if (records.length > 0 && records.every((row) => JSON.parse(row.evidence).excerpt === true)) return true;
  const movements = workMovements(catalogue, work);
  return movements.length > 0 && movements.every((m) =>
    catalogue.db.prepare(`SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='${LEAF}' AND state='active'`).get(m.id),
  );
}
// An excerpt's movement on a work: the one with its MusicBrainz work, the
// one it names, or the one whose name its words make up. On a work made only
// from excerpts, an excerpt it lacks is added at the end. Null otherwise.
export function placeExcerpt(catalogue, metadata, work, existing, track, setSubject, used = new Set()) {
  const byLeaf = movementWithLeaf(catalogue, work, track.providerLeaf);
  if (byLeaf) return used.has(byLeaf) ? null : byLeaf;
  const named = namedMovement(existing, track.movementTitle, used, setSubject);
  const workTitle = resolvedName(catalogue, work, "title") || "";
  const within = existing.filter((m) => !used.has(m.id) && namesWithin(m.title, track.movementTitle, workTitle));
  const found = named || (within.length === 1 ? within[0] : null);
  if (found) {
    recordLeaf(catalogue, found.id, track.providerLeaf);
    return found.id;
  }
  if (within.length || !excerptsOnly(catalogue, work)) return null;
  const position = (catalogue.db.prepare("SELECT max(position) AS n FROM relation WHERE kind='movement' AND source_id=?").get(work).n || 0) + 1;
  const movement = catalogue.createEntity("movement");
  metadata.derived(movement, "title", track.movementTitle || track.title);
  metadata.derived(movement, "movementNumber", String(position));
  catalogue.relate("movement", work, movement, { position });
  recordLeaf(catalogue, movement, track.providerLeaf);
  return movement;
}

// An auto-made work holding only part of a piece (two of Debussy's six
// Children's Corner pieces, two of nine Études-tableaux) takes a fuller
// album's movements. Only when nobody edited the work or its movements,
// every movement it has is on this album, by name, abbreviated name or
// piece number, once each and in the album's order, and every other track
// names its movement. The work's movements then follow the album; the
// movements it had keep their recordings. Null when any of that fails.
export function expandIncompleteWork(catalogue, metadata, work, existing, ordered, setSubject, group, actor) {
  if (ordered.length <= existing.length || ordered.some((track) => sectionTitles(track.movementTitle).length > 1)) return null;
  const ids = [work, ...existing.map((m) => m.id)];
  const madeByMatching = catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(work);
  if (!madeByMatching || hasManualEdits(catalogue, ids)) return null;
  const used = new Set();
  // A movement's own MusicBrainz work settles it first.
  const mapped = ordered.map((track) => {
    const leaf = movementWithLeaf(catalogue, work, track.providerLeaf);
    const movement = (leaf && !used.has(leaf) && existing.find((m) => m.id === leaf)) || namedMovement(existing, track.movementTitle, used, setSubject);
    if (movement) used.add(movement.id);
    return movement;
  });
  // A work made only from excerpts: each excerpt is in exactly one track,
  // by its words; its movements follow no order until a full album gives one.
  const loose = excerptsOnly(catalogue, work);
  if (loose) {
    const workTitle = resolvedName(catalogue, work, "title") || "";
    for (const movement of existing) {
      if (used.has(movement.id)) continue;
      const named = ordered.map((track, i) => i).filter((i) => !mapped[i] && namesWithin(movement.title, ordered[i].movementTitle, workTitle));
      if (named.length !== 1) continue;
      mapped[named[0]] = movement;
      used.add(movement.id);
    }
  }
  // A movement named with the work's own name ("Troika (The Seasons:
  // November)"): the rest of its words, two at least, in exactly one track.
  const workWords = words(resolvedName(catalogue, work, "title") || "").split(" ");
  for (const movement of existing) {
    if (used.has(movement.id)) continue;
    const rest = words(movement.title).split(" ").filter(Boolean);
    for (const word of workWords) if (rest.includes(word)) rest.splice(rest.indexOf(word), 1);
    if (rest.length < 2) continue;
    const named = ordered
      .map((track, i) => [i, words(movementParts(track.movementTitle).text).split(" ")])
      .filter(([i, text]) => !mapped[i] && rest.every((word) => text.includes(word)));
    if (named.length !== 1) continue;
    mapped[named[0][0]] = movement;
    used.add(movement.id);
  }
  if (used.size !== existing.length) return null;
  const positions = mapped.filter(Boolean).map((m) => m.position);
  if (!loose && positions.some((position, i) => i && position < positions[i - 1])) return null;
  // A new track must name its movement, and not a number the work holds.
  const held = new Set(existing.map((m) => movementPiece(m, setSubject)).filter((n) => n != null));
  for (const [i, track] of ordered.entries()) {
    if (mapped[i]) continue;
    const name = movementParts(track.movementTitle).text;
    const piece = pieceNumber(track.movementTitle, setSubject);
    if (!name || (piece != null && held.has(piece))) return null;
    // A track continuing a movement the work names in full ("IV. Fuga"
    // after "III. Adagio ma non troppo - Fuga") divides it, adds nothing.
    if (existing.some((m) => m.text && ` ${m.text} `.includes(` ${name} `))) return null;
  }
  // Renumber through a gap, so unique positions never collide.
  catalogue.db.prepare("UPDATE relation SET position=position+1000000 WHERE kind='movement' AND source_id=?").run(work);
  const result = ordered.map((track, i) => {
    const position = i + 1;
    let movement = mapped[i]?.id;
    if (movement) catalogue.db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(position, work, movement);
    else {
      movement = catalogue.createEntity("movement");
      metadata.derived(movement, "title", track.movementTitle);
      catalogue.relate("movement", work, movement, { position });
    }
    metadata.derived(movement, "movementNumber", String(position));
    recordLeaf(catalogue, movement, track.providerLeaf);
    return movement;
  });
  catalogue.audit("work.auto_match_expand", work, { albumId: group.albumId, from: existing.length, to: result.length, tracks: ordered.map((t) => t.id) }, actor);
  return result;
}

// A work an album made with several sections a movement ("Theme / II. /
// III."; Rachmaninoff's variation sets, from an album giving several
// variations a track) gets one movement per section. Every recording of
// the work is placed again on the new movements from its tracks' titles;
// when any recording can't be, nothing changes. Only works matching made
// and nobody edited.
export function splitCombinedMovements(catalogue, work, actor = null) {
  const db = catalogue.db;
  const existing = workMovements(catalogue, work);
  if (!existing.some(combined)) return false;
  const ids = [work, ...existing.map((m) => m.id)];
  const madeByMatching = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(work);
  if (!madeByMatching || hasManualEdits(catalogue, ids)) return false;
  const workTitle = resolvedName(catalogue, work, "title") || "";
  const setSubject = catalogueSubject(workTitle);
  const realizations = db.prepare("SELECT id,performance_work_id FROM realization WHERE work_id=? ORDER BY rowid").all(work);
  // Each realization's tracks, in order, with their recordings.
  const placed = realizations.map((realization) => {
    const tracks = [];
    for (const item of db
      .prepare(
        `SELECT i.id,i.segment_id,i.movement_id,s.track_link_id,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=? ORDER BY i.sequence`,
      )
      .all(realization.id)) {
      if (tracks.at(-1)?.segment === item.segment_id) continue;
      const hints = JSON.parse(item.evidence).hints || {};
      const recording = db
        .prepare(
          `SELECT c.recording_id AS id FROM segment_content x JOIN recording_content c ON c.id=x.content_id
           WHERE x.segment_id=? AND c.performance_work_id=? LIMIT 1`,
        )
        .get(item.segment_id, realization.performance_work_id)?.id;
      tracks.push({
        segment: item.segment_id,
        recording,
        movement: item.movement_id,
        movementTitle: movementTitle({ title: withoutComposer(hints.title || "", composersOf(hints)), work: hints.work }, workTitle),
      });
    }
    return { realization, tracks };
  });
  if (placed.some(({ tracks }) => tracks.some((track) => !track.recording))) return false;
  const metadata = new Metadata(catalogue);
  try {
    transaction(db, () => {
      // The new movements, in order; a combined movement keeps its id as its
      // first section.
      db.prepare("UPDATE relation SET position=position+1000000 WHERE kind='movement' AND source_id=?").run(work);
      let position = 0;
      for (const movement of existing) {
        const titles = sectionTitles(movement.title);
        titles.forEach((title, j) => {
          const id = j ? catalogue.createEntity("movement") : movement.id;
          position++;
          if (j) catalogue.relate("movement", work, id, { position });
          else db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(position, work, id);
          if (titles.length > 1) metadata.derived(id, "title", title);
          metadata.derived(id, "movementNumber", String(position));
        });
      }
      const fine = workMovements(catalogue, work);
      for (const { realization, tracks } of placed) {
        const mapped = mapToMovements(fine, tracks, { setSubject, sections: true });
        if (!mapped) throw new Error("unplaced");
        const items = db.prepare("SELECT id,segment_id FROM realization_item WHERE realization_id=?").all(realization.id);
        for (const item of items) {
          db.prepare("DELETE FROM realization_item WHERE id=?").run(item.id);
          for (const { content_id: content } of db.prepare("SELECT content_id FROM segment_content WHERE segment_id=?").all(item.segment_id)) {
            db.prepare("DELETE FROM segment_content WHERE segment_id=? AND content_id=?").run(item.segment_id, content);
            db.prepare("DELETE FROM recording_content WHERE id=? AND performance_work_id=?").run(content, realization.performance_work_id);
          }
        }
        tracks.forEach((track, i) => placeTrack(catalogue, realization.id, realization.performance_work_id, track.recording, track.segment, mapped[i]));
      }
      catalogue.audit("work.split_sections", work, { from: existing.length, to: fine.length }, actor);
    });
  } catch (error) {
    if (error.message === "unplaced") return false;
    throw error;
  }
  return true;
}

// A work whose movements run twice ("I. Moderato / II. Adagio sostenuto /
// III. Allegro scherzando" from one recording, then the same three from
// another): the later runs are the first run's movements again. Each
// movement must name its counterpart, by number and first word, the same
// name, or every word of the shorter name ("November: Troika" in "Troika
// (The Seasons: November)"), never a different piece or catalogue number.
// Each run is held only by its own recordings; an album 1.0.22 matched as
// one recording of all six is split first, when its later run restarts at
// the first movement and repeats the whole first run. Only works matching
// made and nobody edited. The later runs' recordings move onto the first
// run's movements.
export function foldRepeatedMovements(catalogue, work, existing, setSubject, actor) {
  const ids = [work, ...existing.map((m) => m.id)];
  const madeByMatching = catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(work);
  if (!madeByMatching || hasManualEdits(catalogue, ids)) return false;
  const tokens = (text) => words(text).split(" ").filter(Boolean);
  const within = (short, long) => {
    const rest = [...long];
    return short.length > 1 && short.every((token) => {
      const at = rest.indexOf(token);
      return at >= 0 && rest.splice(at, 1);
    });
  };
  // The number the tracks on a movement name for their own work ("…, BWV
  // 855: I. Prelude"): two movements whose tracks name different works are
  // two pieces, however alike their names.
  const trackNumber = new Map(
    existing.map((m) => [
      m.id,
      catalogue.db
        .prepare(
          `SELECT t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
           WHERE i.movement_id=? LIMIT 1`,
        )
        .all(m.id)
        .map((row) => {
          const hints = JSON.parse(row.evidence).hints || {};
          const title = withoutComposer(hints.title, hints.composer);
          return catalogueSubject(splitTitle(title).head || "");
        })[0] || "",
    ]),
  );
  const same = (a, b) => {
    if (trackNumber.get(a.id) && trackNumber.get(b.id) && trackNumber.get(a.id) !== trackNumber.get(b.id)) return false;
    const [pa, pb] = [pieceNumber(a.title, setSubject), pieceNumber(b.title, setSubject)];
    if (pa != null && pb != null && pa !== pb) return false;
    const [ca, cb] = [catalogueSubject(a.title), catalogueSubject(b.title)];
    if (ca && cb && ca !== cb) return false;
    if (a.index && b.index) return a.index === b.index && a.text.split(" ")[0] === b.text.split(" ")[0];
    if (a.index || b.index) return false;
    const [ta, tb] = [tokens(a.title), tokens(b.title)];
    return a.text === b.text || (ta.length <= tb.length ? within(ta, tb) : within(tb, ta));
  };
  const db = catalogue.db;
  const realizedBy = (movement) =>
    db
      .prepare("SELECT DISTINCT realization_id AS id FROM realization_item WHERE movement_id=? ORDER BY 1")
      .all(movement)
      .map((row) => row.id);
  let runs = [];
  for (const movement of existing) {
    const by = realizedBy(movement.id);
    if (!by.length) return false;
    const key = by.join(" ");
    if (runs.at(-1)?.key === key) runs.at(-1).movements.push(movement);
    else runs.push({ key, by, movements: [movement] });
  }
  // One recording of every movement: runs restart at the first movement.
  let split = null;
  if (runs.length === 1 && runs[0].by.length === 1) {
    const restart = existing.findIndex((m, i) => i > 0 && same(existing[0], m));
    if (restart < 1 || existing.length % restart) return false;
    split = runs[0].by[0];
    runs = [];
    for (let i = 0; i < existing.length; i += restart) runs.push({ by: [], movements: existing.slice(i, i + restart) });
    // The album plays each run through, in the movements' order.
    const order = db.prepare("SELECT movement_id FROM realization_item WHERE realization_id=? ORDER BY sequence").all(split).map((row) => row.movement_id);
    if (order.join(" ") !== existing.map((m) => m.id).join(" ")) return false;
  }
  if (runs.length < 2) return false;
  if (!split) {
    const seen = new Set();
    for (const run of runs) for (const id of run.by) {
      if (seen.has(id)) return false;
      seen.add(id);
    }
  }
  const [first, ...later] = runs;
  const pairs = [];
  for (const run of later) {
    if (split && run.movements.length !== first.movements.length) return false;
    let from = 0;
    for (const movement of run.movements) {
      const match = first.movements.findIndex((m, i) => i >= from && same(m, movement));
      if (match < 0) return false;
      pairs.push([movement.id, first.movements[match].id]);
      from = match + 1;
    }
  }
  transaction(db, () => {
    if (split) {
      // Each later run becomes its own performance and recording of the work.
      const original = db.prepare("SELECT * FROM realization WHERE id=?").get(split);
      const performance = db.prepare("SELECT source_id FROM relation WHERE id=?").get(original.performance_work_id).source_id;
      for (const run of later) {
        const own = catalogue.createEntity("performance");
        const performanceWork = catalogue.relate("performance_work", own, work);
        const realization = catalogue.realization(work, performanceWork, original.label);
        const items = db
          .prepare(`SELECT * FROM realization_item WHERE realization_id=? AND movement_id IN (${run.movements.map(() => "?").join(",")}) ORDER BY sequence`)
          .all(split, ...run.movements.map((m) => m.id));
        items.forEach((item, i) => {
          db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(realization, i + 1, item.id);
          for (const { id, recording_id: recording } of db
            .prepare(
              `SELECT c.id,c.recording_id FROM segment_content x JOIN recording_content c ON c.id=x.content_id
               WHERE x.segment_id=? AND c.performance_work_id=?`,
            )
            .all(item.segment_id, original.performance_work_id)) {
            db.prepare("UPDATE recording_content SET performance_work_id=? WHERE id=?").run(performanceWork, id);
            db.prepare("UPDATE relation SET target_id=? WHERE kind='recording_performance' AND source_id=? AND target_id=?").run(own, recording, performance);
          }
        });
      }
    }
    for (const [drop, keep] of pairs) {
      db.prepare("UPDATE realization_item SET movement_id=? WHERE movement_id=?").run(keep, drop);
      db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(keep, drop);
      db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, drop);
      transferIdentities(db, keep, drop);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), drop);
    }
    catalogue.audit("work.fold_movements", work, { from: existing.length, to: existing.length - pairs.length, split: Boolean(split) }, actor);
  });
  return true;
}

export const hasManualEdits = (catalogue, ids) =>
  ids.some((id) =>
    catalogue.db
      .prepare(
        "SELECT 1 FROM assertion WHERE target_id=? AND source='manual' LIMIT 1",
      )
      .get(id),
  );

// Every provider identity of a merged-away entity now names the kept one, so
// later matching by MusicBrainz or tags finds the survivor, not a deleted row.
export function transferIdentities(db, keep, drop) {
  for (const row of db.prepare("SELECT * FROM external_identity WHERE entity_id=?").all(drop)) {
    const same = db
      .prepare("SELECT state FROM external_identity WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
      .get(keep, row.provider, row.record_kind, row.record_id);
    if (same) {
      // The dropped copy goes first: two active copies of one record can't
      // stand even for a moment.
      db.prepare("DELETE FROM external_identity WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
        .run(drop, row.provider, row.record_kind, row.record_id);
      if (row.state === "active" && same.state !== "active")
        db.prepare("UPDATE external_identity SET state='active' WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
          .run(keep, row.provider, row.record_kind, row.record_id);
    } else
      db.prepare("UPDATE external_identity SET entity_id=? WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
        .run(keep, drop, row.provider, row.record_kind, row.record_id);
  }
}

// Movement titles derived before stripWorkPrefix understood a title can
// still carry the work's name. Manual and provider titles are left alone.
// A movement inside a movement ("I. Inferno: 1. Lento") keeps its whole
// path. When one name is the other's end, the longer one says more.
export function fullerTitle(fromTitle, shorter) {
  if (!shorter) return fromTitle;
  const long = words(fromTitle);
  const short = words(shorter);
  if (!short || long === short || !long.endsWith(` ${short}`)) return shorter;
  // Unless what it says more is another name of the work, with its number:
  // "Cinq Morceaux de fantaisie, op. 3 no. 1: Élégie" in the "Morceaux de
  // fantaisie, op. 3".
  const cut = String(fromTitle).lastIndexOf(": ");
  return cut > 0 && twinName(String(fromTitle).slice(0, cut)).numbers.size ? shorter : fromTitle;
}
