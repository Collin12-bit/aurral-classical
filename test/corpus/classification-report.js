// A read-only classification report: for each indexed track, the stored
// decision, where it came from (a track pin, an album pin or the automatic
// classifier), the evidence and score behind it, and what the current
// classifier would decide from the same stored evidence on the next scan.
//
// The model database is opened read-only: nothing is written, rescanned or
// fetched, and no media is touched.
import path from "node:path";
import { classificationEvidence, albumMajority } from "../../src/model/classify-evidence.js";

export async function openModelReadOnly(folder) {
  const { DatabaseSync } = await import("node:sqlite");
  return new DatabaseSync(path.join(folder, "classical.sqlite"), { readOnly: true });
}

const describe = (signal) => `${signal.signal}${signal.value ? ` "${signal.value}"` : ""} +${signal.points}`;

// db: a node:sqlite database (read-only is enough). Returns { tracks, summary }.
export function classificationReport(db, { albumId = null, all = false } = {}) {
  const albumPins = new Map(
    db
      .prepare(
        `SELECT m.album_ref,c.state FROM metadata_target m JOIN classification c ON c.target_id=m.id
         WHERE m.album_ref IS NOT NULL AND c.pinned=1`,
      )
      .all()
      .map((row) => [JSON.parse(row.album_ref)[1], row.state]),
  );
  const rows = db
    .prepare(
      `SELECT t.id,t.core_id,t.instance_id,t.evidence,c.state,c.pinned,c.score
       FROM track_link t LEFT JOIN classification c ON c.target_id=t.id
       WHERE t.state='active' ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}
       ORDER BY json_extract(t.evidence,'$.albumId'),json_extract(t.evidence,'$.hints.discNumber'),json_extract(t.evidence,'$.hints.trackNumber'),t.id`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]));
  const entries = [];
  for (const row of rows) {
    const evidence = JSON.parse(row.evidence);
    const { albumOverride, inheritedFrom, ...hints } = evidence.hints || {};
    const album = evidence.albumId == null ? null : String(evidence.albumId);
    const albumPin = album == null ? null : albumPins.get(album) ?? null;
    const automatic = classificationEvidence(hints);
    const source = row.pinned ? "track pin" : albumPin ? "album pin" : "automatic";
    const next = row.pinned ? row.state : albumPin || automatic.decision;
    const stored = row.state || "unclassified";
    const entry = {
      trackId: String(row.core_id),
      albumId: album,
      album: hints.album || "",
      title: hints.title || path.basename(evidence.path || ""),
      artist: hints.artist || "",
      genres: hints.genres || [],
      composer: hints.composer || [],
      work: hints.work || "",
      stored,
      source,
      storedScore: row.score,
      score: automatic.score,
      automatic: automatic.decision,
      reason: automatic.reason,
      evidence: automatic.signals.map(describe),
      next,
      changes: next !== stored,
    };
    entries.push({ entry, hints });
  }
  // An album whose majority is classical lifts its other unpinned tracks, as
  // the scan does (albums are listed together, in order).
  const byAlbum = new Map();
  for (const item of entries) {
    if (item.entry.albumId == null) continue;
    if (!byAlbum.has(item.entry.albumId)) byAlbum.set(item.entry.albumId, []);
    byAlbum.get(item.entry.albumId).push(item);
  }
  for (const album of byAlbum.values()) {
    // An album pin decides its tracks already.
    if (album.some(({ entry }) => entry.source === "album pin")) continue;
    if (!albumMajority(album.map(({ entry, hints }) => ({ hints, state: entry.next })))) continue;
    for (const { entry } of album)
      if (entry.source === "automatic" && entry.next !== "classical") {
        entry.next = "classical";
        entry.source = "album majority";
        entry.reason = "two thirds of the album is classical";
        entry.changes = entry.next !== entry.stored;
      }
  }
  const tracks = [];
  const summary = { tracks: 0, stored: {}, next: {}, changes: 0, pinned: 0, albumPinned: 0 };
  for (const { entry } of entries) {
    const { stored, next, source } = entry;
    summary.tracks++;
    summary.stored[stored] = (summary.stored[stored] || 0) + 1;
    summary.next[next] = (summary.next[next] || 0) + 1;
    if (entry.changes) summary.changes++;
    if (source === "track pin") summary.pinned++;
    if (source === "album pin") summary.albumPinned++;
    // Flagged: anything classical or unsure, pinned, or about to change.
    if (all || stored !== "not_classical" || next !== "not_classical" || source !== "automatic") tracks.push(entry);
  }
  return { tracks, summary };
}
