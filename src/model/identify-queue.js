import { createHash } from "node:crypto";
import { transaction } from "./database.js";
import { ModelJobs } from "./jobs.js";

// Background MusicBrainz identification, one album at a time.
//
// An album's scan queues it when it has classical tracks outside every work
// that carry a recording or work ID, and that set of tracks is new: the
// job's key holds a hash of it, and a key that ever ran is never queued
// again. So only what changed is looked up, at most once.
export const IDENTIFY = "album_identify";
// The identification rules' version is part of every key: when the rules
// change, an album's next scan looks it up again.
export const RULES = "r4";

function pendingIdentification(catalogue, albumId) {
  const tracks = catalogue.db
    .prepare(
      `SELECT t.id,json_extract(t.evidence,'$.hints.recordingMbid') AS recording,json_extract(t.evidence,'$.hints.workId') AS work
       FROM track_link t JOIN classification c ON c.target_id=t.id AND c.state='classical'
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       AND (coalesce(json_extract(t.evidence,'$.hints.recordingMbid'),'')!='' OR coalesce(json_extract(t.evidence,'$.hints.workId'),'')!='')
       AND NOT EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id)
       ORDER BY t.id`,
    )
    .all(String(albumId))
    .map((row) => `${row.id}|${row.recording || ""}|${row.work || ""}`);
  if (!tracks.length) return null;
  return {
    albumId: String(albumId),
    tracks: tracks.length,
    key: `${IDENTIFY}:${RULES}:${albumId}:${createHash("sha256").update(tracks.join("\n")).digest("hex").slice(0, 32)}`,
  };
}

const keyRan = (catalogue, key) => Boolean(catalogue.db.prepare("SELECT 1 FROM model_job WHERE key=? LIMIT 1").get(key));

// After an album's scan: queues its lookup when it has tracks to look up
// that were never looked up as they are. `priority` puts an album someone
// opened ahead of the library crawl's.
export function queueAlbumIdentification(catalogue, albumId, { priority = 0 } = {}) {
  return transaction(catalogue.db, () => {
    const album = pendingIdentification(catalogue, albumId);
    if (!album || keyRan(catalogue, album.key)) return 0;
    new ModelJobs(catalogue).enqueue(IDENTIFY, album.key, { albumId: album.albumId, priority }, { maxAttempts: 5 });
    return 1;
  });
}
