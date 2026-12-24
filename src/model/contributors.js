// Who plays a recording, from its tracks' tags, as contributor records and
// derived credits. Derived credits are the scan's best reading of the tags:
// an admin's own credits are never touched, a derived credit an admin
// removed is never added again, and a role is read only from a tag or from
// an ensemble's own name, never guessed from a person's name.
import { ENSEMBLE, LIST } from "./credits.js";
import { creditParts } from "./own-credit.js";
import { catalogueOwner } from "../works.js";
import { namesOfAll, resolvedName } from "./matching/names.js";
import { mergeContributor } from "./matching/merges.js";
import { Metadata } from "./metadata.js";
import { plainWords } from "../text.js";

// One name for "St. Louis" and "Saint Louis", and for "The Philadelphia
// Orchestra" with and without its article.
export const contributorKey = (value) => plainWords(value).replace(/\b(?:st|ste)\b/g, "saint").replace(/^the (?=\S+ )/, "");
const text = (value) => (typeof value === "string" ? value.trim() : "");
const list = (value) => (Array.isArray(value) ? value : value ? [value] : []).map(text).filter(Boolean);

// Where other taggers split a credit; the plugin's own separator comes from
// its settings (own-credit.js).
const GENERIC_PARTS = /\s+[—–]\s+|\s*;\s*/;
// "Mischa Maisky (cello)", as a PERFORMER tag names a player.
const PLAYER = /^(.*?)\s*\(([^()]+)\)\s*$/;
export const NO_ARTIST = /^(?:various(?: artists)?|verschiedene(?: interpreten| künstler)?|artistes divers|unknown(?: artist)?|va)$/i;

// Roles that say who performs, as opposed to who wrote the music.
export const PERFORMING_ROLES = new Set(["soloist", "performer", "accompanist", "conductor", "orchestra", "ensemble", "choir"]);

// The names an artist tag lists, without the composers it names beside them:
// "Ludwig van Beethoven — Igor Levit" is "Igor Levit". `key` folds names for
// the comparison, so each caller keeps its own notion of the same name. A
// track whose work was set by hand still leaves out the composer its own tags
// name ("Johannes Brahms — Mischa Maisky" on a Mendelssohn sonata's movement).
// `parts` is what the catalogue knows of who plays and who only wrote
// (partsOf), beside what the title says.
export function performerNames(hints = {}, composers = list(hints.composer), key = plainWords, parts = null) {
  const skip = new Set([...composers, ...list(hints.tagged?.composer)].map(key));
  const others = (names) => names.filter((name) => !skip.has(key(name)) && !parts?.composed.has(contributorKey(name)));
  let names = others(creditParts(text(hints.artist) || text(hints.albumArtist), GENERIC_PARTS));
  // An artist tag naming the composer alone, as many stores and rippers write
  // it: the PERFORMER and conductor tags say who plays, the composer among
  // them or not; without those, the album's artist, unless that is the
  // composer again, or isn't in Latin letters as the artist tag is, when nothing
  // tells whether it is.
  if (!names.length && text(hints.artist)) {
    names = [...new Set([...list(hints.performers).map((name) => name.match(PLAYER)?.[1] ?? name), text(hints.conductor)].filter(Boolean))];
    const surnames = [...skip].map((name) => plainWords(name).split(" ").at(-1)).filter(Boolean);
    if (!names.length)
      names = others(creditParts(text(hints.albumArtist), GENERIC_PARTS)).filter((name) => !NO_ARTIST.test(name) && (NOT_LATIN.test(text(hints.artist)) || !NOT_LATIN.test(name)) && !surnames.some((surname) => plainWords(name).split(" ").includes(surname)));
  }
  // Nor the one whose catalogue numbers the piece: Liszt, beside Howard, on
  // his transcription of a Beethoven symphony (S. 464).
  const owners = catalogueOwner(`${text(hints.title)} ${text(hints.work)}`);
  const players = owners.length ? names.filter((name) => !owners.includes(plainWords(name).split(" ").at(-1))) : names;
  // Nor an arranger or completer, beside those who do: MusicBrainz's word
  // for it, or the title's ("transcr. by Ferruccio Busoni").
  const noted = arrangersNoted(hints);
  const playing = players.filter((name) => {
    const own = contributorKey(name);
    return parts?.plays.has(own) || !(parts?.wrote.has(own) || noted(name));
  });
  return playing.length ? playing : players.length ? players : names;
}

// Whether a title says someone arranged its music: "(Arr. Bagge for Piano
// 4-Hands)", "[Orch. M. Ravel]", "reworked by Christian Badzura", "(Busoni
// transcription)". A PERFORMER tag naming them has them playing it too.
const ARRANGED = /(?<!\p{L})(?:arr|arranged|arrangement|arrangiert|transcr|transcribed|transcription|orch|orchestrated|orchestration|reworked|adapted|bearb|bearbeitet|bearbeitung)(?!\p{L})/iu;
const ARRANGED_BY = new RegExp(`${ARRANGED.source}\\.?\\s+(?:(?:by|von|par)\\s+)?[^,:;()[\\]]+`, "giu");
function arrangersNoted(hints) {
  const notes = [text(hints.title), text(hints.work)].flatMap((title) => [
    ...[...title.matchAll(/[([]([^()[\]]*)[)\]]/g)].map((match) => match[1]).filter((note) => ARRANGED.test(note)),
    ...title.replace(/[([][^()[\]]*[)\]]/g, " ").match(ARRANGED_BY) || [],
  ]).map((note) => ` ${plainWords(note)} `);
  if (!notes.length) return () => false;
  const played = ` ${list(hints.performers).map(plainWords).join(" ")} ${plainWords(hints.conductor)} `;
  return (name) => {
    const surname = plainWords(name).split(" ").at(-1);
    return surname.length > 2 && !isEnsemble(name) && notes.some((note) => note.includes(` ${surname} `)) && !played.includes(` ${surname} `);
  };
}

// Who plays a performance, who composed its work, and who only wrote or
// arranged some of it, by every name the catalogue has for them. The last is
// MusicBrainz's answer (performer-lookup.js).
export function partsOf(c, performance) {
  const roles = [...PERFORMING_ROLES];
  const people = c.db
    .prepare(`SELECT DISTINCT contributor_id AS id FROM credit WHERE target_id=? AND state='active' AND source!='derived' AND role IN (${roles.map(() => "?").join(",")})`)
    .all(performance ?? "", ...roles);
  const aliases = c.db.prepare("SELECT text AS name FROM alias WHERE entity_id=?");
  const composers = c.db
    .prepare("SELECT DISTINCT k.contributor_id AS id FROM relation pw JOIN credit k ON k.target_id=pw.target_id AND k.role='composer' AND k.state='active' WHERE pw.kind='performance_work' AND pw.source_id=?")
    .all(performance ?? "");
  // Each of their names, with the one shown for them.
  const everyName = (rows) => new Map(rows.flatMap(({ id }) => {
    const shown = String(resolvedName(c, id, "name") ?? "");
    return [{ name: shown }, ...aliases.all(id)].map(({ name }) => [contributorKey(name), shown]);
  }).filter(([own]) => own));
  const data = c.db.prepare("SELECT json_extract(data,'$.wrote') AS wrote FROM entity WHERE id=?").get(performance ?? "")?.wrote;
  return {
    plays: everyName(people),
    composed: everyName(composers),
    wrote: new Set(data ? JSON.parse(data) : []),
  };
}

// Of a recording's performing credits, those who can be playing on it. Many
// files list a work's composer as an artist, and the credits read from tags
// then have them playing it: nobody who died before there were records
// performs, and a tag's credit for someone's own work gives way to anyone
// else it names. MusicBrainz and an admin are believed otherwise.
export const FIRST_RECORDS = 1890;
export function whoPlays(c, workId, people) {
  if (!people.length) return people;
  const died = c.db.prepare("SELECT json_extract(data,'$.life.died') AS died FROM entity WHERE id=?");
  const wrote = c.db.prepare("SELECT 1 FROM credit WHERE target_id=? AND role='composer' AND state='active' AND contributor_id=?");
  const living = people.filter(({ id }) => {
    const year = Number(died.get(id)?.died) || null;
    return year === null || year >= FIRST_RECORDS;
  });
  const others = living.filter(({ id, source }) => source !== "derived" || !wrote.get(workId, id));
  return others.length ? others : living;
}

const isEnsemble = (name) => ENSEMBLE.test(name);
// A person's name has at least two words; "Cambridge" after a comma is part
// of "Choir of King's College, Cambridge", not someone else.
// A script without capital letters, such as Japanese or Korean, often writes it
// as one word: "小澤征爾".
const personName = (name) => (/^\p{Lu}/u.test(name) && name.split(/\s+/).length >= 2) || /^\p{Lo}{2,}(?:[\s・=＝]*\p{Lo}+)*$/u.test(name.replace(/ー/g, ""));
// "Orchestra of the Royal Opera House, Covent Garden": what follows a
// building's name is where it stands.
const BUILDING = /(?:house|hall|college|school|abbey|cathedral|chapel|church|theat(?:re|er)|oper|opéra)$/iu;
// "Wiener Philharmoniker, Karl Böhm" and "Martha Argerich & Nelson Freire"
// are two contributors each; a list whose pieces are not all names stays one.
function splitList(name) {
  if (!LIST.test(name)) return [name];
  const pieces = name.split(/\s*[,、，；]\s*|\s+(?:&|and|und|et|e|y|with)\s+/i).map((piece) => piece.trim()).filter(Boolean);
  for (let i = 1; i < pieces.length; i++)
    if (isEnsemble(pieces[i - 1]) && BUILDING.test(pieces[i - 1]) && !isEnsemble(pieces[i]) && name.includes(`${pieces[i - 1]}, ${pieces[i]}`))
      pieces.splice(i - 1, 2, `${pieces[i - 1]}, ${pieces[i]}`);
  return pieces.length > 1 && pieces.every((piece) => isEnsemble(piece) || personName(piece)) ? pieces : [name];
}
// An ensemble's role is in its name; everyone else simply performs. A choir
// may have its orchestra's name: "Stockholm Philharmonic Choir".
export function ensembleRole(name) {
  if (/合唱|합창|(?<!\p{L})хор(?!\p{L})/iu.test(name)) return "choir";
  if (/楽団|乐团|樂團|オーケストラ|フィルハーモニ|관현악|교향악|악단|оркестр|филармони/iu.test(name)) return "orchestra";
  if (/\b(choirs?|chorus)\b/i.test(name) && !/orchest|orkest/i.test(name)) return "choir";
  if (/\b(orchestr\w*|orchester|orkest\w*|philharmoni\w*|symphon\w*|sinfoni\w*|staatskapelle|gewandhaus\w*)\b/i.test(name)) return "orchestra";
  if (/\b(choir\w*|chor\w*|coro|chorus|singers|voices)\b/i.test(name)) return "choir";
  return "ensemble";
}

// A MusicBrainz artist ID belongs to a name only when the artist tag names
// one artist and the file holds one ID. With several, which ID is whose is
// a guess: this plugin's Name order rewrites the artist tag ("Beethoven —
// Argerich — Capuçon") and leaves the IDs in MusicBrainz's order, which
// once gave Martha Argerich Renaud Capuçon's ID. MusicBrainz's own credits,
// looked up per recording, name the others.
export function artistIds(hints) {
  const ids = list(hints.artistMbids);
  const names = creditParts(text(hints.artist) || text(hints.albumArtist), GENERIC_PARTS).flatMap(splitList);
  return ids.length === 1 && names.length === 1 ? new Map([[plainWords(names[0]), ids[0]]]) : new Map();
}

// The PERFORMER tag's names, unless the artist tag names other people
// altogether: a file tagged from another recording ("Franz Liszt — Daniel
// Barenboim", performed by "Daniil Trifonov") is the artist's, whom the
// album and the Library go by. An orchestra or a group in the artist tag
// may well be the tagged players'.
function playersTagged(hints) {
  const tagged = list(hints.performers);
  const artists = performerNames(hints).flatMap(splitList);
  if (!tagged.length || !artists.length || artists.some((name) => isEnsemble(name) || !personName(name))) return tagged;
  const surnames = new Set(artists.map((name) => plainWords(name).split(" ").at(-1)));
  const names = [...tagged.map((value) => value.match(PLAYER)?.[1] ?? value), text(hints.conductor)];
  return tagged.length > artists.length || names.some((name) => isEnsemble(name) || surnames.has(plainWords(name).split(" ").at(-1))) ? tagged : [];
}

// The credits one track's tags name: { name, kind, role, instrument, mbid }.
// PERFORMER tags ("Martha Argerich (piano)") name players and instruments;
// without them the artist tag does. A conductor tag names the conductor.
export function trackCredits(hints = {}) {
  const conductor = text(hints.conductor);
  const ids = artistIds(hints);
  const credits = [];
  const add = (name, instrument = null) => {
    const clean = name.trim();
    if (!clean || plainWords(clean) === plainWords(conductor) || credits.some((credit) => plainWords(credit.name) === plainWords(clean))) return;
    const kind = isEnsemble(clean) ? "ensemble" : "person";
    credits.push({ name: clean, kind, role: kind === "ensemble" ? ensembleRole(clean) : "performer", instrument, mbid: ids.get(plainWords(clean)) || null });
  };
  const tagged = playersTagged(hints);
  if (tagged.length)
    for (const value of tagged) {
      const [, name, instrument] = value.match(PLAYER) || [null, value, null];
      add(name, instrument?.trim() || null);
    }
  else for (const name of performerNames(hints)) for (const piece of splitList(name)) add(piece);
  if (conductor && !isEnsemble(conductor)) credits.unshift({ name: conductor, kind: "person", role: "conductor", instrument: null, mbid: ids.get(plainWords(conductor)) || null });
  return credits;
}

// "[anonymous]", as MusicBrainz writes who has no name, reads "Anonymous".
export const unbracketed = (name) => String(name).trim().replace(/^\[(\p{L})(\p{L}[^\]]*)\]$/u, (all, first, rest) => first.toUpperCase() + rest);

// "Дмитрий Дмитриевич Шостакович", as one file's tags have him, is shown by
// the name other files give him in Latin letters. `name` is one to use, as
// MusicBrainz gives it in English. A name an admin gave stays.
const NOT_LATIN = /(?!\p{Script=Latin})\p{L}/u;
export function latinName(c, id, name = null) {
  const shown = String(resolvedName(c, id, "name") ?? "");
  if (!NOT_LATIN.test(shown)) return false;
  if (c.db.prepare("SELECT 1 FROM audit_event WHERE target_id=? AND action='metadata.manual' LIMIT 1").get(id)) return false;
  const other = resolvedName(c, id, "aliases");
  const known = c.db.prepare("SELECT text FROM alias WHERE entity_id=? ORDER BY rowid").all(id).map((row) => row.text);
  // A full name before a surname alone.
  const latin = [name, ...known, ...(Array.isArray(other) ? other : [])].filter((value) => typeof value === "string" && /\p{L}/u.test(value) && !NOT_LATIN.test(value));
  const chosen = latin.find((value) => /\S\s+\S/.test(value)) ?? latin[0];
  if (!chosen) return false;
  new Metadata(c).derived(id, "name", chosen);
  if (!known.includes(shown)) c.alias(id, shown);
  return true;
}

// Records the names above make one: an ensemble the tags also listed as a
// person, and one under two spellings. Of several, the one with a
// MusicBrainz ID is kept; two IDs are two groups, and namesakes who are
// people stay apart.
export function joinTwinNames(c, actor) {
  const people = c.db
    .prepare("SELECT id,kind FROM entity WHERE kind IN ('person','ensemble') AND deleted_at IS NULL ORDER BY created_at,id")
    .all()
    .map((row) => ({ ...row, name: String(namesOfAll(c, row.kind, "name").get(row.id) ?? "") }));
  const edited = c.db.prepare("SELECT 1 FROM audit_event WHERE target_id=? AND action='metadata.manual' LIMIT 1");
  const metadata = new Metadata(c);
  let joined = 0;
  for (const person of people) if (NOT_LATIN.test(person.name) && latinName(c, person.id)) person.name = String(resolvedName(c, person.id, "name"));
  for (const person of people) if (unbracketed(person.name) !== person.name && !edited.get(person.id)) metadata.derived(person.id, "name", unbracketed(person.name));
  for (const twins of Map.groupBy(people, (person) => contributorKey(person.name)).values()) {
    if (twins.length < 2 || !twins.some((twin) => twin.kind === "ensemble") || !contributorKey(twins[0].name)) continue;
    const identified = twins.filter((twin) => artistIdOf(c, twin.id));
    if (identified.length > 1) continue;
    const keep = identified[0] ?? twins.find((twin) => twin.kind === "ensemble");
    if (keep.kind !== "ensemble") continue;
    for (const twin of twins) {
      if (twin === keep || edited.get(twin.id)) continue;
      mergeContributor(c, keep.id, twin.id, actor);
      joined++;
    }
  }
  return joined;
}

// Everyone of a kind by folded name and alias, for reuse.
export function contributorIndex(c) {
  const byName = { person: new Map(), ensemble: new Map() };
  for (const { id, kind } of c.db.prepare("SELECT id,kind FROM entity WHERE kind IN ('person','ensemble') AND deleted_at IS NULL ORDER BY created_at,id").all()) {
    const other = resolvedName(c, id, "aliases");
    const names = [resolvedName(c, id, "name"), ...(Array.isArray(other) ? other : []), ...c.db.prepare("SELECT text FROM alias WHERE entity_id=?").all(id).map((row) => row.text)];
    for (const name of names) {
      const key = contributorKey(String(name ?? ""));
      if (key) byName[kind].set(key, [...new Set([...(byName[kind].get(key) || []), id])]);
    }
  }
  return byName;
}

const artistIdOf = (c, id) =>
  c.db.prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active'").get(id)?.record_id || null;

// The one record for a name. Exact folded names and aliases only, never a
// fuzzy match:
//   - the holder of the MusicBrainz artist ID, whatever its name;
//   - with an ID, the one same-named record holding no ID gains it; a
//     same-named record holding another ID is someone else, so a new record
//     is made;
//   - without an ID, the one record of that kind with this name or alias;
//   - a name two records share, with nothing to tell them apart, is
//     ambiguous: null, so nothing is credited to either;
//   - otherwise a new, unreviewed record.
export function contributorFor(c, index, name, { mbid = null, kind = "person", metadata = new Metadata(c) } = {}) {
  const key = contributorKey(name);
  if (!key) return null;
  // The ensemble of that name, for a tag that doesn't say it is one.
  if (kind === "person" && !mbid && !index.person.get(key)?.length && index.ensemble.get(key)?.length === 1) kind = "ensemble";
  const existing = index[kind].get(key) || [];
  if (mbid) {
    const known = c.db
      .prepare(
        `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
         WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL AND e.kind=?`,
      )
      .get(mbid, kind)?.entity_id;
    if (known) {
      latinName(c, known, name);
      return known;
    }
    const unidentified = existing.filter((id) => !artistIdOf(c, id));
    if (unidentified.length === 1) {
      c.externalIdentity(unidentified[0], "musicbrainz", "artist", mbid, { evidence: { source: "tags" } });
      return unidentified[0];
    }
  } else if (existing.length > 1) return null;
  else if (existing.length === 1) return existing[0];
  const id = c.createEntity(kind, { unreviewed: true });
  metadata.derived(id, "name", unbracketed(name));
  if (mbid) c.externalIdentity(id, "musicbrainz", "artist", mbid, { evidence: { source: "tags" } });
  index[kind].set(key, [...existing, id]);
  return id;
}

// Derive performer credits for the performances on an album (or every one)
// that have no performer credit at all, active or removed: a credit an admin
// made, kept or removed means the performance is theirs to describe. A
// performance whose tracks disagree gets the credits every track names.
export function deriveCredits(c, { albumId = null } = {}) {
  const performances = c.db
    .prepare(
      // From the album's own tracks, not from every recording there is.
      `SELECT DISTINCT pw.source_id AS performance FROM track_link t
       CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
       CROSS JOIN realization r ON r.id=i.realization_id CROSS JOIN relation pw ON pw.id=r.performance_work_id
       JOIN entity p ON p.id=pw.source_id AND p.deleted_at IS NULL
       WHERE t.state='active' ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => row.performance);
  const credited = c.db.prepare(`SELECT 1 FROM credit WHERE target_id=? AND role IN (${[...PERFORMING_ROLES].map(() => "?").join(",")}) LIMIT 1`);
  const tracksOf = c.db.prepare(
    `SELECT DISTINCT t.id,t.evidence FROM relation pw CROSS JOIN realization r ON r.performance_work_id=pw.id
     CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id
     JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
     WHERE pw.kind='performance_work' AND pw.source_id=? ORDER BY t.id`,
  );
  let index = null;
  let metadata = null;
  let added = 0;
  const given = c.db.prepare(`SELECT id,contributor_id AS person,source FROM credit WHERE target_id=? AND state='active' AND role IN (${[...PERFORMING_ROLES].map(() => "?").join(",")})`);
  for (const performance of performances) {
    // An arranger the titles name, whom an earlier version had playing.
    const playing = given.all(performance, ...PERFORMING_ROLES);
    if (playing.length > 1 && playing.every((credit) => credit.source === "derived")) {
      const noted = tracksOf.all(performance).map((row) => arrangersNoted(JSON.parse(row.evidence).hints || {}));
      const arrangers = playing.filter((credit) => noted.length && noted.every((names) => names(String(resolvedName(c, credit.person, "name") ?? ""))));
      if (arrangers.length < playing.length) for (const { id } of arrangers) c.db.prepare("DELETE FROM credit WHERE id=?").run(id);
    }
    if (credited.get(performance, ...PERFORMING_ROLES)) continue;
    const perTrack = tracksOf.all(performance).map((row) => trackCredits(JSON.parse(row.evidence).hints || {}));
    if (!perTrack.length) continue;
    const signature = (credit) => `${credit.role}|${credit.kind}|${plainWords(credit.name)}|${credit.instrument || ""}`;
    // An ID counts only when every track gives the same one.
    const shared = perTrack[0]
      .filter((credit) => perTrack.every((credits) => credits.some((other) => signature(other) === signature(credit))))
      .map((credit) => {
        const ids = new Set(perTrack.map((credits) => credits.find((other) => signature(other) === signature(credit)).mbid));
        return { ...credit, mbid: ids.size === 1 ? [...ids][0] : null };
      });
    if (!shared.length) continue;
    index ??= contributorIndex(c);
    metadata ??= new Metadata(c);
    let position = c.db.prepare("SELECT coalesce(max(position),0) AS n FROM credit WHERE target_id=?").get(performance).n;
    for (const credit of shared) {
      const contributor = contributorFor(c, index, credit.name, { kind: credit.kind, mbid: credit.mbid, metadata });
      // The name fits two records and nothing tells which plays: neither is
      // credited, and MusicBrainz's credits for the recording decide later.
      if (!contributor) continue;
      c.credit(performance, contributor, credit.role, { instrument: credit.instrument, position: ++position, source: "derived" });
      added++;
    }
  }
  return added;
}

// A conductor an admin credited by hand, and tags that now name someone
// else: the admin's credit stands (derivation never touches it). Listed on
// the admin page, nothing asked.
export function conductorConflicts(c, { albumId = null } = {}) {
  const rows = c.db
    .prepare(
      `SELECT DISTINCT k.target_id AS performance FROM credit k
       JOIN relation pw ON pw.source_id=k.target_id AND pw.kind='performance_work' JOIN realization r ON r.performance_work_id=pw.id
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       WHERE k.role='conductor' AND k.source='manual' AND k.state='active'
       ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]));
  const tracksOf = c.db.prepare(
    `SELECT DISTINCT t.evidence FROM relation pw JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
     JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active' WHERE pw.kind='performance_work' AND pw.source_id=?`,
  );
  const conflicts = [];
  for (const { performance } of rows) {
    const tagged = [...new Set(tracksOf.all(performance).map((row) => text(JSON.parse(row.evidence).hints?.conductor)))];
    // Only when every track names the same conductor.
    if (tagged.length !== 1 || !tagged[0]) continue;
    const credited = c.db.prepare("SELECT contributor_id AS id FROM credit WHERE target_id=? AND role='conductor' AND state='active' ORDER BY id").all(performance).map((row) => row.id);
    const names = credited.flatMap((id) => [resolvedName(c, id, "name"), ...c.db.prepare("SELECT text FROM alias WHERE entity_id=?").all(id).map((row) => row.text)]).map((name) => plainWords(String(name ?? "")));
    if (names.includes(plainWords(tagged[0]))) continue;
    conflicts.push({ performance, tagged: tagged[0], credited });
  }
  return conflicts;
}
