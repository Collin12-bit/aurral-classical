// The **Works on MusicBrainz** album action: a dialog of links to the
// album's own MusicBrainz entry and to the pages of each work the catalogue
// grouped it into, so a missing or wrong work can be fixed at the source.
// It only reads the catalogue; links always point at musicbrainz.org, as a
// mirror set in the settings may not be reachable from the person's browser.
import { readTransaction } from "./database.js";
import { renderAlbumPresentation } from "./presentation.js";
import { openForPage } from "./album-groups.js";
import { modelFolder } from "./album-scan.js";

const SITE = "https://musicbrainz.org";
// Aurral's limits for a links dialog.
const MAX_LINKS = 20;
const TITLE = 300;
const SUBTITLE = 100;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cut = (text, max) => {
  const value = String(text || "").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
};

// The release most of the album's files are tagged with, if any.
function albumRelease(c, albumId) {
  const counts = new Map();
  for (const { mbid } of c.db
    .prepare(
      `SELECT json_extract(evidence,'$.hints.releaseMbid') AS mbid FROM track_link
       WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId)))
    if (MBID.test(mbid || "")) counts.set(mbid.toLowerCase(), (counts.get(mbid.toLowerCase()) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

const workMbid = (c, workId) =>
  c.db
    .prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND state='active' ORDER BY record_id LIMIT 1")
    .get(workId)?.record_id ?? null;

// { message, links } for the dialog; links are left out when there are none,
// and Aurral then shows the message alone.
export async function albumWorkLinks(input) {
  const album = input.album;
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  let found = { release: null, works: [] };
  if (c)
    try {
      found = readTransaction(c.db, () => {
        const presentation = renderAlbumPresentation(c, album.id);
        const groups = (presentation?.groups || []).filter((group) => group.workId);
        return {
          release: albumRelease(c, album.id),
          works: groups.map((group) => ({ group, mbid: workMbid(c, group.workId) })),
        };
      });
    } finally {
      c.close();
    }
  // The album's own entry first: the release Aurral matched it to, else the
  // one its files are tagged with, else its release group.
  const links = [];
  const release = [album.mbid, found.release].find((id) => MBID.test(id || ""));
  if (release) links.push({ title: cut(album.title || "This album", TITLE), url: `${SITE}/release/${release.toLowerCase()}`, subtitle: "This album on MusicBrainz" });
  else if (MBID.test(album.releaseGroupMbid || ""))
    links.push({ title: cut(album.title || "This album", TITLE), url: `${SITE}/release-group/${album.releaseGroupMbid.toLowerCase()}`, subtitle: "This album's release group on MusicBrainz" });
  // One link a work, in album order: a work that returns later on the album
  // has one heading each time but one page.
  const seen = new Set();
  const works = found.works.filter(({ group }) => !seen.has(group.workId) && seen.add(group.workId));
  for (const { group, mbid } of works) {
    const name = group.composer ? `${group.composer}: ${group.title}` : group.title;
    if (mbid) links.push({ title: cut(name, TITLE), url: `${SITE}/work/${mbid}`, subtitle: cut(movementsLine(group), SUBTITLE) });
    else
      links.push({
        title: cut(name, TITLE),
        url: `${SITE}/search?type=work&method=indexed&query=${encodeURIComponent(group.title)}`,
        subtitle: "Not linked to MusicBrainz: search for it",
      });
  }
  if (!links.length)
    return { message: `"${cut(album.title, 200)}" isn't matched to MusicBrainz and has no works in the classical catalogue yet. Open the album to have it read, or run Rescan classical works.` };
  const shown = links.slice(0, MAX_LINKS);
  const left = links.length - shown.length;
  const heading = works.length ? "This album and its works on MusicBrainz" : "This album on MusicBrainz";
  return {
    message: cut(left > 0 ? `${heading} (${left} more works aren't listed)` : heading, 500),
    links: shown,
  };
}

function movementsLine(group) {
  const present = new Set(group.items.flatMap((item) => item.movementNumbers || [])).size;
  if (group.movementCount > 1 && present) return `${present} of ${group.movementCount} movements on this album`;
  return "Work page";
}
