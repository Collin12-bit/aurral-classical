// Matches every album with classical tracks, one after another in a transaction each, as a scan does.
import { autoMatchTaggedWorks } from "../src/model/auto-match.js";
import { transaction } from "../src/model/database.js";

export function matchAllAlbums(catalogue, options = {}) {
  const albums = catalogue.db
    .prepare(
      `SELECT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS id FROM track_link t
       JOIN classification c ON c.target_id=t.id AND c.state='classical' WHERE t.state='active' GROUP BY 1 ORDER BY min(t.rowid)`,
    )
    .all();
  const total = { created: 0, candidates: 0 };
  for (const { id } of albums) {
    const { created, candidates } = transaction(catalogue.db, () => autoMatchTaggedWorks(catalogue, { ...options, albumId: id }));
    total.created += created;
    total.candidates += candidates;
  }
  return total;
}
