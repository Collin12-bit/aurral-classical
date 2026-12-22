// Composers with no MusicBrainz ID: tags name them, but seldom say who they
// are on MusicBrainz, and without the ID a composer has no dates and no
// portrait. A work's own MusicBrainz entry names its composer, so the job
// that reads it for an English title gives them the ID (identifyComposers).
// Those left are looked up once by their exact name, before their dates
// (composer-dates.js).
import { mergeContributor, resolvedName, spellingsAgree } from "./auto-match.js";
import { OWNED_WORKS } from "./composers.js";

export const NAMES_VERSION = "n1";

const fold = (value) =>
  String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const HAS_ID = "EXISTS(SELECT 1 FROM external_identity a WHERE a.entity_id=e.id AND a.provider='musicbrainz' AND a.record_kind='artist' AND a.state='active')";

// Composers of the Library's works without an ID, whose name (as it is now)
// was never looked up.
export function unidentifiedComposers(catalogue) {
  return catalogue.db
    .prepare(`SELECT e.id,json_extract(e.data,'$.named') AS named FROM entity e WHERE e.kind='person' AND e.deleted_at IS NULL AND NOT ${HAS_ID} AND e.id IN (SELECT x.contributor_id FROM ${OWNED_WORKS}) ORDER BY e.id`)
    .all()
    .map((row) => ({ ...row, name: String(resolvedName(catalogue, row.id, "name") || "").trim() }))
    // "[anonymous]" is nobody, and one word could be anyone.
    .filter((row) => /\S\s+\S/.test(row.name) && !/[[\],;]/.test(row.name) && row.named !== stamp(row.name))
    .map(({ id, name }) => ({ id, name }));
}
const stamp = (name) => `${NAMES_VERSION}:${name}`;
export const markNamed = (catalogue, id, name) => catalogue.db.prepare("UPDATE entity SET data=json_set(data,'$.named',?) WHERE id=?").run(stamp(name), id);

// The composer is this MusicBrainz artist. When another record is that
// artist already, the two are one person.
export function giveArtistId(catalogue, composer, mbid, actor, evidence) {
  const { db } = catalogue;
  const held = db
    .prepare(
      `SELECT e.id,e.kind FROM external_identity x JOIN entity e ON e.id=x.entity_id AND e.deleted_at IS NULL
       WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.state='active' AND x.record_id=?`,
    )
    .get(mbid);
  if (!held) catalogue.externalIdentity(composer, "musicbrainz", "artist", mbid, { evidence });
  else if (held.id !== composer && held.kind === "person" && !db.prepare("SELECT 1 FROM audit_event WHERE target_id=? AND action='metadata.manual' LIMIT 1").get(composer)) mergeContributor(catalogue, held.id, composer, actor);
  else return false;
  return true;
}

// What MusicBrainz calls an artist, and their sort name the right way round:
// "Bartók Béla" and "Цезарь Антонович Кюи" sort as "Bartók, Béla" and "Cui,
// César".
const namesOf = (artist) => {
  const [surname, given] = String(artist["sort-name"] || "").split(/,\s*/);
  return [artist.name, given && `${given} ${surname}`, ...(artist.aliases || []).map((alias) => alias.name)].filter(Boolean);
};

// A work's composers without an ID take it from the work's MusicBrainz
// entry, where it names one composer who is spelled so.
export function identifyComposers(catalogue, work, entry, actor) {
  const artists = (entry?.relations || []).filter((rel) => rel.type === "composer" && rel.artist?.id).map((rel) => rel.artist);
  if (!artists.length) return 0;
  const composers = catalogue.db
    .prepare(`SELECT DISTINCT e.id FROM credit k JOIN entity e ON e.id=k.contributor_id AND e.kind='person' AND e.deleted_at IS NULL WHERE k.target_id=? AND k.role='composer' AND k.state='active' AND NOT ${HAS_ID}`)
    .all(work);
  let given = 0;
  for (const { id } of composers) {
    const name = String(resolvedName(catalogue, id, "name") || "");
    const same = artists.filter((artist) => namesOf(artist).some((other) => fold(other) === fold(name) || spellingsAgree(other, name)));
    if (new Set(same.map((artist) => artist.id)).size === 1 && giveArtistId(catalogue, id, same[0].id, actor, { source: "work", work: entry.id })) given++;
  }
  return given;
}

// The one person MusicBrainz knows by exactly this name (or alias), who it
// says composes when there are several, and isn't said to be something else
// when alone. Undefined when it didn't answer.
const COMPOSES = /\bcompos/i;
const MUSICIAN = /\b(?:compos|classical|pianist|organist|violinist|cellist|conductor|arranger|songwriter|bandmaster)/i;
export async function findComposer(mb, name) {
  const quoted = `"${name.replace(/["\\]/g, " ")}"`;
  const answer = await mb.query("artist", { query: `artist:${quoted} OR alias:${quoted}`, limit: 25 });
  if (!answer) return undefined;
  const exact = (answer.artists || []).filter((artist) => artist.type === "Person" && [artist.name, ...(artist.aliases || []).map((alias) => alias.name)].some((other) => fold(other) === fold(name)));
  const says = (artist) => `${artist.disambiguation || ""} ${(artist.tags || []).map((tag) => tag.name).join(" ")}`;
  const composers = exact.filter((artist) => COMPOSES.test(says(artist)));
  if (composers.length) return composers.length === 1 ? composers[0].id : null;
  return exact.length === 1 && (!exact[0].disambiguation || MUSICIAN.test(says(exact[0]))) ? exact[0].id : null;
}
