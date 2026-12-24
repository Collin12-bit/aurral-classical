// Groups an album's tracks into the works they are of, from their tags and
// titles and what MusicBrainz said of them. Only reads the catalogue.
import { prepared as prepareOnce } from "../database.js";
import { catalogueNumber, catalogueOwner, catalogueOwners, foldedCatalogue, wholeWorkName } from "../../works.js";
import { artistCredits, composersOf } from "../credits.js";
import { corrected } from "../corrections.js";
import { creditParts } from "../own-credit.js";
import { clean } from "../../text.js";
import {
  ARRANGEMENT,
  CATALOGUE_RANGE,
  MOVEMENT_PREFIX,
  MULTI_MOVEMENT,
  NUMBERED_SET,
  UNNAMED,
  arrangedSubject,
  catalogueOwnerCredit,
  catalogueSet,
  catalogueSubject,
  catalogued,
  collectionTitle,
  isCatalogueRange,
  isCollectionLike,
  nameKey,
  namesCatalogueRange,
  namesNothing,
  normalized,
  numberedPiece,
  opusOf,
  provablyDifferent,
  readsAsWork,
  romanValue,
  sameCatalogue,
  splitTitle,
  standalonePiece,
  surnameOf,
  titleHead,
  twinName,
  withBook,
  withoutComposer,
  words,
  workKey,
} from "./titles.js";
import { canonicalComposers, catalogueIndex, composerPeople, knownComposerNames, resolvedName } from "./names.js";
import { albumOrder, sharesWord, workMovements } from "./movements.js";
import { arrangedRuns, creditedNames, transcribed } from "./arrangements.js";

// A title with a catalogue number of its own and nothing after it names a
// whole piece on one track: "Ballade No. 1 in G Minor, Op. 23", "Tapiola,
// op. 112". A number within an opus ("Op. 28 No. 3", "Op. 23/1") makes it one
// of a set, which the album page groups instead, and "from" an excerpt.
const wholePiece = (title) =>
  !splitTitle(title).head &&
  !MOVEMENT_PREFIX.test(title) &&
  !NUMBERED_SET.test(title) &&
  catalogued(title) &&
  !/ no /.test(catalogueNumber(title)) &&
  !/\d+\s*\/\s*\d+/.test(title) &&
  !/(?<!\p{L})(?:from|aus|extrait)(?!\p{L})/iu.test(title);

// GROUPING is free text in some taggers ("Favourite Sonatas"), so without a
// catalogue number it counts only when the track's title names it too.
function groupingWork(grouping, title) {
  const parent = clean(clean(grouping).split(/\s*:\s*/, 1)[0]);
  if (!readsAsWork(parent)) return null;
  if (catalogueNumber(parent) && !isCatalogueRange(parent)) return parent;
  const named = words(parent);
  const head = words(titleHead(title) || title);
  return head === named || head.startsWith(`${named} `) || named.startsWith(`${head} `) ? parent : null;
}

// "S 161" -> "S. 161", which reads back as the same catalogue number.
const catalogueText = (number) => number.replace(/^([A-Z])\s/, "$1. ");

const PART_IN_HEAD = /,\s*(?:part|pt\.?|teil|act|akt|atto|acte)\s+[ivxlc\d]+\b(?:,?\s*no\.?\s*\d+[a-z]?)?$/i;
// A catalogue number given twice ("BWV 1050, BWV 1050") is named once.
const REPEATED_NUMBER = /(,\s*([^,]*\d[^,]*?))(?:\s*,\s*\2)+(?=\s*$|\s*,)/u;
const onceEach = (head) => (head ? clean(head.replace(REPEATED_NUMBER, "$1")) : head);
const withoutPart = (head) => (head && catalogueNumber(head) ? onceEach(clean(head.replace(PART_IN_HEAD, ""))) : onceEach(head));

// The work a track's tags name, or, unless `titles` is false, its title does.
export function proposedWork({ work, grouping, title }, { titles = true } = {}) {
  let tagged = clean(work);
  // A WORK tag that starts at a collection of works ("The Well-Tempered
  // Clavier, BWV 846–893: Book I, BWV 846–869: Prelude and Fugue in E minor,
  // BWV 855: Prelude") names its work further on: the first part with a
  // number of its own that isn't a range and has movements after it. A
  // madrigal last in its book's tag ("…, SV 75–93: Sfogava…, SV 78") stays
  // with the book.
  let collection = null;
  if (tagged && CATALOGUE_RANGE.test(clean(tagged.split(/\s*:\s*/, 1)[0]))) {
    const parts = tagged.split(/\s*:\s*/);
    const at = parts.findIndex((part, i) => i > 0 && i < parts.length - 1 && catalogued(part) && !CATALOGUE_RANGE.test(part));
    if (at > 0) {
      tagged = parts.slice(at).join(": ");
      // The parts it skipped are the collection: "The Well-Tempered
      // Clavier, Book I".
      collection = collectionTitle(parts.slice(0, at).map(collectionTitle).filter(Boolean).join(", ")) || null;
    }
  }
  if (tagged && (!isCollectionLike(tagged) || catalogueSet(clean(tagged.split(/\s*:\s*/, 1)[0])) || catalogued(clean(tagged.split(/\s*:\s*/, 1)[0])))) {
    const parent = onceEach(clean(tagged.split(/\s*:\s*/, 1)[0]));
    // A WORK tag names a work outright when it reads like one or carries
    // a catalogue number, as song cycles do ("Winterreise, D. 911").
    if (MULTI_MOVEMENT.test(parent) || catalogueNumber(parent))
      return { title: parent, evidence: "work-tag", ...(collection && { collection }) };
    // A set's name with its catalogue number only in the titles: WORK
    // "Années de pèlerinage, Deuxième année" on "Italie, S. 161, no. 4:
    // Sonetto 47 del Petrarca". The number, not the name, is its identity.
    // A title that names its own form ("Symphony No. 5, Op. 67: I.") is
    // that work, whatever label WORK carries.
    const head = titleHead(title) || title;
    const number = catalogueNumber(head);
    if (number && !isCatalogueRange(head) && !MULTI_MOVEMENT.test(head) && !isCollectionLike(parent))
      return { title: parent, evidence: "work-tag", catalogue: catalogueText(number) };
  }
  if (!tagged && grouping) {
    const named = groupingWork(grouping, title);
    if (named) return { title: named, evidence: "grouping-tag" };
  }
  if (!titles) return null;
  // Every track of a work shares the head, numbered or not ("Theme: Largo").
  // A part named in it is a place in the work, not a work of its own:
  // "Matthäus‐Passion, BWV 244, part I no. 6" and "Messiah, HWV 56, part II"
  // are the Passion and Messiah.
  const candidate = withoutPart(titleHead(title));
  if (readsAsWork(candidate)) {
    const named = withBook(candidate);
    return catalogued(named.title) || named.title === candidate ? { ...named, evidence: "structured-title" } : { title: candidate, evidence: "structured-title" };
  }
  if (candidate) {
    // "Années de pèlerinage, Deuxième année: Italie, S. 161, no. 4: Sonetto
    // 47": the head names the work and the next part its number, as a WORK
    // tag with the number in the title does. A next part naming its own
    // form ("Favourites: Symphony No. 5, Op. 67: I.") is that work instead.
    const next = titleHead(splitTitle(title).tail) || splitTitle(title).tail;
    const number = catalogueNumber(next);
    // A head with numbers of its own ("Book 1, BWV 846-869") names a set of
    // works, not one.
    return number && !catalogueNumber(candidate) && !isCollectionLike(candidate) && !isCatalogueRange(next) && !MULTI_MOVEMENT.test(next)
      ? { title: candidate, evidence: "structured-title", catalogue: catalogueText(number) }
      : null;
  }
  const set = numberedPiece(clean(title));
  if (set) return catalogueSet(set.set) ? { title: set.set, evidence: "structured-title" } : null;
  return wholePiece(clean(title)) ? { title: clean(title), evidence: "structured-title", standalone: true } : null;
}

// What is left once MusicBrainz has had its say, or for a track it has no ID
// to look up with. The last word on a track, so it only reads what the title
// plainly says.
//
// The work a heading names, without the act, part and scene it goes on to:
// "Anna Karenina, Act 1, Part 1, Scene 2".
// A genre or collection word heading a title ("Motets: Nuper rosarum flores",
// "Music for Recorders: Bandera") gathers pieces. "Music for 18 Musicians" is
// a work: without a composer it is a collection.
const LOOSE_HEAD = /^(?:motets?|motett[ei]n?|chansons?|madrigals?|madrigali|canzonas?|canzoni|songs?|lieder|dances?|airs?|ayres|carols?|hymns?|anthems?|psalms?|villancicos?)$/iu;
const MUSIC_FOR = /^(?:music|works|pieces)\s+for\s+\S/iu;
export const looseHead = (head, composers = null) => LOOSE_HEAD.test(head) || (composers && !composers.length && MUSIC_FOR.test(head)) || false;
const GATHERS = /(?<!\p{L})(?:complete|selected|favou?rite|best of|works|pieces|excerpts|highlights|selections?|arias|book|livre|libro|volume|vol|encores?|bonus)(?!\p{L})/iu;
export const PLACE = /[,.]?\s*(?<!\p{L})(?:act|akt|aufzug|atto|acte|part|pt\.?|teil|scene|szene|scena|scène|quadro|tableau)\s+(?:[ivxlc]+|\d+)(?:,\s+(?!op|no)\p{L}[^,:\d]*)?$|,\s+(?:prologue?|prolog|epilogue?|epilog|prologo|epilogo)$/iu;
const EXCERPTS = /\s*[([](?:excerpts?|highlights|selections?|auszüge|extraits)[)\]]$/iu;
const NUMBERED_WORK = /\s(?:no|nr)\.?\s*\d+$/i;
const NUMBERED_PART = /^(?:[IVXLC]+|\d+|(?:no|nr)\.?\s*\d+)(?:[.):\s]|$)/i;
function headingWork(title, known = () => false) {
  const { head, tail } = splitTitle(title);
  if (!head || !balanced(head)) return null;
  let work = clean(head.replace(EXCERPTS, ""));
  while (PLACE.test(work)) work = clean(work.replace(PLACE, ""));
  const dashed = work === clean(head.replace(EXCERPTS, "")) && /^\s+[–—-]/.test(clean(title).slice(head.length)) && !NUMBERED_PART.test(tail);
  if (known(work)) return { work, tail, dashed: false };
  if (namesCatalogueRange(work) || (GATHERS.test(work) && !catalogueNumber(work)) || looseHead(work) || looseHead(splitTitle(tail).head || "")) return null;
  return work && /\p{L}{2}/u.test(work) ? { work: clean(work), tail, dashed } : null;
}
// A separator inside a bracket or a quotation divides nothing: 'Main Title
// (From "Star Wars: A New Hope")'.
const balanced = (text) =>
  (text.match(/[([]/g) || []).length === (text.match(/[)\]]/g) || []).length && (text.match(/"/g) || []).length % 2 === 0 && (text.match(/“/g) || []).length === (text.match(/”/g) || []).length;
// "Symphony No. 2 \"Resurrection\", Mvt. 5 (excerpt)" is of the symphony.
const NTH_MOVEMENT = /^(.+?)[,\s]*["”]?[,\s]+(?:mvt|movement|mov|satz)\.?\s*(?:[ivx]+|\d+)\b.*$/i;
const YEAR_AFTER = /\s*\((?:1[6-9]|20)\d\d\)$/;
// The piece after a heading that only gathers pieces: "Tant doucement" of
// "Dreams in the Pleasure Garden: Chansons: Tant doucement", "Ch'io t'ami" of
// "Quinto Libro dei Madrigali (1605): 9. Ch'io t'ami".
const GENRE_BOOK = /(?<!\p{L})(?:(?:libro|book|livre)\s.*(?<!\p{L})(?:madrigal\p{L}*|motet\p{L}*|chansons?)|motetti\s+(?:de|del|della)\s.*|suite of dances)(?!\p{L})/iu;
function gatheredPiece(title, composers) {
  const parts = clean(title).split(/:\s+/);
  const at = parts.slice(0, -1).findLastIndex((part) => looseHead(clean(part), composers) || (GENRE_BOOK.test(part) && !catalogueNumber(part)));
  if (at < 0) return null;
  const piece = clean(parts.slice(at + 1).join(": ").replace(/^(?:\d+|[IVXLC]+)\.\s+/, ""));
  return /\p{L}{2}/u.test(piece) && !namesNothing(piece) && balanced(piece) ? piece : null;
}
// The work a track's own title names, a piece on one track unless the title
// goes on to a part of it ("Porgy and Bess: Summertime").
function lastWord(title, tag = "", known = () => false, { composers = null, styled = false } = {}) {
  // A bracket saying what a piece was made from holds that piece's number.
  const text = clean(clean(title).replace(YEAR_AFTER, "").replace(/\s*\([^()]*(?<!\p{L})(?:from|aus|after|d'après|nach)(?!\p{L})[^()]*\)/iu, (bracket) => (catalogueNumber(bracket) ? "" : bracket)));
  if (!/\p{L}{3}/u.test(text) || /^(?:[IVXLC]+|\d{1,2})[.):\s-]/i.test(text) || /^[[(]/.test(text)) return null;
  // A WORK tag that says the whole title says where the work ends.
  if (words(tag) && words(tag) === words(text)) return { title: text, evidence: "last-word", standalone: true };
  // Or the title less what brackets add to it: "Galaxy's Edge Symphonic
  // Suite (Music Inspired by …)".
  if (words(tag) && words(tag) === words(text.replace(/\s*\([^()]*\)$/, ""))) return { title: clean(tag), evidence: "last-word", standalone: true };
  // One that says something else names what this is a part of, however
  // loosely, and the title is that part. One that says the part alone
  // ("Summertime" of "Porgy and Bess: Summertime (Lullaby)") adds nothing.
  if (words(tag) && words(tag) !== words(splitTitle(text).tail.replace(/\s*\([^()]*\)$/, ""))) return null;
  // "Improvisation on Chopin: Nocturne in D-flat" is the player's own piece.
  if (/^improvis/i.test(text)) return { title: text, evidence: "last-word", standalone: true };
  const piece = gatheredPiece(text, composers);
  if (piece) return { title: piece, evidence: "last-word", standalone: true };
  // "Études no. 9" is of a set: no piece by itself.
  // "Les préludes. Poème symphonique No. 3, S511a" has a number of its own.
  if (numberedPiece(text) && !catalogueOwners(text).length) return null;
  const nth = text.match(NTH_MOVEMENT);
  if (nth) return namesNothing(nth[1]) && !/\d/.test(nth[1]) ? null : { title: clean(nth[1].replace(/["“]([^"”]*)$/, "“$1”")), evidence: "last-word" };
  const heading = headingWork(text, known);
  // After a dash, or with the number at the end of what follows, comes a
  // subtitle: "Er ist gekommen – Lied von Robert Franz, S488".
  if (heading && !wholeInTwo(text) && !heading.dashed) {
    if (namesNothing(heading.work)) return null;
    const surely = catalogueNumber(heading.work) || PLACE.test(splitTitle(text).head) || NUMBERED_PART.test(heading.tail) || NUMBERED_WORK.test(heading.work) || namesNothing(heading.tail) || known(heading.work) || styled || Boolean(words(tag));
    return surely ? { title: heading.work, evidence: "last-word" } : null;
  }
  // A heading that names no work names none here either.
  if (!heading && !wholeInTwo(text) && splitTitle(text).head && balanced(splitTitle(text).head)) return null;
  // "Theme (From \"Jurassic Park\")" is named by its bracket.
  return namesNothing(text) && !/\(from\s+["“'‘]/i.test(text) ? null : { title: text, evidence: "last-word", standalone: true };
}
const wholeInTwo = (title) => {
  const { head, tail } = splitTitle(title);
  return Boolean(head) && !catalogueNumber(head) && Boolean(catalogueNumber(tail)) && !splitTitle(tail).head && balanced(head);
};
// The composer an album is named for ("Rachmaninoff: Piano Concertos"), when
// one composer the Library knows has that name.
function albumComposer(album, people) {
  // "Blue Tango: The Very Best of Leroy Anderson".
  const best = clean(album).match(/\b(?:best|music|works|masterpieces) of ([^:–—(]{3,60})$/i)?.[1];
  const whole = best && people.filter((name) => nameKey(name) === nameKey(best));
  if (whole?.length === 1) return whole[0];
  const prefix = clean(album).match(/^([^:–—]{3,60}?)\s*(?::|\s[–—-]\s)/)?.[1];
  if (!prefix) return null;
  const wanted = nameKey(prefix);
  const found = people.filter((name) => {
    const full = nameKey(name);
    return full === wanted || full.split(" ").at(-1) === wanted;
  });
  return found.length === 1 ? found[0] : null;
}
// A WORK tag cut at its colon can leave the composer: "W. A. Mozart: The
// London Sketchbook".
const namesPerson = (work, composers) =>
  composers.some((name) => ` ${nameKey(name)} `.startsWith(` ${nameKey(work)} `) || (!/\d/.test(work) && nameKey(work).split(" ").at(-1) === nameKey(name).split(" ").at(-1)));
// Tracks that share a title and are still one performance: a movement's
// tempo said again ("Allegretto" twice in a concerto), in one run of tracks,
// the two of clearly different lengths. Two takes of a movement are of one.
function saidAgain(tracks) {
  const ordered = [...tracks].sort(albumOrder);
  if (ordered.length < 3 || ordered.some((track, i) => i && !followsOn(ordered[i - 1], track))) return false;
  const named = [...Map.groupBy(ordered, pieceName).values()];
  if (named.length < ordered.length - 1) return false;
  return named.every((same) => {
    const lengths = same.map((track) => Number(track.evidence.durationMs) || 0);
    return same.length === 1 || Math.min(...lengths) < Math.max(...lengths) * 0.95;
  });
}

// Whether a title carries only numbers of someone else's catalogue: "Symphony
// No. 5, Op. 67, S. 463a" under Beethoven.
export function numberedByAnother(title, composers) {
  const owners = catalogueOwners(title);
  return owners.length > 0 && !composers.some((name) => owners.some((surnames) => surnames.includes(surnameOf(name))));
}

const ownedNumberKey = (row, title) =>
  catalogueOwner(title).length && foldedCatalogue(title)
    ? `${row.instance_id}\u0000${row.evidence.albumId}\u0000${foldedCatalogue(title)}`
    : null;

// Per album and owned catalogue number (S, BWV, K, D…: not opus numbers,
// which every composer has), the owner's name when most tracks credit them
// and some tracks' composer tags leave them out.
function ownedCatalogueOwners(prepared) {
  const counts = new Map();
  for (const { row, hints, proposal, rawComposers } of prepared) {
    const key = proposal && ownedNumberKey(row, proposal.title);
    if (!key) continue;
    const owners = catalogueOwner(proposal.title);
    const entry = counts.get(key) || { tracks: 0, crediting: 0, tagged: 0, names: new Map() };
    entry.tracks++;
    // The owner written oddly ("W. A. Mozart: Le nozze di Figaro, K. 492")
    // is still the owner: such a track was never credited to someone else.
    if (rawComposers.some((value) => owners.includes(surnameOf(value)) || words(value).split(" ").some((word) => owners.includes(word)))) entry.tagged++;
    const name = creditedNames(hints, rawComposers).find((value) => owners.includes(surnameOf(value)));
    if (name) {
      entry.crediting++;
      entry.names.set(name, (entry.names.get(name) || 0) + 1);
    }
    counts.set(key, entry);
  }
  const result = new Map();
  for (const [key, entry] of counts) {
    // Every composer tag naming the owner (Mozart, with Süßmayr on some
    // movements) is the completion matching already joins.
    if (entry.tracks < 2 || entry.crediting * 2 <= entry.tracks || entry.tagged === entry.tracks) continue;
    result.set(key, [...entry.names].sort((a, b) => b[1] - a[1])[0][0]);
  }
  return result;
}

export function candidates(catalogue, albumId, providerMatches, settled) {
  // One album's match reads only that album's tracks, through its index.
  const rows = catalogue.db
    .prepare(
      `SELECT t.id,t.instance_id,t.evidence,
        EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id) AS attached
       FROM track_link t
       JOIN classification c ON c.target_id=t.id AND c.state='classical'
       WHERE t.state='active'
       AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((row) => ({ ...row, evidence: corrected(JSON.parse(row.evidence)) }))
    .filter(
      (row) =>
        row.evidence.albumId != null &&
        String(row.evidence.albumId) === String(albumId),
    );
  // A WORK tag its title and both neighbours contradict gives way to theirs.
  const strays = new Map();
  for (const album of Map.groupBy(rows, (row) => String(row.evidence.albumId)).values())
    for (const [id, stray] of strayWorkTags(album)) strays.set(id, stray);
  for (const row of rows) if (strays.has(row.id)) row.evidence = { ...row.evidence, hints: strays.get(row.id).hints };
  const groups = new Map();
  const composerIndex = { people: composerPeople(catalogue) };
  // Composers the library already credits corroborate a name read from an
  // artist field.
  const knownComposers = rows.length ? knownComposerNames(catalogue) : new Set();
  const numbered = numberedRuns(rows);
  // Review L4: a WORK tag with no form word or catalogue number ("Má vlast",
  // "The Planets") names a work when at least two tracks of the album share
  // it. Counted per album before any track is placed.
  const workHead = (hints) => clean(String(hints?.work || "").split(/\s*:\s*/, 1)[0]);
  const sharedHeads = new Map();
  for (const row of rows) {
    const head = workHead(row.evidence.hints);
    if (!head) continue;
    const key = `${row.evidence.albumId}\u0000${words(head)}`;
    sharedHeads.set(key, (sharedHeads.get(key) || 0) + 1);
  }
  // A head that names the track's own composer ("W. A. Mozart: The London
  // Sketchbook…") is a credit, not a work.
  const namesComposer = (head, composers) => {
    const heading = words(head).split(" ").filter(Boolean);
    return composers.some((name) => {
      const own = words(name).split(" ").filter(Boolean);
      // Every word of the head is the composer's ("W. A. Mozart"), or the
      // head carries their surname.
      return (heading.length && heading.every((word) => own.includes(word))) || heading.includes(own.at(-1));
    });
  };
  const sharedWorkTag = (row, hints) => {
    const head = workHead(hints);
    if (!head || !hints.composer?.length || namesComposer(head, hints.composer)) return null;
    // "3 Preludes" on three tracks is the whole set, not a loose name.
    const count = Number(head.match(/^(\d+)\s+\p{L}/u)?.[1]);
    if (isCollectionLike(head) && !(count > 1 && isSettled(row) && sharedHeads.get(`${row.evidence.albumId}\u0000${words(head)}`) === count)) return null;
    return (sharedHeads.get(`${row.evidence.albumId}\u0000${words(head)}`) || 0) >= 2 ? { title: head, evidence: "work-tag" } : null;
  };
  // Whether MusicBrainz has nothing more to say of a track.
  const isSettled = (row) => (settled || !(row.evidence.hints?.workId || row.evidence.hints?.recordingMbid));
  let composerPeopleNames = null;
  const composerNamesKnown = () =>
    (composerPeopleNames ??= [
      ...new Set(
        prepareOnce(catalogue.db, "SELECT DISTINCT c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id WHERE c.role='composer' AND c.state='active' AND e.deleted_at IS NULL")
          .all()
          .map((row) => resolvedName(catalogue, row.id, "name"))
          .filter((name) => typeof name === "string" && name),
      ),
    ]);
  // An album named for its composer says who wrote what its tracks don't.
  const composerOf = (hints, albumId) => {
    if (hints.composer?.length) return hints.composer;
    const habit = habitOf(albumId);
    const [first] = creditParts(hints.artist, ARTIST_PARTS);
    if (habit.composerFirst && first && (!habit.performers.has(nameKey(first)) || /^improvis/i.test(hints.title || ""))) return [UNNAMED.test(first) ? "Anonymous" : first.replace(/^\[(.*)\]$/, "$1")];
    const credit = artistCredits(hints, { knownComposers });
    if (credit?.confidence !== "high" && habit.only && ` ${nameKey(`${hints.artist} ${hints.albumArtist} ${hints.album}`)} `.includes(` ${nameKey(habit.only)} `)) return [habit.only];
    const named = credit ? null : albumComposer(hints.album, composerNamesKnown());
    return named ? [named] : hints.composer;
  };
  // How an album credits its composers where it tags them: always first in
  // the artist ("Guillaume Dufay — Pomerium"), or one composer throughout.
  // Its tracks with no composer tag are read the same way.
  const ARTIST_PARTS = /\s*;\s*|\s+\/\s+|\s+[—–-]\s+/;
  const habits = new Map();
  const byAlbum = Map.groupBy(rows, (row) => String(row.evidence.albumId));
  const habitOf = (albumId) => {
    const key = String(albumId);
    if (habits.has(key)) return habits.get(key);
    const all = byAlbum.get(key) || [];
    const tagged = all.map((row) => row.evidence.hints || {}).filter((hints) => hints.composer?.length);
    const first = tagged.filter((hints) => hints.composer.some((name) => nameKey(name) === nameKey(creditParts(hints.artist, ARTIST_PARTS)[0] || "")));
    const people = new Map(tagged.flatMap((hints) => hints.composer).map((name) => [nameKey(name), name]));
    const habit = {
      composerFirst: tagged.length >= 10 && people.size >= 3 && first.length >= tagged.length * 0.9,
      // Who plays on tracks by others: named first, they are no composer.
      performers: new Set(all.map((row) => row.evidence.hints || {}).flatMap((hints) => [hints.albumArtist, ...creditParts(hints.artist, ARTIST_PARTS).slice(1)]).map((name) => nameKey(name || ""))),
      only: people.size === 1 && tagged.length >= 3 && tagged.length >= all.length * 0.7 ? [...people.values()][0] : null,
    };
    habits.set(key, habit);
    return habit;
  };
  let workIndex = null;
  const knownWork = (title, composers) => Boolean((workIndex ??= catalogueIndex(catalogue)).works.get(workKey(title, composers))?.length);
  // A heading two tracks of an album share, by one composer, names their work
  // though it names no form: "Shalimar the Clown, Act I", "Má vlast, JB 1:112".
  const headingOf = (row) => {
    const hints = row.evidence.hints || {};
    const named = composerOf(hints, row.evidence.albumId);
    const composer = named?.length ? named : composersOf(hints, { knownComposers });
    if (!composer?.length || clean(hints.work)) return null;
    const title = withoutComposer(hints.title, composer);
    if (gatheredPiece(title, hints.composer || [])) return null;
    const found = headingWork(title, (work) => knownWork(work, composer));
    if (!found || namesComposer(found.work, composer) || namesNothing(found.work)) return null;
    return isCollectionLike(found.work) && !catalogued(found.work) ? null : { ...found, title, composer, key: JSON.stringify([row.evidence.albumId, words(found.work), composer.map(words).sort()]) };
  };
  const headings = new Map();
  // Only an album with a track still on no work has anything to ask.
  const waiting = new Set(rows.filter((row) => !row.attached && isSettled(row)).map((row) => String(row.evidence.albumId)));
  for (const row of rows) {
    const heading = waiting.has(String(row.evidence.albumId)) ? headingOf(row) : null;
    if (!heading) continue;
    const tails = headings.get(heading.key) || headings.set(heading.key, new Set()).get(heading.key);
    tails.add(words(heading.tail));
  }
  // Two tracks can share a CD's name as well as a work's, so something else
  // has to say it is a work: an act or number, the album's title, a third
  // track, or a work of the composer's by that name.
  const isWork = (heading, row) => {
    const { hints } = row.evidence;
    return (
      Boolean(catalogueNumber(heading.work)) ||
      PLACE.test(splitTitle(heading.title).head || "") ||
      NUMBERED_PART.test(heading.tail) ||
      ` ${words(hints.album)} `.includes(` ${words(heading.work)} `) ||
      headings.get(heading.key).size > 2 ||
      knownWork(heading.work, heading.composer)
    );
  };
  const sharedHeading = (row) => {
    const heading = waiting.has(String(row.evidence.albumId)) ? headingOf(row) : null;
    return heading && headings.get(heading.key).size > 1 && isWork(heading, row) ? { title: heading.work, evidence: "shared-title" } : null;
  };
  // Tracks under one dashed heading ("Rückert-Lieder - Liebst du um
  // Schönheit") are parts of something, if not surely of what: no pieces
  // where even the composer is only read from the artist.
  const dashedHead = (row) => {
    const title = clean(row.evidence.hints?.title);
    const { head } = splitTitle(title);
    return head && /^\s+[–—-]/.test(title.slice(head.length)) ? `${row.evidence.albumId}\u0000${words(head)}` : null;
  };
  const dashedHeads = new Map();
  for (const row of rows) if (waiting.size && dashedHead(row)) dashedHeads.set(dashedHead(row), (dashedHeads.get(dashedHead(row)) || 0) + 1);
  const lastWordOf = (row, tagged, hints) => {
    const names = hints.composer?.length ? hints.composer : composersOf(tagged, { knownComposers });
    return names.length && (hints.composer?.length || !(dashedHeads.get(dashedHead(row)) > 1))
      ? lastWord(withoutComposer(hints.title, names), hints.work, (title) => knownWork(title, names), { composers: tagged.composer || [], styled: habitOf(row.evidence.albumId).composerFirst })
      : null;
  };
  const prepared = [];
  const arranged = arrangedRuns(rows);
  for (const row of rows) {
    const tagged = row.evidence.hints || {};
    const note = arranged.get(row.id);
    const composer = composerOf(tagged, row.evidence.albumId);
    const hints = { ...tagged, composer, title: withoutComposer(tagged.title, composer) };
    // MusicBrainz naming a work whose number is provably another piece than
    // the one the track's own title names (an old merge's identity, or a
    // recording linked to a sibling version) is not taken.
    // A stray's own match is as wrong as its tag: its neighbour's work, less
    // the movement.
    const beside = strays.has(row.id) && providerMatches.get(strays.get(row.id).like);
    // A work set by hand is the one whatever MusicBrainz or the title says.
    const chosen = tagged.manualWork ? clean(tagged.work) : "";
    const offered = chosen ? null : strays.has(row.id) ? beside && { ...beside, movement: null, leafWorkId: null } : providerMatches.get(row.id);
    const own = offered ? trackSubject(tagged) : "";
    // Nor a collection of works ("The Well-Tempered Clavier, BWV 846–893")
    // for a track whose own heading names one of them ("…, BWV 855: I.
    // Prelude").
    const heading = splitTitle(withoutComposer(tagged.title, tagged.composer)).head || "";
    const inCollection = offered && CATALOGUE_RANGE.test(clean(offered.work)) && catalogueSubject(heading) && !CATALOGUE_RANGE.test(heading);
    const provider = (offered && own && provablyDifferent(own, catalogueSubject(clean(offered.work)))) || inCollection || (offered && transcribed(tagged, clean(offered.work))) || (offered && note && !ARRANGEMENT.test(offered.work)) ? null : offered;
    const local = proposedWork(hints);
    const fromTag = chosen && proposedWork(hints, { titles: false });
    const proposal = chosen
      ? fromTag?.evidence === "work-tag" ? fromTag : { title: chosen, evidence: "work-tag" }
      : provider
      ? {
          // The tags' own title wins when it names the same catalogue number.
          title:
            local && sameCatalogue(local.title, provider.work)
              ? local.title
              : // No English name on MusicBrainz ("Präludium und Fughetta
                // G-Dur, BWV 902"): the tags' own heading with the same number.
                provider.untranslated && splitTitle(clean(hints.title)).head && sameCatalogue(splitTitle(clean(hints.title)).head, provider.work)
                ? clean(splitTitle(clean(hints.title)).head)
                : clean(provider.work),
          evidence: "musicbrainz-parent",
          identity: provider.workId,
          ...(provider.standalone && { standalone: true }),
        }
      : proposedWork(hints) || numberedRun(hints, numbered) || sharedWorkTag(row, hints) || (isSettled(row) && waiting.has(String(row.evidence.albumId)) ? sharedHeading(row) || lastWordOf(row, tagged, hints) : null);
    if (proposal) proposal.title = wholeWorkName(proposal.title);
    // "An die ferne Geliebte – Liederkreis von Beethoven, S469: I. …": the
    // number after the dash says whose transcription this is.
    if (proposal && !provider && !catalogueNumber(proposal.title) && transcribed(tagged, proposal.title)) {
      const number = clean(hints.title).split(/:\s/)[0].match(/,\s*([A-Z][A-Za-z]{0,2}\.?\s?\d+[a-z]*(?:\/\w+)?(?:\s+No\. ?\d+\w*)?)$/)?.[1];
      if (number && catalogueOwners(`x, ${number}`).length) proposal.title = `${proposal.title}, ${number}`;
    }
    // "Symphony No. 6, Op. 68: I. … (Arr. Bagge for Piano 4-Hands)" on every
    // movement: the arrangement is a work of its own, under that name.
    if (proposal && note && !proposal.standalone && !ARRANGEMENT.test(proposal.title)) {
      proposal.title = `${proposal.title} (${note})`;
      proposal.arranged = note;
    }
    // GROUPING names a whole piece the way WORK does.
    if (
      proposal &&
      !provider &&
      ((proposal.evidence === "work-tag" && standalonePiece(hints, proposal.title)) ||
        (proposal.evidence === "grouping-tag" && standalonePiece(hints, proposal.title, hints.grouping)))
    )
      proposal.standalone = true;
    // No composer tag and no provider composer: an artist field such as
    // "Bedřich Smetana; Vienna Philharmonic" may name one. Only a
    // corroborated name makes a work; an uncorroborated one goes to review.
    const credit =
      hints.composer?.length || provider?.composers?.length
        ? null
        : artistCredits(hints, { knownComposers });
    let rawComposers = [
      ...new Set(
        (hints.composer?.length ? hints.composer : provider?.composers?.length ? provider.composers : credit?.composers || [])
          .map(clean)
          .filter(Boolean),
      ),
    ];
    prepared.push({ row, tagged, hints, offered, own, provider, local, proposal, credit, rawComposers });
  }
  // A catalogue number belongs to one composer: when most of an album's
  // tracks of "Hexaméron, S. 392" credit Liszt, every one of them is his,
  // whoever wrote the variation's theme or the song he set.
  const owners = ownedCatalogueOwners(prepared);
  for (const { row, tagged, hints, offered, own, provider, local, proposal, credit, rawComposers: tagComposers } of prepared) {
    let rawComposers = tagComposers;
    // A track whose tag names the owner beside others (Mozart and Süßmayr on
    // the Lacrimosa) joins the owner's work and keeps the others on its own
    // recording; one that names only others is the owner's alone.
    let movementComposers = null;
    const majority = proposal && owners.get(ownedNumberKey(row, proposal.title));
    const ownerNames = proposal ? catalogueOwner(proposal.title) : [];
    const tagOwner = majority && rawComposers.find((name) => ownerNames.includes(surnameOf(name)));
    if (tagOwner) {
      if (rawComposers.length > 1) movementComposers = rawComposers;
      rawComposers = [tagOwner];
    } else {
      const owner = majority || (proposal && catalogueOwnerCredit(proposal.title, hints, rawComposers));
      if (owner) rawComposers = [owner];
    }
    const composers = canonicalComposers(catalogue, composerIndex, rawComposers, provider?.composerIds);
    if (proposal && !provider && !splitTitle(clean(hints.title)).head && composers.length) {
      const meant = mistypedNumber(catalogue, (workIndex ??= catalogueIndex(catalogue)), proposal.title, composers);
      if (meant) proposal.title = String(resolvedName(catalogue, meant, "title"));
    }
    const trackNumber = Number(hints.trackNumber);
    const discNumber = Number(hints.discNumber) || 1;
    if (
      !proposal ||
      !composers.length ||
      !Number.isSafeInteger(trackNumber) ||
      trackNumber < 1
    )
      continue;
    const keyWith = (names) =>
      JSON.stringify([
        row.instance_id,
        String(row.evidence.albumId),
        proposal.identity || workKey(proposal.title, names),
        names.map(normalized).sort(),
        proposal.evidence,
        // Appended only for whole pieces, so earlier groups keep their keys.
        ...(proposal.standalone ? ["standalone"] : []),
        // Likewise for composers read from the artist field.
        ...(credit ? [`artist-field:${credit.confidence}`] : []),
        // And for a set named by WORK with its number in the titles.
        ...(proposal.catalogue ? [`catalogue:${proposal.catalogue}`] : []),
        // And for an arrangement, whose number is the original's.
        ...(proposal.arranged ? [`arranged:${words(proposal.arranged)}`] : []),
      ]);
    const key = keyWith(composers);
    if (!groups.has(key))
      groups.set(key, {
        key,
        spellingKeys: [],
        work: proposal.title,
        titles: new Map(),
        evidence: proposal.evidence,
        catalogue: proposal.catalogue || null,
        standalone: !!proposal.standalone,
        arranged: proposal.arranged || null,
        providerWorkId: proposal.identity || null,
        localTitle: provider && local ? local.title : null,
        ownSubject: provider ? own : "",
        providerAliases: provider?.aliases || [],
        collection: provider?.collection || (proposal.collection ? { id: null, title: proposal.collection } : null),
        composers,
        composerIds: Object.fromEntries(rawComposers.map((name, i) => [composers[i], provider?.composerIds?.[name]])),
        composerSource: credit ? { field: "artist", confidence: credit.confidence, evidence: credit.evidence } : null,
        albumId: String(row.evidence.albumId),
        album: clean(hints.album),
        tracks: [],
      });
    const group = groups.get(key);
    // The key under the composers' names as this track spells them.
    const spelled = keyWith(rawComposers);
    if (spelled !== key && !group.spellingKeys.includes(spelled)) group.spellingKeys.push(spelled);
    group.titles.set(proposal.title, (group.titles.get(proposal.title) || 0) + 1);
    group.tracks.push({
      ...row,
      settled: isSettled(row),
      composers: movementComposers ? canonicalComposers(catalogue, composerIndex, movementComposers, provider?.composerIds) : composers,
      providerMovement: provider?.movement ? clean(provider.movement) : null,
      providerLeaf: provider?.leafWorkId || null,
      title: clean(tagged.title),
      // The title without a "Composer: " prefix, for reading the movement.
      parsedTitle: clean(hints.title),
      discNumber,
      trackNumber,
    });
  }
  // How many pieces of one opus an album titles one by one: a recital of
  // them keeps them apart, a single one goes under the opus.
  const ofOpus = new Map();
  const opusKey = (row) => {
    const opus = opusOf(clean(row.evidence.hints?.title));
    return opus && `${row.evidence.albumId}\u0000${opus}`;
  };
  for (const row of rows) if (opusKey(row)) ofOpus.set(opusKey(row), (ofOpus.get(opusKey(row)) || 0) + 1);
  return splitScattered(separateRecordings(mergeCompletions([...groups.values()]))).filter((group) => {
    group.onlyOfOpus = group.tracks.length === 1 && ofOpus.get(opusKey(group.tracks[0])) === 1;
    // The title most of the work's tracks use, so one typo doesn't name it.
    group.work = [...group.titles].sort((a, b) => b[1] - a[1])[0][0];
    const positions = group.tracks.map(
      (track) => `${track.discNumber}:${track.trackNumber}`,
    );
    // One excerpt MusicBrainz places in a larger work (an overture, an
    // aria, one song of a cycle) joins that work, as Apple Music Classical
    // files it; not a transcription whose own number the work doesn't share.
    group.excerpt =
      !group.standalone &&
      Boolean(group.providerWorkId) &&
      group.tracks.every((track) => track.providerLeaf) &&
      !(group.tracks.length === 1 && numberedElsewhere(group.tracks[0].title, group.work));
    // One movement alone, with nothing more to learn: a recording of its
    // work, on the movement it names where the work has it. A title that is
    // a piece in itself is that piece.
    if (!group.standalone && !group.excerpt && group.tracks.length === 1 && group.tracks[0].settled && !group.tracks[0].attached && !catalogueSet(group.work) && (!namesPerson(group.work, group.composers) || wholeInTwo(group.tracks[0].parsedTitle))) {
      const [track] = group.tracks;
      if (group.evidence !== "work-tag" && (wholeInTwo(track.parsedTitle) || numberedElsewhere(track.parsedTitle, group.work))) {
        group.key = JSON.stringify([...JSON.parse(group.key).slice(0, 2), workKey(track.parsedTitle, group.composers), group.composers.map(normalized).sort(), "last-word", "standalone"]);
        Object.assign(group, { work: track.parsedTitle, standalone: true, providerWorkId: null, providerAliases: [], localTitle: null, ownSubject: "", catalogue: null, collection: null, spellingKeys: [] });
        track.providerMovement = track.providerLeaf = null;
      } else group.lone = true;
    }
    if (group.tracks.every((track) => track.attached)) return false;
    // Whole pieces are one track each; anything else needs two movements.
    if (group.standalone && group.tracks.length !== 1) return false;
    // One piece of a set ("Prelude, Op. 11, No. 8" in "24 Preludes, Op. 11")
    // is a whole piece; one movement of a symphony is not.
    if (!group.standalone && group.tracks.length < 2 && !catalogueSet(group.work) && !group.excerpt && !group.lone) return false;
    if (new Set(positions).size !== positions.length) return false;
    // Two tracks share a title. MusicBrainz telling four "Promenade"s apart
    // tells them apart.
    return Boolean(group.untitled) || new Set(group.tracks.map(pieceName)).size === group.tracks.length || returnsAtEnd(group.tracks) || saidAgain(group.tracks);
  });
}

// One work whose movements credit different people: Mozart's Requiem names
// Süßmayr on some movements and Eybler on others. An album's groups that
// share a MusicBrainz work, or a catalogue number and a composer, are that
// one work, credited to the composers every movement names. The others stay
// on the recordings of the movements that name them.
function mergeCompletions(groups) {
  const subject = (group) =>
    group.providerWorkId ? `mb:${group.providerWorkId}` : arrangedSubject(group.work, group.composers) || catalogueSubject(group.work);
  const families = new Map();
  for (const group of groups) {
    const key = subject(group);
    if (!key || group.standalone || group.composerSource) continue;
    const family = JSON.stringify([group.tracks[0].instance_id, group.albumId, group.evidence, key]);
    families.set(family, [...(families.get(family) || []), group]);
  }
  const merged = new Set();
  const result = [];
  for (const family of families.values()) {
    if (family.length < 2) continue;
    const shared = family[0].composers.filter((name) =>
      family.every((group) => group.composers.some((other) => normalized(other) === normalized(name))),
    );
    if (!shared.length) continue;
    const group = {
      ...family[0],
      key: JSON.stringify([...JSON.parse(family[0].key).slice(0, 2), subject(family[0]), shared.map(normalized).sort(), family[0].evidence, "completion"]),
      composers: shared,
      titles: new Map(),
      tracks: [],
    };
    for (const part of family) {
      merged.add(part);
      for (const [title, count] of part.titles) group.titles.set(title, (group.titles.get(title) || 0) + count);
      group.tracks.push(...part.tracks);
    }
    result.push(group);
  }
  return [...groups.filter((group) => !merged.has(group)), ...result];
}

// A box set can hold two recordings of one work (Capriccio espagnol on two
// discs), which share every title. Only for such a group: in album order,
// the work's opening movements coming round again, in order, start the next
// recording, and each is matched on its own; a whole piece listed twice is
// two recordings. A movement repeated inside one work (the B minor Mass
// returns to "Kyrie eleison" after the Christe) starts nothing.
// A recording's credit after a title ("I. Moderato - Allegro (Philadelphia
// Orchestra feat. conductor: Leopold Stokowski)") and punctuation ("I.
// Moderato; Allegro") don't make it another movement.
// A bracket of numbers only ("Mazurka … (3)") tells repeats apart, so it stays.
export const recordingTitle = (title) =>
  words(clean(title).replace(/\s*[([][^()[\]]*\p{L}[^()[\]]*[)\]]\s*$/u, ""));
// A set's pieces scattered over a box and recorded more than once
// (Rachmaninoff's waltzes and preludes from several sessions): each run of
// neighbouring tracks is its own recording. Only for a numbered set
// MusicBrainz names, and only where a title repeats, so a work an album
// interrupts once keeps one recording.
// Three or more neighbouring tracks under one heading that number their
// movements I, II, III… from the first, though the heading names no form:
// "Chain 3: I. Presto", "Contextures: Riots - Decade ’60: III. Con calore".
const FIRST_NUMERAL = /(?:^|:\s+)([IVXLC]+)[.)]\s/;
function numberedRuns(rows) {
  const heads = new Set();
  const ordered = rows
    .map((row) => {
      const hints = row.evidence.hints || {};
      const { head, tail } = splitTitle(withoutComposer(hints.title, hints.composer));
      const numeral = tail?.match(FIRST_NUMERAL)?.[1];
      return { head: head && clean(head), number: numeral ? romanValue(numeral.toLowerCase()) : null, disc: Number(hints.discNumber) || 1, track: Number(hints.trackNumber) };
    })
    .filter((row) => row.head && row.number && Number.isSafeInteger(row.track))
    .sort((a, b) => a.disc - b.disc || a.track - b.track);
  let run = [];
  const close = () => {
    if (run.length >= 3 && run[0].number === 1 && run.every((row, i) => !i || row.number > run[i - 1].number)) heads.add(run[0].head);
    run = [];
  };
  for (const row of ordered) {
    const last = run.at(-1);
    if (last && (last.head !== row.head || last.disc !== row.disc || row.track !== last.track + 1)) close();
    run.push(row);
  }
  close();
  return heads;
}
// A heading naming a part or act of something larger ("Le Sacre du
// Printemps, Pt. 1") is not a work of its own.
const PART_OF = /(?<!\p{L})(?:act|akt|atto|acte|part|pt\.?|teil|scene|szene|book|livre|heft|disc|cd)\s*[ivxlc\d]+/iu;
function numberedRun({ title }, heads) {
  const head = clean(splitTitle(title).head || "");
  return head && heads.has(head) && !PART_OF.test(head) ? { title: head, evidence: "structured-title" } : null;
}
// A title carrying a catalogue number of its own that the work it is
// filed under doesn't have: Liszt's "Isoldens Liebestod, S447" under
// Wagner's Tristan, "Les morts, S516" under the orchestral Odes funèbres.
// A piece of a set ("Op. 64 No. 2" in "Waltzes, op. 64") shares its set's.
function numberedElsewhere(title, workTitle) {
  const own = catalogueSubject(title);
  if (!own) return false;
  const numbers = clean(workTitle).split(/\s*[,·;]\s*|\s+\/\s+/).map(catalogueSubject).concat(catalogueSubject(workTitle)).filter(Boolean);
  return !numbers.some((number) => own === number || own.startsWith(`${number}:`) || number.startsWith(`${own}:`));
}

// One piece is one title and, when MusicBrainz names it, one MusicBrainz
// name: four "Promenade"s it names apart are four pieces; a Christe and a
// Kyrie II it files under one "Kyrie" are two.
// A theme that returns to close the work (Goldberg's "Aria" first and last)
// is no second piece under the same title.
const returnsAtEnd = (tracks) => {
  const ordered = [...tracks].sort(albumOrder);
  const names = ordered.map(pieceName);
  return ordered.length > 2 && names[0] === names.at(-1) && new Set(names.slice(0, -1)).size === names.length - 1;
};
const pieceName = (track) => `${normalized(track.title)}|${normalized(track.providerMovement || "")}`;
function splitScattered(groups) {
  return groups.flatMap((group) => {
    const name = pieceName;
    if (!group.providerWorkId || !catalogueSet(group.work) || new Set(group.tracks.map(name)).size === group.tracks.length) return [group];
    const runs = [];
    for (const track of [...group.tracks].sort(albumOrder)) {
      const last = runs.at(-1)?.at(-1);
      // The next track, or the first of the next disc.
      const next = last && (last.discNumber === track.discNumber ? track.trackNumber - last.trackNumber === 1 : track.discNumber - last.discNumber === 1 && track.trackNumber === 1);
      if (next) runs.at(-1).push(track);
      else runs.push([track]);
    }
    // Only when every run then names each piece once.
    if (runs.length === 1 || runs.some((run) => new Set(run.map(name)).size !== run.length)) return [group];
    return runs.map((tracks, i) => ({
      ...group,
      key: i ? JSON.stringify([...JSON.parse(group.key), `run:${i + 1}`]) : group.key,
      spellingKeys: group.spellingKeys?.map((key) => i ? JSON.stringify([...JSON.parse(key), `run:${i + 1}`]) : key),
      tracks,
    }));
  });
}
// The next track on the album, or the first of the next disc.
export const followsOn = (last, track) =>
  last.discNumber === track.discNumber ? track.trackNumber - last.trackNumber === 1 : track.discNumber - last.discNumber === 1 && track.trackNumber === 1;
// Tracks that each carry only a symphony's (or sonata's, concerto's…) title
// and follow one another are its movements, untitled, not several recordings
// of it: one recording, its movements taken in album order.
function untitledMovementRuns(group) {
  if (!group.standalone || !MULTI_MOVEMENT.test(group.work) || isCollectionLike(group.work)) return null;
  const ordered = [...group.tracks].sort(albumOrder);
  const runs = [];
  for (const track of ordered) {
    const last = runs.at(-1)?.at(-1);
    if (last && recordingTitle(last.title) === recordingTitle(track.title) && followsOn(last, track)) runs.at(-1).push(track);
    else runs.push([track]);
  }
  if (!runs.some((run) => run.length > 1)) return null;
  return runs.map((tracks, i) => ({
    ...group,
    key: i ? JSON.stringify([...JSON.parse(group.key), `recording:${i + 1}`]) : group.key,
    spellingKeys: group.spellingKeys?.map((key) => (i ? JSON.stringify([...JSON.parse(key), `recording:${i + 1}`]) : key)),
    ...(tracks.length > 1 && { standalone: false, untitled: true }),
    tracks,
  }));
}
function separateRecordings(groups) {
  return groups.flatMap((group) => {
    const untitled = untitledMovementRuns(group);
    if (untitled) return untitled;
    const titles = group.tracks.map((track) => recordingTitle(track.title) + (track.providerMovement ? `|${normalized(track.providerMovement)}` : ""));
    if (new Set(titles).size === titles.length) return [group];
    const ordered = [...group.tracks].sort(albumOrder);
    const title = (track) => (track ? recordingTitle(track.title) + (track.providerMovement ? `|${normalized(track.providerMovement)}` : "") : undefined);
    const runs = [[]];
    ordered.forEach((track, i) => {
      const run = runs.at(-1);
      const again =
        run.length > 0 &&
        title(run[0]) === title(track) &&
        (group.standalone || (run.length > 1 && title(run[1]) === title(ordered[i + 1])));
      if (again) runs.push([track]);
      else run.push(track);
    });
    if (runs.length === 1) return [group];
    return runs.map((tracks, i) => ({
      ...group,
      key: i ? JSON.stringify([...JSON.parse(group.key), `recording:${i + 1}`]) : group.key,
      spellingKeys: group.spellingKeys?.map((key) => i ? JSON.stringify([...JSON.parse(key), `recording:${i + 1}`]) : key),
      tracks,
    }));
  });
}

// Tracks whose WORK tag names another piece than their title does: a file
// MusicBrainz links to the wrong recording, "Variations on a Theme of Chopin,
// 22: Variation 3" tagged as the Paganini Rhapsody's. The tracks on both
// sides, titled with the same work, share a WORK tag that agrees with that
// title: it is this track's too. Track id -> { hints, like }, `like` being the
// track before it.
export function strayWorkTags(rows) {
  const headOf = (value) => clean(String(value || "").split(/\s*:\s*/, 1)[0]);
  const nameOf = (head) => words(head.split(",")[0]);
  const tracks = rows
    .map(({ id, evidence }) => {
      const hints = evidence.hints || {};
      return { id, hints, discNumber: Number(hints.discNumber) || 1, trackNumber: Number(hints.trackNumber), title: splitTitle(withoutComposer(hints.title, hints.composer)), work: headOf(hints.work) };
    })
    .filter((track) => Number.isSafeInteger(track.trackNumber))
    .sort(albumOrder);
  const strays = new Map();
  for (let i = 1; i < tracks.length - 1; i++) {
    const [before, track, after] = tracks.slice(i - 1, i + 2);
    const { head, tail } = track.title;
    if (
      head && track.work && before.work &&
      followsOn(before, track) && followsOn(track, after) &&
      words(before.work) === words(after.work) &&
      [before, after].every((other) => words(other.title.head) === words(head)) &&
      nameOf(before.work) === nameOf(head) && nameOf(track.work) !== nameOf(head) &&
      provablyDifferent(catalogueSubject(track.work), catalogueSubject(before.work)) &&
      !track.hints.manualWork
    )
      strays.set(track.id, { hints: { ...track.hints, work: `${before.work}: ${tail}`, workId: "" }, like: before.id });
  }
  return strays;
}

// The catalogue identity a track's own tags give: the work its tags or title
// propose, or, for a title that is a whole piece with nothing before it
// ("Tyrolean Melody from the opera … by Auber, S385a", which the excerpt
// rule keeps from proposing a work), the number in that title.
export function trackSubject(hints) {
  const title = withoutComposer(hints.title, hints.composer);
  const proposal = proposedWork({ ...hints, title });
  if (proposal) return catalogueSubject(proposal.catalogue ? `${proposal.title}, ${proposal.catalogue}` : proposal.title);
  return splitTitle(title).head || MOVEMENT_PREFIX.test(title) ? "" : catalogueSubject(title);
}

// The work a title means whose number is another's: "Rhapsody on a Theme of
// Paganini, Op. 40", when Op. 40 is the composer's Fourth Concerto and the
// Library has the Rhapsody as Op. 43. Only for a name of several words that
// one other work has word for word, and the numbered one shares none of.
export function mistypedNumber(catalogue, index, title, composers) {
  const subject = catalogueSubject(title);
  const { name, key } = twinName(title);
  if (!subject || key || name.split(" ").length < 4) return null;
  const numbered = index.works.get(workKey(title, composers)) || [];
  if (!numbered.length) return null;
  const titleOf = (id) => String(resolvedName(catalogue, id, "title") || "");
  const listed = (id) => [titleOf(id), ...[].concat(resolvedName(catalogue, id, "aliases") || []), ...workMovements(catalogue, id).map((m) => m.title)];
  if (numbered.some((id) => listed(id).some((other) => sharesWord(name, twinName(String(other)).name)))) return null;
  const credited = JSON.parse(workKey(title, composers))[0];
  const meant = [...index.works]
    .filter(([other]) => JSON.stringify(JSON.parse(other)[0]) === JSON.stringify(credited))
    .flatMap(([, ids]) => ids)
    .filter((id) => twinName(titleOf(id)).name === name && catalogueSubject(titleOf(id)));
  return meant.length === 1 ? meant[0] : null;
}
