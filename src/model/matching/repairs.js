// Puts right what earlier tags, or earlier versions of the rules, left
// wrong on an album.
import { Metadata } from "../metadata.js";
import { transaction } from "../database.js";
import { catalogueOwner, catalogueOwners } from "../../works.js";
import { corrected } from "../corrections.js";
import { artistIds, contributorIndex, contributorKey } from "../contributors.js";
import { clean } from "../../text.js";
import {
  ARRANGEMENT,
  MULTI_MOVEMENT,
  VERSION_NUMERAL,
  arrangedSubject,
  catalogueOwnerCredit,
  catalogueSubject,
  isCollectionLike,
  movementParts,
  movementTitle,
  provablyDifferent,
  splitTitle,
  twinName,
  withoutComposer,
  words,
  workKey,
} from "./titles.js";
import { catalogueIndex, composerEntity, composerNames, resolvedName } from "./names.js";
import { albumOrder, mapToMovements, mapVariations, partOf, workMovements } from "./movements.js";
import { arrangedNote, arrangedRuns, otherVersion, playsOriginal, transcribed } from "./arrangements.js";
import { followsOn, mistypedNumber, numberedByAnother, proposedWork, recordingTitle, strayWorkTags, trackSubject } from "./groups.js";
import { creditMovementComposers, hasManualEdits, placeTrack, shiftUp, transferIdentities } from "./filing.js";
import { apartByHand, byHand, compatibleAutoWorks, mergeContributor } from "./merges.js";

export const albumTracks = (catalogue, albumId) =>
  catalogue.db
    .prepare("SELECT id,evidence FROM track_link WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
    .all(String(albumId))
    .map((row) => ({ ...row, evidence: JSON.parse(row.evidence) }));

// A stray (above) matched by its WORK tag before titles were weighed against
// it: taken out of that work, and put between its neighbours where they are
// one recording on no movement yet, for placeVariations to place. Otherwise
// this match adds it to their work.
export function repairStrayTracks(catalogue, albumId, actor, strays) {
  const db = catalogue.db;
  const itemsOf = db.prepare(
    `SELECT i.id,i.movement_id,i.sequence,i.realization_id AS realization,r.work_id AS work,r.performance_work_id AS pw FROM realization_item i
     JOIN segment s ON s.id=i.segment_id JOIN realization r ON r.id=i.realization_id WHERE s.track_link_id=? ORDER BY i.sequence`,
  );
  const placed = db.prepare("SELECT 1 FROM realization_item WHERE realization_id=? AND movement_id IS NOT NULL LIMIT 1");
  for (const [track, { hints, like }] of strays) {
    const items = itemsOf.all(track);
    const beside = itemsOf.all(like).at(-1);
    if (!items.length || !beside || items.some((item) => item.work === beside.work)) continue;
    const works = [...new Set([beside.work, ...items.map((item) => item.work)])];
    const ids = works.flatMap((work) => [work, ...workMovements(catalogue, work).map((m) => m.id)]);
    if (hasManualEdits(catalogue, ids)) continue;
    transaction(db, () => {
      for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
      if (!placed.get(beside.realization)) {
        const { evidence } = db.prepare("SELECT evidence FROM track_link WHERE id=?").get(track);
        const recording = catalogue.createEntity("recording", { durationMs: JSON.parse(evidence).durationMs });
        new Metadata(catalogue).derived(recording, "title", clean(hints.title));
        catalogue.relate("recording_performance", recording, db.prepare("SELECT source_id FROM relation WHERE id=?").get(beside.pw).source_id);
        placeTrack(catalogue, beside.realization, beside.pw, recording, catalogue.segment(track, { kind: "whole" }), null);
        // Added last: back between its neighbours.
        const [own] = itemsOf.all(track);
        shiftUp(catalogue, "realization_item", "sequence", "realization_id=?", [beside.realization], beside.sequence + 1);
        db.prepare("UPDATE realization_item SET sequence=? WHERE id=?").run(beside.sequence + 1, own.id);
      }
      catalogue.audit("work.repair_stray_tag", beside.work, { albumId, track, from: items[0].work }, actor);
    });
  }
}

// Recordings of a variation set an earlier version filed on no movement,
// all or nothing: their variations take the movements the work has.
export function placeVariations(catalogue, albumId, actor, strays) {
  const db = catalogue.db;
  const recordings = db
    .prepare(
      `SELECT r.id,r.work_id AS work,r.performance_work_id AS pw FROM realization r WHERE r.id IN (
         SELECT i.realization_id FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
         WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)
       AND NOT EXISTS(SELECT 1 FROM realization_item i WHERE i.realization_id=r.id AND i.movement_id IS NOT NULL)
       AND (SELECT count(*) FROM realization_item i WHERE i.realization_id=r.id)>2`,
    )
    .all(String(albumId));
  for (const { id, work, pw } of recordings) {
    const movements = workMovements(catalogue, work);
    const ids = [work, ...movements.map((m) => m.id)];
    if (!movements.length || hasManualEdits(catalogue, ids)) continue;
    const title = String(resolvedName(catalogue, work, "title") || "");
    const items = db
      .prepare(
        `SELECT i.id,i.segment_id AS segment,t.id AS track,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=? ORDER BY i.sequence`,
      )
      .all(id)
      .map((item) => {
        const hints = strays.get(item.track)?.hints || JSON.parse(item.evidence).hints || {};
        return { ...item, movementTitle: movementTitle({ ...hints, title: withoutComposer(hints.title, hints.composer) }, title) };
      });
    const part = mapVariations(movements, items);
    if (!part) continue;
    const mapped = mapToMovements(movements, items, { setSubject: catalogueSubject(title), sections: true }) || part;
    transaction(db, () => {
      const content = db.prepare("SELECT c.id,c.recording_id AS recording FROM segment_content s JOIN recording_content c ON c.id=s.content_id WHERE s.segment_id=?");
      // Each track again, on its movements, in the same order.
      db.prepare("UPDATE realization_item SET sequence=sequence+1000000 WHERE realization_id=?").run(id);
      const recorded = items.map((item) => content.all(item.segment)[0]?.recording);
      items.forEach((item, i) => {
        const contents = content.all(item.segment);
        db.prepare("DELETE FROM realization_item WHERE id=?").run(item.id);
        db.prepare("DELETE FROM segment_content WHERE segment_id=?").run(item.segment);
        for (const { id: old } of contents) db.prepare("DELETE FROM recording_content WHERE id=?").run(old);
        placeTrack(catalogue, id, pw, recorded[i], item.segment, mapped[i]);
      });
      db.prepare("UPDATE realization_item SET sequence=sequence-(SELECT min(sequence) FROM realization_item WHERE realization_id=?)+1+2000000 WHERE realization_id=?").run(id, id);
      db.prepare("UPDATE realization_item SET sequence=sequence-2000000 WHERE realization_id=?").run(id);
      catalogue.audit("work.place_variations", work, { albumId, tracks: items.length, placed: mapped.filter(Boolean).length }, actor);
    });
  }
}

// Repairs works that an earlier rule joined across sibling numbers. Under
// 1.0.22 keys S215 No. 1–4 were one identity: the duplicate merge folded
// such works together, and one album's pieces became one work's movements
// ("Valse oubliée No. 2" holding Nos. 1–4). A track whose own tags name a
// number provably another piece than its work's is detached, and this match
// then gives it its own work (or the right one); movements left with no
// recording go. Only works matching made that nobody edited, and albums
// nobody assigned by hand.
export function repairSiblingJoins(catalogue, albumId, actor) {
  const db = catalogue.db;
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM realization r
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=r.work_id AND x.record_kind='album-work')
       -- A merge leaves its work two recordings or more, a joined album two tracks.
       AND (SELECT count(*) FROM realization_item i2 JOIN realization r2 ON r2.id=i2.realization_id WHERE r2.work_id=r.work_id)>1`,
    )
    .all(String(albumId));
  let repaired = 0;
  let index = null;
  for (const { id: work } of works) {
    const subject = catalogueSubject(String(resolvedName(catalogue, work, "title") || ""));
    if (!subject) continue;
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (hasManualEdits(catalogue, ids)) continue;
    const items = db
      .prepare(
        `SELECT i.id,i.movement_id,t.id AS track,t.evidence FROM realization_item i JOIN realization r ON r.id=i.realization_id
         JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?`,
      )
      .all(work)
      .map((item) => ({ ...item, evidence: JSON.parse(item.evidence) }))
      .map((item) => ({ ...item, own: trackSubject(item.evidence.hints || {}) }))
      .filter((item) => item.own && provablyDifferent(item.own, subject))
      // Filed here in spite of a mistyped number.
      .filter((item) => mistypedNumber(catalogue, (index ??= catalogueIndex(catalogue)), withoutComposer(item.evidence.hints.title, item.evidence.hints.composer), composerNames(catalogue, work)) !== work)
      .filter((item) => !strayWorkTags(albumTracks(catalogue, item.evidence.albumId)).has(item.track));
    if (!items.length) continue;
    transaction(db, () => {
      for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
      // Movements that only those tracks realized were the other pieces.
      const now = Date.now();
      for (const movement of new Set(items.map((item) => item.movement_id).filter(Boolean)))
        if (!db.prepare("SELECT 1 FROM realization_item WHERE movement_id=?").get(movement)) {
          db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, movement);
          db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(now, now, movement);
        }
      // A merge moved the album's record of making that piece here; it no
      // longer says this album made this work.
      for (const item of items)
        for (const record of db
          .prepare("SELECT record_id,evidence FROM external_identity WHERE entity_id=? AND record_kind='album-work' AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
          .all(work, String(item.evidence.albumId)))
          if (catalogueSubject(String(JSON.parse(record.evidence).work || "")) === item.own)
            db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND record_kind='album-work' AND record_id=?").run(work, record.record_id);
      for (const own of new Set(items.map((item) => item.own)))
        catalogue.audit("work.split_sibling", work, { albumId: String(items.find((item) => item.own === own).evidence.albumId), subject, tracks: own }, actor);
    });
    repaired += items.length;
  }
  return repaired;
}

// Repairs albums matched before completer credits were merged: one auto-made
// work per credit combination (Mozart and Süßmayr; Mozart and Eybler). The
// work the album reaches first keeps the identity; the others' tracks are
// detached so this match adds them to it, and favourites and picks follow.
// Only unedited auto works of one album, sharing a catalogue number and a
// composer, with no conflicting verified identity, are combined.
// Works matching made before catalogue owners counted: Liszt's Searle-
// numbered transcriptions filed under each original's composer, often one
// work per composer from one album. An unedited one most of whose tracks
// credit the owner is credited to the owner instead, in place: its
// movements, recordings and identities stay. Pieces of one album's work
// then share a composer, and the completion repair after this joins them.
export function repairCatalogueOwners(catalogue, albumId, actor) {
  const db = catalogue.db;
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id AND t.state='active' JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((row) => row.id);
  let repaired = 0;
  let index = null;
  const recredited = new Map();
  for (const id of works) {
    const title = String(resolvedName(catalogue, id, "title") || "");
    if (!catalogueOwner(title).length) continue;
    const composers = composerNames(catalogue, id);
    const owners = db
      .prepare(
        `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id AND t.state='active' WHERE r.work_id=?`,
      )
      .all(id)
      .map((row) => catalogueOwnerCredit(title, JSON.parse(row.evidence).hints || {}, composers));
    // Most of its tracks: an encore of the transcription on another album
    // (Trifonov's "Die Forelle", credited to Schubert alone) doesn't hold
    // the set back.
    if (!owners.length || owners.filter(Boolean).length * 2 <= owners.length) continue;
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    if (!db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id)) continue;
    if (hasManualEdits(catalogue, ids)) continue;
    // The name most of its tracks credit.
    const counts = new Map();
    for (const name of owners.filter(Boolean)) counts.set(name, (counts.get(name) || 0) + 1);
    const owner = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    index ??= catalogueIndex(catalogue);
    transaction(db, () => {
      const person = composerEntity(catalogue, new Metadata(catalogue), index, owner);
      if (!person) return;
      db.prepare("DELETE FROM credit WHERE target_id=? AND role='composer'").run(id);
      catalogue.credit(id, person, "composer", { position: 1 });
      catalogue.audit("work.repair_catalogue_owner", id, { title, composers, owner }, actor);
      recredited.set(id, owner);
      repaired++;
    });
  }
  // Only a pass that reads structured titles can make the work again.
  rejoinOwnedPieces(catalogue, recredited, actor);
  return repaired;
}

// Tracks an earlier version filed by a mistyped number, or on the movement a
// version's numeral misread gives ("VIiii." as nine): taken off, so this match
// files them again.
export function repairMisreadNumbers(catalogue, albumId, actor) {
  const items = catalogue.db
    .prepare(
      `SELECT i.id,i.movement_id AS movement,r.work_id AS work,t.id AS track,t.evidence FROM track_link t
       CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id CROSS JOIN realization r ON r.id=i.realization_id
       JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((item) => ({ ...item, hints: corrected(JSON.parse(item.evidence)).hints || {} }));
  let index = null;
  const wrong = items.filter((item) => {
    const title = String(resolvedName(catalogue, item.work, "title") || "");
    const composers = composerNames(catalogue, item.work);
    const own = withoutComposer(item.hints.title, item.hints.composer);
    if (item.movement) {
      const part = partOf(own, title, item.hints.work);
      const { index: on } = movementParts(String(resolvedName(catalogue, item.movement, "title") || ""));
      return VERSION_NUMERAL.test(part || "") && on != null && on !== movementParts(part).index;
    }
    if (splitTitle(own).head || twinName(own).name.split(" ").length < 4 || twinName(own).name === twinName(title).name) return false;
    const meant = mistypedNumber(catalogue, (index ??= catalogueIndex(catalogue)), own, composers);
    return meant && meant !== item.work;
  });
  for (const [work, tracks] of Map.groupBy(wrong, (item) => item.work)) {
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (hasManualEdits(catalogue, ids)) continue;
    takeOut(catalogue, work, tracks, "work.repair_misread_number", albumId, actor);
  }
}

// Tracks of one album taken off a work, so matching files them again.
function takeOut(catalogue, work, items, action, albumId, actor) {
  items = items.filter((item) => !byHand(item.evidence));
  if (!items.length) return;
  const db = catalogue.db;
  const played = db.prepare("SELECT 1 FROM realization_item WHERE movement_id=? LIMIT 1");
  transaction(db, () => {
    for (const { id } of items) catalogue.detachItem(id, { dropRecording: true });
    // A movement only these tracks play has its name and place from them.
    for (const movement of new Set(items.map((item) => item.movement).filter(Boolean))) {
      if (played.get(movement)) continue;
      db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND state='active'").run(movement);
      db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, movement);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), movement);
    }
    // This album's record of making the work, so it can make the right one.
    db.prepare(
      `UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='embedded-tags' AND record_kind='album-work'
       AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
    ).run(work, String(JSON.parse(items[0].evidence).albumId));
    catalogue.audit(action, work, { albumId, tracks: items.map((item) => item.track) }, actor);
  });
}
// An arrangement an earlier version filed under the original's name: with
// recordings of the original it moves to a work of its own, and a work it has
// to itself takes the arrangement's name.
export function separateArrangements(catalogue, albumId, actor) {
  const db = catalogue.db;
  const notes = arrangedRuns(albumTracks(catalogue, albumId));
  if (!notes.size) return;
  const itemsOf = db.prepare(
    `SELECT i.id,i.movement_id AS movement,r.id AS realization,t.id AS track,t.evidence FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE t.state='active' AND r.work_id=?`,
  );
  const workOf = db.prepare("SELECT r.work_id AS id FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id WHERE s.track_link_id=?");
  const picked = db.prepare("SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?");
  for (const work of new Set([...notes.keys()].flatMap((track) => workOf.all(track).map((row) => row.id)))) {
    const title = String(resolvedName(catalogue, work, "title") || "");
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (ARRANGEMENT.test(title) || hasManualEdits(catalogue, ids)) continue;
    const items = itemsOf.all(work);
    const [note] = items.map((item) => notes.get(item.track)).filter(Boolean);
    const own = items.filter((item) => notes.has(item.track));
    // A piece on one track is no arrangement of a whole work's movements.
    if (own.length < 2) continue;
    if (items.every((item) => words(notes.get(item.track) ?? arrangedNote(JSON.parse(item.evidence).hints?.title)) === words(note))) {
      transaction(db, () => {
        new Metadata(catalogue).derived(work, "title", `${title} (${note})`);
        // The original's MusicBrainz work, which its recordings are found by.
        db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND state='active'").run(work);
        catalogue.audit("work.name_arrangement", work, { albumId, note }, actor);
      });
    } else if (!own.some((item) => picked.get(item.realization, item.realization))) takeOut(catalogue, work, own, "work.separate_arrangements", albumId, actor);
  }
}

export function separateTranscriptions(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT i.id,i.movement_id AS movement,r.id AS realization,r.work_id AS work,t.id AS track,t.evidence FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id
       CROSS JOIN realization_item i ON i.segment_id=s.id CROSS JOIN realization r ON r.id=i.realization_id
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((row) => ({ ...row, hints: JSON.parse(row.evidence).hints || {} }));
  const tracksOf = db.prepare(
    `SELECT t.evidence FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id
     CROSS JOIN track_link t ON t.id=s.track_link_id WHERE t.state='active' AND r.work_id=?`,
  );
  // The MusicBrainz works of a work's tracks that carry the arranger's number.
  const workIdsOf = (work, arranger) =>
    new Set(
      tracksOf
        .all(work)
        .map((row) => JSON.parse(row.evidence).hints || {})
        .filter((hints) => hints.workId && catalogueOwners(hints.title).some((owners) => owners.some((name) => arranger.includes(name))))
        .map((hints) => hints.workId),
    );
  const picked = db.prepare("SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?");
  let taken = 0;
  for (const [work, items] of Map.groupBy(rows, (row) => row.work)) {
    const title = String(resolvedName(catalogue, work, "title") || "");
    const composers = composerNames(catalogue, work);
    const versions = new Set(otherVersion(items, title));
    const stray = items.filter((item) => (versions.has(item) || transcribed(item.hints, title, composers) || playsOriginal(item, title, composers, workIdsOf)) && !picked.get(item.realization, item.realization));
    if (!stray.length) continue;
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (hasManualEdits(catalogue, ids)) continue;
    takeOut(catalogue, work, stray, "work.separate_transcriptions", albumId, actor);
    taken += stray.length;
  }
  // What a transcription left on its original, now or under an earlier
  // version: its number in the title, which none of the work's tracks has,
  // and its MusicBrainz work, which no album still filed there gave.
  const albumWorks = db.prepare("SELECT state,json_extract(evidence,'$.providerWorkId') AS id FROM external_identity WHERE entity_id=? AND record_kind='album-work'");
  const separated = db.prepare("SELECT 1 FROM audit_event WHERE target_id=? AND action='work.separate_transcriptions' LIMIT 1");
  for (const work of new Set(rows.map((row) => row.work))) {
    if (!separated.get(work) || hasManualEdits(catalogue, [work])) continue;
    const composers = composerNames(catalogue, work);
    const parts = String(resolvedName(catalogue, work, "title") || "").split(/,\s+/);
    const titles = tracksOf.all(work).map((row) => words(JSON.parse(row.evidence).hints?.title));
    const own = parts.filter((part, n) => !n || !numberedByAnother(part, composers) || titles.some((title) => ` ${title} `.includes(` ${words(part)} `)));
    if (own.length < parts.length) new Metadata(catalogue).derived(work, "title", own.join(", "));
    nameMovementsAnew(catalogue, work);
    const given = albumWorks.all(work);
    const kept = new Set(given.filter((row) => row.state === "active").map((row) => row.id));
    for (const { id } of given)
      if (id && !kept.has(id)) db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND record_id=?").run(work, id);
  }
  return taken;
}

// And its movements' names: "I. (Partial transcription) Poco sostenuto" on an
// orchestra's Beethoven 7. One that none of the movement's own tracks nearly
// says, and a movement of another work has, is named as those tracks do.
function nameMovementsAnew(catalogue, work) {
  const db = catalogue.db;
  const elsewhere = db.prepare(
    `SELECT 1 FROM relation r JOIN entity e ON e.id=r.source_id AND e.deleted_at IS NULL JOIN metadata_target m ON m.entity_id=r.target_id
     JOIN field_resolution f ON f.target_id=m.id AND f.field='title' JOIN assertion a ON a.id=f.assertion_id
     WHERE r.kind='movement' AND r.source_id!=? AND a.value=? LIMIT 1`,
  );
  const tracksOf = db.prepare(
    `SELECT t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
     WHERE t.state='active' AND i.movement_id=? AND (SELECT count(*) FROM realization_item o WHERE o.segment_id=i.segment_id)=1 ORDER BY t.id`,
  );
  const title = String(resolvedName(catalogue, work, "title") || "");
  const wordsOf = (name) => new Set(movementParts(name).text.split(" "));
  for (const movement of workMovements(catalogue, work)) {
    const said = wordsOf(movement.title);
    const parts = tracksOf
      .all(movement.id)
      .map((row) => JSON.parse(row.evidence).hints || {})
      .map((hints) => partOf(withoutComposer(hints.title, hints.composer), title, hints.work))
      .filter(Boolean);
    const nearly = (part) => said.intersection(wordsOf(part)).size >= said.size * 0.75;
    if (!parts.length || parts.some(nearly) || hasManualEdits(catalogue, [movement.id]) || !elsewhere.get(work, JSON.stringify(movement.title))) continue;
    // As most of them say it.
    const [[name]] = [...Map.groupBy(parts, (part) => words(part)).values()].sort((a, b) => b.length - a.length);
    new Metadata(catalogue).derived(movement.id, "title", name);
  }
}

// One album's set that was filed as a work per composer (Liszt's
// Ungarischer Romanzero: Csermák's numbers, Bihari's, the traditional
// ones, interleaved on the disc) is, once each piece is the owner's, one
// work. When every track's own title names that work, the pieces are taken
// apart and this pass reads them again as one recording; a piece placed
// only through MusicBrainz is left as it is.
function rejoinOwnedPieces(catalogue, recredited, actor) {
  const db = catalogue.db;
  const tracksOf = db.prepare(
    `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
     JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?`,
  );
  const families = new Map();
  for (const [id, owner] of recredited) {
    const tracks = tracksOf.all(id).map((row) => JSON.parse(row.evidence));
    const albums = new Set(tracks.map((track) => String(track.albumId)));
    if (albums.size !== 1) continue;
    const key = JSON.stringify([[...albums][0], workKey(String(resolvedName(catalogue, id, "title") || ""), [owner])]);
    families.set(key, [...(families.get(key) || []), { id, owner, tracks }]);
  }
  for (const family of families.values()) {
    if (family.length < 2) continue;
    const key = workKey(String(resolvedName(catalogue, family[0].id, "title") || ""), [family[0].owner]);
    const readable = family.every(({ owner, tracks }) =>
      tracks.every(({ hints = {} }) => {
        const proposal = proposedWork({ ...hints, title: withoutComposer(hints.title, hints.composer) });
        return proposal && workKey(proposal.title, [owner]) === key;
      }),
    );
    if (!readable) continue;
    transaction(db, () => {
      for (const { id } of family) {
        const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
        const items = db.prepare("SELECT i.id FROM realization_item i JOIN realization r ON r.id=i.realization_id WHERE r.work_id=?").all(id);
        for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
        db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id IN (" + ids.map(() => "?").join(",") + ") AND state='active'").run(...ids);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id IN (" + ids.map(() => "?").join(",") + ")").run(Date.now(), Date.now(), ...ids);
        catalogue.audit("work.rejoin_owned_pieces", id, { tracks: items.length }, actor);
      }
    });
  }
}

// Albums read before untitled movements were understood: each track of a
// symphony titled only with the symphony became a recording of its own.
// Those recordings are taken apart so this pass reads the run again as one.
// Not when an admin edited the work, or someone picked one of them.
export function repairUntitledRuns(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,i.id AS item,t.id AS track,t.evidence FROM realization r
       JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id AND i.movement_id IS NULL
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE (SELECT count(*) FROM realization_item x WHERE x.realization_id=r.id)=1
       AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((row) => {
      const evidence = JSON.parse(row.evidence);
      return {
        ...row,
        albumId: String(evidence.albumId),
        title: clean(evidence.hints?.title || ""),
        discNumber: Number(evidence.hints?.discNumber) || 1,
        trackNumber: Number(evidence.hints?.trackNumber),
        id: row.item,
      };
    })
    .filter((row) => row.title && Number.isSafeInteger(row.trackNumber));
  const families = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.work, row.albumId]);
    families.set(key, [...(families.get(key) || []), row]);
  }
  let repaired = 0;
  for (const [key, family] of families) {
    if (family.length < 2) continue;
    const [work, album] = JSON.parse(key);
    const title = String(resolvedName(catalogue, work, "title") || "");
    if (!MULTI_MOVEMENT.test(title) || isCollectionLike(title) || hasManualEdits(catalogue, [work])) continue;
    const runs = [];
    for (const row of family.sort(albumOrder)) {
      const last = runs.at(-1)?.at(-1);
      if (last && recordingTitle(last.title) === recordingTitle(row.title) && followsOn(last, row)) runs.at(-1).push(row);
      else runs.push([row]);
    }
    const picked = db.prepare(
      "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?",
    );
    const split = runs.filter((run) => run.length > 1 && !run.some((row) => picked.get(row.realization, row.realization)));
    if (!split.length) continue;
    transaction(db, () => {
      for (const run of split) for (const row of run) catalogue.detachItem(row.item, { dropRecording: true });
      // The album's record of making the work, so the run is made again.
      db.prepare(
        `UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='embedded-tags' AND record_kind='album-work'
         AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
      ).run(work, album);
      catalogue.audit("work.repair_untitled_movements", work, { albumId: album, tracks: split.map((run) => run.map((row) => row.track)) }, actor);
    });
    repaired += split.length;
  }
  return repaired;
}

export function repairCompletionSplits(catalogue, albumId, actor) {
  const db = catalogue.db;
  const families = new Map();
  for (const { entity_id: work, album } of db
    .prepare(
      `SELECT x.entity_id,CAST(json_extract(x.evidence,'$.albumId') AS TEXT) AS album FROM external_identity x
       JOIN entity e ON e.id=x.entity_id AND e.deleted_at IS NULL
       WHERE x.provider='embedded-tags' AND x.record_kind='album-work' AND x.state='active'
       AND CAST(json_extract(x.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))) {
    const title = String(resolvedName(catalogue, work, "title") || "");
    const subject = arrangedSubject(title, composerNames(catalogue, work)) || catalogueSubject(title);
    if (!subject) continue;
    const key = JSON.stringify([album, subject]);
    families.set(key, [...new Set([...(families.get(key) || []), work])]);
  }
  let repaired = 0;
  for (const [key, works] of families) {
    if (works.length < 2) continue;
    const [album] = JSON.parse(key);
    const realizations = works.map((work) =>
      db
        .prepare(
          `SELECT r.id,MIN(COALESCE(CAST(json_extract(t.evidence,'$.hints.discNumber') AS INTEGER),1)*10000+CAST(json_extract(t.evidence,'$.hints.trackNumber') AS INTEGER)) AS first,
             SUM(CAST(json_extract(t.evidence,'$.albumId') AS TEXT)!=?) AS elsewhere
           FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
           JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? GROUP BY r.id`,
        )
        .all(album, work),
    );
    const names = (work) => composerNames(catalogue, work).map(words);
    const shared = names(works[0]).filter((name) => works.every((work) => names(work).includes(name)));
    if (
      !shared.length ||
      realizations.some((list) => list.length !== 1 || list[0].elsewhere > 0) ||
      works.some((work) => hasManualEdits(catalogue, [work, ...workMovements(catalogue, work).map((m) => m.id)]))
    )
      continue;
    const order = works.map((work, i) => ({ work, realization: realizations[i][0] })).sort((a, b) => a.realization.first - b.realization.first);
    const [keep, ...drops] = order;
    if (drops.some(({ work }) => !compatibleAutoWorks(catalogue, keep.work, work) || apartByHand(catalogue, keep.work, work))) continue;
    transaction(db, () => {
      const now = Date.now();
      for (const drop of drops) {
        for (const state of db.prepare("SELECT * FROM user_work_state WHERE work_id=?").all(drop.work)) {
          const picked = state.picked_realization_id === drop.realization.id ? keep.realization.id : state.picked_realization_id;
          const kept = db.prepare("SELECT * FROM user_work_state WHERE user_id=? AND work_id=?").get(state.user_id, keep.work);
          if (kept)
            db.prepare("UPDATE user_work_state SET favourite=?,picked_realization_id=?,updated_at=? WHERE user_id=? AND work_id=?").run(
              kept.favourite || state.favourite ? 1 : 0, kept.picked_realization_id || picked, now, state.user_id, keep.work,
            );
          else
            db.prepare("INSERT INTO user_work_state VALUES (?,?,?,?,?)").run(state.user_id, keep.work, state.favourite, picked, now);
          db.prepare("DELETE FROM user_work_state WHERE user_id=? AND work_id=?").run(state.user_id, drop.work);
        }
        const pick = db.prepare("SELECT * FROM admin_work_pick WHERE work_id=?").get(drop.work);
        if (pick && !db.prepare("SELECT 1 FROM admin_work_pick WHERE work_id=?").get(keep.work))
          db.prepare("INSERT INTO admin_work_pick VALUES (?,?,?,?)").run(
            keep.work, pick.realization_id === drop.realization.id ? keep.realization.id : pick.realization_id, pick.actor_id, now,
          );
        db.prepare("DELETE FROM admin_work_pick WHERE work_id=?").run(drop.work);
        for (const { id } of db.prepare("SELECT id FROM realization_item WHERE realization_id=?").all(drop.realization.id))
          catalogue.detachItem(id, { dropRecording: true });
        for (const movement of workMovements(catalogue, drop.work))
          db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(now, now, movement.id);
        db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=?").run(drop.work);
        db.prepare("DELETE FROM credit WHERE target_id=?").run(drop.work);
        transferIdentities(db, keep.work, drop.work);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(now, now, drop.work);
        catalogue.audit("work.merge", drop.work, { into: keep.work, reason: "completion-split" }, actor);
        catalogue.audit("work.merge-into", keep.work, { from: drop.work, reason: "completion-split" }, actor);
      }
      // The kept work names only the composers every movement shares; its
      // own movements keep their other composers on their recordings.
      const metadata = new Metadata(catalogue);
      const index = catalogueIndex(catalogue);
      const group = { composers: [], composerIds: {} };
      for (const credit of db.prepare("SELECT id,contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'").all(keep.work)) {
        const name = resolvedName(catalogue, credit.contributor_id, "name");
        if (shared.includes(words(name))) group.composers.push(name);
        else db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
      }
      for (const row of db
        .prepare(
          `SELECT DISTINCT c.recording_id,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
           JOIN segment_content sc ON sc.segment_id=s.id JOIN recording_content c ON c.id=sc.content_id
           JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=?`,
        )
        .all(keep.realization.id))
        creditMovementComposers(catalogue, metadata, index, row.recording_id, { composers: JSON.parse(row.evidence).hints?.composer || [] }, group);
      repaired += drops.length;
    });
  }
  return repaired;
}

// An Auto-match review whose tracks are all in a work now asks nothing:
// a later match (a fuller album, MusicBrainz, a corrected rule) settled it.
// It is closed, with an audit record; open ones with a track still out stay.
export function resolveSettledReviews(catalogue, albumId, actor) {
  const db = catalogue.db;
  const attached = db.prepare("SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=? LIMIT 1");
  let resolved = 0;
  for (const review of db
    .prepare(
      `SELECT id,target_id,evidence FROM review_item WHERE kind='auto_match' AND status='open'
       AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))) {
    const evidence = JSON.parse(review.evidence);
    const tracks = Array.isArray(evidence.tracks) && evidence.tracks.length ? evidence.tracks : [review.target_id];
    if (!tracks.every((track) => attached.get(track))) continue;
    db.prepare("UPDATE review_item SET status='resolved' WHERE id=?").run(review.id);
    catalogue.audit("review.auto_resolve", review.target_id, { review: review.id, reason: evidence.reason || null }, actor);
    resolved++;
  }
  return resolved;
}

// MusicBrainz artist IDs earlier versions paired with names by position on
// tracks naming several artists ("Beethoven — Argerich — Capuçon", the IDs
// in another order). An ID no track supports alone is taken off the record
// that holds it; a record that held only that, beside another of the same
// name, was made for the ID and joins it, unless someone edited it.
export function repairTagArtistIds(catalogue, { albumId, actor = null }) {
  const db = catalogue.db;
  const ids = new Set();
  for (const { evidence } of db
    .prepare(
      `SELECT evidence FROM track_link WHERE state='active' AND json_array_length(coalesce(json_extract(evidence,'$.hints.artistMbids'),'[]'))>1
       AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId)))
    for (const id of JSON.parse(evidence).hints?.artistMbids || []) ids.add(id);
  let index = null;
  for (const mbid of ids) {
    const holder = db
      .prepare(
        `SELECT x.entity_id AS id,x.evidence,e.kind FROM external_identity x JOIN entity e ON e.id=x.entity_id
         WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL AND e.kind IN ('person','ensemble')`,
      )
      .get(mbid);
    if (!holder || JSON.parse(holder.evidence).source !== "tags") continue;
    const names = new Set(
      [resolvedName(catalogue, holder.id, "name"), ...db.prepare("SELECT text FROM alias WHERE entity_id=?").all(holder.id).map((row) => row.text)]
        .filter((name) => typeof name === "string")
        .map(words),
    );
    const supported = db
      .prepare("SELECT evidence FROM track_link WHERE state='active' AND instr(evidence,?)>0")
      .all(mbid)
      .some(({ evidence }) => [...artistIds(JSON.parse(evidence).hints || {})].some(([name, id]) => id === mbid && names.has(name)));
    if (supported) continue;
    db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND record_id=?").run(holder.id, mbid);
    catalogue.audit("person.artist_id_unpaired", holder.id, { mbid }, actor);
    index ??= contributorIndex(catalogue);
    const name = contributorKey(resolvedName(catalogue, holder.id, "name") || "");
    const twins = (index[holder.kind].get(name) || []).filter((id) => id !== holder.id && db.prepare("SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL").get(id));
    const identified = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND state='active'").get(holder.id);
    if (twins.length !== 1 || identified) continue;
    // The record credited most keeps the name: the one the tags made first,
    // not the copy the misplaced ID made.
    const credits = (id) => db.prepare("SELECT count(*) AS n FROM credit WHERE contributor_id=? AND state='active'").get(id).n;
    const [keep, drop] = credits(twins[0]) >= credits(holder.id) ? [twins[0], holder.id] : [holder.id, twins[0]];
    const dropIdentified = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND state='active'").get(drop);
    if (dropIdentified || hasManualEdits(catalogue, [drop])) continue;
    mergeContributor(catalogue, keep, drop, actor);
    index = null;
  }
}

// Questions earlier versions asked about who a name is: no page answers
// them. Each is settled when its album is matched, after the repair above:
// a name that now fits one record is credited where it was asked about;
// the rest wait on MusicBrainz's credits for the recording.
const REVIEW_ALBUMS = `SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album FROM relation pw
  JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
  JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
  WHERE pw.kind='performance_work' AND (pw.source_id=? OR pw.source_id IN (SELECT target_id FROM credit WHERE contributor_id=?)
   OR r.id IN (SELECT realization_id FROM realization_item i2 JOIN segment s2 ON s2.id=i2.segment_id JOIN segment_content sc ON sc.segment_id=s2.id
   JOIN recording_content rc ON rc.id=sc.content_id WHERE rc.recording_id=?))`;
export function settleContributorReviews(catalogue, albumId, actor) {
  const db = catalogue.db;
  const reviews = db.prepare("SELECT id,target_id,evidence FROM review_item WHERE kind='contributor_identity' AND status='open'").all();
  if (!reviews.length) return;
  const index = contributorIndex(catalogue);
  for (const review of reviews) {
    const evidence = JSON.parse(review.evidence);
    const live = db.prepare("SELECT kind FROM entity WHERE id=? AND deleted_at IS NULL").get(review.target_id);
    const albums = live ? db.prepare(REVIEW_ALBUMS).all(review.target_id, review.target_id, review.target_id).map((row) => row.album) : [];
    if (albums.length && !albums.includes(String(albumId))) continue;
    const named = evidence.reason === "ambiguous-name" && live ? index[evidence.kind || "person"]?.get(contributorKey(evidence.name || "")) || [] : [];
    if (named.length === 1) {
      const role = evidence.role || "performer";
      const instrument = evidence.instrument ?? null;
      const credited = db.prepare("SELECT 1 FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ?").get(review.target_id, named[0], role, instrument);
      if (!credited) {
        const position = db.prepare("SELECT coalesce(max(position),0)+1 AS n FROM credit WHERE target_id=?").get(review.target_id).n;
        catalogue.credit(review.target_id, named[0], role, { instrument, position, source: "derived" });
      }
    }
    db.prepare("UPDATE review_item SET status='resolved' WHERE id=?").run(review.id);
    catalogue.audit("review.auto_resolve", review.target_id, { review: review.id, reason: "decided-by-rule" }, actor);
  }
}
