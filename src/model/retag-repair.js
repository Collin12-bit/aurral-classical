import { tagSensitive } from "../fingerprint.js";

// A container hash changes on retag. The core file row follows source/path,
// while its track row may change with the title. Duration must still agree.
export const sameRetaggedFile = (old, fileId, item) =>
  (tagSensitive(old.fingerprint) || tagSensitive(item.fingerprint)) &&
  fileId === item.fileId && old.path === item.path &&
  old.durationMs != null && old.durationMs === item.durationMs;

// The same file under a new name: Aurral's track is the same, and so is
// the audio's length, with the same path or (moved, as an import moves a
// download) the same size. Plugin 3.0 named files by album and path where
// earlier versions used Aurral's file id, and read no audio for a
// fingerprint, so this is how a file read before 3.0 is known again.
export const sameAurralFile = (previous, item) => {
  const old = JSON.parse(previous.evidence);
  return (
    previous.core_id === item.coreId &&
    old.durationMs != null &&
    old.durationMs === item.durationMs &&
    (old.path === item.path || (old.size != null && old.size === item.size))
  );
};

// A copy that replaced the file, such as a FLAC for an MP3: Aurral's same
// track, with the same title and place on the album and a length within
// two seconds, is the same recording in a new file.
export const sameAurralTrack = (previous, item) => {
  const old = JSON.parse(previous.evidence);
  const was = old.hints || {}, now = item.hints || {};
  return (
    previous.core_id === item.coreId &&
    old.durationMs != null &&
    item.durationMs != null &&
    Math.abs(old.durationMs - item.durationMs) <= 2000 &&
    typeof was.title === "string" &&
    was.title.trim() !== "" &&
    was.title.trim() === String(now.title ?? "").trim() &&
    Number(was.trackNumber) === Number(now.trackNumber) &&
    (Number(was.discNumber) || 1) === (Number(now.discNumber) || 1)
  );
};

// Called inside reconcile's transaction, before candidate ownership is built.
// Only repair the old unambiguous split; user-edited or ambiguous data stays
// available for review rather than being discarded.
export function repairRetaggedLinks(c, snapshot) {
  const db = c.db, resolved = new Set(), blocked = new Set(), superseded = new Set(), proposals = [];
  const reviews = db.prepare(`SELECT v.id AS review_id,v.evidence AS review_evidence,t.*
    FROM review_item v JOIN track_link t ON t.id=v.target_id
    WHERE v.kind='track_link' AND v.status='open' AND t.instance_id=? AND t.state!='active'`).all(snapshot.instanceId);
  if (!reviews.length) return { resolved, blocked, superseded };
  const files = new Map(), tracks = new Map();
  for (const item of snapshot.tracks) {
    const key = JSON.stringify([item.fileId, item.path]);
    files.set(key, [...(files.get(key) || []), item]);
    tracks.set(item.coreId, [...(tracks.get(item.coreId) || []), item]);
  }
  for (const old of reviews) {
    const review = JSON.parse(old.review_evidence), evidence = JSON.parse(old.evidence);
    if (review.epochChanged || review.reused?.length !== 1) continue;
    const retagged = sameRetaggedFile(evidence, old.file_id, review.reused[0]);
    const renamed = (item) => sameAurralFile(old, item) || sameAurralTrack(old, item);
    if (!retagged && !renamed(review.reused[0])) continue;
    const current = retagged
      ? (files.get(JSON.stringify([old.file_id, evidence.path])) || []).filter((item) => sameRetaggedFile(evidence, old.file_id, item))
      : (tracks.get(old.core_id) || []).filter(renamed);
    if (current.length !== 1) { blocked.add(old.id); continue; }
    proposals.push({ old, item: current[0] });
  }
  const dirty = (ids) => {
    const marks = ids.map(() => "?").join(",");
    return db.prepare(`SELECT 1 FROM assertion WHERE target_id IN (${marks}) AND source='manual' LIMIT 1`).get(...ids) ||
      db.prepare(`SELECT 1 FROM pinned_override WHERE target_id IN (${marks}) LIMIT 1`).get(...ids) ||
      db.prepare(`SELECT 1 FROM classification WHERE target_id IN (${marks}) AND pinned=1 LIMIT 1`).get(...ids) ||
      db.prepare(`SELECT 1 FROM audit_event WHERE target_id IN (${marks}) AND action LIKE 'editor.%'
        AND action NOT IN ('editor.open','editor.move-tracks-open','editor.choose-album-work','editor.bulk-edit-open','editor.new-album-work') LIMIT 1`).get(...ids);
  };
  // Old links claiming the same file (the 2.x link and the copy a 3.0 scan
  // made of it): the one placed in a work takes it and the rest retire.
  const isPlaced = (id) => db.prepare(`SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id
    WHERE s.track_link_id=? LIMIT 1`).get(id);
  const byItem = new Map();
  for (const p of proposals) byItem.set(p.item, [...(byItem.get(p.item) || []), p]);
  for (const claimants of byItem.values()) {
    if (claimants.length < 2) continue;
    const placedOnes = claimants.filter((p) => isPlaced(p.old.id));
    // One the user edited is theirs to settle, not this rule's.
    if (placedOnes.length !== 1 || claimants.some((p) => p !== placedOnes[0] && dirty([p.old.id]))) continue;
    for (const p of claimants) if (p !== placedOnes[0]) {
      blocked.add(p.old.id);
      superseded.add(p.old.id);
      proposals.splice(proposals.indexOf(p), 1);
    }
  }
  const claims = new Map();
  for (const p of proposals) claims.set(p.item, (claims.get(p.item) || 0) + 1);
  const placements = (old, newer) => {
    const oldItems = db.prepare(`SELECT i.realization_id,i.movement_id,r.work_id,p.source_id AS performance_id FROM realization_item i
      JOIN segment s ON s.id=i.segment_id JOIN realization r ON r.id=i.realization_id
      JOIN relation p ON p.id=r.performance_work_id WHERE s.track_link_id=?`).all(old.id);
    const newItems = db.prepare(`SELECT i.id,i.realization_id,i.movement_id,r.work_id,p.source_id AS performance_id,
      rc.recording_id FROM realization_item i JOIN segment s ON s.id=i.segment_id
      JOIN realization r ON r.id=i.realization_id JOIN relation p ON p.id=r.performance_work_id
      LEFT JOIN segment_content sc ON sc.segment_id=s.id LEFT JOIN recording_content rc ON rc.id=sc.content_id
      WHERE s.track_link_id=?`).all(newer.id);
    return { oldItems, newItems };
  };
  const adoptable = (old, newer) => {
    const { oldItems, newItems } = placements(old, newer);
    const originals = new Set(oldItems.flatMap((i) => [i.movement_id, i.performance_id]).filter(Boolean));
    const ids = [...new Set([newer.id, ...newItems.flatMap((i) => [i.movement_id,i.performance_id,i.recording_id]).filter((id) => id && !originals.has(id))])];
    if (dirty(ids)) return false;
    if (newItems.some((i) => db.prepare(`SELECT 1 FROM audit_event WHERE target_id=? AND created_at>=?
      AND action IN ('editor.move-movement','editor.set-movement-order','editor.reorder-movements','editor.add-movement','editor.delete-movement') LIMIT 1`).get(i.work_id, newer.created_at))) return false;
    if (db.prepare(`SELECT 1 FROM audit_event a,json_each(a.data,'$.values.tracks') t
      WHERE a.action IN ('editor.assign-album','editor.unassign-tracks','editor.create-work-from-album') AND t.value=? LIMIT 1`).get(newer.id)) return false;
    if (newItems.some((i) => !oldItems.some((o) => o.work_id === i.work_id))) return false;
    const oldRealizations = new Set(oldItems.map((i) => i.realization_id));
    if (newItems.some((i) => !oldRealizations.has(i.realization_id) &&
      (db.prepare("SELECT 1 FROM user_work_state WHERE picked_realization_id=?").get(i.realization_id) ||
       db.prepare("SELECT 1 FROM admin_work_pick WHERE realization_id=?").get(i.realization_id)))) return false;
    // Unknown/orphan segment structures are not this automatic-retag split.
    if (db.prepare(`SELECT 1 FROM segment s WHERE s.track_link_id=? AND NOT EXISTS
      (SELECT 1 FROM realization_item i WHERE i.segment_id=s.id) LIMIT 1`).get(newer.id)) return false;
    return true;
  };
  for (const { old, item } of proposals) {
    blocked.add(old.id);
    // Multiple old links claiming the same physical file need an admin.
    if (claims.get(item) !== 1) continue;
    const siblings = db.prepare(`SELECT * FROM track_link WHERE instance_id=? AND file_id=?
      AND json_extract(evidence,'$.path')=? AND id!=?`).all(snapshot.instanceId, item.fileId, item.path, old.id)
      .filter((row) => !superseded.has(row.id));
    if (siblings.length > 1 || (siblings.length === 1 && siblings[0].state !== 'active')) continue;
    const newer = siblings[0];
    if (newer) {
      const next = JSON.parse(newer.evidence);
      if (newer.core_id !== item.coreId || next.durationMs !== item.durationMs) continue;
      // The newer link already plays this file. Where it has been edited or
      // placed elsewhere, it is the one kept: the old link is retired (its
      // row stays, as missing) instead of waiting on a question no page asks.
      if (!adoptable(old, newer)) { superseded.add(old.id); continue; }
      const { oldItems, newItems } = placements(old, newer);
      for (const id of new Set(newItems.map((i) => i.id))) c.detachItem(id, { dropRecording: true });
      const originalMovements = new Set(oldItems.map((i) => i.movement_id)), prunedWorks = new Set();
      for (const movement of new Set(newItems.map((i) => i.movement_id).filter(Boolean))) {
        if (originalMovements.has(movement) || db.prepare(`SELECT 1 FROM realization_item WHERE movement_id=?
          UNION SELECT 1 FROM recording_content WHERE movement_id=?`).get(movement, movement)) continue;
        for (const row of db.prepare("SELECT source_id FROM relation WHERE kind='movement' AND target_id=?").all(movement)) prunedWorks.add(row.source_id);
        db.prepare("DELETE FROM relation WHERE kind='movement' AND target_id=?").run(movement);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), movement);
      }
      for (const work of prunedWorks) {
        const parts = db.prepare("SELECT id,position FROM relation WHERE kind='movement' AND source_id=? ORDER BY position,id").all(work);
        const bump = parts.reduce((max, p) => Math.max(max, p.position), 0) + parts.length + 1;
        db.prepare("UPDATE relation SET position=position+? WHERE kind='movement' AND source_id=?").run(bump, work);
        parts.forEach((part, i) => db.prepare("UPDATE relation SET position=? WHERE id=?").run(i + 1, part.id));
      }
      for (const work of new Set(newItems.map((i) => i.work_id))) c.audit("work.repair_retag", work, { keep: old.id, removed: newer.id });
      for (const table of ['field_resolution','pinned_override','provider_record','classification']) db.prepare(`DELETE FROM ${table} WHERE target_id=?`).run(newer.id);
      db.prepare("DELETE FROM assertion WHERE target_id=?").run(newer.id);
      db.prepare("DELETE FROM metadata_target WHERE track_link_id=?").run(newer.id);
      db.prepare("DELETE FROM track_evidence WHERE track_link_id=?").run(newer.id);
      db.prepare("UPDATE review_item SET status='resolved' WHERE target_id=? AND status='open'").run(newer.id);
      db.prepare("DELETE FROM track_link WHERE id=?").run(newer.id);
      c.audit("track.repair_retag", old.id, { removed: newer.id, generation: snapshot.generation });
    }
    blocked.delete(old.id);
    resolved.add(old.id);
  }
  return { resolved, blocked, superseded };
}
