// A pick names one recording in the catalogue. When its album is taken out of
// the Library and added again, Aurral gives every track a new ID, so the
// catalogue has a new recording and the pick is on the old one, which has no
// file any more. The pick follows to the recording that is the same.
import { transaction } from "./database.js";

const TRACKS = `SELECT t.state,json_extract(t.evidence,'$.path') AS path,lower(json_extract(t.evidence,'$.recordingMbid')) AS recording,
  lower(trim(json_extract(t.evidence,'$.album'))) AS album,json_extract(t.evidence,'$.discNumber') AS disc,json_extract(t.evidence,'$.trackNumber') AS number,
  json_extract(t.evidence,'$.durationMs') AS ms
  FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=?`;

// One file listed twice: at the same place, by its MusicBrainz recording, or
// by its place on an album of that title; always as long.
const same = (a, b) =>
  Math.abs(a.ms - b.ms) <= 2000 &&
  ((a.path && a.path === b.path) || (a.recording && a.recording === b.recording) || (a.album && a.album === b.album && a.number != null && a.number === b.number && (a.disc ?? 1) === (b.disc ?? 1)));

export function followPicks(c) {
  const db = c.db;
  const lost = db
    .prepare(
      `SELECT p.id,r.work_id AS work FROM (SELECT picked_realization_id AS id FROM user_work_state WHERE picked_realization_id IS NOT NULL UNION SELECT realization_id FROM admin_work_pick) p
       JOIN realization r ON r.id=p.id WHERE NOT EXISTS (SELECT 1 FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=p.id AND t.state='active')`,
    )
    .all();
  if (!lost.length) return 0;
  const others = db.prepare("SELECT id FROM realization WHERE work_id=? AND id!=?");
  const tracksOf = db.prepare(TRACKS);
  let followed = 0;
  for (const { id, work } of lost) {
    const old = tracksOf.all(id);
    const found = others
      .all(work, id)
      .map((other) => {
        const tracks = tracksOf.all(other.id).filter((track) => track.state === "active");
        return { id: other.id, held: old.filter((track) => tracks.some((one) => same(track, one))).length };
      })
      // Most of it, so one movement on a compilation isn't taken for it.
      .filter((other) => other.held * 2 > old.length)
      .sort((a, b) => b.held - a.held);
    if (!found.length || found[1]?.held === found[0].held) continue;
    transaction(db, () => {
      db.prepare("UPDATE user_work_state SET picked_realization_id=? WHERE picked_realization_id=?").run(found[0].id, id);
      db.prepare("UPDATE admin_work_pick SET realization_id=? WHERE realization_id=?").run(found[0].id, id);
    });
    followed++;
  }
  return followed;
}
