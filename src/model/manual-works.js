// **Set classical work…**, a Library track action: the work a person names
// for some tracks, kept in the plugin's data folder and read into every
// scan of those files as if their WORK tag (and, for a MusicBrainz work,
// their MusicBrainz work ID tag) said it. Nothing is written to the files,
// so it works for read-only folders too, and it outlasts rescans.
//
// The text field suggests the catalogue's works as "Title — Composer". The
// action takes one of those, a MusicBrainz work link or ID (its title and
// composer are looked up), or any title, optionally "Title — Composer".
// "Clear" removes what was set by hand.
import { readManualWorks, updateManualWorks } from "./manual-work-store.js";
import { readTransaction } from "./database.js";
import { openForPage } from "./album-groups.js";
import { modelFolder, PRIORITY, requestScanOf } from "./album-scan.js";

const SEPARATOR = " — ";
export const CLEAR = "Clear the work set by hand";
const MBID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const MAX_SUGGESTIONS = 10;

const plain = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const parse = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};
export const suggestion = (title, composer) => (composer ? `${title}${SEPARATOR}${composer}` : title);

// The catalogue's works with their composer and MusicBrainz work ID.
function catalogueWorks(c) {
  return c.db
    .prepare(
      `SELECT e.id,a.value AS title,
        (SELECT a2.value FROM credit cr
          JOIN field_resolution f2 ON f2.target_id=cr.contributor_id AND f2.field='name'
          JOIN assertion a2 ON a2.id=f2.assertion_id
          WHERE cr.target_id=e.id AND cr.role='composer' AND cr.state='active' ORDER BY cr.position LIMIT 1) AS composer,
        (SELECT x.record_id FROM external_identity x WHERE x.entity_id=e.id AND x.provider='musicbrainz'
          AND x.record_kind='work' AND x.state='active' ORDER BY x.record_id LIMIT 1) AS mbid
       FROM entity e JOIN field_resolution f ON f.target_id=e.id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id
       WHERE e.kind='work' AND e.deleted_at IS NULL`,
    )
    .all()
    .map((row) => ({ id: row.id, title: String(parse(row.title) || ""), composer: String(parse(row.composer) || ""), mbid: row.mbid || "" }))
    .filter((work) => work.title);
}

// The composers the selected tracks are credited to, from their tags.
function trackComposers(c, tracks) {
  const names = new Set();
  const statement = c.db.prepare("SELECT json_extract(evidence,'$.hints.composer') AS composer FROM track_link WHERE core_id=? AND state!='missing'");
  for (const track of tracks || [])
    for (const row of statement.all(String(track.id))) for (const name of parse(row.composer) || []) if (name) names.add(plain(name));
  return names;
}

export async function readCatalogue(ctx, read) {
  const c = await openForPage(modelFolder(ctx));
  if (!c) return null;
  try {
    return readTransaction(c.db, () => read(c));
  } finally {
    c.close();
  }
}

// Up to 10 "Title — Composer" suggestions for what's typed: works whose
// title and composer hold every typed word, the tracks' own composer first.
export async function suggestWorks(ctx, { tracks, query }) {
  const manual = await readManualWorks(ctx).catch(() => ({}));
  const clear = (tracks || []).some((track) => track.path && manual[track.path]) ? [CLEAR] : [];
  if (MBID.test(query || "")) return [query.trim(), ...clear];
  const words = plain(query).split(" ").filter(Boolean);
  const found = await readCatalogue(ctx, (c) => {
    const composers = trackComposers(c, tracks);
    return catalogueWorks(c)
      .map((work) => ({ work, text: plain(`${work.title} ${work.composer}`), own: composers.has(plain(work.composer)) }))
      .filter(({ text }) => words.every((word) => ` ${text}`.includes(` ${word}`)))
      .sort((a, b) => b.own - a.own || a.work.title.length - b.work.title.length || a.work.title.localeCompare(b.work.title))
      .map(({ work }) => suggestion(work.title, work.composer));
  });
  return [...new Set([...clear, ...(found || [])])].slice(0, MAX_SUGGESTIONS);
}

// What the typed text names: { work, workId, composer } or { clear: true }.
async function resolveInput(ctx, text) {
  const value = String(text || "").trim();
  if (value === CLEAR || /^clear$/i.test(value)) return { clear: true };
  const mbid = value.match(MBID)?.[1]?.toLowerCase();
  if (mbid) {
    const work = await ctx.mb.get("work", mbid, "artist-rels");
    if (!work) throw new Error(`MusicBrainz has no work ${mbid}${ctx.mb.lastResult === "failed" ? " (it didn't answer; try again in a minute)" : ""}`);
    const composers = (work.relations || []).filter((rel) => rel.type === "composer" && rel.artist?.name).map((rel) => rel.artist.name);
    return { work: work.title, workId: mbid, composer: [...new Set(composers)] };
  }
  const known = await readCatalogue(ctx, (c) => catalogueWorks(c).find((work) => suggestion(work.title, work.composer) === value));
  if (known) return { work: known.title, workId: known.mbid, composer: known.composer ? [known.composer] : [] };
  const cut = value.lastIndexOf(SEPARATOR);
  if (cut > 0) return { work: value.slice(0, cut).trim(), workId: "", composer: [value.slice(cut + SEPARATOR.length).trim()].filter(Boolean) };
  return { work: value, workId: "", composer: [] };
}

// The albums the tracks are on, each with its listing rebuilt from the
// catalogue's track records, so it can be scanned again as Aurral lists it.
const LISTING = ["coreId", "fileId", "path", "readPath", "durationMs", "albumId", "title", "artist", "recordingMbid", "album", "trackNumber", "discNumber"];
// One album's listing, rebuilt from the catalogue's track records.
export function albumListing(c, albumId) {
  return c.db
    .prepare("SELECT evidence FROM track_link WHERE state!='missing' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
    .all(String(albumId))
    .map((row) => JSON.parse(row.evidence))
    .map((evidence) => Object.fromEntries(LISTING.filter((key) => evidence[key] !== undefined).map((key) => [key, evidence[key]])))
    .sort((a, b) => (a.discNumber || 1) - (b.discNumber || 1) || (a.trackNumber || 0) - (b.trackNumber || 0));
}
function albumsOf(c, tracks) {
  const ids = new Set();
  const statement = c.db.prepare("SELECT json_extract(evidence,'$.albumId') AS album FROM track_link WHERE core_id=? AND state!='missing'");
  for (const track of tracks) for (const row of statement.all(String(track.id))) if (row.album != null) ids.add(String(row.album));
  return [...ids].map((albumId) => ({ albumId, files: albumListing(c, albumId) }));
}

// The action. Returns the message for Aurral's toast; `scan` runs the scans
// it asked for (the caller's budget), and is left out in tests that don't.
export async function setManualWork(ctx, { tracks, input }, { scan = async () => {} } = {}) {
  const files = (tracks || []).filter((track) => track.path);
  if (!files.length) return "None of these tracks has a file, so there's nothing to set.";
  const chosen = await resolveInput(ctx, input);
  const albums = (await readCatalogue(ctx, (c) => albumsOf(c, files))) || [];
  await updateManualWorks(ctx, (all) => {
    for (const track of files)
      if (chosen.clear) delete all[track.path];
      else all[track.path] = { work: chosen.work, ...(chosen.workId && { workId: chosen.workId }), ...(chosen.composer.length && { composer: chosen.composer }), at: Date.now() };
  });
  for (const album of albums) await requestScanOf(ctx, album.albumId, album.files, { priority: PRIORITY.action, force: true });
  if (albums.length) await scan();
  const what = files.length === 1 ? "This track" : `These ${files.length} tracks`;
  const after = albums.length ? "Reload the album to see it By work." : "Open the album so the plugin reads it; it then shows By work.";
  if (chosen.clear) return `${what} now ${files.length === 1 ? "follows its" : "follow their"} tags again. ${after}`;
  const name = suggestion(chosen.work || chosen.workId, chosen.composer[0]);
  return `${what} now belong${files.length === 1 ? "s" : ""} to "${name}". ${after}`.slice(0, 500);
}
