import { followPicks } from "./picks.js";
import { deriveCredits, joinTwinNames } from "./contributors.js";
import { linkReissues } from "./reissues.js";
import { catalogueIndex } from "./matching/names.js";
import { candidates, strayWorkTags } from "./matching/groups.js";
import { recordTaggedLeaves } from "./matching/filing.js";
import { mergeDuplicateAutoWorks } from "./matching/merges.js";
import { createGroup } from "./matching/works.js";
import {
  albumTracks,
  placeVariations,
  repairCatalogueOwners,
  repairCompletionSplits,
  repairMisreadNumbers,
  repairSiblingJoins,
  repairStrayTracks,
  repairTagArtistIds,
  repairUntitledRuns,
  resolveSettledReviews,
  separateArrangements,
  separateTranscriptions,
  settleContributorReviews,
} from "./matching/repairs.js";
import { joinSiblingRuns, joinSplitAlbums, joinSplitRecordings } from "./matching/recordings.js";
import { keyMovementTitles, repairMovementTitles, tidyMovements, tidyTitles } from "./matching/tidy.js";

// Matches the classical tracks of one album to works, from their tags and
// titles and what MusicBrainz said of them (`providerMatches`, by track).
// `settled`: it has been asked about every track of the album.
export function autoMatchTaggedWorks(catalogue, { albumId, actor = null, providerMatches = new Map(), settled = false }) {
  // Before the completion repair, which joins the pieces it leaves sharing
  // a composer.
  repairCatalogueOwners(catalogue, albumId, actor);
  separateTranscriptions(catalogue, albumId, actor);
  separateArrangements(catalogue, albumId, actor);
  repairCompletionSplits(catalogue, albumId, actor);
  repairUntitledRuns(catalogue, albumId, actor);
  const strays = strayWorkTags(albumTracks(catalogue, albumId));
  repairStrayTracks(catalogue, albumId, actor, strays);
  repairMisreadNumbers(catalogue, albumId, actor);
  repairSiblingJoins(catalogue, albumId, actor);
  joinSplitRecordings(catalogue, albumId, actor);
  joinSiblingRuns(catalogue, albumId, actor);
  // Before a track found later looks for its album's recording of the work.
  joinSplitAlbums(catalogue, albumId, actor);
  const groups = candidates(catalogue, albumId, providerMatches, settled);
  mergeDuplicateAutoWorks(catalogue, { actor, albumId });
  // Titles stored before composer prefixes were read past ("Rachmaninoff:
  // …: I. Vivace") read as the movement again.
  repairMovementTitles(catalogue, { albumId });
  placeVariations(catalogue, albumId, actor, strays);
  recordTaggedLeaves(catalogue, { albumId, strays });
  const index = catalogueIndex(catalogue);
  let created = 0;
  for (const group of groups)
    if (createGroup(catalogue, group, actor, index)) created++;
  // What this pass made from MusicBrainz's own links, put together at once.
  if (created) joinSiblingRuns(catalogue, albumId, actor);
  keyMovementTitles(catalogue, { albumId });
  // Who plays each newly matched performance, from its tags; and where the
  // tags now disagree with a conductor an admin set.
  repairTagArtistIds(catalogue, { albumId, actor });
  deriveCredits(catalogue, { albumId });
  joinSplitAlbums(catalogue, albumId, actor);
  tidyTitles(catalogue, albumId);
  tidyMovements(catalogue, albumId, actor);
  joinTwinNames(catalogue, actor);
  settleContributorReviews(catalogue, albumId, actor);
  // One performance on several releases, stored once its performers are known.
  linkReissues(catalogue, { albumId });
  resolveSettledReviews(catalogue, albumId, actor);
  if (created) followPicks(catalogue);
  return { created, candidates: groups.length };
}
