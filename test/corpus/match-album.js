// Matches one album as a scan and its lookup do: by its tags, then with what
// MusicBrainz says of the tracks still in no work.
import path from "node:path";
import { openCatalogue } from "../../src/model/catalogue.js";
import { autoMatchTaggedWorks } from "../../src/model/auto-match.js";
import { identifyTrack } from "../../src/model/runtime.js";

export async function matchAlbum(ctx, actor, albumId) {
  const catalogue = await openCatalogue(path.join(ctx.dataFolder, "model"));
  try {
    const local = autoMatchTaggedWorks(catalogue, {
      albumId,
      actor: String(actor.id),
      // Structured classical titles count, as they do after every scan.
      allowStructuredTitles: true,
    });
    const providerMatches = new Map();
    const rows = catalogue.db
      .prepare(
        `SELECT t.id,t.evidence FROM track_link t
         JOIN classification c ON c.target_id=t.id AND c.state='classical'
         WHERE t.state='active'
         AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
         AND NOT EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id)`,
      )
      .all(String(albumId));
    for (const row of rows) {
      const hints = JSON.parse(row.evidence).hints || {};
      try {
        const match = await identifyTrack(ctx, hints);
        if (match) providerMatches.set(row.id, match);
      } catch (error) {
        ctx.log(`Classical work identification skipped: ${error.message}`);
      }
    }
    const provider = autoMatchTaggedWorks(catalogue, {
      albumId,
      actor: String(actor.id),
      allowStructuredTitles: true,
      providerMatches,
      settled: true,
    });
    return {
      created: local.created + provider.created,
      candidates: local.candidates + provider.candidates,
    };
  } finally {
    catalogue.close();
  }
}
