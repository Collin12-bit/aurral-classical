import { createHash } from "node:crypto";
import { Metadata } from "./metadata.js";
import { prepared as prepareOnce, transaction } from "./database.js";
import { catalogueNumber, catalogueOwner, catalogueOwners, cataloguePiece, foldedCatalogue, tidyName, wholeWorkName } from "../works.js";
import { ENSEMBLE, artistCredits, composersOf } from "./credits.js";
import { familiarName } from "./work-names.js";
import { corrected, publishedOrder } from "./corrections.js";
import { creditParts } from "./own-credit.js";
import { artistIds, contributorIndex, deriveCredits, contributorKey, joinTwinNames, performerNames } from "./contributors.js";
import { linkReissues } from "./reissues.js";
import { fold, skeleton } from "../search/normalize.js";

const MULTI_MOVEMENT =
  /\b(symphon(?:y|ie)|sinfonia|sonata|sonatina|concerto|suite|partita|quartet|quintet|sextet|septet|octet|nonet|trio|serenade|divertimento|cassation|mass|missa|requiem|stabat mater|magnificat|te deum|vespers|cantata|oratorio|passion|variations?|ballet)\b/i;
// Letter boundaries, not \b, which doesn't see "É" as part of a word.
const COLLECTION_LIKE = /(?<!\p{L})(etudes?|études?|preludes?|préludes?|songs?|lieder)(?!\p{L})/iu;
export const isCollectionLike = (value) => COLLECTION_LIKE.test(clean(value));
// "Di Madridi" and "Mi chiamano Mimì" begin with words, not numerals.
const MOVEMENT_PREFIX = /^(?:(?:[IVXLCDM]+|\d+)[.)\s:-]|[IVXLCDMivxlcdm]+[.):-])/;
const clean = (value) => String(value || "").trim().replace(/\s+/g, " ");
const normalized = (value) =>
  clean(value)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
const sameCatalogue = (a, b) => {
  const number = foldedCatalogue(a);
  return Boolean(number) && number === foldedCatalogue(b);
};
const identity = (...values) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");

// Sets named in the plural whose pieces are numbered, not Field's single
// "Nocturne no. 10", which is a piece of its own.
export const NUMBERED_SET =
  /(?<!\p{L})(pr[eé]ludes|[eé]tudes|nocturnes|mazurkas|waltzes|valses|impromptus|ballades|polonaises|bagatelles|intermezzi|consolations|po[eè]mes|morceaux|songs without words|lieder ohne worte)(?!\p{L})/iu;
// "Rachmaninoff: Piano Concerto No. 2…: I. Moderato" from a store that puts
// the composer first: the title is what follows, when the prefix names one
// of the track's composers in full or by surname.
export function withoutComposer(title, composers = []) {
  const text = clean(title);
  const isComposer = (part) => {
    const prefix = nameKey(part);
    return (Array.isArray(composers) ? composers : [composers]).some((name) => {
      const full = nameKey(name);
      return Boolean(full) && (prefix === full || prefix === full.split(" ").at(-1));
    });
  };
  // Some stores put the work, or the composer in another script, before the
  // composer: "La mer, CD 111 : Debussy: La mer, CD 111: I. De l'aube…". And
  // some say the work twice: "Rodeo: Rodeo: Hoe-Down".
  const parts = text.split(/\s*:\s+/);
  const at = parts.slice(0, 3).findIndex((part) => part && part.length <= 60 && isComposer(part));
  const own = at < 0 || at === parts.length - 1 ? parts : parts.slice(at + 1);
  const twice = own.length > 2 && normalized(own[0]) && normalized(own[0]) === normalized(own[1]);
  if (own === parts && !twice) return text;
  const from = parts.slice(0, parts.length - own.length + (twice ? 1 : 0));
  let rest = text;
  for (const part of from) rest = rest.slice(rest.indexOf(part) + part.length).replace(/^\s*:\s+/, "");
  return clean(rest);
}

// A name as it sounds across transliterations, so Rachmaninoff and
// Rachmaninov, Tchaikovsky and Tschaikowsky, or Prokofieff and Prokofiev
// compare equal.
export function nameKey(name) {
  return normalized(name)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/ts?ch/g, "ch")
    .replace(/ff\b/g, "v")
    .replace(/w/g, "v")
    .replace(/[yj]/g, "i")
    .replace(/kh/g, "h");
}

// The work part of a structured title: text before the first ":", ";" or
// spaced dash. "B-flat" has no spaces, so it stays in the work.
// A colon straight before a quote counts too ('Carmen, Act 1:"Avec la
// garde…"'); "Hob. XVI:52" has none, so it stays whole.
// So does a colon straight before a numbered part ("Ungarischer Romanzero,
// S241a:No 14, D major", "K. 330:II. Andante"); "1:30" stays whole.
const WORK_HEAD = /^(.+?)(?:\s*[:;]\s+|\s+[–—-]\s+|:(?=["“„'‘])|:(?=(?:No|Nr|N°)\.?\s*\d|[IVXLC]+\.\s))(.+)$/;
export const titleHead = (title) => splitTitle(title).head;
// Some stores separate a numbered movement with a comma instead:
// "Winterreise, D. 911, II. Die Wetterfahne". That counts only when the head
// reads as a work (a catalogue number or a form such as Sonata) and the
// comma comes before any other separator.
// "L. 103" after the comma is a catalogue number, not movement fifty.
const COMMA_MOVEMENT = /^(.{4,}?),\s+((?:[IVXLC]+|\d{1,2})\.\s+(?!\d)\S.*)$/;
export function splitTitle(title) {
  const text = clean(title);
  const match = text.match(WORK_HEAD);
  const comma = text.match(COMMA_MOVEMENT);
  if (comma && (!match || comma[1].length < match[1].length) && (catalogueNumber(comma[1]) || MULTI_MOVEMENT.test(comma[1])))
    return { head: clean(comma[1]), tail: clean(comma[2]) };
  return match ? { head: clean(match[1]), tail: clean(match[2]) } : { head: "", tail: text };
}

// A track that is a whole piece: its WORK (or GROUPING) tag names the work
// with no movement part, and its title is that work with nothing after it but
// details such as "(Live)". A lone movement on a compilation never is.
function standalonePiece(hints, workTitle, tag = hints.work) {
  const tagged = clean(tag);
  const title = clean(hints.title);
  if (!tagged || tagged.includes(":") || isCollectionLike(tagged) || title.includes(":")) return false;
  const head = words(workTitle);
  const text = words(title);
  return text === head || (text.startsWith(`${head} `) && splitTitle(title).head === "" && !MOVEMENT_PREFIX.test(stripWorkPrefix(title, workTitle)));
}

// A catalogue range names several works: "Book 1, BWV 846-869", or
// "HWV 349/350". "Op. 8/3" (No. 3) and "K. 138/125c" (a second catalogue's
// number) name one.
const isCatalogueRange = (text) =>
  /\d+[a-z]?\s*[-–—]\s*\d+/i.test(text) ||
  [...String(text).matchAll(/\b(\d+)\s*\/\s*(\d+)\b(?![a-z])/gi)].some(([, a, b]) => Number(b) > Number(a));
// A name reads as a work when it names a form ("Sonata") or carries a
// catalogue number ("The Bells, op. 35"); a set such as "Études" never does.
const catalogued = (text) => Boolean(catalogueNumber(text)) && !isCatalogueRange(text);
// A set named in the plural with its own catalogue number ("Waltzes, op.
// 34", "24 Préludes, op. 28") is one work; a set's name alone ("Études") is
// not, and "Prelude No. 1, Op. 23/1" is one piece of a set.
const catalogueSet = (text) => NUMBERED_SET.test(text) && catalogued(text);
// A collection's name ("Lieder", "Song Cycle") is too loose to be a work;
// a counted one with a catalogue number of its own is one ("Zwölf Lieder
// von Fr. Schubert, S558bis").
const COUNTED_COLLECTION = /(?<!\p{L})(?:\d+|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|elf|zwölf|dreizehn|vierzehn|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|douze|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+(?:\p{L}+\s+)?(?:lieder|songs?|mélodies|melodies|chants|gesänge)(?!\p{L})/iu;
// A prelude with its fugue (or fughetta) and a number of its own is one
// work, "Prelude" in its name notwithstanding: "Prelude & Fugue in E minor
// (Well‐Tempered Clavier, Book I, no. 10), BWV 855".
const WITH_FUGUE = /(?<!\p{L})(?:fugue|fuga|fuge|fughetta)(?!\p{L})/iu;
const readsAsWork = (text) =>
  Boolean(text) &&
  ((!isCollectionLike(text) && (MULTI_MOVEMENT.test(text) || catalogued(text))) ||
    catalogueSet(text) ||
    ((COUNTED_COLLECTION.test(text) || WITH_FUGUE.test(text)) && catalogued(text)));
// The book a title names in brackets: "(Well‐Tempered Clavier, Book I, no.
// 10)" is the book "Well‐Tempered Clavier, Book I", and the work's title
// goes without it.
const BOOK_IN_BRACKETS = /\s*\(([^()]*?(?:book|livre|teil|heft|vol\.?|volume)\s+(?:[ivx]+|\d+))(?:[^()]*)\)/iu;
function withBook(title) {
  const book = title.match(BOOK_IN_BRACKETS);
  return book ? { title: clean(title.replace(BOOK_IN_BRACKETS, "")), collection: clean(book[1]) } : { title };
}

// "24 Préludes, op. 28 no. 6 in B minor": a numbered piece of a set named in
// the plural. A key before the number names one piece instead ("Études in
// G-flat major, Op. 10 No. 5").
export function numberedPiece(title) {
  const match = String(title).match(/^(.+?)[,\s]+(no\.?\s*\d+\b.*)$/i);
  if (!match || !NUMBERED_SET.test(match[1]) || /\bin\s+[a-h]\b/i.test(match[1])) return null;
  return { set: match[1].trim(), part: match[2].charAt(0).toUpperCase() + match[2].slice(1) };
}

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
export const withoutPart = (head) => (head && catalogueNumber(head) ? onceEach(clean(head.replace(PART_IN_HEAD, ""))) : onceEach(head));

function proposedWork({ work, grouping, title }, allowStructuredTitles) {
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
  if (!allowStructuredTitles) return null;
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
const PLACE = /[,.]?\s*(?<!\p{L})(?:act|akt|aufzug|atto|acte|part|pt\.?|teil|scene|szene|scena|scène|quadro|tableau)\s+(?:[ivxlc]+|\d+)(?:,\s+(?!op|no)\p{L}[^,:\d]*)?$|,\s+(?:prologue?|prolog|epilogue?|epilog|prologo|epilogo)$/iu;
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
// A title made of nothing but forms, tempos, keys and numbers names no piece
// by itself: "Prelude in E minor", "Allegro ma non troppo", "Finale".
const LOOSE_WORD =
  /^(?:in|and|und|et|e|con|ma|non|di|del|della|a|al|alla|the|il|la|le|un|poco|piu|molto|assai|troppo|quasi|sempre|tempo|moto|brio|fuoco|spirito|grazia|giusto|primo|first|second|third|no|nr|op|posth|[a-h]|flat|sharp|major|minor|dur|moll|es|as|cis|fis|is|\d+|[ivxlc]+|allegr\p{L}*|andant\p{L}*|adagi\p{L}*|larg\p{L}*|lent\p{L}*|prest\p{L}*|viva\p{L}*|vivo|modera\p{L}*|grave|maestoso|agitato|cantabile|sostenuto|animato|tranquillo|scherz\p{L}*|men[ue]\p{L}*|minuet\p{L}*|finale?|intro\p{L}*|theme|tema|coda|trio|aria|arie|recitativ\p{L}*|chorus|coro|chorale|choral|interlude|interludio|intermezz\p{L}*|entr|acte|entracte|promenade|overture|ouverture|sinfonia|prologue?|epilogue?|prelud\p{L}*|praelud\p{L}*|präludium|fug\p{L}*|etude|étude|study|nocturne|notturno|waltz|valse|walzer|mazurka|polonaise|ballade|impromptu|rondo|romance|romanza|romanze|bagatelle|capriccio|caprice|toccata|gavotte|polka|galop|galopp|csárdás|csardas|tarantell\p{L}*|barcarolle|hymn|hymne|elegy|élégie|elegie|humoresque|humoreske|pastorale?|fanfare|ländler|bolero|tango|habanera|vocalise|bourr\p{L}*|gigue|sarabande|courante|allemande|march|marche|marsch|marcia|dance|danse|tanz|song|lied|lullaby|berceuse|serenade|melody|mélodie|melodie|sonata|sonate|symphony|concerto|suite|quartet|quintet|variations?|var|movement|mvt|part|act|scene|kyrie|gloria|credo|sanctus|benedictus|agnus|dei|applause|encore|bonus|track|untitled|speech|introduction|tuning|interview|ave|maria|pie|jesu|salve|regina)$/u;
const namesNothing = (title) =>
  !catalogueNumber(title) &&
  words(clean(title).replace(/\([^()]*\)/g, " "))
    .split(" ")
    .filter(Boolean)
    .every((word) => LOOSE_WORD.test(word));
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

// `explain`, when given, gets each track's proposed work and why it was
// left out (the audit's dry run); matching itself never passes one.
// The composer whose catalogue numbers this work, as the track credits
// them, when the composer tag names someone else: Liszt for his Searle-
// numbered transcriptions ("Sechs Melodien von Franz Schubert, S563"),
// which MusicBrainz credits to the composer of each original with Liszt as
// arranger. Only a name the track's own artist credits carry; null
// otherwise, and when the tag already names the owner.
const UNNAMED = /^\[?(?:unknown|anonymous|anon\.?)\]?$/i;
const surnameOf = (name) => words(name).split(" ").at(-1) || "";
function catalogueOwnerCredit(title, hints, composers) {
  // Any of its numbers: "Preludes and Fugues by J. S. Bach, S. 462: No. 2,
  // BWV 545" is numbered in both men's catalogues.
  const all = [catalogueOwner(title), ...catalogueOwners(title)].filter((owners) => owners.length && !composers.some((name) => owners.includes(surnameOf(name))));
  // A track called a transcription, without a number, on a disc of Liszt's:
  // "Symphony No. 7, Op. 92: I. (Partial transcription) Poco sostenuto".
  if (!all.length && /\btranscription\b/i.test(hints?.title || "") && !composers.some((name) => surnameOf(name) === "liszt"))
    return clean(hints?.albumArtist).split(/\s*;\s*/).find((name) => surnameOf(name) === "liszt") || null;
  if (!all.length) return null;
  const credited = [hints?.artist, hints?.albumArtist, ...(Array.isArray(hints?.artists) ? hints.artists : [])]
    .filter((value) => typeof value === "string")
    .flatMap((value) => value.split(/\s+[—–-]\s+|\s*[;\/&]\s*|,\s+/))
    .map(clean)
    .filter(Boolean);
  return all.map((owners) => credited.find((name) => owners.includes(surnameOf(name)))).find(Boolean) || null;
}

// A transcription the arranger's own catalogue numbers ("Die Forelle, S564",
// credited to Schubert, Liszt and the pianist) filed as another work: the
// original MusicBrainz links it to, which others play as written.
function transcribed(hints, workTitle, workComposers = []) {
  const title = withoutComposer(hints.title, hints.composer);
  // Its own set, whose parts name the originals: "Zwölf Lieder von Schubert,
  // S558: I. Sei mir gegrüsst, D741" in Liszt's S558.
  const set = catalogueOwner(title.split(/:\s/)[0]);
  if (workComposers.some((name) => set.includes(surnameOf(name)))) return false;
  const owner = catalogueOwnerCredit(title, hints, workComposers);
  if (!owner) return false;
  const surname = surnameOf(owner);
  return !catalogueOwners(workTitle).some((owners) => owners.includes(surname)) || workComposers.length > 0;
}

// Whether a title carries only numbers of someone else's catalogue: "Symphony
// No. 5, Op. 67, S. 463a" under Beethoven.
function numberedByAnother(title, composers) {
  const owners = catalogueOwners(title);
  return owners.length > 0 && !composers.some((name) => owners.some((surnames) => surnames.includes(surnameOf(name))));
}

// The names a track credits: its composer tag and its artist fields.
// Composer names whole ("Bach, Johann Sebastian"); artist fields split.
function creditedNames(hints, composers) {
  return [
    ...composers,
    ...[hints?.artist, hints?.albumArtist, ...(Array.isArray(hints?.artists) ? hints.artists : [])]
      .filter((value) => typeof value === "string")
      .flatMap((value) => value.split(/\s+[—–-]\s+|\s*[;\/&]\s*|,\s+/)),
  ]
    .map(clean)
    .filter(Boolean);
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

function candidates(
  catalogue,
  albumId = null,
  allowStructuredTitles = false,
  providerMatches = new Map(),
  explain = null,
  settled = false,
) {
  // One album's match reads only that album's tracks, through its index.
  const rows = catalogue.db
    .prepare(
      `SELECT t.id,t.instance_id,t.evidence,
        EXISTS(SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id) AS attached
       FROM track_link t
       JOIN classification c ON c.target_id=t.id AND c.state='classical'
       WHERE t.state='active'
       ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => ({ ...row, evidence: corrected(JSON.parse(row.evidence)) }))
    .filter(
      (row) =>
        row.evidence.albumId != null &&
        (albumId == null || String(row.evidence.albumId) === String(albumId)),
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
  const numbered = allowStructuredTitles ? numberedRuns(rows) : new Set();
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
  const isSettled = (row) => allowStructuredTitles && (settled || !(row.evidence.hints?.workId || row.evidence.hints?.recordingMbid));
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
  const arranged = allowStructuredTitles ? arrangedRuns(rows) : new Map();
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
    const offered = strays.has(row.id) ? beside && { ...beside, movement: null, leafWorkId: null } : providerMatches.get(row.id);
    const own = offered ? trackSubject(tagged) : "";
    // Nor a collection of works ("The Well-Tempered Clavier, BWV 846–893")
    // for a track whose own heading names one of them ("…, BWV 855: I.
    // Prelude").
    const heading = splitTitle(withoutComposer(tagged.title, tagged.composer)).head || "";
    const inCollection = offered && CATALOGUE_RANGE.test(clean(offered.work)) && catalogueSubject(heading) && !CATALOGUE_RANGE.test(heading);
    const provider = (offered && own && provablyDifferent(own, catalogueSubject(clean(offered.work)))) || inCollection || (offered && transcribed(tagged, clean(offered.work))) || (offered && note && !ARRANGEMENT.test(offered.work)) ? null : offered;
    const local = proposedWork(hints, true);
    const proposal = provider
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
      : proposedWork(hints, allowStructuredTitles) || numberedRun(hints, numbered) || sharedWorkTag(row, hints) || (isSettled(row) && waiting.has(String(row.evidence.albumId)) ? sharedHeading(row) || lastWordOf(row, tagged, hints) : null);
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
    if (proposal && !provider && !splitTitle(clean(hints.title)).head && composers.length && albumId != null) {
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
    ) {
      explain?.set(row.id, {
        work: proposal?.title ?? null,
        reason: !proposal
          ? workHead(hints)
            ? isCollectionLike(workHead(hints))
              ? `WORK tag “${workHead(hints)}” not taken: it names a collection, not one work`
              : `WORK tag “${workHead(hints)}” not taken: it names no form or catalogue number, and no other track of the album shares it`
            : "no work named: no WORK or GROUPING tag, and the title names no work"
          : !composers.length
            ? credit?.confidence === "medium"
              ? "composer only guessed from the artist field"
              : "no composer tag"
            : "no track number",
      });
      continue;
    }
    const keyWith = (subjectOf, names = composers) =>
      JSON.stringify([
        row.instance_id,
        String(row.evidence.albumId),
        proposal.identity || subjectOf(proposal.title, names),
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
    const key = keyWith(workKey);
    // The key before catalogue suffixes counted (1.0.22), whose album
    // records still say what this album made.
    const legacy = keyWith(legacyWorkKey);
    if (!groups.has(key))
      groups.set(key, {
        key,
        legacyKey: legacy !== key ? legacy : null,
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
    for (const spellingKey of [keyWith(workKey, rawComposers), keyWith(legacyWorkKey, rawComposers)]) {
      if (spellingKey !== key && spellingKey !== legacy && !group.spellingKeys.includes(spellingKey))
        group.spellingKeys.push(spellingKey);
    }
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
        Object.assign(group, { work: track.parsedTitle, standalone: true, providerWorkId: null, providerAliases: [], localTitle: null, ownSubject: "", catalogue: null, collection: null, legacyKey: null, spellingKeys: [] });
        track.providerMovement = track.providerLeaf = null;
      } else group.lone = true;
    }
    const reason = group.tracks.every((track) => track.attached)
      ? "matched"
      : // Whole pieces are one track each; anything else needs two movements.
        group.standalone && group.tracks.length !== 1
        ? "several tracks name the same whole piece"
        : // One piece of a set ("Prelude, Op. 11, No. 8" in "24 Preludes,
          // Op. 11") is a whole piece; one movement of a symphony is not.
          !group.standalone && group.tracks.length < 2 && !catalogueSet(group.work) && !group.excerpt && !group.lone
          ? "only one track of a work with movements on this album"
          : new Set(positions).size !== positions.length
            ? "two tracks share a disc and track number"
            : // MusicBrainz telling four "Promenade"s apart tells them apart.
              !group.untitled && new Set(group.tracks.map(pieceName)).size !== group.tracks.length && !returnsAtEnd(group.tracks) && !saidAgain(group.tracks)
              ? "two tracks share a title"
              : null;
    if (explain)
      for (const track of group.tracks)
        explain.set(track.id, { work: group.work, evidence: group.evidence, reason: reason ?? "matches when Auto-match runs" });
    return !reason;
  });
}

// What Auto-match would make of each classical track on an album, and why a
// track stays out of every work. Reads only.
export function explainMatching(catalogue, albumId, providerMatches = new Map()) {
  const explain = new Map();
  candidates(catalogue, albumId, true, providerMatches, explain);
  return explain;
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
const recordingTitle = (title) =>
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
      legacyKey: group.legacyKey && i ? JSON.stringify([...JSON.parse(group.legacyKey), `run:${i + 1}`]) : group.legacyKey,
      spellingKeys: group.spellingKeys?.map((key) => i ? JSON.stringify([...JSON.parse(key), `run:${i + 1}`]) : key),
      tracks,
    }));
  });
}
// The next track on the album, or the first of the next disc.
const followsOn = (last, track) =>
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
    legacyKey: group.legacyKey && i ? JSON.stringify([...JSON.parse(group.legacyKey), `recording:${i + 1}`]) : group.legacyKey,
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
      legacyKey: group.legacyKey && i ? JSON.stringify([...JSON.parse(group.legacyKey), `recording:${i + 1}`]) : group.legacyKey,
      spellingKeys: group.spellingKeys?.map((key) => i ? JSON.stringify([...JSON.parse(key), `recording:${i + 1}`]) : key),
      tracks,
    }));
  });
}

function knownComposerNames(catalogue) {
  const names = new Set();
  for (const { id } of catalogue.db
    .prepare(
      `SELECT DISTINCT c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id
       WHERE c.role='composer' AND c.state='active' AND e.deleted_at IS NULL`,
    )
    .all()) {
    const name = resolvedName(catalogue, id, "name");
    if (typeof name === "string" && words(name)) names.add(words(name));
  }
  return names;
}

function existingIdentity(catalogue, recordKind, recordId) {
  return catalogue.db
    .prepare(
      `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
       WHERE x.provider='embedded-tags' AND x.record_kind=? AND x.record_id=?
       AND x.state='active' AND e.deleted_at IS NULL`,
    )
    .get(recordKind, recordId)?.entity_id;
}

// Identity keys shared across albums. Album placement never changes which
// work a performance realizes, so two albums of the same work share it.
const words = (value) =>
  normalized(value)
    // "lʼair": an apostrophe Unicode calls a letter.
    .replace(/[ʼʻ]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const CATALOGUE =
  /\b(op|opus|bwv|kv|k|d|hob|rv|woo|hwv|sz|twv|bb)\s*((?:[ivxlc]+\s+)?\d+[a-z]?)(?:\s+(?:no|nr|n)\s*(\d+))?\b/;
const KEY_PHRASE =
  /\bin\s+[a-h](?:\s*(?:flat|sharp|b|#))?(?:\s+(?:major|minor|dur|moll))?\b/g;
// Telemann's TWV numbers are a group and a piece: "TWV 55:D1" and "TWV 55:g4"
// are two suites, and the letter is the key, so its case is kept (D major,
// d minor). "TWV 40:2" has no key letter.
const TWV = /\b[Tt][Ww][Vv]\s*(\d+)\s*:\s*([A-Za-z]{0,3}\d+[a-z]?)(?![\p{L}\d])/u;
// The catalogue number a work's identity rests on, or "" without one.
export function catalogueSubject(title) {
  const twv = String(title || "").match(TWV);
  if (twv) return `cat:twv:${twv[1]}:${twv[2]}`;
  // "Op. 27/2" is "Op. 27 No. 2", not op. 27; "Op. 2/3" too. A second
  // number above both is a range ("Op. 30/31").
  const slashed = String(title || "").match(/\bop(?:us|\.)?\s*(\d+[a-z]?)\s*\/\s*(\d+)\b(?![a-z])/i);
  if (slashed && (Number(slashed[2]) < Number.parseInt(slashed[1], 10) || Number(slashed[2]) <= 12)) return `cat:op:${slashed[1].toLowerCase()}:${slashed[2]}`;
  const cat = words(title).match(CATALOGUE);
  if (cat)
    return `cat:${cat[1] === "opus" ? "op" : cat[1] === "kv" ? "k" : cat[1]}:${cat[2].replace(/\s+/g, "")}${cat[3] ? `:${cat[3]}` : ""}`;
  // Systems the word form can't tell from ordinary words ("S. 161", "L. 109")
  // come from the catalogue reader, which needs their punctuation.
  // The piece within it is part of the identity, as "op 10 no 3" is: Liszt's
  // "S164e No. 1" and "S164e No. 2" are two album leaves.
  const number = catalogueNumber(title).toLowerCase();
  const piece = number ? cataloguePiece(title) : "";
  return number ? `cat:${number.replace(/\s+/g, ":")}${piece ? `:${piece}` : ""}` : "";
}
// Before 1.0.23 the systems read by `catalogueNumber` alone kept only the
// digits: S172a and S172b were S172.
// Until review fix L5 a TWV number kept only its group: "TWV 55:D1" was TWV 55.
function legacyCatalogueSubject(title) {
  const twv = String(title || "").match(TWV);
  if (twv) return `cat:twv:${twv[1]}`;
  if (words(title).match(CATALOGUE)) return catalogueSubject(title);
  const [system, number = ""] = catalogueNumber(title).toLowerCase().split(" ");
  return system ? `cat:${system}:${number.match(/^\d+/)?.[0] ?? number}` : "";
}
// A name's key counts only where nothing else tells two works apart: "Symphony
// No. 5 in C minor" is "Symphony No. 5", but Pachelbel's "Partie (suite) in G
// major" and "Partie (suite) in E Minor" are two suites.
function titleKey(title) {
  const plain = words(title);
  const keyless = plain.replace(KEY_PHRASE, " ").replace(/\s+/g, " ").trim();
  return /\d/.test(keyless) ? keyless : plain;
}
// A transcription is its arranger's number, not the original's opus: Liszt
// made two of Beethoven's Op. 67, S. 463a and S. 464 No. 5.
const arrangedSubject = (title, composers) =>
  composers.some((name) => surnameOf(name) === "liszt") && /\bop(?:us|\.)?\s*\d/i.test(title) && catalogueNumber(title).startsWith("S ")
    ? `cat:${catalogueNumber(title).toLowerCase().replace(/\s+/g, ":")}${cataloguePiece(title) ? `:${cataloguePiece(title)}` : ""}`
    : "";
const keyOf = (subjectOf) => (title, composers) =>
  JSON.stringify([
    [...new Set(composers.map(words))].filter(Boolean).sort(),
    arrangedSubject(title, composers) || subjectOf(title) || `title:${titleKey(title)}`,
  ]);
export const workKey = keyOf(catalogueSubject);
// Two works an admin chose to keep apart.
export const distinctKey = (a, b) => `distinct:${[a, b].sort().join("|")}`;
const keptDistinct = (catalogue, a, b) => Boolean(catalogue.db.prepare("SELECT 1 FROM match_suppression WHERE key=?").get(distinctKey(a, b)));
// What a deleted work leaves behind so matching won't make it again: its
// name with its composers, and its MusicBrainz work.
export const suppressionKeys = (title, composers, providerWorkId = null) => [
  `work:${workKey(title, composers)}`,
  ...(providerWorkId ? [`musicbrainz:${providerWorkId}`] : []),
];
const legacyWorkKey = keyOf(legacyCatalogueSubject);

const ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100 };
function romanValue(value) {
  // Letters that spell no number: "Il segreto" is no forty-ninth movement.
  if (!/^c{0,3}(?:xc|xl|l?x{0,4})(?:ix|iv|v?i{0,4})$/.test(value)) return null;
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    const n = ROMAN[value[i]],
      next = ROMAN[value[i + 1]] || 0;
    if (!n) return null;
    total += n < next ? -n : n;
  }
  return total || null;
}
const I_AM = /^I(?:['’]|\s+(?:am|was|will|would|have|had|do|did|can|could|shall|should|must|may|know|think|want|love|see|saw|hear|heard|feel|dream|dreamt|dreamed|wish|hope|remember|never|always|only|still|got|said|wonder|wander|wandered|sing|sang|went|stood|told|believe|and)(?!\p{L}))/iu;
// A movement's number and, in small letters, which version of it: "VIii.".
const VERSION_NUMERAL = /^([IVXLC]+)([ivx]+)[.)]\s+(.*)$/;
// "II. Andante con moto" -> { index: 2, text: "andante con moto" }
export function movementParts(title) {
  const text = words(title);
  // "I Will Wait For You" is no first movement, as "I Intrada" is.
  if (I_AM.test(clean(title))) return { index: null, text };
  // "I. Allegro", a set's "No. 6 in B minor", and a part of a movement
  // ("XVIa. Valse allemande") only with its punctuation, so "La Mer" is no
  // fiftieth movement.
  const part = clean(title).match(/^([ivxlc]+|\d+)[a-d][.)]\s+(.*)$/i);
  // "VIiii. A minor (second edition)" is the third version of VI, not VIIII.
  const version = part ? null : clean(title).match(VERSION_NUMERAL);
  const match = part ? [part[0], part[1].toLowerCase(), words(part[2])] : version ? [version[0], version[1].toLowerCase(), words(version[3])] : text.match(/^(no\s+)?((?:[ivxlc]+)|\d+)\s+(.*)$/)?.filter((_, i) => i !== 1);
  // A numeral and no more, "III" or "IV.", is a movement titled by its number.
  if (!match) {
    const alone = clean(title).match(/^(?:([IVX]{2,}|[IVX](?=\.))\.?)$/)?.[1];
    return { index: alone ? romanValue(alone.toLowerCase()) : null, text };
  }
  // Nor "L'Adoration" a fiftieth: a lone L or C only with its punctuation.
  const index = /^\d+$/.test(match[1])
    ? Number(match[1])
    : /^[lc]$/.test(match[1]) && !/^[lc][.)]\s/i.test(clean(title)) ? null : romanValue(match[1]);
  // "No. 2" numbers a piece of a set, not a movement: it lines up only with
  // pieces numbered the same way.
  const piece = !part && /^no\s/.test(text);
  return index ? { index, text: match[2], ...(piece && { piece: true }) } : { index: null, text };
}
// The movement part of a structured track title or WORK tag.
export function movementTitle(track, workTitle) {
  // The track title usually spells the movement out in full; a WORK tag
  // holds MusicBrainz's shorter name, so it is the fallback.
  const fromTitle = stripWorkPrefix(clean(track.title), workTitle);
  if (fromTitle !== clean(track.title) || MOVEMENT_PREFIX.test(fromTitle)) return fromTitle;
  const work = clean(track.work);
  if (work.includes(":")) {
    const tail = clean(work.slice(work.indexOf(":") + 1));
    if (tail) return stripWorkPrefix(tail, workTitle);
  }
  return fromTitle;
}

const SEPARATOR = /[:;]\s*|\s+[–—-]\s+/g;
// Not the first of two arias on one track: "\"Eh bien?\" - \"Quelle maladresse\"".
const NICKNAME = /^["“„«'‘][^"”»'’]+["”»'’]\s*(?:[:;]|\s[–—-])\s*(?!\s*["“„«])(.+)$/;
// "Piano Sonata No. 29, Op. 106 - "Hammerklavier": Allegro" -> "Allegro".
// A head names the work when it matches its words or catalogue number.
export function stripWorkPrefix(title, workTitle, depth = 0) {
  const stripped = stripWorkPrefixOnce(title, workTitle);
  // Some stores repeat the work: "Variations on a Theme of Chopin, Op. 22 :
  // Rachmaninoff: Variations on a Theme of Chopin, Op. 22: Theme".
  const again = stripWorkPrefixOnce(withoutRepeatedComposer(stripped, workTitle), workTitle);
  return depth < 2 && again !== stripped && words(stripped).includes(words(workTitle)) ? stripWorkPrefix(again, workTitle, depth + 1) : stripped;
}
// "Rachmaninoff: <the work>: …": a name before the work's own name.
const withoutRepeatedComposer = (text, workTitle) => {
  const match = clean(text).match(/^([^:]{2,60}):\s+(\S.*)$/);
  return match && words(match[2]).startsWith(words(workTitle)) && words(match[1]).split(" ").length <= 3 ? match[2] : text;
};
// The colon inside a catalogue number such as "Hob. XVI:52" (a roman
// numeral, a colon, a digit), "Hob. VIIb:1" or "JB 1:112" separates nothing
// (review L9).
const insideNumber = (text, match) => match[0] === ":" && /\b(?:[IVXLCDM]+[a-h]?|[A-Z]{1,3} ?\d)$/i.test(text.slice(0, match.index)) && /^\d/.test(text.slice(match.index + 1));
// "24 Caprices for Solo Violin, op. 1 no. 3 in E minor": a piece titled with
// the name and opus of its set.
const PIECE_OF_SET = /^(.+?),?\s+(op\.?\s*\d+[a-z]?)[,\s/]+(?:no\.?|nr\.?|n°)\s*(\d+)(?:[.,]?\s+(.+))?$/i;
const setName = (title) => words(title).replace(/^\d+ /, "").replace(/ op \d+[a-z]?\b.*$/, "");
// Another catalogue's number after a work's own: "MWV Q27", "RV 356". A
// piece's "No. 1" in a set stays with the movement.
const CATALOGUE_PART = /^(?!(?:no|nr)\b)[A-Z]{1,5}\.?\s*[A-Z]?\d+[a-z]?$/i;
function stripWorkPrefixOnce(title, workTitle) {
  const text = clean(title);
  const piece = text.match(PIECE_OF_SET);
  const opus = piece && words(piece[2]).replace(/^op(\d)/, "op $1");
  if (piece && setName(piece[1]) === setName(workTitle) && new RegExp(`\\b${opus}\\b(?! no \\d)`).test(words(workTitle))) return clean(`No. ${piece[3]} ${piece[4] || ""}`);
  const separators = [...text.matchAll(SEPARATOR)].filter((match) => !insideNumber(text, match));
  const tailAt = (match) => clean(text.slice(match.index + match[0].length));
  // A numbered movement starts the movement part: "…: I. Allegro".
  for (const match of separators) {
    const tail = tailAt(match);
    if (tail && MOVEMENT_PREFIX.test(tail)) return tail;
  }
  const workWords = words(workTitle);
  const workCatalogue = catalogueNumber(workTitle).toLowerCase();
  // "Winterreise, D. 911, II. Die Wetterfahne" under "Winterreise, D. 911".
  const comma = splitTitle(text);
  if (comma.head && text.startsWith(`${comma.head},`) &&
    ((workWords && words(comma.head) === workWords) || (workCatalogue && catalogueNumber(comma.head).toLowerCase() === workCatalogue)))
    return comma.tail;
  // "Sonata No.1 in B Flat Major for cello & piano, Op.45, MWV Q27, Andante"
  // under "Cello Sonata no. 1 in B-flat major, op. 45": the work up to its
  // catalogue number, any further numbers, then the movement.
  // Only a title with no other separator: a colon says where the work ends.
  if (workCatalogue && !separators.length) {
    const parts = text.split(/,\s+/);
    const at = parts.findIndex((_, i) => catalogueNumber(parts.slice(0, i + 1).join(", ")).toLowerCase() === workCatalogue);
    let end = at + 1;
    while (at >= 0 && end < parts.length && CATALOGUE_PART.test(parts[end])) end++;
    const tail = at >= 0 ? clean(parts.slice(end).join(", ")) : "";
    // "Auf Flügeln des Gesanges, Op.34, No.2" is a piece named in full.
    // A comma inside a quotation or a bracket ("BWV 650 \"Kommst du nun,
    // Jesu…\"", "K. 371 (… Marie Rolf, orch. E. Smith)") divides nothing.
    if (tail && !catalogueNumber(tail) && !/^(?:no|nr|n°)\.?\s*\d+[a-z]?$/i.test(tail) && !/["“”„«»()[\]]/.test(tail)) return tail;
  }
  // "Iberia, T. 105 / Book 4" names "Iberia, B. 47": same name before the comma.
  const workName = words(String(workTitle).split(",")[0]);
  for (const match of separators) {
    const head = text.slice(0, match.index);
    const tail = tailAt(match);
    const headWords = words(head);
    const namesWork =
      (workWords && (headWords === workWords || headWords.startsWith(`${workWords} `) || workWords.startsWith(`${headWords} `))) ||
      (workCatalogue && catalogueNumber(head).toLowerCase() === workCatalogue) ||
      (workName.length >= 4 && words(head.split(",")[0]) === workName);
    if (!tail || !namesWork) continue;
    return clean(tail.match(NICKNAME)?.[1] ?? tail);
  }
  // A numbered piece of a set, named in full: "24 Préludes, op. 28 no. 6 in
  // B minor" under "24 Préludes, op. 28" reads "No. 6 in B minor".
  const set = clean(workTitle);
  // Only a set named in the plural: "Metamorphosis No. 1" is its own name.
  const rest =
    set && NUMBERED_SET.test(set) && normalized(text).startsWith(normalized(set))
      ? text.slice(set.length).match(/^[,\s]+(no\.?\s*\d+\b.*)$/i)
      : null;
  if (rest) return rest[1].charAt(0).toUpperCase() + rest[1].slice(1);
  return text;
}

export function resolvedName(catalogue, id, field) {
  const row = prepareOnce(
    catalogue.db,
    `SELECT a.value FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id
     WHERE f.target_id=? AND f.field=?`,
  ).get(id, field);
  return row ? JSON.parse(row.value) : null;
}
function composerNames(catalogue, work) {
  return prepareOnce(
    catalogue.db,
    `SELECT c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id
     WHERE c.target_id=? AND c.role='composer' AND c.state='active' AND e.deleted_at IS NULL ORDER BY c.position`,
  )
    .all(work)
    .map((row) => resolvedName(catalogue, row.id, "name"))
    .filter((name) => typeof name === "string" && name.trim());
}

// Live works an admin is probably about to duplicate: the same title or
// catalogue number under the same composers (any composer when none is given).
export function similarWorks(catalogue, title, composers = []) {
  const subject = (key) => JSON.parse(key)[1];
  const wanted = workKey(title, composers);
  const named = composers.map(words).filter(Boolean).length > 0;
  const people = (key) => JSON.parse(key)[0].join("|");
  // The title with its key and catalogue number dropped, so "Symphony No.5"
  // and "Symphony No. 5 in C minor, Op. 67" read alike.
  const bare = (text) =>
    words(text).replace(KEY_PHRASE, " ").replace(new RegExp(CATALOGUE.source, "g"), " ").replace(/\s+/g, " ").trim();
  return catalogue.db
    .prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL ORDER BY created_at,id")
    .all()
    .map((row) => row.id)
    .filter((id) => {
      const existing = resolvedName(catalogue, id, "title");
      if (typeof existing !== "string" || !existing.trim()) return false;
      const key = workKey(existing, composerNames(catalogue, id));
      if (named && people(key) !== people(wanted)) return false;
      if (named ? key === wanted : subject(key) === subject(wanted)) return true;
      return bare(existing) !== "" && bare(existing) === bare(title);
    });
}

// One field of every live entity of a kind, by ID.
const namesOfAll = (catalogue, kind, field) =>
  new Map(
    prepareOnce(
      catalogue.db,
      `SELECT e.id,a.value FROM entity e JOIN field_resolution f ON f.target_id=e.id AND f.field=? JOIN assertion a ON a.id=f.assertion_id
       WHERE e.kind=? AND e.deleted_at IS NULL`,
    )
      .all(field, kind)
      .map((row) => [row.id, JSON.parse(row.value)]),
  );

// Index existing works and composers once per pass, so manual works the admin
// created also absorb matching albums.
export function catalogueIndex(catalogue) {
  const works = new Map(),
    aliases = new Map();
  const titles = namesOfAll(catalogue, "work", "title");
  const otherTitles = namesOfAll(catalogue, "work", "aliases");
  const names = namesOfAll(catalogue, "person", "name");
  for (const [id, name] of namesOfAll(catalogue, "ensemble", "name")) names.set(id, name);
  const wrote = Map.groupBy(
    prepareOnce(
      catalogue.db,
      `SELECT c.target_id AS work,c.contributor_id AS id FROM credit c JOIN entity e ON e.id=c.contributor_id
       WHERE c.role='composer' AND c.state='active' AND e.deleted_at IS NULL ORDER BY c.position`,
    ).all(),
    (row) => row.work,
  );
  for (const { id } of prepareOnce(catalogue.db, "SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all()) {
    const title = titles.get(id);
    const composers = (wrote.get(id) || []).map((row) => names.get(row.id)).filter((name) => typeof name === "string" && name.trim());
    if (typeof title !== "string" || !composers.length) continue;
    const key = workKey(title, composers);
    works.set(key, [...(works.get(key) || []), id]);
    // Other names of the work (MusicBrainz aliases), for lookups only.
    const other = otherTitles.get(id);
    for (const alias of Array.isArray(other) ? other : []) {
      const aliasKey = workKey(String(alias), composers);
      if (aliasKey !== key) aliases.set(aliasKey, [...new Set([...(aliases.get(aliasKey) || []), id])]);
    }
  }
  return { works, aliases, people: composerPeople(catalogue) };
}

// Every person by name and alias. A composer and a performer of the same
// name, with no conflicting ID, are one person: Rachmaninoff at the piano is
// Rachmaninoff the composer.
function composerPeople(catalogue) {
  const people = new Map();
  const named = namesOfAll(catalogue, "person", "name");
  const others = namesOfAll(catalogue, "person", "aliases");
  for (const { id } of prepareOnce(catalogue.db, "SELECT id FROM entity WHERE kind='person' AND deleted_at IS NULL ORDER BY created_at,id").all()) {
    const name = named.get(id);
    if (typeof name !== "string" || !words(name)) continue;
    const other = others.get(id);
    const names = [name, ...(Array.isArray(other) ? other : []),
      ...prepareOnce(catalogue.db, "SELECT text FROM alias WHERE entity_id=?").all(id).map((a) => a.text)];
    for (const spelling of names) {
      const key = words(String(spelling));
      if (key) people.set(key, [...new Set([...(people.get(key) || []), id])]);
    }
  }
  return people;
}

const artistIdOf = (catalogue, person) =>
  catalogue.db
    .prepare("SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active'")
    .get(person)?.record_id;
// Only an unambiguous spelling may redirect a composer. Provider IDs take priority.
function canonicalComposers(catalogue, index, names, ids = {}) {
  return names.map((name) => {
    const mbid = ids?.[name];
    const known = mbid && catalogue.db.prepare(`SELECT x.entity_id FROM external_identity x
      JOIN entity e ON e.id=x.entity_id WHERE x.provider='musicbrainz' AND x.record_kind='artist'
      AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL`).get(mbid)?.entity_id;
    const matches = index.people.get(words(name)) || [];
    const named = matches.length === 1 ? matches[0] : null;
    const held = named && artistIdOf(catalogue, named);
    const spelled = !known && !matches.length ? composerSpelledAs(catalogue, name) : null;
    const person = known || (named && (!mbid || !held || held === mbid) ? named : null) || (spelled && (!mbid || !artistIdOf(catalogue, spelled) || artistIdOf(catalogue, spelled) === mbid) ? spelled : null);
    return person ? resolvedName(catalogue, person, "name") || name : name;
  });
}

// Two spellings of one composer's name: the same surname as transliterations
// write it (Rachmaninov and Rachmaninoff, Tchaikovsky and Tschaikowsky), no
// generation that differs ("Johann Strauss II"), and given names that agree
// letter by letter where both have one (Pyotr and Peter Ilyich agree; Johann
// Sebastian and Johann Christian don't). A bare surname ("Chopin") agrees
// with any; callers take it only where it fits one composer.
const GENERATION = /^(?:i{1,3}|iv|jr|sr|junior|senior)$/;
function nameParts(name) {
  const parts = words(name).split(" ").filter(Boolean);
  const generation = parts.length > 1 && GENERATION.test(parts.at(-1)) ? parts.pop() : "";
  const surname = parts.pop() || "";
  return { surname: skeleton(surname) || surname, generation, given: parts };
}
// Transliterations too far apart to spell alike.
const GIVEN_ALIASES = [["peter", "pyotr", "piotr", "petr"]];
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// Two given names that may be one name: a close spelling (Ilyich, Ilich;
// Frédéric, Fryderyk) or a known transliteration. An initial is never
// enough: J.S. could be any Bach.
function givenAgree(u, v) {
  if (u === v) return true;
  if (u.length === 1 || v.length === 1) return false;
  if (GIVEN_ALIASES.some((names) => names.includes(u) && names.includes(v))) return true;
  const a = skeleton(u) || u,
    b = skeleton(v) || v;
  return a[0] === b[0] && distance(a, b) <= Math.min(2, Math.floor(Math.min(a.length, b.length) / 3));
}
export function spellingsAgree(a, b) {
  const x = nameParts(a),
    y = nameParts(b);
  if (!x.surname || x.surname !== y.surname || x.generation !== y.generation) return false;
  if (!x.given.length || !y.given.length) return true;
  // One given name against several is set against the first (Pyotr, Peter
  // Ilich); otherwise every given name both spell must agree, so Johann
  // Christoph Friedrich is not Johann Christian.
  const shorter = Math.min(x.given.length, y.given.length);
  return x.given.slice(0, shorter).every((word, i) => givenAgree(word, y.given[i]));
}
export const bareSurname = (name) => !nameParts(name).given.length;

// The one composer another spelling of `name` names, or null.
function composerSpelledAs(catalogue, name) {
  const found = catalogue.db
    .prepare(
      `SELECT DISTINCT e.id FROM entity e JOIN credit k ON k.contributor_id=e.id AND k.role='composer' AND k.state='active'
       WHERE e.kind='person' AND e.deleted_at IS NULL`,
    )
    .all()
    .map((row) => row.id)
    .filter((id) => {
      const other = resolvedName(catalogue, id, "name");
      return typeof other === "string" && words(other) !== words(name) && spellingsAgree(other, name);
    });
  return found.length === 1 ? found[0] : null;
}

function composerEntity(catalogue, metadata, index, name, mbid = null) {
  const key = words(name);
  if (mbid) {
    // A verified MusicBrainz composer wins over any name match.
    const known = catalogue.db
      .prepare(
        `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
         WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL`,
      )
      .get(mbid)?.entity_id;
    if (known) return known;
    // The one person with this name gains the ID, unless they carry another.
    const sameName = index.people.get(key) || [];
    const named = sameName.filter((id) => !artistIdOf(catalogue, id));
    const person = named.length === 1 ? named[0] : catalogue.createEntity("person", { roles: ["composer"] });
    if (person !== named[0]) {
      metadata.derived(person, "name", name);
      index.people.set(key, [...sameName, person]);
    }
    catalogue.externalIdentity(person, "musicbrainz", "artist", mbid, { evidence: { source: "work-composer" } });
    return person;
  }
  const existing = index.people.get(key) || [];
  // Reuse a composer only when exactly one person has this name. When
  // several share it, nobody is chosen and nobody new is made (review L12:
  // each match used to add another); the caller asks an admin.
  if (existing.length === 1) return existing[0];
  if (existing.length > 1) return null;
  // Another spelling of one composer the catalogue has: that composer, who
  // keeps this spelling as an alias.
  const spelled = composerSpelledAs(catalogue, name);
  if (spelled) {
    catalogue.alias(spelled, name);
    index.people.set(key, [spelled]);
    return spelled;
  }
  const person = catalogue.createEntity("person", { roles: ["composer"] });
  metadata.derived(person, "name", name);
  index.people.set(key, [...existing, person]);
  return person;
}

// Two movement titles with a word in common beyond numbers, keys and the
// smallest words, whose numbers, where both give some, share one ("Var. 1.
// a 1 Clav." and "II. Variatio 1 a 1 clav."; not "II. Allemande" and "I.
// Prélude", nor "No. 2 in B-flat minor" and "No. 3 in C-sharp minor").
const ROMAN_WORD = /^[ivxlc]+$/;
const KEY_WORDS = new Set(["major", "minor", "flat", "sharp", "dur", "moll", "majeur", "mineur", "maggiore", "minore", "the", "and", "from", "for", "with"]);
function sharesWord(a, b) {
  const tokens = (title) => words(title).split(" ").filter(Boolean);
  const significant = (title) =>
    new Set(tokens(title).filter((word) => word.length > 2 && !/^\d+$/.test(word) && !ROMAN_WORD.test(word) && !KEY_WORDS.has(word)));
  const numbers = (title) =>
    new Set(tokens(title).flatMap((word) => (/^\d+$/.test(word) ? [Number(word)] : ROMAN_WORD.test(word) ? [romanValue(word)] : [])));
  const left = significant(a);
  if (![...significant(b)].some((word) => left.has(word))) return false;
  const [x, y] = [numbers(a), numbers(b)];
  return !x.size || !y.size || [...x].some((n) => y.has(n));
}

export function workMovements(catalogue, work) {
  return prepareOnce(
    catalogue.db,
    `SELECT r.target_id AS id,r.position FROM relation r JOIN entity e ON e.id=r.target_id
     WHERE r.kind='movement' AND r.source_id=? AND e.deleted_at IS NULL ORDER BY r.position`,
  )
    .all(work)
    .map((row) => {
      const title = resolvedName(catalogue, row.id, "title") || "";
      return { ...row, title, ...movementParts(title) };
    });
}

// The number of a piece within its set, when the title gives one: "No. 3.
// Allegro vivace", "Allegro agitato in C minor, no. 1", or the set's own
// catalogue number with the piece after it ("Prelude, Op. 32, No. 3" in
// "13 Preludes, op. 32"). Null for an ordinary "II. Andante".
function pieceNumber(title, setSubject) {
  const parts = movementParts(title);
  if (parts.piece) return parts.index;
  const trailing = clean(title).match(/(?:^|[\s,])(?:no\.?|nr\.?|n°)\s*(\d+)\s*$/i);
  if (trailing) return Number(trailing[1]);
  const subject = catalogueSubject(title);
  if (setSubject && subject.startsWith(`${setSubject}:`)) {
    const rest = subject.slice(setSubject.length + 1);
    if (/^\d+$/.test(rest)) return Number(rest);
  }
  return null;
}
// A movement's number as a piece of its set: its own piece number, or, in a
// set whose movements are numbered "IV. Sonetto 47", that number.
const movementPiece = (movement, setSubject) => pieceNumber(movement.title || "", setSubject) ?? movement.index ?? null;

// Two names that differ only by an abbreviation written with a full stop:
// "Dr. Gradus ad Parnassum" and "Doctor Gradus ad Parnassum". Every other
// word is the same, and the short form keeps the long one's first and last
// letters, in order ("Dr." for Doctor, "St." for Saint).
function abbreviates(short, long) {
  if (short.length < 2 || short.length >= long.length || short[0] !== long[0] || short.at(-1) !== long.at(-1)) return false;
  let at = 0;
  for (const letter of long) if (letter === short[at]) at++;
  return at === short.length;
}
function sameNameAbbreviated(a, b) {
  const tokens = (text) =>
    normalized(text)
      .replace(/^(?:[ivxlc]+|\d+)[.)]\s+/, "")
      .replace(/[^\p{L}\p{N}.]+/gu, " ")
      .trim()
      .split(" ")
      .filter(Boolean);
  const [x, y] = [tokens(a), tokens(b)];
  if (!x.length || x.length !== y.length) return false;
  let abbreviated = 0;
  for (let i = 0; i < x.length; i++) {
    const [p, q] = [x[i].replace(/\.$/, ""), y[i].replace(/\.$/, "")];
    if (p === q) continue;
    const shortened = x[i].endsWith(".") ? abbreviates(p, q) : y[i].endsWith(".") ? abbreviates(q, p) : false;
    if (!shortened) return false;
    abbreviated++;
  }
  return abbreviated > 0;
}

// A track's movement on a work, from its name, its abbreviated name or its
// number as a piece of the set. Null unless exactly one movement fits.
// A work can have the same tempo twice: a "I. Allegro" is not its "III.
// Allegro". Editions may number one named piece differently.
const BARE_TEMPO = /^(?:(?:molto|poco|piu|un poco) )?(?:allegro|allegretto|andante|andantino|adagio|adagietto|largo|larghetto|lento|grave|presto|prestissimo|vivace|vivo|moderato|menuet|menuett?o|minuet|scherzo|finale|rondo)\b/;
const otherTempo = (m, parts) => Boolean(parts.index && m.index && m.index !== parts.index && !m.piece && !parts.piece && BARE_TEMPO.test(parts.text));
function namedMovement(movements, title, used, setSubject) {
  const parts = movementParts(title);
  const { text } = parts;
  const free = movements.filter((m) => !used.has(m.id) && !otherTempo(m, parts));
  let found = free.filter((m) => m.text && m.text === text);
  if (found.length !== 1) found = free.filter((m) => m.title && sameNameAbbreviated(m.title, title));
  // A variation is its number, whatever words follow: "Variation 3" is
  // "Variatio 3 a 1 Clav.", never "Variations 1-3".
  if (found.length !== 1) {
    const wanted = asVariation(title);
    if (wanted.variation && wanted.number) {
      found = free.filter((m) => {
        const own = asVariation(m.title || "");
        return own.variation && own.number === wanted.number;
      });
      if (found.length === 1) return found[0];
    }
  }
  if (found.length !== 1) {
    const piece = pieceNumber(title, setSubject);
    found = piece == null ? [] : free.filter((m) => movementPiece(m, setSubject) === piece);
  }
  return found.length === 1 ? found[0] : null;
}

// A title naming several sections of a work, each its own movement:
// "Theme: L'istesso tempo / II. L'istesso tempo / III. L'istesso tempo",
// "XIII. Agitato / Intermezzo: A tempo rubato". Only when every part starts
// as a section does (a number, a variation, theme, coda, intermezzo,
// introduction), so "Return Home / Heimkehr" stays one song.
const SECTION_START = /^(?:(?:[ivxlc]+|\d+)[a-d]?[.)]\s|(?:var(?:iation|iatio|iazione)?\.?|theme|thema|tema|coda|intermezzo|introduction|introduzione)(?![\p{L}]))/iu;
// A range or list of variations is one section per variation: "Variations
// 1-3", "Vars. 4–6", "Variations 1 and 2", "Theme and Var. 1". A list splits
// only when every piece is a section or a number after a variation, so
// "Allegro, ma non troppo" stays whole.
const VAR_WORD = "var(?:iations|iationen|iation|iatio|iazioni|iazione|s)?\\.?";
const VAR_NUM = "(?:\\d+|[ivxlc]+)";
const VAR_RANGE = new RegExp(`^${VAR_WORD}\\s*(?:(?:nos?|nr)\\.?\\s*)?(${VAR_NUM})\\s*[-–—]\\s*(${VAR_NUM})$`, "iu");
const VAR_ONE = new RegExp(`^${VAR_WORD}\\s*(?:(?:nos?|nr)\\.?\\s*)?(${VAR_NUM})$`, "iu");
const numberOf = (text) => (/^\d+$/.test(text) ? Number(text) : romanValue(text.toLowerCase()));
function expandSection(part) {
  const range = part.match(VAR_RANGE);
  if (range) {
    const [from, to] = [numberOf(range[1]), numberOf(range[2])];
    if (from && to && to > from && to - from < 40) return Array.from({ length: to - from + 1 }, (_, i) => `Variation ${from + i}`);
  }
  const pieces = part.split(/\s*,\s*|\s+(?:&|and|und|et)\s+/i).map(clean).filter(Boolean);
  if (pieces.length < 2) return [part];
  const out = [];
  let afterVariation = false;
  for (const piece of pieces) {
    const one = piece.match(VAR_ONE);
    if (one && numberOf(one[1])) (out.push(`Variation ${numberOf(one[1])}`), (afterVariation = true));
    else if (afterVariation && /^(?:\d+|[ivxlc]+)$/i.test(piece) && numberOf(piece)) out.push(`Variation ${numberOf(piece)}`);
    else if (SECTION_START.test(piece)) (out.push(piece), (afterVariation = false));
    else return [part];
  }
  return out;
}
const rawSections = (title) =>
  clean(title)
    .split(/\s+\/\s+|\s+[–—-]\s+(?=var(?:iation|iatio|iazione)?\.?\s|(?:theme|thema|tema|coda)(?![\p{L}]))/iu)
    .flatMap(expandSection);
export function sectionTitles(title) {
  const parts = rawSections(title);
  return parts.length > 1 && parts.every((part) => SECTION_START.test(part)) ? parts : [clean(title)];
}
const combined = (movement) => sectionTitles(movement.title || "").length > 1;

// A movement that names several sections ("Theme: L'istesso tempo / II.
// L'istesso tempo / III. L'istesso tempo", from an album that gave them one
// track) and an album that gives each section, or a run of them, its own
// track. Tema, Thema and Theme are alike. A section either side calls a
// variation ("Variation 12: Tempo di minuetto", "Variation No. 12") is that
// variation whatever tempo words follow ("XII. Tempo di menuetto"); other
// numbered sections need the same number and words.
const VARIATION = /^(?:var(?:iation|iatio|iazione)?s?|variazioni|variationen)\s+(?:(?:no|nr|n)\s+)?(?=\d|[ivxlc]+\b)/;
function sectionParts(section) {
  let value = words(section).replace(/\b(?:tema|thema)\b/g, "theme");
  const variation = VARIATION.test(value);
  value = value.replace(VARIATION, "");
  const numbered = value.match(/^(\d+|[ivxlc]+)(?:\s+(.*))?$/);
  const number = numbered ? (/^\d+$/.test(numbered[1]) ? Number(numbered[1]) : romanValue(numbered[1])) : null;
  return number ? { number, variation, text: (numbered[2] || "").trim() } : { number: null, variation, text: value.trim() };
}
const sameSection = (a, b) =>
  a.number != null || b.number != null
    ? a.number === b.number && (a.variation || b.variation || a.text === b.text)
    : a.text === b.text;
// A track's sections: "Introduction. Allegro vivace - Variation No. 1
// (Precedente)" is two.
const trackSections = (text) => sectionTitles(text).map(sectionParts);
function mapBySections(movements, tracks) {
  if (!movements.some(combined)) return null;
  const sections = movements.map((m) => sectionTitles(m.title || "").map(sectionParts));
  const result = [];
  let at = 0,
    offset = 0;
  for (const track of tracks) {
    const wanted = trackSections(track.movementTitle);
    let hit = null;
    // The next sections in order, within one movement; earlier sections an
    // album leaves out are skipped, never revisited.
    for (let m = at; m < movements.length && !hit; m++)
      for (let from = m === at ? offset : 0; from + wanted.length <= sections[m].length && !hit; from++)
        if (wanted.every((section, i) => sameSection(sections[m][from + i], section))) hit = { m, to: from + wanted.length };
    if (!hit) return null;
    result.push(movements[hit.m].id);
    [at, offset] = hit.to === sections[hit.m].length ? [hit.m + 1, 0] : [hit.m, hit.to];
  }
  return result;
}

// Map an album's tracks to an existing work's movements: by title, then by
// numbered prefix, then by order when the counts agree. Null when unsure.
// `setSubject` is the work's catalogue identity, for pieces numbered within it.
// With `sections`, a track naming several sections ("Theme: L'istesso tempo
// / II. L'istesso tempo") maps to each of them: its entry is then a list.
export function mapToMovements(movements, tracks, { setSubject = "", sections = false } = {}) {
  if (!sections || !tracks.some((track) => sectionTitles(track.movementTitle).length > 1)) return mapEach(movements, tracks, setSubject);
  const owners = [],
    parts = [];
  tracks.forEach((track, i) =>
    sectionTitles(track.movementTitle).forEach((movementTitle) => {
      owners.push(i);
      parts.push({ ...track, movementTitle });
    }),
  );
  const mapped = mapEach(movements, parts, setSubject);
  if (!mapped) return null;
  const result = tracks.map(() => []);
  mapped.forEach((id, i) => result[owners[i]].push(id));
  return result.map((ids) => (ids.length === 1 ? ids[0] : [...new Set(ids)].length === 1 ? ids[0] : ids));
}
// "Variation 12: Tempo di minuetto", "Variation No. 10 L'istesso tempo" and
// "XII. Tempo di menuetto" are variation twelve and ten whatever tempo words
// follow; "Tema" and "Thema" are "Theme".
const VARIATION_TITLE = /^var(?:iation|iatio|iazione)?\.?\s*(?:(?:no|nr|n)\.?\s*)?(\d+|[ivxlc]+)(?![\p{L}\d])[\s:.,]*(.*)$/iu;
function asVariation(title) {
  const text = clean(title).replace(/^(?:tema|thema)(?![\p{L}])/iu, "Theme");
  const variation = text.match(VARIATION_TITLE);
  return variation ? { title: `${variation[1]}. ${variation[2]}`, variation: true, number: numberOf(variation[1]) } : { title: text, variation: false };
}
function mapEach(rawMovements, rawTracks, setSubject) {
  const movements = rawMovements.map((m) => {
    const { title, variation, number } = asVariation(m.title || "");
    // A bare "Variation 3" has its number too.
    return variation || title !== clean(m.title) ? { ...m, ...movementParts(title), ...(variation && number && { index: number }), variation } : m;
  });
  const tracks = rawTracks.map((track) => {
    const { title, variation, number } = asVariation(track.movementTitle || "");
    return { ...track, movementTitle: title, variation, variationNumber: variation ? number : null };
  });
  const used = new Set(),
    result = [];
  const firstWord = (text) => text.split(" ")[0];
  let previous = null;
  for (const track of tracks) {
    const parts = movementParts(track.movementTitle);
    if (track.variationNumber) parts.index = track.variationNumber;
    let found = movements.filter(
      (m) => !used.has(m.id) && m.text && m.text === parts.text && !otherTempo(m, parts),
    );
    // A movement split over two tracks ("IV. Presto", then "IV. O Freunde…")
    // is one movement in both, unless the second names another movement
    // ("XVIa. Valse allemande", "XVIb. Paganini").
    if (previous && parts.index && parts.index === previous.index && found.length !== 1) {
      result.push(previous.id);
      continue;
    }
    // A piece numbered within its set ("No. 3", "Op. 32, No. 3") or an
    // abbreviated name ("Dr. Gradus").
    if (found.length !== 1) {
      const named = namedMovement(movements, track.movementTitle, used, setSubject);
      if (named) found = [named];
    }
    // A named section ("Theme", "Aria", "Fuga") is the earliest free movement
    // of that name, with or without the words after it: "Tema. L'istesso
    // tempo" is "Theme", "Fuga" is "Fugue", "Aria" is "Aria da capo".
    if (found.length !== 1 && !parts.index && parts.text) {
      const key = (text) => firstWord(text).replace(/^fug(?:a|e)$/, "fugue");
      if (/^(?:theme|introduction|introduzione|coda|finale|aria|fugue|intermezzo)$/.test(key(parts.text))) {
        const near = movements.filter(
          (m) => !used.has(m.id) && m.text && !m.index && key(m.text) === key(parts.text) &&
            (m.text === parts.text || firstWord(m.text) !== firstWord(parts.text) || m.text.startsWith(`${parts.text} `) || parts.text.startsWith(`${m.text} `)),
        );
        if (near.length) found = [near[0]];
      }
    }
    // A variation's number is its index alone, never a position.
    const variation = track.variation || movements.some((m) => m.variation);
    if (found.length !== 1 && parts.index)
      found = movements.filter(
        (m) =>
          !used.has(m.id) &&
          Boolean(m.piece) === Boolean(parts.piece) &&
          (parts.piece || variation ? m.index : (m.index ?? m.position)) === parts.index,
      );
    // A number gives way only to a name the work holds elsewhere: an
    // arrangement's "2. Gavotte" is the partita's "Gavotte en rondeau", not
    // its "II. Loure". A different tempo ("III. Scherzo" for "III. Allegro")
    // is still the third movement.
    if (
      found.length === 1 &&
      !variation &&
      found[0].text &&
      parts.text &&
      firstWord(found[0].text) !== firstWord(parts.text) &&
      movements.some((m) => m.id !== found[0].id && m.text && firstWord(m.text) === firstWord(parts.text))
    )
      found = [];
    // An edition that numbers one piece differently (Carnaval with or
    // without its "Sphinxes"): the movement one number away that the track
    // names by its whole name ("XVIII. Aveu. Passionato" for "XIX. Aveu").
    if (found.length !== 1 && parts.index && parts.text) {
      const shifted = movements.filter(
        (m) =>
          !used.has(m.id) &&
          m.text &&
          (parts.text === m.text || parts.text.startsWith(`${m.text} `)) &&
          Math.abs((m.index ?? m.position) - parts.index) === 1,
      );
      if (shifted.length === 1) found = shifted;
    }
    if (found.length !== 1) {
      result.push(null);
      previous = null;
      continue;
    }
    used.add(found[0].id);
    result.push(found[0].id);
    previous = { id: found[0].id, index: parts.index };
  }
  // One track between two the work places a movement apart takes the one
  // free movement between them ("Pantalon et Colombine" for "Columbine").
  const at = new Map(movements.map((m, i) => [m.id, i]));
  for (let i = 1; i < result.length - 1; i++) {
    if (result[i] || !result[i - 1] || !result[i + 1]) continue;
    const [before, after] = [at.get(result[i - 1]), at.get(result[i + 1])];
    if (after - before === 2 && !used.has(movements[before + 1].id)) {
      result[i] = movements[before + 1].id;
      used.add(result[i]);
    }
  }
  if (result.every(Boolean)) return result;
  if (movements.length === tracks.length && inOrder(movements, tracks)) return movements.map((m) => m.id);
  return mapBySections(rawMovements, rawTracks);
}

// A variation set whose titles don't all map ("Variation 20" of a work whose
// list leaves it out): each variation on the movement of its number, the
// theme on the theme, and only the rest on no movement (null). A numeral
// that steps back ("XII." after "XXI.") is a typo for the next one. Null
// when most tracks aren't variations the work has.
function mapVariations(movements, tracks) {
  if (movements.length < 6 || movements.some(combined)) return null;
  const nameOf = (title) => movementParts(title).text.split(" ")[0];
  const free = new Map(),
    named = new Map();
  let last = 0;
  for (const m of movements) {
    const { title, number } = asVariation(m.title || "");
    let n = number || movementParts(title).index;
    if (!n) {
      if (!named.has(nameOf(title))) named.set(nameOf(title), m.id);
      continue;
    }
    if (n <= last) n = last + 1;
    last = n;
    free.set(n, m.id);
  }
  let placed = 0,
    variations = 0;
  const mapped = tracks.map((track) => {
    const parts = sectionTitles(track.movementTitle || "").map(asVariation);
    if (parts.some((part) => part.variation)) variations++;
    const ids = parts.flatMap((part) => {
      const [from, key] = part.variation ? [free, part.number] : [named, nameOf(part.title)];
      const id = from.get(key);
      from.delete(key);
      return id ? [id] : [];
    });
    if (ids.length) placed++;
    return ids.length > 1 ? ids : (ids[0] ?? null);
  });
  return variations >= 3 && variations * 2 >= tracks.length && placed * 3 >= tracks.length * 2 ? mapped : null;
}

// As many tracks as movements lines them up in order only when no track says
// otherwise: its number is not its movement's, or its name is another
// movement's. Excerpts on two albums (Prélude, Sarabande, Gigue and then
// Allemande, Courante, Menuet) are never one another's movements.
function inOrder(movements, tracks) {
  const variation = tracks.some((track) => track.variation) || movements.some((m) => m.variation);
  return movements.every((m, i) => {
    const parts = movementParts(tracks[i].movementTitle);
    const number = parts.piece || variation ? m.index : (m.index ?? m.position);
    if (parts.index && parts.index !== number) return false;
    return !parts.text || !movements.some((other) => other.id !== m.id && other.text === parts.text);
  });
}

const albumOrder = (a, b) =>
  a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.id.localeCompare(b.id);

// Moves rows at or after `from` up one, through a gap, so unique positions
// never collide mid-update.
function shiftUp(catalogue, table, column, where, args, from, by = 1) {
  catalogue.db
    .prepare(`UPDATE ${table} SET ${column}=${column}+1000000 WHERE ${where} AND ${column}>=?`)
    .run(...args, from);
  catalogue.db
    .prepare(`UPDATE ${table} SET ${column}=${column}-${1000000 - by} WHERE ${where} AND ${column}>=1000000`)
    .run(...args);
}

// A work this album already has gains the album's other tracks of it, such
// as a theme or intermezzo an earlier pass left out. Each new movement goes
// right after the movement of the track before it on the album.
// A movement's own composers beyond the work's, such as Süßmayr on the
// Lacrimosa, stay on that movement's recording.
function creditMovementComposers(catalogue, metadata, index, recording, track, group) {
  const work = new Set(group.composers.map(normalized));
  (track.composers || [])
    .filter((name) => !work.has(normalized(name)))
    .forEach((name, i) => {
      const person = composerEntity(catalogue, metadata, index, name, group.composerIds?.[name]);
      // Several people have this name and nothing tells which wrote it:
      // no one is credited.
      if (!person) return;
      if (!catalogue.db.prepare("SELECT 1 FROM credit WHERE target_id=? AND contributor_id=? AND role='composer' AND state='active'").get(recording, person))
        catalogue.credit(recording, person, "composer", { position: i + 1 });
    });
}

function extendRealization(catalogue, group, actor, people) {
  const attached = group.tracks.filter((track) => track.attached);
  const found = catalogue.db
    .prepare(
      `SELECT DISTINCT i.realization_id AS id,r.work_id,r.performance_work_id FROM realization_item i
       JOIN segment s ON s.id=i.segment_id JOIN realization r ON r.id=i.realization_id
       WHERE s.track_link_id IN (${attached.map(() => "?").join(",")})`,
    )
    .all(...attached.map((track) => track.id));
  // The album has several recordings of it (scenes of the Ring by several
  // casts): what is left is one of its own, once nothing more will be learned.
  const rest = group.tracks.filter((track) => !track.attached && !trackUnassignedByAdmin(catalogue, track.id));
  if (found.length > 1 && rest.length && rest.every((track) => track.settled))
    return createGroup(catalogue, { ...group, key: JSON.stringify([...JSON.parse(group.key), "rest"]), legacyKey: null, spellingKeys: [], tracks: rest, lone: rest.length === 1 }, actor, people);
  if (found.length !== 1) return false;
  const [realization] = found;
  const metadata = new Metadata(catalogue);
  return transaction(catalogue.db, () => {
    const workTitle = resolvedName(catalogue, realization.work_id, "title") || group.work;
    const performance = catalogue.db
      .prepare("SELECT source_id FROM relation WHERE id=?")
      .get(realization.performance_work_id).source_id;
    const itemOf = catalogue.db.prepare(
      `SELECT i.movement_id,i.sequence FROM realization_item i JOIN segment s ON s.id=i.segment_id
       WHERE i.realization_id=? AND s.track_link_id=? ORDER BY i.sequence DESC`,
    );
    const ordered = [...group.tracks].sort(albumOrder);
    let added = 0;
    const held = new Set(
      catalogue.db.prepare("SELECT movement_id FROM realization_item WHERE realization_id=?").all(realization.id).map((row) => row.movement_id),
    );
    const pending = ordered.filter((track) => !track.attached && !trackUnassignedByAdmin(catalogue, track.id));
    if (!pending.length) return false;
    const eligible = new Set(pending.map((track) => track.id));
    const existingMovement = (section, used) => {
      const { variation, number } = asVariation(section);
      const parts = movementParts(section);
      const free = workMovements(catalogue, realization.work_id).filter((m) => !used.has(m.id));
      // A variation is its number, whatever tempo follows.
      if (variation) return free.find((m) => (asVariation(m.title || "").number ?? m.index) === number);
      const sameName = free.filter((m) => parts.text && m.text === parts.text);
      return sameName.length === 1 ? sameName[0] : sameName.find((m) => parts.index && (m.index ?? m.position) === parts.index);
    };
    const workIds = [realization.work_id, ...workMovements(catalogue, realization.work_id).map((m) => m.id)];
    if (pending.length && (editedInEditor(catalogue, workIds) || hasManualEdits(catalogue, workIds))) {
      // Check the whole extension before writing: a later unmatched section
      // must not leave earlier tracks attached or movement positions shifted.
      const reserved = new Set(held);
      for (const track of pending) {
        const named = movementTitle({ title: track.parsedTitle, work: track.evidence.hints?.work }, workTitle);
        for (const section of sectionTitles(named || "")) {
          const existing = existingMovement(section, reserved);
          // A work someone edited takes no movement it lacks: the tracks
          // stay as they are, on the album.
          if (!existing) return false;
          reserved.add(existing.id);
        }
      }
    }
    for (const [index, track] of ordered.entries()) {
      if (!eligible.has(track.id)) continue;
      const before = ordered
        .slice(0, index)
        .reverse()
        .map((other) => itemOf.get(realization.id, other.id))
        .find(Boolean);
      const named = movementTitle({ title: track.parsedTitle, work: track.evidence.hints?.work }, workTitle);
      // A track naming several sections ("XVI. Allegro vivace / XVII. Meno
      // mosso") takes a movement for each, in turn.
      let after = before?.movement_id || null;
      const movements = sectionTitles(named || "").map((section) => {
        // A movement the work has and this recording lacks ("Missing I.
        // Allegro vivace") takes the track when their names agree; the number
        // alone only settles which of two same-named movements it is.
        const existing = existingMovement(section, held);
        let movement = existing?.id;
        if (!movement) {
          const position = after
            ? catalogue.db
                .prepare("SELECT position FROM relation WHERE kind='movement' AND source_id=? AND target_id=?")
                .get(realization.work_id, after).position + 1
            : 1;
          shiftUp(catalogue, "relation", "position", "kind='movement' AND source_id=?", [realization.work_id], position);
          movement = catalogue.createEntity("movement");
          metadata.derived(movement, "title", section || `Movement ${position}`);
          catalogue.relate("movement", realization.work_id, movement, { position });
        }
        held.add(movement);
        after = movement;
        return movement;
      });
      const recording = catalogue.createEntity("recording", { durationMs: track.evidence.durationMs });
      metadata.derived(recording, "title", track.title);
      creditMovementComposers(catalogue, metadata, people, recording, track, group);
      catalogue.relate("recording_performance", recording, performance);
      const segment = catalogue.segment(track.id, { kind: "whole" });
      let sequence = before?.sequence || 0;
      shiftUp(catalogue, "realization_item", "sequence", "realization_id=?", [realization.id], sequence + 1, movements.length);
      movements.forEach((movement, j) => {
        const content = catalogue.recordingContent(recording, realization.performance_work_id, { movement, position: j + 1 });
        catalogue.segmentContent(segment, content);
        catalogue.realizationItem(realization.id, segment, { movement, sequence: ++sequence, intentionalOverlap: j > 0 });
      });
      track.attached = 1;
      added++;
    }
    catalogue.audit(
      "work.auto_match_extend",
      realization.work_id,
      { albumId: group.albumId, added, tracks: ordered.map((track) => track.id) },
      actor,
    );
    return added > 0;
  });
}

// A per-track removal holds until a newer explicit assignment of that track.
// A skipped mapping in an assignment form is not an assignment.
function trackUnassignedByAdmin(catalogue, track) {
  return catalogue.db.prepare(`SELECT a.action FROM audit_event a
    WHERE a.action IN ('editor.unassign-tracks','editor.assign-album')
      AND EXISTS (SELECT 1 FROM json_each(a.data, '$.values.tracks') t
        WHERE t.value=? AND (a.action='editor.unassign-tracks'
          OR coalesce(json_extract(a.data, '$.values.mapping[' || t.key || ']'), '') != ''))
    ORDER BY a.id DESC LIMIT 1`).get(track)?.action === "editor.unassign-tracks";
}

// The editor's latest word on this album and work, from its audit trail:
// Unassign holds until the admin assigns the album to the work again.
function unassignedByAdmin(catalogue, work, albumId) {
  return (
    catalogue.db
      .prepare(
        `SELECT action FROM audit_event WHERE target_id=? AND action IN ('editor.unassign-album','editor.assign-album')
         AND CAST(json_extract(data,'$.values.albumId') AS TEXT)=? ORDER BY id DESC LIMIT 1`,
      )
      .get(work, String(albumId))?.action === "editor.unassign-album"
  );
}

// This album made this piece under its 1.0.22 key, whose catalogue number
// had lost its suffix, and its tracks were taken out since. That holds only
// when the work it made has this exact number: one made under a sibling
// number ("Klavierstück, S189" for S189a) was the false join being undone.
function madeBeforeSuffixes(catalogue, group) {
  if (!group.legacyKey) return false;
  const made = existingIdentity(catalogue, "album-work", identity("album-work", group.legacyKey));
  if (!made) return false;
  const title = resolvedName(catalogue, made, "title");
  const wanted = group.catalogue ? `${group.work}, ${group.catalogue}` : group.work;
  return typeof title === "string" && catalogueSubject(title) === catalogueSubject(wanted);
}

// The part of a work a title names, or "" when it names the work alone.
export function partOf(title, workTitle, workTag = "") {
  const part = movementTitle({ title, work: workTag }, workTitle);
  return part !== clean(title) || MOVEMENT_PREFIX.test(part) || pieceNumber(title, catalogueSubject(workTitle)) != null ? part : "";
}
// Whether a title names a numbered part of a work: "III. Largo", but no bare
// tempo, nor a numbered piece named again: "No. 3 en do sostenido menor, Op.
// 39" is the Scherzo No. 3, Op. 39, itself.
export function numberedPart(title, workTitle, workTag) {
  const part = partOf(title, workTitle, workTag);
  const subject = catalogueSubject(workTitle);
  const { index, piece } = movementParts(part);
  const itself = piece && new RegExp(`\\bno ${index}\\b`).test(words(workTitle)) && catalogueSubject(part).startsWith(subject);
  return Boolean(part && (index || pieceNumber(part, subject)) && !itself);
}
// A track titled with the work and nothing more of it.
export const namesWhole = (hints, workTitle) => {
  const title = withoutComposer(hints.title, hints.composer);
  return Boolean(title) && !partOf(title, workTitle, hints.work) && !splitTitle(title).head && (sharesWord(title, workTitle) || words(title) === words(workTitle));
};
// Movements all numbered, one number each, that skip some.
export function listHasGaps(movements) {
  const numbers = movements.map((movement) => movement.index ?? movementParts(movement.title || "").index);
  if (!numbers.length || !numbers.every(Boolean)) return false;
  const distinct = new Set(numbers);
  return Math.max(...distinct) !== distinct.size || (movements.length === 1 && !pieceTitle(movements[0].title));
}
const pieceTitle = (title) => /^no\b/i.test(clean(title));
const OPENING = /^(?:introduction|introduzione|einleitung|prelude|preludio|vorspiel|prologue?|prologo)(?!\p{L})/iu;
const THEME = /^(?:tema|thema|theme|th[eè]me)(?!\p{L})/iu;
// The movement a track on its own names: by its words, or by its number and a
// word they share. Null when the work has none that is surely it.
function loneMovement(movements, track, setSubject, workTitle, listed = movements) {
  const title = clean(track.movementTitle) || stripWorkPrefix(track.title, workTitle);
  // A number both give and disagree on says these are two: "I. Allegro" is no
  // "III. Allegro".
  const own = movementParts(title).index;
  const all = movements;
  if (own) movements = movements.filter((m) => !m.index || m.index === own);
  if (!all.length || !title) return null;
  const named = namedMovement(movements, title, new Set(), setSubject);
  if (named) return named.id;
  const nameOf = (value) => movementParts(value || "").text;
  const themes = THEME.test(nameOf(title)) ? movements.filter((m) => THEME.test(nameOf(m.title))) : [];
  if (themes.length === 1) return themes[0].id;
  // "Introduction" is the first movement another release calls "Prelude".
  if (OPENING.test(nameOf(title)) && movements[0] === listed[0] && OPENING.test(nameOf(movements[0]?.title)) && movements.filter((m) => OPENING.test(nameOf(m.title))).length === 1) return movements[0].id;
  const { index, text } = movementParts(title);
  // Its very name, counted another way: "XV. The Great Gate of Kiev" where the
  // promenades have no number.
  const elsewhere = text.split(" ").length > 2 && !namesNothing(text) ? all.filter((m) => m.text === text) : [];
  if (elsewhere.length === 1) return elsewhere[0].id;
  const numbered = index ? movements.filter((m) => (m.index ?? m.position) === index && sharesWord(title, m.title)) : [];
  if (numbered.length === 1) return numbered[0].id;
  const within = movements.filter((m) => m.title && namesWithin(m.title, title, workTitle));
  return within.length === 1 ? within[0].id : null;
}
// The opus a numbered piece is of: "cat:op:23" for "Op. 23, No. 6".
const opusOf = (title) => catalogueSubject(title).match(/^(cat:op:\d+[a-z]?):\d+$/)?.[1] || null;
// The one work of the group's composer with a movement of its title.
function listingMovement(catalogue, group, index) {
  const people = [...new Set(group.composers.flatMap((name) => index.people.get(words(name)) || []))];
  if (people.length !== 1 || namesNothing(group.work)) return null;
  const wanted = words(group.work);
  const works = catalogue.db
    .prepare(
      `SELECT DISTINCT r.source_id AS work,a.value FROM credit k JOIN entity e ON e.id=k.target_id AND e.kind='work' AND e.deleted_at IS NULL
       JOIN relation r ON r.kind='movement' AND r.source_id=k.target_id JOIN field_resolution f ON f.target_id=r.target_id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id WHERE k.contributor_id=? AND k.role='composer' AND k.state='active'`,
    )
    .all(people[0])
    .filter((row) => movementParts(String(JSON.parse(row.value))).text === wanted);
  const found = [...new Set(works.map((row) => row.work))];
  return found.length === 1 ? found[0] : null;
}

function createGroup(catalogue, group, actor, index) {
  // A composer read from the artist field with nothing to back it up makes
  // no work: the tracks wait for MusicBrainz's identification instead.
  if (group.composerSource?.confidence === "medium") return false;
  if (group.tracks.some((track) => track.attached))
    return extendRealization(catalogue, group, actor, index);
  const metadata = new Metadata(catalogue);
  const recordId = identity("album-work", group.key);
  // This album made this piece before and its tracks were taken out: they
  // stay out. Unless the work that record is on has a number provably
  // another piece than this one (under the 1.0.22 stem key S121 and S121a
  // were one group, so S121's record sits on the S121a work the repair just
  // took it out of): that record was the false join, and is retired.
  const madeHere = existingIdentity(catalogue, "album-work", recordId);
  const wanted = catalogueSubject(group.catalogue ? `${group.work}, ${group.catalogue}` : group.work);
  const falseJoin = (work) => Boolean(wanted) && provablyDifferent(wanted, catalogueSubject(String(resolvedName(catalogue, work, "title") || "")));
  // Files replaced since (another copy, or another recording under the
  // same Aurral track) weren't taken out by anyone: the album makes the
  // piece again from its new files.
  const replacedHere = (work) =>
    !catalogue.db
      .prepare(
        `SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state='active'
         AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? LIMIT 1`,
      )
      .get(work, group.albumId) &&
    Boolean(
      catalogue.db
        .prepare(
          `SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
           JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state!='active'
           AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? LIMIT 1`,
        )
        .get(work, group.albumId),
    );
  if (madeHere && !falseJoin(madeHere) && !replacedHere(madeHere)) return false;
  if ((group.spellingKeys || []).some((key) => {
    const made = existingIdentity(catalogue, "album-work", identity("album-work", key));
    return made && !falseJoin(made);
  })) return false;
  if (madeBeforeSuffixes(catalogue, group)) return false;
  return transaction(catalogue.db, () => {
    if (madeHere)
      catalogue.db
        .prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='embedded-tags' AND record_kind='album-work' AND record_id=?")
        .run(madeHere, recordId);
    const ordered = group.tracks
      .sort(
        (a, b) =>
          a.discNumber - b.discNumber ||
          a.trackNumber - b.trackNumber ||
          a.id.localeCompare(b.id),
      )
      .map((track) => ({
        ...track,
        movementTitle: group.untitled ? null : fullerTitle(
          movementTitle({ title: track.parsedTitle, work: track.evidence.hints?.work }, group.work),
          track.providerMovement ? stripWorkPrefix(track.providerMovement, group.work) : null,
        ),
      }));
    const key = group.providerWorkId
      ? JSON.stringify(["musicbrainz", group.providerWorkId])
      : workKey(group.work, group.composers);
    let providerWork =
      group.providerWorkId &&
      catalogue.db
        .prepare(
          `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
           WHERE x.provider='musicbrainz' AND x.record_kind='work' AND x.record_id=?
           AND x.state='active' AND e.deleted_at IS NULL`,
        )
        .get(group.providerWorkId)?.entity_id;
    // An old merge across sibling numbers left this MusicBrainz work on
    // another piece's work: the tags' number says which piece this is, and
    // the identity conflict goes to review.
    const heldElsewhere = (id) => {
      const wanted = group.ownSubject || (group.localTitle ? catalogueSubject(group.localTitle) : "");
      return Boolean(wanted) && provablyDifferent(wanted, catalogueSubject(String(resolvedName(catalogue, id, "title") || "")));
    };
    if (providerWork && (heldElsewhere(providerWork) || !sameArrangement(group, String(resolvedName(catalogue, providerWork, "title") || "")))) providerWork = null;
    // A same-titled work by a same-named but differently verified composer
    // is someone else's work.
    const otherComposer = (id) =>
      catalogue.db
        .prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'")
        .all(id)
        .some(({ contributor_id: person }) => {
          const mbid = group.composerIds?.[resolvedName(catalogue, person, "name")] ||
            Object.entries(group.composerIds || {}).find(([name]) => index.people.get(words(name))?.includes(person))?.[1];
          const held = artistIdOf(catalogue, person);
          return mbid && held && held !== mbid;
        });
    // An unrecorded MusicBrainz work can still be one the tags already made:
    // look it up under the tags' title and MusicBrainz's aliases too.
    // A set named by WORK is found by its catalogue number alone, so another
    // book under the same name ("Années de pèlerinage") stays apart.
    const catalogued = group.catalogue && `${group.work}, ${group.catalogue}`;
    const titles = catalogued
      ? [catalogued]
      : [
          group.work,
          ...(group.providerWorkId ? [group.localTitle, ...(group.providerAliases || [])] : []),
        ].filter(Boolean);
    let known = providerWork
      ? [providerWork]
      : [
          ...new Set(
            titles.flatMap((title) => {
              const key = workKey(title, group.composers);
              return [...(index.works.get(key) || []), ...(index.aliases?.get(key) || [])];
            }),
          ),
        ].filter(
          (id) =>
            !otherComposer(id) &&
            !heldElsewhere(id) &&
            sameArrangement(group, String(resolvedName(catalogue, id, "title") || "")) &&
            // A work already tied to a different MusicBrainz work is another piece.
            !(group.providerWorkId &&
              catalogue.db
                .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND state='active' AND record_id!=?")
                .get(id, group.providerWorkId)),
        );
    // Several works fit. Creating another would only add a copy for the
    // next album to land on: one is chosen.
    if (known.length > 1) known = [chooseWork(catalogue, known, group, actor, index)];
    let work = known.length === 1 ? known[0] : null;
    let movements = null;
    // A piece on its own that a work of this composer lists as a movement is
    // that movement: "Venus, the Bringer of Peace" of The Planets.
    // And a piece numbered within an opus the Library has whole is of it:
    // "Prelude in E-flat major, Op. 23, No. 6" of the Preludes, Op. 23.
    if (!work && group.evidence === "last-word" && group.standalone) {
      const opus = group.onlyOfOpus ? opusOf(group.work) : null;
      const wholes = opus ? (index.works.get(JSON.stringify([[...new Set(group.composers.map(words))].filter(Boolean).sort(), opus])) || []).filter((id) => workMovements(catalogue, id).length > 1) : [];
      const listed = wholes.length === 1 ? wholes[0] : listingMovement(catalogue, group, index);
      if (listed) {
        work = listed;
        group.lone = true;
      }
    }
    // An admin took this album out of this work; a rescan must not put it back.
    if (work && unassignedByAdmin(catalogue, work, group.albumId)) return false;
    if (work) {
      let existing = workMovements(catalogue, work);
      // A work an album made with several variations a movement gets one
      // movement each before another album joins it.
      if (existing.some(combined) && splitCombinedMovements(catalogue, work, actor)) existing = workMovements(catalogue, work);
      const setSubject = catalogueSubject(String(resolvedName(catalogue, work, "title") || "")) || catalogueSubject(catalogued || group.work);
      // Excerpts MusicBrainz identifies, each on its own movement: all of
      // them or none, so no movement is added for half a group.
      const place = () => {
        try {
          return transaction(catalogue.db, () => {
            const used = new Set();
            return ordered.map((track) => {
              const movement = placeExcerpt(catalogue, metadata, work, workMovements(catalogue, work), track, setSubject, used);
              if (!movement) throw new Error("unplaced");
              used.add(movement);
              return movement;
            });
          });
        } catch (error) {
          if (error.message !== "unplaced") throw error;
          return null;
        }
      };
      // An excerpt is never placed by its position on the album.
      const excerpts = group.excerpt && existing.length && ordered.length <= existing.length;
      // Untitled movements line up only by count: all of them, in order.
      // Otherwise (part of the work, on an incomplete album) they are one
      // recording of the work whose tracks no movement is named for.
      if (group.lone) movements = [loneMovement(existing, ordered[0], setSubject, String(resolvedName(catalogue, work, "title") || ""))];
      else if (group.untitled) movements = existing.length === ordered.length ? existing.map((movement) => movement.id) : ordered.map(() => null);
      else
      movements = excerpts ? place() : existing.length ? mapToMovements(existing, ordered, { setSubject, sections: true }) : null;
      // An old match listed a second recording's movements again after the
      // first's (six movements for a three-movement concerto): one set.
      if (!movements && !excerpts && existing.length > 1 && foldRepeatedMovements(catalogue, work, existing, setSubject, actor)) {
        existing = workMovements(catalogue, work);
        movements = mapToMovements(existing, ordered, { setSubject, sections: true });
      }
      // A work an earlier album made from part of a piece takes the rest
      // from this fuller album, in its order.
      if (!movements && existing.length) movements = expandIncompleteWork(catalogue, metadata, work, existing, ordered, setSubject, group, actor);
      // Excerpts the work lacks, after the ones it has.
      if (!movements && existing.length && group.excerpt && !excerpts) movements = place();
      // Same work, but its titles don't map onto the movements ("Var. 1" on
      // the work's "II. Variatio 1"): a track for every movement is the
      // whole work, in the album's order; fewer or more are one recording of
      // it whose tracks no movement is named for. Either way the music is
      // filed under its work, not left waiting on a question.
      if (!movements && existing.length) {
        const ids = [work, ...existing.map((movement) => movement.id)];
        // A work someone edited takes nothing it doesn't already name.
        if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) return false;
        movements =
          existing.length === ordered.length && ordered.every((track, i) => sharesWord(track.movementTitle || track.parsedTitle, existing[i].title))
            ? existing.map((movement) => movement.id)
            : mapVariations(existing, ordered) || ordered.map(() => null);
      }
      ordered.forEach((track, i) => typeof movements?.[i] === "string" && recordLeaf(catalogue, movements[i], track.providerLeaf));
      // Record the identity on the work the tags made, so tag and MusicBrainz
      // matches of this piece keep landing on one work.
      if (group.providerWorkId) catalogue.externalIdentity(work, "musicbrainz", "work", group.providerWorkId, { evidence: { source: "parent-work" } });
    } else {
      // Same for a composer name several people share.
      const ambiguous = group.composers.filter((name) => {
        const sameName = index.people.get(words(name)) || [];
        const mbid = group.composerIds?.[name];
        if (!mbid) return sameName.length > 1;
        // A verified ID settles it when someone holds it, or when at most one
        // same-named person could still be them (no other ID).
        if (sameName.some((id) => artistIdOf(catalogue, id) === mbid)) return false;
        return sameName.filter((id) => !artistIdOf(catalogue, id)).length > 1;
      });
      // Which of several same-named composers wrote it is not guessed (two
      // Johann Strausses): no work is made, and MusicBrainz's
      // identification, which names the composer by ID, places the tracks.
      if (ambiguous.length) return false;
      // An admin deleted this work: matching never makes it again on its
      // own.
      const suppressed = suppressionKeys(group.work, group.composers, group.providerWorkId).find((key) =>
        catalogue.db.prepare("SELECT 1 FROM match_suppression WHERE key=?").get(key),
      );
      if (suppressed) return false;
      work = catalogue.createEntity("work");
      metadata.derived(work, "title", group.work);
      // An ambiguous composer stops the group before this (ambiguous-composer).
      group.composers.forEach((name, i) => {
        const person = composerEntity(catalogue, metadata, index, name, group.composerIds?.[name]);
        if (person) catalogue.credit(work, person, "composer", { position: i + 1 });
      });
      if (group.providerAliases?.length)
        metadata.derived(work, "aliases", group.providerAliases);
      else if (catalogued) {
        metadata.derived(work, "aliases", [catalogued]);
        index.aliases.set(workKey(catalogued, group.composers), [work]);
      }
      if (group.providerWorkId)
        catalogue.externalIdentity(
          work,
          "musicbrainz",
          "work",
          group.providerWorkId,
          { evidence: { source: "parent-work" } },
        );
      // Beside the original, whose number an arrangement shares.
      if (!catalogued) index.works.set(key, [...(index.works.get(key) || []), work]);
    }
    // A whole piece has no movements; its one track realizes the work. Nor
    // are movements made up for untitled ones.
    if (group.standalone && !workMovements(catalogue, work).length) movements = [null];
    if ((group.untitled || (group.lone && !numberedPart(ordered[0].parsedTitle, group.work))) && !movements) movements = ordered.map(() => null);
    if (!movements) {
      // A track naming several sections gives each its own movement.
      let position = 0;
      movements = ordered.map((track) => {
        const sections = sectionTitles(track.movementTitle || `Movement ${position + 1}`);
        const made = sections.map((title) => {
          const movement = catalogue.createEntity("movement");
          position++;
          metadata.derived(movement, "title", title);
          metadata.derived(movement, "movementNumber", String(position));
          catalogue.relate("movement", work, movement, { position });
          if (sections.length === 1) recordLeaf(catalogue, movement, track.providerLeaf);
          return movement;
        });
        return made.length === 1 ? made[0] : made;
      });
    }
    catalogue.externalIdentity(work, "embedded-tags", "album-work", recordId, {
      evidence: {
        albumId: group.albumId,
        work: group.work,
        composers: group.composers,
        providerWorkId: group.providerWorkId,
        ...(group.excerpt && { excerpt: true }),
      },
    });
    const performance = catalogue.createEntity("performance");
    const performanceWork = catalogue.relate(
      "performance_work",
      performance,
      work,
    );
    const realization = catalogue.realization(
      work,
      performanceWork,
      group.album || null,
    );
    ordered.forEach((track, i) => {
      const recording = catalogue.createEntity("recording", {
        durationMs: track.evidence.durationMs,
      });
      metadata.derived(recording, "title", track.title || track.movementTitle);
      creditMovementComposers(catalogue, metadata, index, recording, track, group);
      catalogue.relate("recording_performance", recording, performance);
      const segment = catalogue.segment(track.id, { kind: "whole" });
      placeTrack(catalogue, realization, performanceWork, recording, segment, movements[i]);
    });
    if (group.collection) joinCollection(catalogue, metadata, work, group.collection, actor);
    catalogue.audit(
      "work.auto_match",
      work,
      {
        rule: "classical-grouping-v2",
        evidence: group.evidence,
        albumId: group.albumId,
        reused: known.length === 1,
        tracks: ordered.map((track) => track.id),
      },
      actor,
    );
    return true;
  });
}

// A track's recording and segment on its movements: one, or each section
// it names in turn ("Theme / II. / III." on one track). The next sequence
// in the realization; a movement it already has is its next part.
function placeTrack(catalogue, realization, performanceWork, recording, segment, movement, { more = false } = {}) {
  const db = catalogue.db;
  const list = Array.isArray(movement) ? movement : [movement];
  let sequence = db.prepare("SELECT coalesce(max(sequence),0) AS n FROM realization_item WHERE realization_id=?").get(realization).n;
  let position = db.prepare("SELECT coalesce(max(position),0) AS n FROM recording_content WHERE recording_id=?").get(recording).n;
  list.forEach((id, j) => {
    const content = catalogue.recordingContent(recording, performanceWork, { movement: id, position: ++position });
    catalogue.segmentContent(segment, content);
    // Untitled tracks of one recording (no movement) count up the same way.
    const occurrence = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=? AND movement_id IS ?").get(realization, id ?? null).n + 1;
    catalogue.realizationItem(realization, segment, { movement: id, sequence: ++sequence, occurrence, intentionalOverlap: more || j > 0 });
  });
}

// A work titled with a range of numbers ("The Well-Tempered Clavier, BWV
// 846–893") that one album holds several recordings of: identification
// before 1.0.43 climbed MusicBrainz's tree past each prelude and fugue up to
// the collection, and put three different ones on its "I. Prelude / II.
// Fugue". An unedited matching-made one lets its recordings go, so the next
// identification places each on its own work; the work goes too. A book of
// madrigals, one recording of several of its pieces, stays.
const CATALOGUE_RANGE = /(?<!\p{L})(?:BWV|HWV|SV|K|KV|D|Op\.?|RV|S|Hob\.?)\s*\d+[a-z]?\s*[-–—]\s*\d+/iu;
export const namesCatalogueRange = (title) => CATALOGUE_RANGE.test(String(title || ""));
// A collection's name without its range of numbers: "The Well-Tempered
// Clavier, Book I, BWV 846–869" is "The Well-Tempered Clavier, Book I".
export const collectionTitle = (title) =>
  clean(
    String(title || "")
      .replace(/,?\s*(?<!\p{L})(?:BWV|HWV|SV|K|KV|D|Op\.?|RV|S|Hob\.?)\s*\d+[a-z]?\s*[-–—]\s*\d+[a-z]?/giu, "")
      .replace(/[,\s]+$/, ""),
  );
export function releaseRangeWorks(catalogue, { actor = null } = {}) {
  const db = catalogue.db;
  let released = 0;
  for (const { id } of db.prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL").all()) {
    const title = resolvedName(catalogue, id, "title");
    if (typeof title !== "string" || !CATALOGUE_RANGE.test(title)) continue;
    const stacked = db
      .prepare(
        `SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?
         GROUP BY CAST(json_extract(t.evidence,'$.albumId') AS TEXT) HAVING count(DISTINCT r.id)>1 LIMIT 1`,
      )
      .get(id);
    // Or the tracks on it name different works by number ("…, BWV 855: I.
    // Prelude", "…, BWV 850: I. Prelude"), held as one recording since 1.0.22.
    const numbers = new Set(
      db
        .prepare(
          `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
           JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?`,
        )
        .all(id)
        .map((row) => {
          const hints = JSON.parse(row.evidence).hints || {};
          const title = withoutComposer(hints.title, hints.composer);
          return catalogueSubject(splitTitle(title).head || title);
        })
        .filter((subject) => subject && !CATALOGUE_RANGE.test(subject)),
    );
    if (!stacked && numbers.size < 2) continue;
    // Tags that would make the same collection again on the next pass keep
    // it: letting it go would only repeat at every scan.
    const again = db
      .prepare(
        `SELECT DISTINCT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?`,
      )
      .all(id)
      .some((row) => {
        const hints = JSON.parse(row.evidence).hints || {};
        const proposal = proposedWork({ ...hints, title: withoutComposer(hints.title, hints.composer) }, true);
        return proposal && CATALOGUE_RANGE.test(proposal.title);
      });
    if (again) continue;
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    const madeByMatching = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id);
    if (!madeByMatching || editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    transaction(db, () => {
      const items = db.prepare("SELECT i.id FROM realization_item i JOIN realization r ON r.id=i.realization_id WHERE r.work_id=?").all(id);
      for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
      db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id IN (" + ids.map(() => "?").join(",") + ") AND state='active'").run(...ids);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id IN (" + ids.map(() => "?").join(",") + ")").run(Date.now(), Date.now(), ...ids);
      catalogue.audit("work.release_range", id, { title, tracks: items.length }, actor);
    });
    released++;
  }
  return released;
}

// A work goes into the collection matching found above it ("The
// Well-Tempered Clavier, Book I"): the one with that MusicBrainz work, else
// the one of that name, else a new one. A work already in a collection keeps
// it (an admin may have chosen it).
// "Well‐Tempered Clavier, Book I" and "The Well-Tempered Clavier, Book I"
// are one book.
const bookName = (title) => words(String(title || "")).replace(/^(?:the|das|der|die|le|la|les|il)\s+/, "");
export function joinCollection(catalogue, metadata, work, { id: mbid, title }, actor) {
  const db = catalogue.db;
  if (!title || db.prepare("SELECT 1 FROM relation WHERE kind='collection_member' AND target_id=?").get(work)) return;
  let collection = mbid
    ? db.prepare("SELECT entity_id AS id FROM external_identity WHERE provider='musicbrainz' AND record_kind='collection' AND record_id=? AND state='active'").get(mbid)?.id
    : null;
  if (!collection)
    collection = db
      .prepare("SELECT id FROM entity WHERE kind='collection' AND deleted_at IS NULL ORDER BY created_at")
      .all()
      .map((row) => row.id)
      .find((id) => bookName(resolvedName(catalogue, id, "title")) === bookName(title));
  if (!collection) {
    collection = catalogue.createEntity("collection");
    metadata.derived(collection, "title", title);
    if (mbid) catalogue.externalIdentity(collection, "musicbrainz", "collection", mbid, { evidence: { source: "parent-work" } });
  } else if (mbid && !db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='collection'").get(collection))
    catalogue.externalIdentity(collection, "musicbrainz", "collection", mbid, { evidence: { source: "parent-work" } });
  const position = (db.prepare("SELECT max(position) AS n FROM relation WHERE kind='collection_member' AND source_id=?").get(collection).n || 0) + 1;
  catalogue.relate("collection_member", collection, work, { position });
  catalogue.audit("work.join_collection", work, { collection, title }, actor);
}

// Works matched before 1.0.46 have no collection: their tracks' WORK tags
// still name the book above them ("The Well-Tempered Clavier, BWV 846–893:
// Book I, BWV 846–869: Prelude and Fugue …, BWV 855: Prelude"). A work the
// tag's named part matches by number joins it. Library pass; no lookups.
export function fileCollectionsFromTags(catalogue, { actor = null } = {}) {
  const metadata = new Metadata(catalogue);
  let filed = 0;
  const rows = catalogue.db
    .prepare(
      `SELECT DISTINCT r.work_id AS work,json_extract(t.evidence,'$.hints.work') AS tag FROM realization r
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE coalesce(json_extract(t.evidence,'$.hints.work'),'')!=''
       AND NOT EXISTS(SELECT 1 FROM relation c WHERE c.kind='collection_member' AND c.target_id=r.work_id)`,
    )
    .all();
  for (const { work, tag } of rows) {
    if (catalogue.db.prepare("SELECT 1 FROM relation WHERE kind='collection_member' AND target_id=?").get(work)) continue;
    const proposal = proposedWork({ work: tag, title: "" }, false);
    const title = resolvedName(catalogue, work, "title");
    if (!proposal?.collection || typeof title !== "string" || !catalogueSubject(title) || catalogueSubject(proposal.title) !== catalogueSubject(title)) continue;
    joinCollection(catalogue, metadata, work, { id: null, title: proposal.collection }, actor);
    filed++;
  }
  return filed;
}

// A movement's own MusicBrainz work, so another album's recording of
// "Nessun dorma" finds it whatever its title says.
const LEAF = "movement-work";
function movementWithLeaf(catalogue, work, leaf) {
  if (!leaf) return null;
  return (
    catalogue.db
      .prepare(
        `SELECT x.entity_id AS id FROM external_identity x JOIN relation r ON r.kind='movement' AND r.target_id=x.entity_id AND r.source_id=?
         WHERE x.provider='musicbrainz' AND x.record_kind='${LEAF}' AND x.record_id=? AND x.state='active'`,
      )
      .get(work, leaf)?.id ?? null
  );
}
function recordLeaf(catalogue, movement, leaf, source = "recording") {
  if (!movement || !leaf) return false;
  const held = catalogue.db.prepare(`SELECT entity_id FROM external_identity WHERE provider='musicbrainz' AND record_kind='${LEAF}' AND record_id=? AND state='active'`).get(leaf);
  const own = catalogue.db.prepare(`SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='${LEAF}' AND state='active'`).get(movement);
  if (held || own) return false;
  catalogue.externalIdentity(movement, "musicbrainz", LEAF, leaf, { evidence: { source } });
  return true;
}
// Tracks already in works carry their movement's MusicBrainz work in their
// tags (MusicBrainz Work Id): it becomes the movement's, so excerpts and
// recordings matched later find that movement. Only a track on one movement,
// a tag that isn't the work's own MusicBrainz work, and an ID no other
// movement holds; a movement keeps the first it gets. No lookups.
export function recordTaggedLeaves(catalogue, { albumId = null, strays = new Map() } = {}) {
  const rows = catalogue.db
    .prepare(
      `SELECT i.movement_id AS movement,r.work_id AS work,t.id AS track,json_extract(t.evidence,'$.hints.workId') AS leaf
       FROM realization_item i JOIN realization r ON r.id=i.realization_id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       WHERE i.movement_id IS NOT NULL AND coalesce(json_extract(t.evidence,'$.hints.workId'),'')!=''
       ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}
       AND NOT EXISTS(SELECT 1 FROM realization_item o WHERE o.segment_id=i.segment_id AND o.id!=i.id)
       AND NOT EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=i.movement_id AND x.provider='musicbrainz' AND x.record_kind='${LEAF}' AND x.state='active')
       AND NOT EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=r.work_id AND x.provider='musicbrainz' AND x.record_kind='work' AND x.record_id=json_extract(t.evidence,'$.hints.workId'))`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]));
  let recorded = 0;
  for (const { movement, leaf, track } of rows) if (!strays.has(track) && recordLeaf(catalogue, movement, String(leaf), "work-id-tag")) recorded++;
  return recorded;
}

// A work made only from excerpts (an overture here, an aria there), or
// whose every movement carries its MusicBrainz work: its movements are what
// albums happened to play, in no settled order, and a MusicBrainz work none
// of them has is certainly one it lacks.
function excerptsOnly(catalogue, work) {
  const records = catalogue.db.prepare("SELECT evidence FROM external_identity WHERE entity_id=? AND record_kind='album-work' AND state='active'").all(work);
  if (records.length > 0 && records.every((row) => JSON.parse(row.evidence).excerpt === true)) return true;
  const movements = workMovements(catalogue, work);
  return movements.length > 0 && movements.every((m) =>
    catalogue.db.prepare(`SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='${LEAF}' AND state='active'`).get(m.id),
  );
}
// Every word of one name in the other, apart from the work's own name:
// "Nessun dorma" in "Atto III. “Nessun dorma!”", "Overture" in
// "Il barbiere di Siviglia: Overture. Sinfonia".
const ACT_WORD = /^(?:act|atto|akt|acte|aufzug|scene|scena|szene|prologue|prolog|prologo)$/;
function namesWithin(a, b, workTitle) {
  const strip = (text) => {
    // "Atto III." and "Act III" are where, not what.
    const list = words(text)
      .split(" ")
      .filter(Boolean)
      .filter((word, i, all) => !ACT_WORD.test(word) && !(i > 0 && ACT_WORD.test(all[i - 1]) && romanValue(word)));
    for (const word of words(workTitle).split(" ")) if (list.includes(word) && list.length > 1) list.splice(list.indexOf(word), 1);
    return list;
  };
  const [x, y] = [strip(a), strip(b)];
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length > 0 && short.every((word) => long.includes(word));
}
// An excerpt's movement on a work: the one with its MusicBrainz work, the
// one it names, or the one whose name its words make up. On a work made only
// from excerpts, an excerpt it lacks is added at the end. Null otherwise.
function placeExcerpt(catalogue, metadata, work, existing, track, setSubject, used = new Set()) {
  const byLeaf = movementWithLeaf(catalogue, work, track.providerLeaf);
  if (byLeaf) return used.has(byLeaf) ? null : byLeaf;
  const named = namedMovement(existing, track.movementTitle, used, setSubject);
  const workTitle = resolvedName(catalogue, work, "title") || "";
  const within = existing.filter((m) => !used.has(m.id) && namesWithin(m.title, track.movementTitle, workTitle));
  const found = named || (within.length === 1 ? within[0] : null);
  if (found) {
    recordLeaf(catalogue, found.id, track.providerLeaf);
    return found.id;
  }
  if (within.length || !excerptsOnly(catalogue, work)) return null;
  const position = (catalogue.db.prepare("SELECT max(position) AS n FROM relation WHERE kind='movement' AND source_id=?").get(work).n || 0) + 1;
  const movement = catalogue.createEntity("movement");
  metadata.derived(movement, "title", track.movementTitle || track.title);
  metadata.derived(movement, "movementNumber", String(position));
  catalogue.relate("movement", work, movement, { position });
  recordLeaf(catalogue, movement, track.providerLeaf);
  return movement;
}

// An auto-made work holding only part of a piece (two of Debussy's six
// Children's Corner pieces, two of nine Études-tableaux) takes a fuller
// album's movements. Only when nobody edited the work or its movements,
// every movement it has is on this album, by name, abbreviated name or
// piece number, once each and in the album's order, and every other track
// names its movement. The work's movements then follow the album; the
// movements it had keep their recordings. Null when any of that fails.
function expandIncompleteWork(catalogue, metadata, work, existing, ordered, setSubject, group, actor) {
  if (ordered.length <= existing.length || ordered.some((track) => sectionTitles(track.movementTitle).length > 1)) return null;
  const ids = [work, ...existing.map((m) => m.id)];
  const madeByMatching = catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(work);
  if (!madeByMatching || editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) return null;
  const used = new Set();
  // A movement's own MusicBrainz work settles it first.
  const mapped = ordered.map((track) => {
    const leaf = movementWithLeaf(catalogue, work, track.providerLeaf);
    const movement = (leaf && !used.has(leaf) && existing.find((m) => m.id === leaf)) || namedMovement(existing, track.movementTitle, used, setSubject);
    if (movement) used.add(movement.id);
    return movement;
  });
  // A work made only from excerpts: each excerpt is in exactly one track,
  // by its words; its movements follow no order until a full album gives one.
  const loose = excerptsOnly(catalogue, work);
  if (loose) {
    const workTitle = resolvedName(catalogue, work, "title") || "";
    for (const movement of existing) {
      if (used.has(movement.id)) continue;
      const named = ordered.map((track, i) => i).filter((i) => !mapped[i] && namesWithin(movement.title, ordered[i].movementTitle, workTitle));
      if (named.length !== 1) continue;
      mapped[named[0]] = movement;
      used.add(movement.id);
    }
  }
  // A movement named with the work's own name ("Troika (The Seasons:
  // November)"): the rest of its words, two at least, in exactly one track.
  const workWords = words(resolvedName(catalogue, work, "title") || "").split(" ");
  for (const movement of existing) {
    if (used.has(movement.id)) continue;
    const rest = words(movement.title).split(" ").filter(Boolean);
    for (const word of workWords) if (rest.includes(word)) rest.splice(rest.indexOf(word), 1);
    if (rest.length < 2) continue;
    const named = ordered
      .map((track, i) => [i, words(movementParts(track.movementTitle).text).split(" ")])
      .filter(([i, text]) => !mapped[i] && rest.every((word) => text.includes(word)));
    if (named.length !== 1) continue;
    mapped[named[0][0]] = movement;
    used.add(movement.id);
  }
  if (used.size !== existing.length) return null;
  const positions = mapped.filter(Boolean).map((m) => m.position);
  if (!loose && positions.some((position, i) => i && position < positions[i - 1])) return null;
  // A new track must name its movement, and not a number the work holds.
  const held = new Set(existing.map((m) => movementPiece(m, setSubject)).filter((n) => n != null));
  for (const [i, track] of ordered.entries()) {
    if (mapped[i]) continue;
    const name = movementParts(track.movementTitle).text;
    const piece = pieceNumber(track.movementTitle, setSubject);
    if (!name || (piece != null && held.has(piece))) return null;
    // A track continuing a movement the work names in full ("IV. Fuga"
    // after "III. Adagio ma non troppo - Fuga") divides it, adds nothing.
    if (existing.some((m) => m.text && ` ${m.text} `.includes(` ${name} `))) return null;
  }
  // Renumber through a gap, so unique positions never collide.
  catalogue.db.prepare("UPDATE relation SET position=position+1000000 WHERE kind='movement' AND source_id=?").run(work);
  const result = ordered.map((track, i) => {
    const position = i + 1;
    let movement = mapped[i]?.id;
    if (movement) catalogue.db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(position, work, movement);
    else {
      movement = catalogue.createEntity("movement");
      metadata.derived(movement, "title", track.movementTitle);
      catalogue.relate("movement", work, movement, { position });
    }
    metadata.derived(movement, "movementNumber", String(position));
    recordLeaf(catalogue, movement, track.providerLeaf);
    return movement;
  });
  catalogue.audit("work.auto_match_expand", work, { albumId: group.albumId, from: existing.length, to: result.length, tracks: ordered.map((t) => t.id) }, actor);
  return result;
}

// A work an album made with several sections a movement ("Theme / II. /
// III."; Rachmaninoff's variation sets, from an album giving several
// variations a track) gets one movement per section. Every recording of
// the work is placed again on the new movements from its tracks' titles;
// when any recording can't be, nothing changes. Only works matching made
// and nobody edited.
export function splitCombinedMovements(catalogue, work, actor = null) {
  const db = catalogue.db;
  const existing = workMovements(catalogue, work);
  if (!existing.some(combined)) return false;
  const ids = [work, ...existing.map((m) => m.id)];
  const madeByMatching = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(work);
  if (!madeByMatching || editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) return false;
  const workTitle = resolvedName(catalogue, work, "title") || "";
  const setSubject = catalogueSubject(workTitle);
  const realizations = db.prepare("SELECT id,performance_work_id FROM realization WHERE work_id=? ORDER BY rowid").all(work);
  // Each realization's tracks, in order, with their recordings.
  const placed = realizations.map((realization) => {
    const tracks = [];
    for (const item of db
      .prepare(
        `SELECT i.id,i.segment_id,i.movement_id,s.track_link_id,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=? ORDER BY i.sequence`,
      )
      .all(realization.id)) {
      if (tracks.at(-1)?.segment === item.segment_id) continue;
      const hints = JSON.parse(item.evidence).hints || {};
      const recording = db
        .prepare(
          `SELECT c.recording_id AS id FROM segment_content x JOIN recording_content c ON c.id=x.content_id
           WHERE x.segment_id=? AND c.performance_work_id=? LIMIT 1`,
        )
        .get(item.segment_id, realization.performance_work_id)?.id;
      tracks.push({
        segment: item.segment_id,
        recording,
        movement: item.movement_id,
        movementTitle: movementTitle({ title: withoutComposer(hints.title || "", composersOf(hints)), work: hints.work }, workTitle),
      });
    }
    return { realization, tracks };
  });
  if (placed.some(({ tracks }) => tracks.some((track) => !track.recording))) return false;
  const metadata = new Metadata(catalogue);
  try {
    transaction(db, () => {
      // The new movements, in order; a combined movement keeps its id as its
      // first section.
      db.prepare("UPDATE relation SET position=position+1000000 WHERE kind='movement' AND source_id=?").run(work);
      let position = 0;
      for (const movement of existing) {
        const titles = sectionTitles(movement.title);
        titles.forEach((title, j) => {
          const id = j ? catalogue.createEntity("movement") : movement.id;
          position++;
          if (j) catalogue.relate("movement", work, id, { position });
          else db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(position, work, id);
          if (titles.length > 1) metadata.derived(id, "title", title);
          metadata.derived(id, "movementNumber", String(position));
        });
      }
      const fine = workMovements(catalogue, work);
      for (const { realization, tracks } of placed) {
        const mapped = mapToMovements(fine, tracks, { setSubject, sections: true });
        if (!mapped) throw new Error("unplaced");
        const items = db.prepare("SELECT id,segment_id FROM realization_item WHERE realization_id=?").all(realization.id);
        for (const item of items) {
          db.prepare("DELETE FROM realization_item WHERE id=?").run(item.id);
          for (const { content_id: content } of db.prepare("SELECT content_id FROM segment_content WHERE segment_id=?").all(item.segment_id)) {
            db.prepare("DELETE FROM segment_content WHERE segment_id=? AND content_id=?").run(item.segment_id, content);
            db.prepare("DELETE FROM recording_content WHERE id=? AND performance_work_id=?").run(content, realization.performance_work_id);
          }
        }
        tracks.forEach((track, i) => placeTrack(catalogue, realization.id, realization.performance_work_id, track.recording, track.segment, mapped[i]));
      }
      catalogue.audit("work.split_sections", work, { from: existing.length, to: fine.length }, actor);
    });
  } catch (error) {
    if (error.message === "unplaced") return false;
    throw error;
  }
  return true;
}

// A work whose movements run twice ("I. Moderato / II. Adagio sostenuto /
// III. Allegro scherzando" from one recording, then the same three from
// another): the later runs are the first run's movements again. Each
// movement must name its counterpart, by number and first word, the same
// name, or every word of the shorter name ("November: Troika" in "Troika
// (The Seasons: November)"), never a different piece or catalogue number.
// Each run is held only by its own recordings; an album 1.0.22 matched as
// one recording of all six is split first, when its later run restarts at
// the first movement and repeats the whole first run. Only works matching
// made and nobody edited. The later runs' recordings move onto the first
// run's movements.
function foldRepeatedMovements(catalogue, work, existing, setSubject, actor) {
  const ids = [work, ...existing.map((m) => m.id)];
  const madeByMatching = catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(work);
  if (!madeByMatching || editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) return false;
  const tokens = (text) => words(text).split(" ").filter(Boolean);
  const within = (short, long) => {
    const rest = [...long];
    return short.length > 1 && short.every((token) => {
      const at = rest.indexOf(token);
      return at >= 0 && rest.splice(at, 1);
    });
  };
  // The number the tracks on a movement name for their own work ("…, BWV
  // 855: I. Prelude"): two movements whose tracks name different works are
  // two pieces, however alike their names.
  const trackNumber = new Map(
    existing.map((m) => [
      m.id,
      catalogue.db
        .prepare(
          `SELECT t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
           WHERE i.movement_id=? LIMIT 1`,
        )
        .all(m.id)
        .map((row) => {
          const hints = JSON.parse(row.evidence).hints || {};
          const title = withoutComposer(hints.title, hints.composer);
          return catalogueSubject(splitTitle(title).head || "");
        })[0] || "",
    ]),
  );
  const same = (a, b) => {
    if (trackNumber.get(a.id) && trackNumber.get(b.id) && trackNumber.get(a.id) !== trackNumber.get(b.id)) return false;
    const [pa, pb] = [pieceNumber(a.title, setSubject), pieceNumber(b.title, setSubject)];
    if (pa != null && pb != null && pa !== pb) return false;
    const [ca, cb] = [catalogueSubject(a.title), catalogueSubject(b.title)];
    if (ca && cb && ca !== cb) return false;
    if (a.index && b.index) return a.index === b.index && a.text.split(" ")[0] === b.text.split(" ")[0];
    if (a.index || b.index) return false;
    const [ta, tb] = [tokens(a.title), tokens(b.title)];
    return a.text === b.text || (ta.length <= tb.length ? within(ta, tb) : within(tb, ta));
  };
  const db = catalogue.db;
  const realizedBy = (movement) =>
    db
      .prepare("SELECT DISTINCT realization_id AS id FROM realization_item WHERE movement_id=? ORDER BY 1")
      .all(movement)
      .map((row) => row.id);
  let runs = [];
  for (const movement of existing) {
    const by = realizedBy(movement.id);
    if (!by.length) return false;
    const key = by.join(" ");
    if (runs.at(-1)?.key === key) runs.at(-1).movements.push(movement);
    else runs.push({ key, by, movements: [movement] });
  }
  // One recording of every movement: runs restart at the first movement.
  let split = null;
  if (runs.length === 1 && runs[0].by.length === 1) {
    const restart = existing.findIndex((m, i) => i > 0 && same(existing[0], m));
    if (restart < 1 || existing.length % restart) return false;
    split = runs[0].by[0];
    runs = [];
    for (let i = 0; i < existing.length; i += restart) runs.push({ by: [], movements: existing.slice(i, i + restart) });
    // The album plays each run through, in the movements' order.
    const order = db.prepare("SELECT movement_id FROM realization_item WHERE realization_id=? ORDER BY sequence").all(split).map((row) => row.movement_id);
    if (order.join(" ") !== existing.map((m) => m.id).join(" ")) return false;
  }
  if (runs.length < 2) return false;
  if (!split) {
    const seen = new Set();
    for (const run of runs) for (const id of run.by) {
      if (seen.has(id)) return false;
      seen.add(id);
    }
  }
  const [first, ...later] = runs;
  const pairs = [];
  for (const run of later) {
    if (split && run.movements.length !== first.movements.length) return false;
    let from = 0;
    for (const movement of run.movements) {
      const match = first.movements.findIndex((m, i) => i >= from && same(m, movement));
      if (match < 0) return false;
      pairs.push([movement.id, first.movements[match].id]);
      from = match + 1;
    }
  }
  transaction(db, () => {
    if (split) {
      // Each later run becomes its own performance and recording of the work.
      const original = db.prepare("SELECT * FROM realization WHERE id=?").get(split);
      const performance = db.prepare("SELECT source_id FROM relation WHERE id=?").get(original.performance_work_id).source_id;
      for (const run of later) {
        const own = catalogue.createEntity("performance");
        const performanceWork = catalogue.relate("performance_work", own, work);
        const realization = catalogue.realization(work, performanceWork, original.label);
        const items = db
          .prepare(`SELECT * FROM realization_item WHERE realization_id=? AND movement_id IN (${run.movements.map(() => "?").join(",")}) ORDER BY sequence`)
          .all(split, ...run.movements.map((m) => m.id));
        items.forEach((item, i) => {
          db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(realization, i + 1, item.id);
          for (const { id, recording_id: recording } of db
            .prepare(
              `SELECT c.id,c.recording_id FROM segment_content x JOIN recording_content c ON c.id=x.content_id
               WHERE x.segment_id=? AND c.performance_work_id=?`,
            )
            .all(item.segment_id, original.performance_work_id)) {
            db.prepare("UPDATE recording_content SET performance_work_id=? WHERE id=?").run(performanceWork, id);
            db.prepare("UPDATE relation SET target_id=? WHERE kind='recording_performance' AND source_id=? AND target_id=?").run(own, recording, performance);
          }
        });
      }
    }
    for (const [drop, keep] of pairs) {
      db.prepare("UPDATE realization_item SET movement_id=? WHERE movement_id=?").run(keep, drop);
      db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(keep, drop);
      db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, drop);
      transferIdentities(db, keep, drop);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), drop);
    }
    catalogue.audit("work.fold_movements", work, { from: existing.length, to: existing.length - pairs.length, split: Boolean(split) }, actor);
  });
  return true;
}

// Editor actions that change what a work is. Choosing which work an album
// belongs to, assigning or unassigning an album, reviews and classification
// say where recordings go, not what the work holds.
const PLACEMENT_ACTIONS = ["open", "choose-album-work", "assign-album", "unassign-album", "resolve-review", "classification", "set-classification"].map((a) => `editor.${a}`);
function editedInEditor(catalogue, ids) {
  return Boolean(
    catalogue.db
      .prepare(
        `SELECT 1 FROM audit_event WHERE action LIKE 'editor.%' AND action NOT IN (${PLACEMENT_ACTIONS.map(() => "?").join(",")})
         AND target_id IN (${ids.map(() => "?").join(",")}) LIMIT 1`,
      )
      .get(...PLACEMENT_ACTIONS, ...ids),
  );
}

const hasManualEdits = (catalogue, ids) =>
  ids.some((id) =>
    catalogue.db
      .prepare(
        "SELECT 1 FROM assertion WHERE target_id=? AND source='manual' LIMIT 1",
      )
      .get(id),
  );

// Every provider identity of a merged-away entity now names the kept one, so
// later matching by MusicBrainz or tags finds the survivor, not a deleted row.
function transferIdentities(db, keep, drop) {
  for (const row of db.prepare("SELECT * FROM external_identity WHERE entity_id=?").all(drop)) {
    const same = db
      .prepare("SELECT state FROM external_identity WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
      .get(keep, row.provider, row.record_kind, row.record_id);
    if (same) {
      // The dropped copy goes first: two active copies of one record can't
      // stand even for a moment.
      db.prepare("DELETE FROM external_identity WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
        .run(drop, row.provider, row.record_kind, row.record_id);
      if (row.state === "active" && same.state !== "active")
        db.prepare("UPDATE external_identity SET state='active' WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
          .run(keep, row.provider, row.record_kind, row.record_id);
    } else
      db.prepare("UPDATE external_identity SET entity_id=? WHERE entity_id=? AND provider=? AND record_kind=? AND record_id=?")
        .run(keep, drop, row.provider, row.record_kind, row.record_id);
  }
}

// Catalogues merged before identities moved with the merge: follow each
// deleted entity's merge record to its survivor and hand the identities over.
export function repairMergedIdentities(catalogue) {
  const db = catalogue.db;
  const intoOf = db.prepare(
    `SELECT json_extract(data,'$.into') AS into_id FROM audit_event
     WHERE action IN ('work.merge','person.merge') AND target_id=? ORDER BY id DESC LIMIT 1`,
  );
  const live = db.prepare("SELECT deleted_at FROM entity WHERE id=?");
  let repaired = 0;
  for (const { entity_id: drop } of db
    .prepare(
      `SELECT DISTINCT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
       WHERE e.deleted_at IS NOT NULL`,
    )
    .all()) {
    let keep = drop;
    for (let hops = 0; hops < 20 && keep && live.get(keep)?.deleted_at != null; hops++) keep = intoOf.get(keep)?.into_id;
    if (!keep || keep === drop || !live.get(keep) || live.get(keep).deleted_at != null) continue;
    transaction(db, () => transferIdentities(db, keep, drop));
    repaired++;
  }
  return repaired;
}

// Fold one person or ensemble into another: credits move, duplicates drop.
export function mergeContributor(catalogue, keep, drop, actor) {
  const name = resolvedName(catalogue, drop, "name");
  if (typeof name === "string" && name.trim()) catalogue.alias(keep, name);
  const aliases = resolvedName(catalogue, drop, "aliases");
  for (const alias of Array.isArray(aliases) ? aliases : []) catalogue.alias(keep, alias);
  catalogue.db.prepare("UPDATE alias SET entity_id=? WHERE entity_id=?").run(keep, drop);
  for (const credit of catalogue.db
    .prepare("SELECT * FROM credit WHERE contributor_id=?")
    .all(drop)) {
    const duplicate = catalogue.db
      .prepare(
        "SELECT id,state FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ?",
      )
      .get(credit.target_id, keep, credit.role, credit.instrument);
    if (duplicate) {
      keepActiveCredit(catalogue.db, duplicate, credit);
      catalogue.db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
    }
    else
      catalogue.db
        .prepare("UPDATE credit SET contributor_id=? WHERE id=?")
        .run(keep, credit.id);
  }
  transferIdentities(catalogue.db, keep, drop);
  // Ensemble memberships move too; one the kept record already has is dropped.
  for (const relation of catalogue.db.prepare("SELECT * FROM relation WHERE kind='member_of' AND (source_id=? OR target_id=?)").all(drop, drop)) {
    const [source, target] = [relation.source_id === drop ? keep : relation.source_id, relation.target_id === drop ? keep : relation.target_id];
    const exists = source === target || catalogue.db.prepare("SELECT 1 FROM relation WHERE kind='member_of' AND source_id=? AND target_id=?").get(source, target);
    if (exists) catalogue.db.prepare("DELETE FROM relation WHERE id=?").run(relation.id);
    else {
      const position = catalogue.db.prepare("SELECT coalesce(max(position),0)+1 AS n FROM relation WHERE kind='member_of' AND source_id=?").get(source).n;
      catalogue.db.prepare("UPDATE relation SET source_id=?,target_id=?,position=? WHERE id=?").run(source, target, position, relation.id);
    }
  }
  catalogue.db
    .prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?")
    .run(Date.now(), Date.now(), drop);
  catalogue.audit("person.merge", drop, { into: keep }, actor);
  // The kept record changed too: a page opened on it before the merge is stale.
  catalogue.audit("person.merge-into", keep, { from: drop }, actor);
}

// Merge composers that earlier auto-match passes created once per album.
// Composers only: same-named performers are never merged automatically.
const isComposer = (catalogue, id) =>
  catalogue.db
    .prepare(
      `SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL AND (json_extract(data,'$.roles') LIKE '%composer%'
         OR EXISTS(SELECT 1 FROM credit WHERE contributor_id=entity.id AND role='composer' AND state='active'))`,
    )
    .get(id);
function mergeDuplicateComposers(catalogue, index, actor) {
  let merged = 0;
  for (const [name, candidates] of index.people) {
    if (candidates.length < 2) continue;
    // Shared aliases are ambiguous, never evidence for an automatic merge.
    const ids = candidates.filter((id) => words(resolvedName(catalogue, id, "name") || "") === name && isComposer(catalogue, id));
    if (ids.length < 2) continue;
    const auto = ids.filter(
      (id) =>
        !hasManualEdits(catalogue, [id]) &&
        !catalogue.db
          .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider!='embedded-tags'")
          .get(id),
    );
    // Keep the oldest (or the one with manual/provider identity) and fold auto copies in.
    const keep = ids.find((id) => !auto.includes(id)) || auto[0];
    const drop = auto.filter((id) => id !== keep);
    if (ids.filter((id) => !auto.includes(id)).length > 1) continue;
    for (const id of drop) {
      mergeContributor(catalogue, keep, id, actor);
      merged++;
    }
    index.people.set(name, [keep]);
  }
  return merged + mergeComposerSpellings(catalogue, actor);
}

// Composers the catalogue holds under two spellings ("Sergei Rachmaninov"
// from tags, "Sergei Rachmaninoff" from MusicBrainz) become one: the one with
// a MusicBrainz ID, else the one with more works, keeps the other spelling
// as an alias. Only records matching made and nobody edited are folded in;
// two MusicBrainz IDs are two people. A bare surname joins only where every
// other spelling of it is one composer.
function mergeComposerSpellings(catalogue, actor) {
  const composers = catalogue.db
    .prepare(
      `SELECT e.id,count(DISTINCT k.target_id) AS works FROM entity e JOIN credit k ON k.contributor_id=e.id AND k.role='composer' AND k.state='active'
       WHERE e.kind='person' AND e.deleted_at IS NULL GROUP BY e.id ORDER BY e.created_at,e.id`,
    )
    .all()
    .map((row) => ({ id: row.id, works: row.works, name: resolvedName(catalogue, row.id, "name"), mbid: artistIdOf(catalogue, row.id) }))
    .filter((person) => typeof person.name === "string" && words(person.name));
  const bySurname = new Map();
  for (const person of composers) {
    const { surname, generation } = nameParts(person.name);
    bySurname.set(`${surname}|${generation}`, [...(bySurname.get(`${surname}|${generation}`) || []), person]);
  }
  const auto = (person) =>
    !hasManualEdits(catalogue, [person.id]) && !catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider!='embedded-tags'").get(person.id);
  let merged = 0;
  for (const group of bySurname.values()) {
    if (group.length < 2) continue;
    const named = group.filter((person) => !bareSurname(person.name));
    const bare = group.filter((person) => bareSurname(person.name));
    // Spellings that all agree with one another.
    const clusters = [];
    for (const person of named) {
      const cluster = clusters.find((members) => members.every((member) => spellingsAgree(member.name, person.name)));
      if (cluster) cluster.push(person);
      else clusters.push([person]);
    }
    // A spelling that fits more than one cluster (Johann Bach, beside Johann
    // Sebastian and Johann Christian) could be either: it stays apart.
    for (const cluster of clusters)
      for (const person of [...cluster])
        if (clusters.some((other) => other !== cluster && other.every((member) => spellingsAgree(member.name, person.name))))
          cluster.splice(cluster.indexOf(person), 1);
    if (clusters.length === 1) clusters[0].push(...bare);
    else if (!clusters.length && bare.length > 1) clusters.push(bare);
    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      const ids = new Set(cluster.map((person) => person.mbid).filter(Boolean));
      if (ids.size > 1) continue;
      const keep = [...cluster].sort((a, b) => Boolean(b.mbid) - Boolean(a.mbid) || b.works - a.works)[0];
      for (const person of cluster) {
        if (person === keep || !auto(person)) continue;
        mergeContributor(catalogue, keep.id, person.id, actor);
        merged++;
      }
    }
  }
  return merged;
}

// How the dropped work's movements land on the kept work's: each drop
// movement's kept movement, or null. Without `addMissing` every movement
// must line up (null when they don't). With it (an admin's merge), the
// movements that line up by title (or by number, where one is untitled) are
// mapped and the rest are null: they move to the kept work as they are.
// Two credits a merge makes the same: the kept row stays. When it was
// removed and the moving one is active, the kept row takes the moving one's
// source and state, so a merge never hides a live credit behind a removed one.
function keepActiveCredit(db, kept, moving) {
  if (kept.state === "removed" && moving.state === "active")
    db.prepare("UPDATE credit SET state='active',source=? WHERE id=?").run(moving.source, kept.id);
}

// A piece's "No. 8" wherever its title gives it ("Etude no. 8 in F major"),
// or a stage work's number after its act ("Act I, 8. Danse des coupes").
function pieceNo(title) {
  const parts = movementParts(title);
  if (parts.piece) return parts.index;
  const match =
    clean(title).match(/(?:^|[\s,(])(?:no|nr|n°)\.?\s*(\d+)(?!\d)/i) || clean(title).match(/^(?:act|akt|acte|atto)\s+[ivx\d]+[,.:]?\s+(\d+)[.)]\s/i);
  return match ? Number(match[1]) : null;
}
// The one movement whose name starts with this whole name and adds only its
// tempo: "Introduction" in "Introduction (Moderato assai; Allegro non troppo)".
function namedWithTempo(movements, title) {
  const name = words(title);
  if (!name || /\d/.test(name)) return null;
  const found = movements.filter((movement) => {
    const rest = clean(movement.title).slice(clean(title).length);
    return words(movement.title).startsWith(name) && /^\s*\(/.test(rest) && words(clean(movement.title).slice(0, clean(title).length)) === name;
  });
  return found.length === 1 ? found[0] : null;
}
// `loose`: the dropped work's movements that don't line up become
// recordings of the kept work on no movement (null), as an album titled
// another way does; only the same title, or the one movement with the
// same "No." number, is taken for a match.
function mergeMapping(catalogue, keep, drop, addMissing, loose = false) {
  const keepMovements = workMovements(catalogue, keep),
    dropMovements = workMovements(catalogue, drop);
  if (!dropMovements.length) return { dropMovements, mapped: [] };
  const full = mapToMovements(
    keepMovements,
    dropMovements.map((m) => ({ movementTitle: resolvedName(catalogue, m.id, "title") || "" })),
  );
  if (full && (!addMissing || full.every((id) => typeof id === "string"))) return { dropMovements, mapped: full };
  if (!addMissing && !loose) return null;
  const used = new Set();
  const mapped = dropMovements.map((d) => {
    const number = loose ? pieceNo(d.title) : null;
    const numbered = number == null ? [] : keepMovements.filter((k) => !used.has(k.id) && pieceNo(k.title) === number);
    const found =
      keepMovements.find((k) => !used.has(k.id) && k.text && k.text === d.text && (k.index == null || d.index == null || k.index === d.index)) ||
      keepMovements.find((k) => !used.has(k.id) && k.index != null && k.index === d.index && (!k.text || !d.text)) ||
      (numbered.length === 1 ? numbered[0] : null) ||
      (loose ? namedWithTempo(keepMovements.filter((k) => !used.has(k.id)), d.title) : null) ||
      // The same number, one name the other with more after it ("I.
      // Introduction" and "I. Introduction - Act 1, Scene 1").
      (loose && d.index != null && d.text
        ? keepMovements.find((k) => !used.has(k.id) && k.index === d.index && k.text && (k.text.startsWith(`${d.text} `) || d.text.startsWith(`${k.text} `)))
        : null);
    if (!found) return null;
    used.add(found.id);
    return found.id;
  });
  return { dropMovements, mapped };
}

// Fold a duplicate work into another. Matching passes require every
// movement to line up; an admin's merge (`addMissing`) moves the movements
// the kept work lacks onto it, at the end, and reports them in `added`.
// A work MusicBrainz shows to be another entry for `keep`'s piece (its
// translation) folds into it, when matching
// made both and no one edited either, and the movements line up. A
// translation's movements the original lacks (an excerpt the Library's
// highlights left out) are added to it, as an admin's merge adds them.
// False otherwise: the duplicate review stays for an admin.
export function mergeIntoOriginal(catalogue, keep, drop, actor, { addMissing = false } = {}) {
  const auto = (id) => {
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    return (
      Boolean(catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id)) &&
      !editedInEditor(catalogue, ids) &&
      !hasManualEdits(catalogue, ids)
    );
  };
  if (keep === drop || !auto(keep) || !auto(drop)) return false;
  return Boolean(mergeWork(catalogue, keep, drop, actor, { addMissing }));
}

export function mergeWork(catalogue, keep, drop, actor, { addMissing = false, loose = false, mapping = mergeMapping(catalogue, keep, drop, addMissing, loose) } = {}) {
  if (!mapping) return false;
  const map = new Map(mapping.dropMovements.map((m, i) => [m.id, mapping.mapped[i]]));
  const added = [];
  const db = catalogue.db;
  db.prepare("UPDATE relation SET target_id=? WHERE kind='performance_work' AND target_id=?").run(keep, drop);
  db.prepare("UPDATE OR IGNORE relation SET target_id=? WHERE kind='collection_member' AND target_id=?").run(keep, drop);
  db.prepare("DELETE FROM relation WHERE kind='collection_member' AND target_id=?").run(drop);
  db.prepare("UPDATE realization SET work_id=? WHERE work_id=?").run(keep, drop);
  for (const [from, to] of map) {
    if (!to && !addMissing) {
      // Recorded on no movement of the kept work: the tracks keep their
      // own titles.
      db.prepare("UPDATE realization_item SET movement_id=NULL WHERE movement_id=?").run(from);
      db.prepare("UPDATE recording_content SET movement_id=NULL WHERE movement_id=?").run(from);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), from);
      continue;
    }
    if (!to) {
      // The kept work has no such movement: this one joins it, last.
      const position = db.prepare("SELECT coalesce(max(position),0)+1 AS n FROM relation WHERE kind='movement' AND source_id=?").get(keep).n;
      db.prepare("UPDATE relation SET source_id=?,position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(keep, position, drop, from);
      added.push(from);
      continue;
    }
    db.prepare("UPDATE realization_item SET movement_id=? WHERE movement_id=?").run(to, from);
    db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(to, from);
    transferIdentities(db, to, from);
    db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), from);
  }
  db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=?").run(drop);
  // An editor merge keeps the chosen work's composer identity. Other roles
  // still move; a work without a composer inherits all dropped composers.
  const keepComposers = addMissing && db.prepare("SELECT 1 FROM credit WHERE target_id=? AND role='composer' AND state='active' LIMIT 1").get(keep);
  for (const credit of db.prepare("SELECT * FROM credit WHERE target_id=?").all(drop)) {
    if (keepComposers && credit.role === "composer") {
      db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
      continue;
    }
    const duplicate = db
      .prepare("SELECT id,state FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ?")
      .get(keep, credit.contributor_id, credit.role, credit.instrument);
    if (duplicate) {
      keepActiveCredit(db, duplicate, credit);
      db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
    } else db.prepare("UPDATE credit SET target_id=? WHERE id=?").run(keep, credit.id);
  }
  // A user who liked or picked either work keeps that on the merged work. The
  // kept work's own pick wins; the dropped work's pick is now one of its realizations.
  for (const state of db.prepare("SELECT * FROM user_work_state WHERE work_id=?").all(drop)) {
    const kept = db.prepare("SELECT * FROM user_work_state WHERE user_id=? AND work_id=?").get(state.user_id, keep);
    if (!kept) db.prepare("UPDATE user_work_state SET work_id=? WHERE user_id=? AND work_id=?").run(keep, state.user_id, drop);
    else {
      db.prepare("UPDATE user_work_state SET favourite=?,picked_realization_id=?,updated_at=? WHERE user_id=? AND work_id=?").run(
        kept.favourite || state.favourite ? 1 : 0,
        kept.picked_realization_id || state.picked_realization_id,
        Math.max(kept.updated_at, state.updated_at),
        state.user_id,
        keep,
      );
      db.prepare("DELETE FROM user_work_state WHERE user_id=? AND work_id=?").run(state.user_id, drop);
    }
  }
  db.prepare("UPDATE OR IGNORE admin_work_pick SET work_id=? WHERE work_id=?").run(keep, drop);
  db.prepare("DELETE FROM admin_work_pick WHERE work_id=?").run(drop);
  transferIdentities(db, keep, drop);
  db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), drop);
  catalogue.audit("work.merge", drop, { into: keep, ...(added.length && { addedMovements: added }) }, actor);
  // The kept work changed too: a page opened on it before the merge is stale.
  catalogue.audit("work.merge-into", keep, { from: drop }, actor);
  return addMissing ? { added } : true;
}

// What merging `drop` into `keep` would do, without doing it: how the
// dropped work's movements land on the kept work's (`added`: the ones that
// would join the kept work), or ok: false.
export function mergePreview(catalogue, keep, drop, { addMissing = false } = {}) {
  const mapping = mergeMapping(catalogue, keep, drop, addMissing);
  if (!mapping) return { ok: false, mapped: [], added: [] };
  const pairs = mapping.dropMovements.map((m, i) => ({ from: m.id, to: mapping.mapped[i] }));
  return { ok: true, mapped: pairs.filter((pair) => pair.to), added: pairs.filter((pair) => !pair.to).map((pair) => pair.from) };
}

function verifiedIdentities(catalogue, entity, kind) {
  return new Set(
    catalogue.db
      .prepare("SELECT provider,record_id FROM external_identity WHERE entity_id=? AND record_kind=? AND provider!='embedded-tags' AND state='active'")
      .all(entity, kind)
      .map((row) => JSON.stringify([row.provider, row.record_id])),
  );
}
const distinctIdentities = (a, b) => a.size > 0 && b.size > 0 && ![...a].some((id) => b.has(id));
function compatibleAutoWorks(catalogue, a, b) {
  // Matching names cannot override distinct verified work or composer identities.
  if (distinctIdentities(verifiedIdentities(catalogue, a, "work"), verifiedIdentities(catalogue, b, "work"))) return false;
  const composers = (work) => {
    const identities = new Map();
    for (const { contributor_id: person } of catalogue.db.prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'").all(work)) {
      const name = words(resolvedName(catalogue, person, "name"));
      identities.set(name, new Set([...(identities.get(name) || []), ...verifiedIdentities(catalogue, person, "artist")]));
    }
    return identities;
  };
  const other = composers(b);
  return ![...composers(a)].some(([name, ids]) => distinctIdentities(ids, other.get(name) || new Set()));
}

export const ARRANGEMENT = /\b(?:arr(?:\.|anged|angement)?|transcr(?:\.|ibed|iption)?|version for|versions? pour|fassung f[üu]r|reduction|orchestrated|orch\.)(?=\s|$|\b)/i;
const arrangement = (catalogue, id) => ARRANGEMENT.test(String(resolvedName(catalogue, id, "title") || ""));
// Duplicate-work questions earlier versions asked: no page answers them, and
// the rules below now decide each pair (different MusicBrainz works, "Aida"
// and its English-lyrics edition, stay apart; the same work merges).
function settleDistinctWorkReviews(catalogue, actor) {
  const db = catalogue.db;
  for (const review of db
    .prepare("SELECT id,target_id FROM review_item WHERE kind='identity' AND status='open' AND json_extract(evidence,'$.reason')='duplicate-work'")
    .all()) {
    db.prepare("UPDATE review_item SET status='resolved' WHERE id=?").run(review.id);
    catalogue.audit("review.auto_resolve", review.target_id, { review: review.id, reason: "decided-by-rule" }, actor);
  }
}

// One work under its title and under that title with a subtitle in
// brackets ("Catfish Row" and "Catfish Row (Suite from "Porgy and Bess")"),
// two albums' copies: merged when matching made both, nobody edited either,
// and every movement of the one lines up with the other's. Brackets naming
// a version, arrangement, edition or year name another piece, and stay.
const OTHER_PIECE = /\d|version|fassung|rev|arr|transcr|orch|edition|ed\.|for\s|pour\s|f[üu]r\s/i;
function mergeSubtitledWorks(catalogue, actor) {
  const db = catalogue.db;
  const groups = new Map();
  const titles = namesOfAll(catalogue, "work", "title");
  const BRACKET = /^(.*\S)\s*\(([^()]*)\)\s*$/;
  // Only a title some other work has with a bracket after it can have a twin.
  const bracketed = new Set();
  for (const title of titles.values()) {
    const bracket = typeof title === "string" && !/\d/.test(title) && title.match(BRACKET);
    if (bracket) bracketed.add(words(bracket[1]));
  }
  if (!bracketed.size) return 0;
  for (const { id } of db
    .prepare("SELECT DISTINCT e.id FROM entity e JOIN external_identity x ON x.entity_id=e.id AND x.record_kind='album-work' WHERE e.kind='work' AND e.deleted_at IS NULL")
    .all()) {
    const title = titles.get(id);
    if (typeof title !== "string" || /\d/.test(title)) continue;
    const bracket = title.match(BRACKET);
    if (!bracketed.has(words(bracket ? bracket[1] : title))) continue;
    const composers = composerNames(catalogue, id);
    if (!composers.length) continue;
    if (bracket && OTHER_PIECE.test(bracket[2])) continue;
    const key = workKey(bracket ? bracket[1] : title, composers);
    groups.set(key, [...(groups.get(key) || []), { id, subtitled: Boolean(bracket) }]);
  }
  const movementCount = (id) => workMovements(catalogue, id).length;
  const recordings = (id) => db.prepare("SELECT count(*) AS n FROM realization WHERE work_id=?").get(id).n;
  const auto = (id) => {
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    return !editedInEditor(catalogue, ids) && !hasManualEdits(catalogue, ids);
  };
  let merged = 0;
  for (const entries of groups.values()) {
    if (entries.length < 2 || !entries.some((entry) => entry.subtitled) || !entries.some((entry) => !entry.subtitled)) continue;
    const ids = entries.map((entry) => entry.id).sort((a, b) => movementCount(b) - movementCount(a) || recordings(b) - recordings(a));
    const keep = ids[0];
    if (!movementCount(keep) || !auto(keep)) continue;
    for (const id of ids.slice(1))
      if (
        movementCount(id) &&
        auto(id) &&
        !keptDistinct(catalogue, keep, id) &&
        compatibleAutoWorks(catalogue, keep, id) &&
        mergeMapping(catalogue, keep, id, false, true)?.mapped.every(Boolean) &&
        mergeWork(catalogue, keep, id, actor, { loose: true })
      )
        merged++;
  }
  return merged;
}

// One work the number alone can't join, for a composer with two catalogues or
// an album that gives none: "Suite bergamasque", "…, L. 75" and "…, CD 82".
// Two works by one composer are one when
// - they share a number ("S 124" and "S. 124", "L. 115, CD 123" and "CD 123")
//   and a word of their names;
// - or their names, less numbers and key, are the same and name something
//   ("La mer"), and no catalogue numbers both, differently;
// - or, where the name is only a form ("Nocturnes", "Concerto in F"), their
//   movements are the same by name.
// In each case what movements both have line up, neither is an arrangement or
// a part ("Suite", "Overture") of the other, and no third work fits as well.
const FORM_WORD = /^(?:a|an|the|le|la|les|der|die|das|il|i|in|of|de|du|des|d|for|pour|per|fur|and|et|und|no|nr|op|opus|major|minor|dur|moll|flat|sharp|[a-h]|\d+|[ivx]+|two|three|four|five|six|deux|trois|quatre|cinq|sei|sechs|douze|piano|pianoforte|klavier|violin|viola|cello|violoncello|flute|clarinet|oboe|organ|orchestra|orchestre|strings?|solo|grand|grande?s|petite?s?|small|little|short|works?|pieces?|pezzi|stucke|morceaux|symphon\w*|sinfoni\w*|concert\w*|konzert\w*|sonat\w*|suites?|partitas?|partie|quartets?|quintets?|trios?|duos?|sextets?|octets?|nocturnes?|preludes?|preludio\w*|etudes?|studies|study|waltz\w*|valses?|mazurkas?|polonaises?|ballades?|scherz\w*|impromptus?|rhapsod\w*|fantas\w*|fugues?|fuga|toccatas?|variations?|variationen|intermezz\w*|romances?|romanz\w*|songs?|lieder|lied|melodies?|dances?|danses?|tanze?|marche?s?|minuets?|menuets?|bagatelles?|caprice?s?|capricci\w*|serenades?|overtures?|ouvertures?|images|book|livre|heft|volume|mass|messe|missa|requiem|motets?|cantatas?|psalms?|hymns?|ave|maria|pater|noster|elegie|elegy|reverie|berceuse|barcarolle|album|leaf|albumblatt|klavierstuck\w*)$/;
const PART_WORD = /\b(?:suite|overture|ouverture|book|livre|heft|volume|vol|part|act|excerpts?|selections?|version|fassung|revised|edition|chorus|aria|first|second|third|premiere|deuxieme|troisieme|early|youth)\b/g;
const NUMBERED = /(?<![\p{L}\d.])(?!(?:No|Nr|Nos|Book|Bk|Vol|Pt|Act|Part|CD(?=\s?\d\b))\b)([A-Z][A-Za-z]{0,3}|op|opus)\.?\s*(\d+[a-z]{0,3}(?:\/(?:bis|ter|[ivx]+))?)(?:\s*(?:\/|,?\s*(?:[Nn]o|[Nn]r)\.?)\s*(\d+[a-z]*))?(?![\p{L}\d])/gu;
const TEMPO_TAIL = /(?<=\S \S+ )(?:(?:tres|molto|poco|assez|un peu|sehr|etwas) )*(?:modere|lent|anime|vif|allegro|allegretto|andante|andantino|adagio|largo|larghetto|lento|presto|vivace|moderato|langsam|massig|lebhaft|ruhig)(?: (?:molto|assai|con moto|con brio|ma non troppo))?$/;
const twinNames = new Map();
export function twinName(title) {
  if (twinNames.size > 5000) twinNames.clear();
  return twinNames.get(title) || twinNames.set(title, readTwinName(title)).get(title);
}
function readTwinName(title) {
  const numbers = new Map();
  const bare = clean(title).replace(NUMBERED, (_, system, number, piece) => {
    const name = system.toLowerCase().replace("opus", "op");
    if (!numbers.has(name)) numbers.set(name, `${number.toLowerCase()}${piece ? `:${piece}` : ""}`);
    return " ";
  });
  // What brackets add: another name of the work ("My Country"), or which one
  // it is ("Winter"), its version ("For 12 Celli") or its place ("2").
  const brackets = [];
  const plain = words(bare.replace(/\(([^()]*)\)/g, (all, inner) => {
    if (/^\s*\d{4}\s*$/.test(inner)) return " ";
    if (ARRANGEMENT.test(inner) || words(inner).match(PART_WORD) || /^\s*(?:\d|for\b|pour\b|f[üu]r\b)/i.test(inner)) return ` ${inner} `;
    if (words(inner)) brackets.push(words(inner));
    return " ";
  }));
  const key = plain.match(KEY_PHRASE)?.[0] || "";
  const name = plain
    // "Prélude à l'après-midi d'un faune. Très modéré": its tempo.
    .replace(TEMPO_TAIL, " ")
    .replace(KEY_PHRASE, " ")
    .replace(/\b(?:for|pour|fur) (?:piano|violin|cello|violoncello|clarinet|flute)(?: solo)? (?:and|et|und) (?:orchestra|orchestre|orchester)\b/g, " ")
    .replace(/^\d+ /, "")
    .replace(/\s+/g, " ")
    .trim();
  return { numbers, name, key, bracket: brackets.join("|"), parts: [...new Set(plain.match(PART_WORD) || [])].sort().join(" "), distinctive: name.split(" ").some((word) => word.length > 2 && !FORM_WORD.test(word)) };
}
function mergeTwinWorks(catalogue, albumId, actor) {
  const db = catalogue.db;
  const people = new Map();
  // After one album's match, the works of the composers it holds.
  const here = `AND c.contributor_id IN (SELECT o.contributor_id FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
    CROSS JOIN realization r ON r.id=i.realization_id CROSS JOIN credit o ON o.target_id=r.work_id AND o.role='composer' AND o.state='active'
    WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)`;
  for (const { id, person } of prepareOnce(
    db,
    `SELECT e.id,c.contributor_id AS person FROM entity e JOIN credit c ON c.target_id=e.id AND c.role='composer' AND c.state='active'
     WHERE e.kind='work' AND e.deleted_at IS NULL AND EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=e.id AND x.record_kind='album-work') ${albumId == null ? "" : here} ORDER BY e.created_at,e.id,person`,
  ).all(...(albumId == null ? [] : [String(albumId)])))
    people.set(id, [...(people.get(id) || []), person]);
  const works = [...people].flatMap(([id, by]) => {
    const title = resolvedName(catalogue, id, "title");
    if (typeof title !== "string") return [];
    const composers = composerNames(catalogue, id);
    const twin = twinName(title);
    const familiar = familiarName(twin.name, composers);
    return [{ id, by: by.join(), title, arranged: numberedByAnother(title, composers), ...twin, spelled: twin.name, ...(familiar && { familiar, name: familiar, distinctive: true, parts: "" }) }];
  });
  const movementsOf = new Map();
  const movements = (id) => movementsOf.get(id) || movementsOf.set(id, workMovements(catalogue, id)).get(id);
  const named = (movement) => movement.text.split(" ").filter((word) => !/^(?:in|the|\d+)$/.test(word));
  // Every movement of the shorter list by its name in the longer, in number.
  const aligned = (a, b) => {
    const [few, many] = [movements(a.id), movements(b.id)].sort((x, y) => x.length - y.length);
    const fits = [
      (m, other) => m.text === other.text,
      (m, other) => ` ${other.text} `.startsWith(` ${m.text} `) || ` ${m.text} `.startsWith(` ${other.text} `),
      (m, other) => sharesWord(m.title, other.title),
    ];
    const matches = few.map((m) => {
      const near = many.filter((other) => m.text && other.text && (m.index == null || other.index == null || m.index === other.index));
      return fits.map((fit) => near.find((other) => fit(m, other))).find(Boolean);
    });
    const exact = few.reduce((sum, m, i) => sum + (matches[i] && matches[i].text.startsWith(m.text.split(" ").slice(0, 3).join(" ")) ? named(m).length : 0), 0);
    // Movements with names of their own ("Nuages"), not tempos.
    const own = few.filter((m, i) => matches[i] && m.text.split(" ").some((word) => word.length > 3 && !FORM_WORD.test(word) && !BARE_TEMPO.test(word) && !/^(?:molto|assai|troppo|moto|brio|agitato|espressivo|poco|quasi|tempo)$/.test(word) && ` ${matches[i].text} `.includes(` ${word} `))).length;
    return { all: matches.every(Boolean) && new Set(matches).size === few.length, count: few.length, same: few.length === many.length, exact, own };
  };
  const twins = (a, b) => {
    if (a.bracket && b.bracket && a.bracket !== b.bracket) return false;
    // A transcription still under the original's composer is not the original.
    if (a.arranged !== b.arranged) return false;
    // "Pictures at an Exhibition (Orch. M. Ravel)" is the "Pictures at an
    // Exhibition" of a Library where only orchestras play it.
    if (orchestrated(a, b) || orchestrated(b, a)) return true;
    const lines = aligned(a, b);
    // "Préludes" with Book 1's twelve, by name, is Book 1.
    const book = lines.all && lines.same && lines.own > 2;
    const parts = (work) => (book ? work.parts.replace(/\b(?:book|livre|heft|volume|vol)\b/g, "").trim() : work.parts);
    if (parts(a) !== parts(b) || ARRANGEMENT.test(a.title) !== ARRANGEMENT.test(b.title) || !sameArranger(a.title, b.title)) return false;
    if (a.key && b.key && a.key.replace(/ major$/, "") !== b.key.replace(/ major$/, "")) return false;
    const shared = [...a.numbers].filter(([system]) => b.numbers.has(system));
    if (shared.some(([system, number]) => b.numbers.get(system) !== number)) return false;
    // "The Carnival of the Animals" and "Le Carnaval des animaux".
    if (a.familiar && a.familiar === b.familiar && a.spelled !== b.spelled) return true;
    // "Lincoln Portrait" and "Lincoln Portraits".
    if (a.name !== b.name && a.distinctive && b.distinctive && a.name.includes(" ") && a.name.replace(/s$/, "") === b.name.replace(/s$/, "")) return lines.count === 0;
    // The same number, and a name in common.
    if (shared.length) return a.name === b.name || (sharesWord(a.name, b.name) && (lines.count === 0 || lines.all || lines.count > 2));
    // Lesure numbered Debussy's works twice, L. and later CD: one catalogue.
    const renumbered = (x, y) => x.numbers.has("l") && !x.numbers.has("cd") && y.numbers.has("cd");
    if (a.name === b.name && (a.distinctive ? a.numbers.size + b.numbers.size + lines.count > 0 || a.name.includes(" ") : lines.own > 0 || renumbered(a, b) || renumbered(b, a))) return lines.all;
    const [short, long] = [a.name, b.name].sort((x, y) => x.length - y.length);
    return Boolean(short) && ` ${long} `.includes(` ${short} `) && lines.all && lines.count > 1 && (lines.exact > 5 || book);
  };
  const auto = (id) => {
    const ids = [id, ...movements(id).map((m) => m.id)];
    return !editedInEditor(catalogue, ids) && !hasManualEdits(catalogue, ids);
  };
  const artistsOf = prepareOnce(
    db,
    `SELECT DISTINCT json_extract(t.evidence,'$.hints.artist') AS name FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state='active' AND (SELECT count(*) FROM realization_item o WHERE o.realization_id=r.id)>1`,
  );
  const ORCHESTRATED = /\s*\((?:orch\.|orchestrated)[^()]*\)\s*$/i;
  const orchestrated = (version, plain) => {
    if (!ORCHESTRATED.test(version.title) || ARRANGEMENT.test(plain.title) || words(version.title.replace(ORCHESTRATED, "")) !== words(plain.title)) return false;
    // Whole recordings: an excerpt's tag may name the conductor alone.
    const artists = artistsOf.all(plain.id);
    return artists.length > 0 && artists.every((row) => ENSEMBLE.test(row.name || ""));
  };
  // MusicBrainz can hold a work twice (Rachmaninoff's Second beside a "catch-all
  // for arrangements" of it), its movements parts of both: two verified works
  // with the same numbers and name, and a movement in common, are one.
  const parts = prepareOnce(
    db,
    `SELECT DISTINCT json_extract(t.evidence,'$.hints.workId') AS id FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND i.movement_id IS NOT NULL`,
  );
  const sameWork = (a, b) => {
    if (!a.numbers.size || a.name !== b.name || JSON.stringify([...a.numbers]) !== JSON.stringify([...b.numbers])) return false;
    // Vocalise, op. 34 no. 14, and its composer's orchestration, one title: a
    // listener has two copies of one work.
    if (words(a.title) === words(b.title) && [...a.numbers.values()].some((number) => number.includes(":"))) return true;
    const held = new Set(parts.all(a.id).map((row) => row.id).filter(Boolean));
    return parts.all(b.id).some((row) => held.has(row.id));
  };
  // A list that numbers each movement once is better than one that divides them.
  const plainList = (id) => {
    const numbers = movements(id).map((m) => m.index);
    return numbers.length > 1 && numbers.every(Boolean) && new Set(numbers).size === numbers.length;
  };
  const live = prepareOnce(db, "SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL");
  let merged = 0;
  for (const all of Map.groupBy(works, (work) => work.by).values()) {
    if (all.length < 2) continue;
    // Only works sharing a number or a word of their names are compared.
    const near = new Map();
    for (const work of all)
      for (const token of new Set([...[...work.numbers].map((pair) => pair.join(":")), work.name, ...work.name.split(" ").filter((word) => word.length > 3)]))
        near.set(token, [...(near.get(token) || []), work]);
    const pairs = new Map();
    for (const group of near.values())
      if (group.length > 1 && group.length < 60)
        group.forEach((a, i) => group.slice(i + 1).forEach((b) => {
          const key = `${a.id}|${b.id}`;
          if (!pairs.has(key)) pairs.set(key, twins(a, b) ? [a, b] : null);
        }));
    const found = [...pairs.values()].filter(Boolean);
    if (!found.length) continue;
    const like = new Map();
    for (const [a, b] of found) for (const [x, y] of [[a, b], [b, a]]) like.set(x, new Set([...(like.get(x) || []), y]));
    const done = new Set();
    for (const start of like.keys()) {
      if (done.has(start)) continue;
      const family = new Set([start]);
      for (const work of family) for (const other of like.get(work)) family.add(other);
      for (const work of family) done.add(work);
      // Two of them numbered apart: which of the two the rest are isn't known.
      const numbers = new Map();
      for (const work of family) for (const [system, number] of work.numbers) numbers.set(system, new Set([...(numbers.get(system) || []), number]));
      if ([...numbers.values()].some((held) => held.size > 1) || new Set([...family].map((work) => work.bracket).filter(Boolean)).size > 1) continue;
      const verified = (id) => verifiedIdentities(catalogue, id, "work").size;
      const divided = [...family].some((work) => plainList(work.id) && !listHasGaps(movements(work.id)));
      const [keep, ...rest] = [...family].sort((a, b) => (divided ? plainList(b.id) - plainList(a.id) : 0) || movements(b.id).length - movements(a.id).length || verified(b.id) - verified(a.id) || b.numbers.size - a.numbers.size || all.indexOf(a) - all.indexOf(b));
      if (!auto(keep.id)) continue;
      const before = merged;
      for (const other of rest) {
        const { id } = other;
        if (auto(id) && !keptDistinct(catalogue, keep.id, id) && (compatibleAutoWorks(catalogue, keep.id, id) || sameWork(keep, other)) && ((keep.familiar && keep.spelled !== other.spelled) || orchestrated(keep, other) || orchestrated(other, keep) ? joinWhole(catalogue, keep.id, id, actor) : mergeWork(catalogue, keep.id, id, actor, { loose: true }))) merged++;
      }
      // Named by the title that says which work it is.
      const [numbered] = rest
        .filter((work) => work.numbers.size && !live.get(work.id) && (!keep.numbers.size || (!keep.key && work.key) || (keep.numbers.has("cd") && work.numbers.has("l"))))
        .sort((a, b) => b.numbers.size - a.numbers.size);
      if (merged > before && numbered) new Metadata(catalogue).derived(keep.id, "title", numbered.title);
    }
  }
  const joined = joinSetPieces(catalogue, works, { movements, auto }, actor);
  return merged + joined + joinSameMusic(catalogue, works, { auto }, actor);
}

// Two entries of one work whose movements are named in two languages, or of
// which each has some the other lacks: paired by MusicBrainz work, name or
// number, and the rest added in the order of their numbers.
function joinWhole(catalogue, keep, drop, actor, leaves = new Map()) {
  const db = catalogue.db;
  const [kept, dropMovements] = [workMovements(catalogue, keep), workMovements(catalogue, drop)];
  const squashed = (movement) => movement.text.replace(/ /g, "");
  const number = (movement) => movement.index ?? pieceNo(movement.title);
  const found = new Map();
  // The surest way first, over all of them, so a number two movements share
  // ("VIII. Catacombae", "VIII. Con mortuis") goes to the one it names.
  for (const fits of [
    (m, other) => leaves.has(m.id) && leaves.get(m.id) === leaves.get(other.id),
    (m, other) => m.text && squashed(m) === squashed(other) && (number(m) == null || number(other) == null || number(m) === number(other)),
    (m, other) => number(m) === number(other) && sharesWord(m.text, other.text),
    (m, other) => number(m) != null && number(m) === number(other),
    (m, other) => sharesWord(m.text.replace(/ [ivx]+$/, ""), other.text),
  ])
    for (const m of dropMovements) {
      const other = !found.has(m.id) && kept.find((one) => ![...found.values()].includes(one.id) && fits(m, one));
      if (other) found.set(m.id, other.id);
    }
  const mapped = dropMovements.map((m) => found.get(m.id) ?? null);
  // Its other name still finds it, in a search and for the next album.
  const [title, other] = [keep, drop].map((id) => String(resolvedName(catalogue, id, "title") || ""));
  const names = [keep, drop].flatMap((id) => resolvedName(catalogue, id, "aliases") || []);
  if (!mergeWork(catalogue, keep, drop, actor, { addMissing: true, mapping: { dropMovements, mapped } })) return false;
  if (words(other) !== words(title)) new Metadata(catalogue).derived(keep, "aliases", [...new Set([...names, other])].filter((name) => name !== title));
  const all = workMovements(catalogue, keep);
  if (mapped.includes(null) && all.every((movement) => number(movement) != null)) {
    db.prepare("UPDATE relation SET position=position+4000000 WHERE kind='movement' AND source_id=?").run(keep);
    all.sort((a, b) => number(a) - number(b)).forEach((movement, i) => db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(i + 1, keep, movement.id));
  }
  return true;
}

// One work under two titles that nothing in the titles joins, though the
// files say it is one:
// - every track of the one is, by MusicBrainz's work IDs, music the other has
//   too: "Cinq Morceaux de fantaisie, op. 3 no. 1" and the set's first piece;
// - one album heads both alike, with a number, and tags the WORK of only some:
//   the last variations of "Ah, vous dirai-je, maman", Wf 12/2;
// - a symphony or requiem someone completed, credited to the two of them on one
//   album and to its composer on another (Mahler's Tenth).
function joinSameMusic(catalogue, works, { auto }, actor) {
  const db = catalogue.db;
  const tracksOf = prepareOnce(
    db,
    `SELECT i.id AS item,i.segment_id AS segment,i.movement_id AS movement,json_extract(t.evidence,'$.albumId') AS album,json_extract(t.evidence,'$.hints.title') AS title,
       json_extract(t.evidence,'$.hints.composer') AS composer,json_extract(t.evidence,'$.hints.workId') AS leaf
     FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id
     WHERE r.work_id=? AND t.state='active'`,
  );
  const live = prepareOnce(db, "SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL");
  const composersIn = prepareOnce(db, "SELECT contributor_id AS id FROM credit WHERE target_id=? AND role='composer' AND state='active' ORDER BY position");
  const left = works.filter((work) => live.get(work.id));
  const tracks = new Map(left.map((work) => [work.id, tracksOf.all(work.id)]));
  const authors = new Map(left.map((work) => [work.id, composersIn.all(work.id).map((row) => row.id)]));
  const headOf = ({ title, composer }) => {
    const head = splitTitle(withoutComposer(title || "", composer ? JSON.parse(composer) : [])).head || "";
    return /\d/.test(head) ? words(head) : "";
  };
  const holding = new Map();
  for (const work of left)
    for (const token of new Set(tracks.get(work.id).flatMap((track) => [track.leaf, headOf(track) && `${track.album}|${headOf(track)}`]).filter(Boolean)))
      holding.set(token, [...(holding.get(token) || []), work]);
  // A piece and its set share the set's number ("op. 3 no. 1", "op. 3").
  const base = (number) => number.split(":")[0];
  const alike = (a, b) =>
    a.arranged === b.arranged &&
    a.parts === b.parts &&
    ARRANGEMENT.test(a.title) === ARRANGEMENT.test(b.title) &&
    sameArranger(a.title, b.title) &&
    !(a.bracket && b.bracket && a.bracket !== b.bracket) &&
    [...a.numbers].every(([system, number]) => {
      const other = b.numbers.get(system);
      return !other || other === number || (base(other) === base(number) && (!other.includes(":") || !number.includes(":")));
    });
  const sameLeaves = (a, b) => {
    const has = new Set(tracks.get(b.id).map((track) => track.leaf));
    const own = tracks.get(a.id);
    return own.length > 0 && own.every((track) => track.leaf && has.has(track.leaf));
  };
  const sameHeads = (a, b) => {
    const [own, others] = [tracks.get(a.id), tracks.get(b.id)];
    const heads = new Set([...own, ...others].map((track) => `${track.album}|${headOf(track)}`));
    const names = new Set(others.map((track) => words(track.title)));
    return own.length > 0 && others.length > 0 && heads.size === 1 && Boolean(headOf(own[0])) && own.every((track) => !names.has(words(track.title)));
  };
  const completed = (a, b) =>
    authors.get(a.id).length > 1 && authors.get(b.id).length === 1 && authors.get(a.id)[0] === authors.get(b.id)[0] && /^(?:symphon|sinfoni|requiem)/.test(a.name) && titleKey(a.title) === titleKey(b.title) && /\d|requiem/.test(titleKey(a.title));
  let joined = 0;
  const join = (keep, drop) => {
    if (!live.get(keep.id) || !live.get(drop.id) || !auto(keep.id) || !auto(drop.id) || keptDistinct(catalogue, keep.id, drop.id) || !compatibleAutoWorks(catalogue, keep.id, drop.id)) return false;
    const leaves = new Map([keep, drop].flatMap((work) => tracks.get(work.id).filter((track) => track.movement && track.leaf).map((track) => [track.movement, track.leaf])));
    const byLeaf = new Map(tracks.get(keep.id).filter((track) => track.movement && track.leaf).map((track) => [track.leaf, track.movement]));
    if (!joinWhole(catalogue, keep.id, drop.id, actor, leaves)) return false;
    // A piece on its own takes its place among the set's.
    for (const track of tracks.get(drop.id)) {
      const movement = !track.movement && byLeaf.get(track.leaf);
      if (!movement) continue;
      db.prepare("UPDATE realization_item SET movement_id=? WHERE id=?").run(movement, track.item);
      db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(movement, track.segment);
    }
    tracks.set(keep.id, tracksOf.all(keep.id));
    return Boolean(++joined);
  };
  for (const work of left) {
    if (!live.get(work.id)) continue;
    const near = [...new Set(tracks.get(work.id).flatMap((track) => [track.leaf, `${track.album}|${headOf(track)}`]).flatMap((token) => holding.get(token) || []))];
    const found = near.filter((other) => other !== work && other.by === work.by && live.get(other.id) && alike(work, other) && (sameLeaves(work, other) || sameHeads(work, other)));
    if (found.length === 1) {
      const [other] = found;
      // Kept: the one with more movements, more recordings, a fuller title.
      const size = (one) => [workMovements(catalogue, one.id).length, tracks.get(one.id).length, one.numbers.size, one.title.length];
      const [a, b] = [size(other), size(work)];
      const at = a.findIndex((n, i) => n !== b[i]);
      if (at >= 0 && b[at] > a[at] && (sameLeaves(other, work) || sameHeads(other, work))) join(work, other);
      else join(other, work);
    }
  }
  for (const work of left.filter((one) => authors.get(one.id).length > 1 && live.get(one.id))) {
    const found = left.filter((other) => live.get(other.id) && completed(work, other) && alike(work, other));
    if (found.length === 1) join(found[0], work);
  }
  return joined;
}

// One piece an album titles with its set's name and number, "4 Impromptus,
// D. 899 no. 3 in G-flat major: Andante", is that piece of the set the Library
// has, not a work of its own.
function joinSetPieces(catalogue, works, { movements, auto }, actor) {
  const db = catalogue.db;
  const live = prepareOnce(db, "SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL");
  const tagged = prepareOnce(
    db,
    `SELECT json_extract(t.evidence,'$.hints.work') AS work FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state='active' AND work!=''`,
  );
  let joined = 0;
  for (const piece of works) {
    if (movements(piece.id).length > 1 || !live.get(piece.id) || ARRANGEMENT.test(piece.title)) continue;
    const [system, number] = [...piece.numbers].find(([, value]) => /^\d+[a-z]*:\d+$/.test(value)) || [];
    const [base, place] = number?.split(":") || [];
    const others = works.filter((work) => work.by === piece.by && work !== piece && work.arranged === piece.arranged && live.get(work.id));
    const listed = system && /^\d+\s+\p{L}/u.test(piece.title);
    // "Candide (Overture)" is Candide's overture.
    const [, name, part] = piece.title.match(/^(.*\S)\s*\(([^()]*)\)\s*$/) || [];
    const placed = (set) => {
      if (listed && set.name === piece.name && set.numbers.get(system) === base && movements(set.id).length > 1)
        return movements(set.id).filter((m) => movementPiece(m, catalogueSubject(set.title)) === Number(place));
      // "Lullaby, Op. 16 No. 1" is No. 1 of the 6 Songs, op. 16, whatever
      // either calls it: a piece numbered so, not a sonata's first movement,
      // nor one whose WORK tag has another number (an orchestral version). One
      // named by its form alone, nickname or not ("Nocturne, Op. 9 No. 2", the
      // "Revolutionary" Étude), is a work of its own.
      if (system && twinName(piece.title.replace(/["“][^"”]*["”]/g, " ")).distinctive && !tagged.all(piece.id).some((row) => provablyDifferent(catalogueSubject(row.work), catalogueSubject(set.title))) && set.numbers.get(system) === base && !ARRANGEMENT.test(set.title)) return movements(set.id).filter((m) => pieceNo(m.title) === Number(place));
      if (part && words(name) === words(set.title)) return movements(set.id).filter((m) => m.text && m.text === words(part));
      return [];
    };
    const sets = others.map((set) => ({ set, own: placed(set) })).filter(({ own }) => own.length);
    if (sets.length !== 1) continue;
    const [{ set, own }] = sets;
    if (own.length !== 1 || !auto(set.id) || !auto(piece.id) || keptDistinct(catalogue, set.id, piece.id)) continue;
    // The piece's MusicBrainz work isn't the set's.
    db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND record_kind='work'").run(piece.id);
    const whole = db.prepare("SELECT i.id,s.id AS segment FROM realization_item i JOIN realization r ON r.id=i.realization_id JOIN segment s ON s.id=i.segment_id WHERE r.work_id=? AND i.movement_id IS NULL").all(piece.id);
    const dropMovements = movements(piece.id);
    if (!mergeWork(catalogue, set.id, piece.id, actor, { mapping: { dropMovements, mapped: dropMovements.map(() => own[0].id) } })) continue;
    for (const item of whole) {
      db.prepare("UPDATE realization_item SET movement_id=? WHERE id=?").run(own[0].id, item.id);
      db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(own[0].id, item.segment);
    }
    joined++;
  }
  return joined;
}

// Repairs catalogues built by the per-album grouping rule: same-named composers
// and same works that were created once per album. Only auto-created entities
// without manual edits are merged; anything else is kept apart.
export function mergeDuplicateAutoWorks(catalogue, { actor = null, albumId = null } = {}) {
  return transaction(catalogue.db, () => {
    settleDistinctWorkReviews(catalogue, actor);
    let index = catalogueIndex(catalogue);
    const people = mergeDuplicateComposers(catalogue, index, actor);
    if (people) index = catalogueIndex(catalogue);
    let works = 0;
    for (const [key, ids] of index.works) {
      if (ids.length < 2) continue;
      // Same composers and a title with no number ("Prelude", "Ave Maria")
      // can be two pieces: kept apart. A catalogue number, or a title with a
      // number of its own ("Symphony No. 5", "Z. 629"), is identity.
      if (!/\d/.test(JSON.parse(key)[1])) continue;
      const hasAlbumWork = (id) => catalogue.db
        .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id);
      const auto = (id) =>
        hasAlbumWork(id) &&
        !hasManualEdits(catalogue, [id, ...workMovements(catalogue, id).map((m) => m.id)]);
      // An edited work is kept; else the one with most movements, so a work
      // known only from whole-work tracks folds into the one with movements
      // (its tracks stay whole-work recordings) and not the reverse, which
      // the movements could never follow.
      const movementCount = (id) => workMovements(catalogue, id).length;
      const keep = ids.find((id) => !auto(id)) || [...ids].sort((a, b) => movementCount(b) - movementCount(a))[0];
      const severalEdited = ids.filter((id) => !auto(id)).length > 1;
      for (const id of ids.filter((id) => id !== keep))
        // An admin said these are two works: never merged, never asked again.
        if (keptDistinct(catalogue, keep, id)) continue;
        // A work made outside automatic album matching is never folded into
        // another work, nor used to absorb an auto-created one.
        else if (!hasAlbumWork(keep) || !hasAlbumWork(id) || severalEdited) continue;
        // An arrangement ("version for 2 pianos", "transcr. Pletnev") shares
        // the original's key but is not the original: kept apart.
        else if (arrangement(catalogue, keep) !== arrangement(catalogue, id) || !sameArranger(...[keep, id].map((work) => String(resolvedName(catalogue, work, "title") || "")))) continue;
        // Same title and number, different verified MusicBrainz works or
        // composers: different works, kept apart without asking.
        else if (!compatibleAutoWorks(catalogue, keep, id)) continue;
        // Movements that don't line up ("Act I, 8. Danse des coupes" in a
        // selection, "No. 8 Goblet Dance" in the whole ballet) are recordings
        // of the work on no movement, under their own titles.
        else if (mergeWork(catalogue, keep, id, actor, { loose: true })) works++;
    }
    works += mergeSubtitledWorks(catalogue, actor);
    works += mergeTwinWorks(catalogue, albumId, actor);
    return { people, works };
  });
}

// Two catalogue identities that cannot be one piece under any reading.
// Liszt's numbers write a version or piece three ways ("S443i", "S. 443/1",
// "S443 No. 1"), and a lone "i" may be a letter, so each reading is tried:
// different when the base numbers differ, the letters after the number
// differ, or both give a sub-number and those differ. A set and its
// numbered piece ("S145" and "S145 No. 1"), notation twins ("S. 443/1" and
// "S443i") and two systems ("Sz. 107", "BB 105") are not.
const ROMAN_SUFFIX = /^(?:i{1,3}|iv|v|vi{1,3}|ix|x)$/;
function catalogueReadings(subject) {
  const match = subject.match(/^cat:([a-z]+):(\d+)([a-z]*)(?:\/([0-9a-z]+))?(?::([0-9A-Za-z/]+))?$/);
  if (!match) return null;
  const [, system, base, suffix, slash, piece] = match;
  const sub = piece || (slash && /^\d/.test(slash) ? slash : "") || "";
  const readings = [];
  const add = (letters, number) => readings.push({ system, base, letters, sub: number });
  if (ROMAN_SUFFIX.test(suffix) && !sub) {
    add("", String(romanValue(suffix)));
    if (suffix.length === 1) add(suffix, "");
  } else add(suffix, sub.replace(/[a-z]+$/, ""));
  return readings;
}
export function provablyDifferent(a, b) {
  const x = catalogueReadings(a),
    y = catalogueReadings(b);
  if (!x || !y || x[0].system !== y[0].system) return false;
  const differ = (p, q) =>
    p.base !== q.base || p.letters !== q.letters || (p.sub && q.sub && p.sub !== q.sub);
  return x.every((p) => y.every((q) => differ(p, q)));
}

// Tracks whose WORK tag names another piece than their title does: a file
// MusicBrainz links to the wrong recording, "Variations on a Theme of Chopin,
// 22: Variation 3" tagged as the Paganini Rhapsody's. The tracks on both
// sides, titled with the same work, share a WORK tag that agrees with that
// title: it is this track's too. Track id -> { hints, like }, `like` being the
// track before it.
function strayWorkTags(rows) {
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
      provablyDifferent(catalogueSubject(track.work), catalogueSubject(before.work))
    )
      strays.set(track.id, { hints: { ...track.hints, work: `${before.work}: ${tail}`, workId: "" }, like: before.id });
  }
  return strays;
}
const albumTracks = (catalogue, albumId) =>
  catalogue.db
    .prepare("SELECT id,evidence FROM track_link WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
    .all(String(albumId))
    .map((row) => ({ ...row, evidence: JSON.parse(row.evidence) }));

// A stray (above) matched by its WORK tag before titles were weighed against
// it: taken out of that work, and put between its neighbours where they are
// one recording on no movement yet, for placeVariations to place. Otherwise
// this match adds it to their work.
function repairStrayTracks(catalogue, albumId, actor, strays) {
  const db = catalogue.db;
  const itemsOf = db.prepare(
    `SELECT i.id,i.movement_id,i.sequence,i.realization_id AS realization,r.work_id AS work,r.performance_work_id AS pw FROM realization_item i
     JOIN segment s ON s.id=i.segment_id JOIN realization r ON r.id=i.realization_id WHERE s.track_link_id=? ORDER BY i.sequence`,
  );
  const placed = db.prepare("SELECT 1 FROM realization_item WHERE realization_id=? AND movement_id IS NOT NULL LIMIT 1");
  for (const [track, { hints, like }] of strays) {
    const items = itemsOf.all(track);
    const beside = itemsOf.all(like).at(-1);
    if (!items.length || !beside || items.some((item) => item.work === beside.work)) continue;
    const works = [...new Set([beside.work, ...items.map((item) => item.work)])];
    const ids = works.flatMap((work) => [work, ...workMovements(catalogue, work).map((m) => m.id)]);
    if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    transaction(db, () => {
      for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
      if (!placed.get(beside.realization)) {
        const { evidence } = db.prepare("SELECT evidence FROM track_link WHERE id=?").get(track);
        const recording = catalogue.createEntity("recording", { durationMs: JSON.parse(evidence).durationMs });
        new Metadata(catalogue).derived(recording, "title", clean(hints.title));
        catalogue.relate("recording_performance", recording, db.prepare("SELECT source_id FROM relation WHERE id=?").get(beside.pw).source_id);
        placeTrack(catalogue, beside.realization, beside.pw, recording, catalogue.segment(track, { kind: "whole" }), null);
        // Added last: back between its neighbours.
        const [own] = itemsOf.all(track);
        shiftUp(catalogue, "realization_item", "sequence", "realization_id=?", [beside.realization], beside.sequence + 1);
        db.prepare("UPDATE realization_item SET sequence=? WHERE id=?").run(beside.sequence + 1, own.id);
      }
      catalogue.audit("work.repair_stray_tag", beside.work, { albumId, track, from: items[0].work }, actor);
    });
  }
}

// Recordings of a variation set an earlier version filed on no movement,
// all or nothing: their variations take the movements the work has.
function placeVariations(catalogue, albumId, actor, strays) {
  const db = catalogue.db;
  const recordings = db
    .prepare(
      `SELECT r.id,r.work_id AS work,r.performance_work_id AS pw FROM realization r WHERE r.id IN (
         SELECT i.realization_id FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
         WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)
       AND NOT EXISTS(SELECT 1 FROM realization_item i WHERE i.realization_id=r.id AND i.movement_id IS NOT NULL)
       AND (SELECT count(*) FROM realization_item i WHERE i.realization_id=r.id)>2`,
    )
    .all(String(albumId));
  for (const { id, work, pw } of recordings) {
    const movements = workMovements(catalogue, work);
    const ids = [work, ...movements.map((m) => m.id)];
    if (!movements.length || editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    const title = String(resolvedName(catalogue, work, "title") || "");
    const items = db
      .prepare(
        `SELECT i.id,i.segment_id AS segment,t.id AS track,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=? ORDER BY i.sequence`,
      )
      .all(id)
      .map((item) => {
        const hints = strays.get(item.track)?.hints || JSON.parse(item.evidence).hints || {};
        return { ...item, movementTitle: movementTitle({ ...hints, title: withoutComposer(hints.title, hints.composer) }, title) };
      });
    const part = mapVariations(movements, items);
    if (!part) continue;
    const mapped = mapToMovements(movements, items, { setSubject: catalogueSubject(title), sections: true }) || part;
    transaction(db, () => {
      const content = db.prepare("SELECT c.id,c.recording_id AS recording FROM segment_content s JOIN recording_content c ON c.id=s.content_id WHERE s.segment_id=?");
      // Each track again, on its movements, in the same order.
      db.prepare("UPDATE realization_item SET sequence=sequence+1000000 WHERE realization_id=?").run(id);
      const recorded = items.map((item) => content.all(item.segment)[0]?.recording);
      items.forEach((item, i) => {
        const contents = content.all(item.segment);
        db.prepare("DELETE FROM realization_item WHERE id=?").run(item.id);
        db.prepare("DELETE FROM segment_content WHERE segment_id=?").run(item.segment);
        for (const { id: old } of contents) db.prepare("DELETE FROM recording_content WHERE id=?").run(old);
        placeTrack(catalogue, id, pw, recorded[i], item.segment, mapped[i]);
      });
      db.prepare("UPDATE realization_item SET sequence=sequence-(SELECT min(sequence) FROM realization_item WHERE realization_id=?)+1+2000000 WHERE realization_id=?").run(id, id);
      db.prepare("UPDATE realization_item SET sequence=sequence-2000000 WHERE realization_id=?").run(id);
      catalogue.audit("work.place_variations", work, { albumId, tracks: items.length, placed: mapped.filter(Boolean).length }, actor);
    });
  }
}

// The catalogue identity a track's own tags give: the work its tags or title
// propose, or, for a title that is a whole piece with nothing before it
// ("Tyrolean Melody from the opera … by Auber, S385a", which the excerpt
// rule keeps from proposing a work), the number in that title.
function trackSubject(hints) {
  const title = withoutComposer(hints.title, hints.composer);
  const proposal = proposedWork({ ...hints, title }, true);
  if (proposal) return catalogueSubject(proposal.catalogue ? `${proposal.title}, ${proposal.catalogue}` : proposal.title);
  return splitTitle(title).head || MOVEMENT_PREFIX.test(title) ? "" : catalogueSubject(title);
}

// Repairs works that an earlier rule joined across sibling numbers. Under
// 1.0.22 keys S215 No. 1–4 were one identity: the duplicate merge folded
// such works together, and one album's pieces became one work's movements
// ("Valse oubliée No. 2" holding Nos. 1–4). A track whose own tags name a
// number provably another piece than its work's is detached, and this match
// then gives it its own work (or the right one); movements left with no
// recording go. Only works matching made that nobody edited, and albums
// nobody assigned by hand.
function repairSiblingJoins(catalogue, albumId, actor) {
  const db = catalogue.db;
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM realization r
       ${albumId == null ? "" : `JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`}
       JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=r.work_id AND x.record_kind='album-work')
       -- A merge leaves its work two recordings or more, a joined album two tracks.
       AND (SELECT count(*) FROM realization_item i2 JOIN realization r2 ON r2.id=i2.realization_id WHERE r2.work_id=r.work_id)>1`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]));
  let repaired = 0;
  let index = null;
  for (const { id: work } of works) {
    const subject = catalogueSubject(String(resolvedName(catalogue, work, "title") || ""));
    if (!subject) continue;
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (hasManualEdits(catalogue, ids) || editedInEditor(catalogue, ids)) continue;
    const items = db
      .prepare(
        `SELECT i.id,i.movement_id,t.id AS track,t.evidence FROM realization_item i JOIN realization r ON r.id=i.realization_id
         JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?`,
      )
      .all(work)
      .map((item) => ({ ...item, evidence: JSON.parse(item.evidence) }))
      .map((item) => ({ ...item, own: trackSubject(item.evidence.hints || {}) }))
      .filter((item) => item.own && provablyDifferent(item.own, subject))
      // Filed here in spite of a mistyped number.
      .filter((item) => mistypedNumber(catalogue, (index ??= catalogueIndex(catalogue)), withoutComposer(item.evidence.hints.title, item.evidence.hints.composer), composerNames(catalogue, work)) !== work)
      .filter((item) => !strayWorkTags(albumTracks(catalogue, item.evidence.albumId)).has(item.track))
      .filter(
        (item) =>
          !db
            .prepare(`SELECT 1 FROM audit_event WHERE target_id=? AND action='editor.assign-album' AND CAST(json_extract(data,'$.values.albumId') AS TEXT)=?`)
            .get(work, String(item.evidence.albumId)),
      );
    if (!items.length) continue;
    transaction(db, () => {
      for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
      // Movements that only those tracks realized were the other pieces.
      const now = Date.now();
      for (const movement of new Set(items.map((item) => item.movement_id).filter(Boolean)))
        if (!db.prepare("SELECT 1 FROM realization_item WHERE movement_id=?").get(movement)) {
          db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, movement);
          db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(now, now, movement);
        }
      // A merge moved the album's record of making that piece here; it no
      // longer says this album made this work.
      for (const item of items)
        for (const record of db
          .prepare("SELECT record_id,evidence FROM external_identity WHERE entity_id=? AND record_kind='album-work' AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
          .all(work, String(item.evidence.albumId)))
          if (catalogueSubject(String(JSON.parse(record.evidence).work || "")) === item.own)
            db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND record_kind='album-work' AND record_id=?").run(work, record.record_id);
      for (const own of new Set(items.map((item) => item.own)))
        catalogue.audit("work.split_sibling", work, { albumId: String(items.find((item) => item.own === own).evidence.albumId), subject, tracks: own }, actor);
    });
    repaired += items.length;
  }
  return repaired;
}

// Repairs albums matched before completer credits were merged: one auto-made
// work per credit combination (Mozart and Süßmayr; Mozart and Eybler). The
// work the album reaches first keeps the identity; the others' tracks are
// detached so this match adds them to it, and favourites and picks follow.
// Only unedited auto works of one album, sharing a catalogue number and a
// composer, with no conflicting verified identity, are combined.
// Works matching made before catalogue owners counted: Liszt's Searle-
// numbered transcriptions filed under each original's composer, often one
// work per composer from one album. An unedited one most of whose tracks
// credit the owner is credited to the owner instead, in place: its
// movements, recordings and identities stay. Pieces of one album's work
// then share a composer, and the completion repair after this joins them.
function repairCatalogueOwners(catalogue, albumId, actor, { rejoin = false } = {}) {
  const db = catalogue.db;
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
       JOIN track_link t ON t.id=s.track_link_id AND t.state='active' JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       ${albumId == null ? "" : "WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => row.id);
  let repaired = 0;
  let index = null;
  const recredited = new Map();
  for (const id of works) {
    const title = String(resolvedName(catalogue, id, "title") || "");
    if (!catalogueOwner(title).length) continue;
    const composers = composerNames(catalogue, id);
    const owners = db
      .prepare(
        `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id AND t.state='active' WHERE r.work_id=?`,
      )
      .all(id)
      .map((row) => catalogueOwnerCredit(title, JSON.parse(row.evidence).hints || {}, composers));
    // Most of its tracks: an encore of the transcription on another album
    // (Trifonov's "Die Forelle", credited to Schubert alone) doesn't hold
    // the set back.
    if (!owners.length || owners.filter(Boolean).length * 2 <= owners.length) continue;
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    if (!db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id)) continue;
    if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    // The name most of its tracks credit.
    const counts = new Map();
    for (const name of owners.filter(Boolean)) counts.set(name, (counts.get(name) || 0) + 1);
    const owner = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    index ??= catalogueIndex(catalogue);
    transaction(db, () => {
      const person = composerEntity(catalogue, new Metadata(catalogue), index, owner);
      if (!person) return;
      db.prepare("DELETE FROM credit WHERE target_id=? AND role='composer'").run(id);
      catalogue.credit(id, person, "composer", { position: 1 });
      catalogue.audit("work.repair_catalogue_owner", id, { title, composers, owner }, actor);
      recredited.set(id, owner);
      repaired++;
    });
  }
  // Only a pass that reads structured titles can make the work again.
  if (rejoin) rejoinOwnedPieces(catalogue, recredited, actor);
  return repaired;
}

// Transcriptions an earlier version filed under the original they transcribe,
// among recordings of the original itself: taken out, for this pass to file
// each under its own number, as its arranger's. A work made only of them is
// credited to the arranger above, in place.
// The tracks of one recording that play another version than the work's
// title numbers: "Symphony No. 7, Op. 92, S463d" beside "…, S464 No. 7". Both
// numbers must be on the recording, under one name and with a part in common,
// as a set ("BWV 846-893") and a piece's second Köchel number aren't.
function otherVersion(items, title) {
  const number = catalogueNumber(title);
  if (!catalogueOwners(title).length || /\d\s*[-–‐]\s*\d/.test(title)) return [];
  const { name } = twinName(title);
  const other = [];
  for (const recording of Map.groupBy(items, (item) => item.realization).values()) {
    const read = recording.map((item) => {
      const [, head, part = ""] = String(item.hints.title).match(/^(.*?)(?::\s+(.*))?$/s);
      return { item, number: catalogueNumber(head), same: twinName(head).name === name, part: part.match(/^(?:[IVXL]+|\d+)(?=\.\s)/)?.[0] || words(part) };
    });
    const own = new Set(read.filter((row) => row.same && row.number === number).map((row) => row.part));
    for (const rows of Map.groupBy(read.filter((row) => row.same && row.number && row.number !== number), (row) => row.number).values())
      if (rows.some((row) => row.part && own.has(row.part))) other.push(...rows.map((row) => row.item));
  }
  return other;
}

// The other way round: a recording of the original an earlier version filed
// under its transcription, "Symphony no. 6, op. 68" with an orchestra under
// Liszt's S. 464 No. 6. Its title numbers the piece, but not as the arranger
// does; no tag credits the arranger; and MusicBrainz has it as another work
// than the one the transcription's own tracks play. (An encore of the
// transcription titled as the song it sets is the same work there.)
function playsOriginal(item, title, composers, workIdsOf) {
  const arranger = catalogueOwner(title);
  if (!arranger.length || !composers.some((name) => arranger.includes(surnameOf(name)))) return false;
  const { hints } = item;
  const tagged = (Array.isArray(hints.composer) ? hints.composer : []).map(clean).filter(Boolean);
  if (!tagged.length || !hints.workId || !catalogueSubject(String(hints.title)) || catalogueOwners(hints.title).some((owners) => owners.some((name) => arranger.includes(name)))) return false;
  if (creditedNames(hints, tagged).some((name) => arranger.includes(surnameOf(name)))) return false;
  const others = workIdsOf(item.work, arranger);
  return others.size > 0 && !others.has(hints.workId);
}

// The work a title means whose number is another's: "Rhapsody on a Theme of
// Paganini, Op. 40", when Op. 40 is the composer's Fourth Concerto and the
// Library has the Rhapsody as Op. 43. Only for a name of several words that
// one other work has word for word, and the numbered one shares none of.
function mistypedNumber(catalogue, index, title, composers) {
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

// Tracks an earlier version filed by a mistyped number, or on the movement a
// version's numeral misread gives ("VIiii." as nine): taken off, so this match
// files them again.
function repairMisreadNumbers(catalogue, albumId, actor) {
  const items = catalogue.db
    .prepare(
      `SELECT i.id,i.movement_id AS movement,r.work_id AS work,t.id AS track,t.evidence FROM track_link t
       CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id CROSS JOIN realization r ON r.id=i.realization_id
       JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId))
    .map((item) => ({ ...item, hints: corrected(JSON.parse(item.evidence)).hints || {} }));
  let index = null;
  const wrong = items.filter((item) => {
    const title = String(resolvedName(catalogue, item.work, "title") || "");
    const composers = composerNames(catalogue, item.work);
    const own = withoutComposer(item.hints.title, item.hints.composer);
    if (item.movement) {
      const part = partOf(own, title, item.hints.work);
      const { index: on } = movementParts(String(resolvedName(catalogue, item.movement, "title") || ""));
      return VERSION_NUMERAL.test(part || "") && on != null && on !== movementParts(part).index;
    }
    if (splitTitle(own).head || twinName(own).name.split(" ").length < 4 || twinName(own).name === twinName(title).name) return false;
    const meant = mistypedNumber(catalogue, (index ??= catalogueIndex(catalogue)), own, composers);
    return meant && meant !== item.work;
  });
  for (const [work, tracks] of Map.groupBy(wrong, (item) => item.work)) {
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    takeOut(catalogue, work, tracks, "work.repair_misread_number", albumId, actor);
  }
}

// Tracks of one album taken off a work, so matching files them again.
function takeOut(catalogue, work, items, action, albumId, actor) {
  const db = catalogue.db;
  const played = db.prepare("SELECT 1 FROM realization_item WHERE movement_id=? LIMIT 1");
  transaction(db, () => {
    for (const { id } of items) catalogue.detachItem(id, { dropRecording: true });
    // A movement only these tracks play has its name and place from them.
    for (const movement of new Set(items.map((item) => item.movement).filter(Boolean))) {
      if (played.get(movement)) continue;
      db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND state='active'").run(movement);
      db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, movement);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), movement);
    }
    // This album's record of making the work, so it can make the right one.
    db.prepare(
      `UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='embedded-tags' AND record_kind='album-work'
       AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
    ).run(work, String(JSON.parse(items[0].evidence).albumId));
    catalogue.audit(action, work, { albumId, tracks: items.map((item) => item.track) }, actor);
  });
}

// Whose arrangement a track's title says it is, at its end: "(Arr. Bagge for
// Piano 4-Hands)", "- Transcribed by Liszt", "[Version for Two Pianos]".
const ARRANGED_NOTE =
  /\s*(?:\s[-–—]\s*|[([]\s*)((?:arr(?:\.|anged|angement)?|transcr(?:\.|ibed|iption)?|version for|version pour|fassung f[üu]r)(?!\p{L})[^()[\]]*|\p{L}+ (?:transcription|arrangement))[)\]]?$/iu;
const arrangedNote = (title) => clean(tidyName(clean(title)).match(ARRANGED_NOTE)?.[1]);
// A name with the note an arrangement's title ends in, unless it says so itself.
export const withArrangement = (name, title) => (arrangedNote(title) && !ARRANGEMENT.test(name) ? `${name} (${arrangedNote(title)})` : name);
// The tracks of a work whose movements, one after another on a disc, all
// carry the same note: it is the work's, not a movement's. One track alone (a
// song, an encore) stays with its piece, and a transcription with a
// catalogue number of its own is told by that.
function arrangedRuns(rows) {
  const found = new Map();
  const read = rows
    .map((row) => {
      const hints = row.evidence.hints || {};
      const title = withoutComposer(hints.title, hints.composer);
      const head = splitTitle(title).head || String(hints.work || "").split(/\s*:\s*/, 1)[0];
      return { row, album: String(row.evidence.albumId), disc: Number(hints.discNumber) || 1, track: Number(hints.trackNumber), head: words(head), note: arrangedNote(title), own: catalogueOwners(head).length > 0 };
    })
    .filter((item) => item.head && Number.isSafeInteger(item.track))
    .sort((a, b) => a.album.localeCompare(b.album) || a.disc - b.disc || a.track - b.track);
  let run = [];
  const close = () => {
    const notes = new Set(run.map((item) => words(item.note)));
    if (run.length > 1 && notes.size === 1 && run[0].note && !run[0].own) for (const { row } of run) found.set(row.id, run[0].note);
    run = [];
  };
  for (const item of read) {
    const last = run.at(-1);
    if (last && (last.album !== item.album || last.disc !== item.disc || last.track + 1 !== item.track || last.head !== item.head)) close();
    run.push(item);
  }
  close();
  return found;
}
const FORCES = /^(?:arr|arranged|arrangement|transcr|transcribed|transcription|version|fassung|by|von|par|for|f[uü]r|pour|and|und|et|solo|duo|duet|two|four|hands?|\d+|pianos?|pianoforte|violins?|violas?|cellos?|organ|guitar|orchestra|strings?|quartet|quintet|trio|ensemble|winds?|flute|clarinet|harp|voice)$/;
// False only when both titles name an arranger, and not the same one.
function sameArranger(...titles) {
  const [a, b] = titles.map((title) => words(arrangedNote(title)).split(" ").filter((word) => word && !FORCES.test(word)));
  return !a.length || !b.length || a.some((name) => b.includes(name));
}
// Whether a group and a work under the same name or number are both the
// original, or both the same arrangement.
function sameArrangement(group, title) {
  if (group.standalone || group.lone) return true;
  const other = arrangedNote(title);
  if (!group.arranged) return !other || ARRANGEMENT.test(group.work);
  if (!other) return ARRANGEMENT.test(title);
  return sameArranger(group.work, title);
}
// An arrangement an earlier version filed under the original's name: with
// recordings of the original it moves to a work of its own, and a work it has
// to itself takes the arrangement's name.
function separateArrangements(catalogue, albumId, actor) {
  const db = catalogue.db;
  const notes = arrangedRuns(albumTracks(catalogue, albumId));
  if (!notes.size) return;
  const itemsOf = db.prepare(
    `SELECT i.id,i.movement_id AS movement,r.id AS realization,t.id AS track,t.evidence FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE t.state='active' AND r.work_id=?`,
  );
  const workOf = db.prepare("SELECT r.work_id AS id FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id WHERE s.track_link_id=?");
  const picked = db.prepare("SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?");
  for (const work of new Set([...notes.keys()].flatMap((track) => workOf.all(track).map((row) => row.id)))) {
    const title = String(resolvedName(catalogue, work, "title") || "");
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (ARRANGEMENT.test(title) || editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    const items = itemsOf.all(work);
    const [note] = items.map((item) => notes.get(item.track)).filter(Boolean);
    const own = items.filter((item) => notes.has(item.track));
    // A piece on one track is no arrangement of a whole work's movements.
    if (own.length < 2) continue;
    if (items.every((item) => words(arrangedNote(JSON.parse(item.evidence).hints?.title)) === words(note))) {
      transaction(db, () => {
        new Metadata(catalogue).derived(work, "title", `${title} (${note})`);
        // The original's MusicBrainz work, which its recordings are found by.
        db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND state='active'").run(work);
        catalogue.audit("work.name_arrangement", work, { albumId, note }, actor);
      });
    } else if (!own.some((item) => picked.get(item.realization, item.realization))) takeOut(catalogue, work, own, "work.separate_arrangements", albumId, actor);
  }
}

function separateTranscriptions(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT i.id,i.movement_id AS movement,r.id AS realization,r.work_id AS work,t.id AS track,t.evidence FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id
       CROSS JOIN realization_item i ON i.segment_id=s.id CROSS JOIN realization r ON r.id=i.realization_id
       WHERE t.state='active' ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => ({ ...row, hints: JSON.parse(row.evidence).hints || {} }));
  const tracksOf = db.prepare(
    `SELECT t.evidence FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id
     CROSS JOIN track_link t ON t.id=s.track_link_id WHERE t.state='active' AND r.work_id=?`,
  );
  // The MusicBrainz works of a work's tracks that carry the arranger's number.
  const workIdsOf = (work, arranger) =>
    new Set(
      tracksOf
        .all(work)
        .map((row) => JSON.parse(row.evidence).hints || {})
        .filter((hints) => hints.workId && catalogueOwners(hints.title).some((owners) => owners.some((name) => arranger.includes(name))))
        .map((hints) => hints.workId),
    );
  const picked = db.prepare("SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?");
  let taken = 0;
  for (const [work, items] of Map.groupBy(rows, (row) => row.work)) {
    const title = String(resolvedName(catalogue, work, "title") || "");
    const composers = composerNames(catalogue, work);
    const versions = new Set(otherVersion(items, title));
    const stray = items.filter((item) => (versions.has(item) || transcribed(item.hints, title, composers) || playsOriginal(item, title, composers, workIdsOf)) && !picked.get(item.realization, item.realization));
    if (!stray.length) continue;
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    takeOut(catalogue, work, stray, "work.separate_transcriptions", albumId, actor);
    taken += stray.length;
  }
  // What a transcription left on its original, now or under an earlier
  // version: its number in the title, which none of the work's tracks has,
  // and its MusicBrainz work, which no album still filed there gave.
  const albumWorks = db.prepare("SELECT state,json_extract(evidence,'$.providerWorkId') AS id FROM external_identity WHERE entity_id=? AND record_kind='album-work'");
  const separated = db.prepare("SELECT 1 FROM audit_event WHERE target_id=? AND action='work.separate_transcriptions' LIMIT 1");
  for (const work of new Set(rows.map((row) => row.work))) {
    if (!separated.get(work) || editedInEditor(catalogue, [work]) || hasManualEdits(catalogue, [work])) continue;
    const composers = composerNames(catalogue, work);
    const parts = String(resolvedName(catalogue, work, "title") || "").split(/,\s+/);
    const titles = tracksOf.all(work).map((row) => words(JSON.parse(row.evidence).hints?.title));
    const own = parts.filter((part, n) => !n || !numberedByAnother(part, composers) || titles.some((title) => ` ${title} `.includes(` ${words(part)} `)));
    if (own.length < parts.length) new Metadata(catalogue).derived(work, "title", own.join(", "));
    const given = albumWorks.all(work);
    const kept = new Set(given.filter((row) => row.state === "active").map((row) => row.id));
    for (const { id } of given)
      if (id && !kept.has(id)) db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND record_id=?").run(work, id);
  }
  return taken;
}

// One album's set that was filed as a work per composer (Liszt's
// Ungarischer Romanzero: Csermák's numbers, Bihari's, the traditional
// ones, interleaved on the disc) is, once each piece is the owner's, one
// work. When every track's own title names that work, the pieces are taken
// apart and this pass reads them again as one recording; a piece placed
// only through MusicBrainz is left as it is.
function rejoinOwnedPieces(catalogue, recredited, actor) {
  const db = catalogue.db;
  const tracksOf = db.prepare(
    `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
     JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=?`,
  );
  const families = new Map();
  for (const [id, owner] of recredited) {
    const tracks = tracksOf.all(id).map((row) => JSON.parse(row.evidence));
    const albums = new Set(tracks.map((track) => String(track.albumId)));
    if (albums.size !== 1) continue;
    const key = JSON.stringify([[...albums][0], workKey(String(resolvedName(catalogue, id, "title") || ""), [owner])]);
    families.set(key, [...(families.get(key) || []), { id, owner, tracks }]);
  }
  for (const family of families.values()) {
    if (family.length < 2) continue;
    const key = workKey(String(resolvedName(catalogue, family[0].id, "title") || ""), [family[0].owner]);
    const readable = family.every(({ owner, tracks }) =>
      tracks.every(({ hints = {} }) => {
        const proposal = proposedWork({ ...hints, title: withoutComposer(hints.title, hints.composer) }, true);
        return proposal && workKey(proposal.title, [owner]) === key;
      }),
    );
    if (!readable) continue;
    transaction(db, () => {
      for (const { id } of family) {
        const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
        const items = db.prepare("SELECT i.id FROM realization_item i JOIN realization r ON r.id=i.realization_id WHERE r.work_id=?").all(id);
        for (const item of items) catalogue.detachItem(item.id, { dropRecording: true });
        db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id IN (" + ids.map(() => "?").join(",") + ") AND state='active'").run(...ids);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id IN (" + ids.map(() => "?").join(",") + ")").run(Date.now(), Date.now(), ...ids);
        catalogue.audit("work.rejoin_owned_pieces", id, { tracks: items.length }, actor);
      }
    });
  }
}

// Albums read before untitled movements were understood: each track of a
// symphony titled only with the symphony became a recording of its own.
// Those recordings are taken apart so this pass reads the run again as one.
// Not when an admin edited the work, or someone picked one of them.
function repairUntitledRuns(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,i.id AS item,t.id AS track,t.evidence FROM realization r
       JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id AND i.movement_id IS NULL
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       WHERE (SELECT count(*) FROM realization_item x WHERE x.realization_id=r.id)=1
       ${albumId == null ? "" : "AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => {
      const evidence = JSON.parse(row.evidence);
      return {
        ...row,
        albumId: String(evidence.albumId),
        title: clean(evidence.hints?.title || ""),
        discNumber: Number(evidence.hints?.discNumber) || 1,
        trackNumber: Number(evidence.hints?.trackNumber),
        id: row.item,
      };
    })
    .filter((row) => row.title && Number.isSafeInteger(row.trackNumber));
  const families = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.work, row.albumId]);
    families.set(key, [...(families.get(key) || []), row]);
  }
  let repaired = 0;
  for (const [key, family] of families) {
    if (family.length < 2) continue;
    const [work, album] = JSON.parse(key);
    const title = String(resolvedName(catalogue, work, "title") || "");
    if (!MULTI_MOVEMENT.test(title) || isCollectionLike(title) || hasManualEdits(catalogue, [work])) continue;
    const runs = [];
    for (const row of family.sort(albumOrder)) {
      const last = runs.at(-1)?.at(-1);
      if (last && recordingTitle(last.title) === recordingTitle(row.title) && followsOn(last, row)) runs.at(-1).push(row);
      else runs.push([row]);
    }
    const picked = db.prepare(
      "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?",
    );
    const split = runs.filter((run) => run.length > 1 && !run.some((row) => picked.get(row.realization, row.realization)));
    if (!split.length) continue;
    transaction(db, () => {
      for (const run of split) for (const row of run) catalogue.detachItem(row.item, { dropRecording: true });
      // The album's record of making the work, so the run is made again.
      db.prepare(
        `UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='embedded-tags' AND record_kind='album-work'
         AND state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
      ).run(work, album);
      catalogue.audit("work.repair_untitled_movements", work, { albumId: album, tracks: split.map((run) => run.map((row) => row.track)) }, actor);
    });
    repaired += split.length;
  }
  return repaired;
}

// Moves one realization's recordings, performers and contents to another
// performance of the same album, then drops what is left of it. Its items
// must already have moved.
function absorbPerformance(db, { targetPw, targetPerformance, other, pw, performance, now }) {
  db.prepare("UPDATE recording_content SET performance_work_id=? WHERE performance_work_id=?").run(targetPw, pw);
  for (const link of db.prepare("SELECT id,source_id FROM relation WHERE kind='recording_performance' AND target_id=?").all(performance)) {
    const already = db
      .prepare("SELECT 1 FROM relation WHERE kind='recording_performance' AND source_id=? AND target_id=?")
      .get(link.source_id, targetPerformance);
    if (already) db.prepare("DELETE FROM relation WHERE id=?").run(link.id);
    else db.prepare("UPDATE relation SET target_id=? WHERE id=?").run(targetPerformance, link.id);
  }
  // The performers each part credited, kept once.
  db.prepare(
    `UPDATE credit SET target_id=? WHERE target_id=? AND NOT EXISTS(SELECT 1 FROM credit c WHERE c.target_id=?
       AND c.contributor_id=credit.contributor_id AND c.role=credit.role AND c.instrument IS credit.instrument)`,
  ).run(targetPerformance, performance, targetPerformance);
  db.prepare("DELETE FROM credit WHERE target_id=?").run(performance);
  db.prepare("DELETE FROM realization WHERE id=?").run(other);
  if (!db.prepare("SELECT 1 FROM realization WHERE performance_work_id=?").get(pw)) {
    db.prepare("DELETE FROM relation WHERE id=?").run(pw);
    if (!db.prepare("SELECT 1 FROM relation WHERE source_id=? OR target_id=?").get(performance, performance))
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL").run(now, now, performance);
  }
}

// One performance of a catalogue-numbered work that an album's tracks split
// into several recordings, one per composer credited ("Hexaméron, S. 392":
// Liszt's introduction, then Thalberg's, Pixis's… variations), as matching
// before the owner of the number decided did. Joined in place, so the work
// and its MusicBrainz identity stay; only when the tracks follow one another
// on the album, no movement repeats, and no one picked, favourited or edited
// any of it.
function joinSplitRecordings(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,r.performance_work_id AS pw,i.id,i.movement_id,i.sequence,t.evidence
       FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       ${albumId == null ? "" : `WHERE r.work_id IN (SELECT r2.work_id FROM realization r2 JOIN realization_item i2 ON i2.realization_id=r2.id
         JOIN segment s2 ON s2.id=i2.segment_id JOIN track_link t2 ON t2.id=s2.track_link_id
         WHERE CAST(json_extract(t2.evidence,'$.albumId') AS TEXT)=?)`}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => {
      const evidence = JSON.parse(row.evidence);
      return {
        ...row,
        albumId: String(evidence.albumId),
        discNumber: Number(evidence.hints?.discNumber) || 1,
        trackNumber: Number(evidence.hints?.trackNumber),
        composers: [...(evidence.hints?.composer || [])].map((name) => String(name).trim().toLowerCase()).sort().join("|"),
      };
    });
  const byWork = new Map();
  for (const row of rows) byWork.set(row.work, [...(byWork.get(row.work) || []), row]);
  const picked = db.prepare(
    "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?",
  );
  const performanceOf = db.prepare("SELECT source_id FROM relation WHERE id=?");
  const favourite = db.prepare("SELECT 1 FROM user_recording_state WHERE performance_id=?");
  let repaired = 0;
  for (const [work, items] of byWork) {
    const realizations = [...new Set(items.map((item) => item.realization))];
    if (realizations.length < 2) continue;
    // Split by who is credited, not for some other reason: arias of one
    // opera on a highlights album stay the excerpts they are.
    const credits = new Set(realizations.map((id) => [...new Set(items.filter((item) => item.realization === id).map((item) => item.composers))].sort().join("/")));
    if (credits.size < 2) continue;
    const title = String(resolvedName(catalogue, work, "title") || "");
    if (!catalogueOwner(title).length) continue;
    // Every recording of the work on this one album, and nowhere else.
    const albums = new Set(items.map((item) => item.albumId));
    if (albums.size !== 1 || (albumId != null && !albums.has(String(albumId)))) continue;
    if (items.some((item) => !Number.isSafeInteger(item.trackNumber))) continue;
    const ordered = [...items].sort(albumOrder);
    if (ordered.some((item, i) => i && !followsOn(ordered[i - 1], item))) continue;
    const movements = ordered.map((item) => item.movement_id);
    if (movements.some((id) => id == null) || new Set(movements).size !== movements.length) continue;
    if (realizations.some((id) => picked.get(id, id))) continue;
    const performances = new Map(items.map((item) => [item.realization, performanceOf.get(item.pw)?.source_id]));
    if ([...performances.values()].some((id) => !id || favourite.get(id))) continue;
    const ids = [work, ...workMovements(catalogue, work).map((m) => m.id)];
    if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    // The recording that holds the album's first track keeps the rest.
    const target = ordered[0].realization;
    const targetPw = ordered[0].pw;
    const targetPerformance = performances.get(target);
    const now = Date.now();
    transaction(db, () => {
      // Album order, through a gap so the unique sequence never collides.
      ordered.forEach((item, i) =>
        db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 2000000 + i + 1, item.id),
      );
      ordered.forEach((item, i) => db.prepare("UPDATE realization_item SET sequence=? WHERE id=?").run(i + 1, item.id));
      for (const other of realizations) {
        if (other === target) continue;
        const pw = items.find((item) => item.realization === other).pw;
        absorbPerformance(db, { targetPw, targetPerformance, other, pw, performance: performances.get(other), now });
      }
      catalogue.audit(
        "work.join_split_recordings",
        work,
        { albumId: ordered[0].albumId, joined: realizations.filter((id) => id !== target), into: target },
        actor,
      );
    });
    repaired++;
  }
  return repaired;
}

// One performance of a stage work (an opera, a ballet) that MusicBrainz
// splits: a track inside the run whose recording it links to a sibling
// version (Petrushka's 1946 revision, Aida in English) went to that
// version's work. Tracks that follow one another on an album under one
// title, by one composer, are one performance, so the stray tracks join the
// work most of the run belongs to, each after the movement before it.
// Only when both works came from MusicBrainz and no catalogue number tells
// them apart, and no one picked, favourited or edited the stray tracks.
function joinSiblingRuns(catalogue, albumId, actor) {
  const db = catalogue.db;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,r.performance_work_id AS pw,i.id,i.movement_id,t.evidence
       FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id
       JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
       ${albumId == null ? "" : "WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))
    .map((row) => {
      const evidence = JSON.parse(row.evidence);
      return {
        ...row,
        albumId: String(evidence.albumId),
        discNumber: Number(evidence.hints?.discNumber) || 1,
        trackNumber: Number(evidence.hints?.trackNumber),
      };
    })
    .filter((row) => Number.isSafeInteger(row.trackNumber));
  const titles = new Map();
  const titleOf = (work) => {
    if (!titles.has(work)) titles.set(work, String(resolvedName(catalogue, work, "title") || ""));
    return titles.get(work);
  };
  // The whole title, less a trailing catalogue number ("Carmen, WD 31" is
  // Carmen); "Volume 1" and "Volume 2" stay apart, as do two numbers.
  const TRAILING_NUMBER = /,\s*([A-Z]{1,5}\.?\s*\d[\w./:-]*)\s*$/;
  const nameOf = (work) => words(titleOf(work).replace(TRAILING_NUMBER, ""));
  const numberOf = (work) => words(titleOf(work).match(TRAILING_NUMBER)?.[1] || "");
  const sameWork = (a, b) =>
    a === b || (nameOf(a) && nameOf(a) === nameOf(b) && (!numberOf(a) || !numberOf(b) || numberOf(a) === numberOf(b)));
  const composers = (work) =>
    db.prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'").all(work).map((row) => row.contributor_id);
  const identified = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND state='active'");
  const itemCount = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=?");
  const usedElsewhere = db.prepare("SELECT 1 FROM realization_item WHERE movement_id=? AND realization_id!=?");
  const picked = db.prepare(
    "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=?",
  );
  const performanceOf = db.prepare("SELECT source_id FROM relation WHERE id=?");
  const favourite = db.prepare("SELECT 1 FROM user_recording_state WHERE performance_id=?");
  const byAlbum = new Map();
  for (const row of rows) byAlbum.set(row.albumId, [...(byAlbum.get(row.albumId) || []), row]);
  let repaired = 0;
  for (const items of byAlbum.values()) {
    const runs = [];
    for (const item of items.sort(albumOrder)) {
      const last = runs.at(-1)?.at(-1);
      if (last && followsOn(last, item) && sameWork(last.work, item.work)) runs.at(-1).push(item);
      else runs.push([item]);
    }
    for (const run of runs) {
      const sizes = new Map();
      for (const item of run) sizes.set(item.realization, (sizes.get(item.realization) || 0) + 1);
      if (sizes.size < 2) continue;
      const [target, most] = [...sizes].sort((a, b) => b[1] - a[1])[0];
      const work = run.find((item) => item.realization === target).work;
      // The run holds the whole of each recording, and the larger one is the
      // performance.
      if ([...sizes].some(([id, n]) => itemCount.get(id).n !== n)) continue;
      if ([...sizes].some(([id, n]) => id !== target && n >= most)) continue;
      const works = [...new Set(run.map((item) => item.work))];
      if (works.length < 2 || works.some((id) => !identified.get(id))) continue;
      const subjects = works.map((id) => catalogueSubject(titleOf(id))).filter(Boolean);
      if (new Set(subjects).size > 1) continue;
      const own = new Set(composers(work));
      if (works.some((id) => !composers(id).some((person) => own.has(person)))) continue;
      const strays = run.filter((item) => item.realization !== target);
      if (strays.some((item) => item.work === work || item.movement_id == null || usedElsewhere.get(item.movement_id, item.realization))) continue;
      const others = [...new Set(strays.map((item) => item.realization))];
      if (others.some((id) => picked.get(id, id))) continue;
      const performances = new Map(run.map((item) => [item.realization, performanceOf.get(item.pw)?.source_id]));
      if (others.some((id) => !performances.get(id) || favourite.get(performances.get(id)))) continue;
      const ids = works.flatMap((id) => [id, ...workMovements(catalogue, id).map((m) => m.id)]);
      if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
      const targetPw = run.find((item) => item.realization === target).pw;
      const now = Date.now();
      transaction(db, () => {
        // Each stray movement moves to the work, right after the movement
        // of the track before it.
        let after = null;
        for (const item of run) {
          if (item.realization === target) {
            after = item.movement_id;
            continue;
          }
          const position = after
            ? db.prepare("SELECT position FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").get(work, after).position + 1
            : 1;
          shiftUp(catalogue, "relation", "position", "kind='movement' AND source_id=?", [work], position);
          db.prepare("UPDATE relation SET source_id=?,position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(
            work,
            position,
            item.work,
            item.movement_id,
          );
          after = item.movement_id;
        }
        run.forEach((item, i) =>
          db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 2000000 + i + 1, item.id),
        );
        run.forEach((item, i) => db.prepare("UPDATE realization_item SET sequence=? WHERE id=?").run(i + 1, item.id));
        for (const other of others)
          absorbPerformance(db, {
            targetPw,
            targetPerformance: performances.get(target),
            other,
            pw: strays.find((item) => item.realization === other).pw,
            performance: performances.get(other),
            now,
          });
        catalogue.audit(
          "work.join_sibling_runs",
          work,
          { albumId: run[0].albumId, joined: [...new Set(strays.map((item) => item.work))], tracks: strays.length },
          actor,
        );
      });
      repaired++;
    }
  }
  return repaired;
}

function repairCompletionSplits(catalogue, albumId, actor) {
  const db = catalogue.db;
  const families = new Map();
  for (const { entity_id: work, album } of db
    .prepare(
      `SELECT x.entity_id,CAST(json_extract(x.evidence,'$.albumId') AS TEXT) AS album FROM external_identity x
       JOIN entity e ON e.id=x.entity_id AND e.deleted_at IS NULL
       WHERE x.provider='embedded-tags' AND x.record_kind='album-work' AND x.state='active'
       ${albumId == null ? "" : "AND CAST(json_extract(x.evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))) {
    const title = String(resolvedName(catalogue, work, "title") || "");
    const subject = arrangedSubject(title, composerNames(catalogue, work)) || catalogueSubject(title);
    if (!subject) continue;
    const key = JSON.stringify([album, subject]);
    families.set(key, [...new Set([...(families.get(key) || []), work])]);
  }
  let repaired = 0;
  for (const [key, works] of families) {
    if (works.length < 2) continue;
    const [album] = JSON.parse(key);
    const realizations = works.map((work) =>
      db
        .prepare(
          `SELECT r.id,MIN(COALESCE(CAST(json_extract(t.evidence,'$.hints.discNumber') AS INTEGER),1)*10000+CAST(json_extract(t.evidence,'$.hints.trackNumber') AS INTEGER)) AS first,
             SUM(CAST(json_extract(t.evidence,'$.albumId') AS TEXT)!=?) AS elsewhere
           FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
           JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? GROUP BY r.id`,
        )
        .all(album, work),
    );
    const names = (work) => composerNames(catalogue, work).map(words);
    const shared = names(works[0]).filter((name) => works.every((work) => names(work).includes(name)));
    if (
      !shared.length ||
      realizations.some((list) => list.length !== 1 || list[0].elsewhere > 0) ||
      works.some((work) => hasManualEdits(catalogue, [work, ...workMovements(catalogue, work).map((m) => m.id)]))
    )
      continue;
    const order = works.map((work, i) => ({ work, realization: realizations[i][0] })).sort((a, b) => a.realization.first - b.realization.first);
    const [keep, ...drops] = order;
    if (drops.some(({ work }) => !compatibleAutoWorks(catalogue, keep.work, work))) continue;
    transaction(db, () => {
      const now = Date.now();
      for (const drop of drops) {
        for (const state of db.prepare("SELECT * FROM user_work_state WHERE work_id=?").all(drop.work)) {
          const picked = state.picked_realization_id === drop.realization.id ? keep.realization.id : state.picked_realization_id;
          const kept = db.prepare("SELECT * FROM user_work_state WHERE user_id=? AND work_id=?").get(state.user_id, keep.work);
          if (kept)
            db.prepare("UPDATE user_work_state SET favourite=?,picked_realization_id=?,updated_at=? WHERE user_id=? AND work_id=?").run(
              kept.favourite || state.favourite ? 1 : 0, kept.picked_realization_id || picked, now, state.user_id, keep.work,
            );
          else
            db.prepare("INSERT INTO user_work_state VALUES (?,?,?,?,?)").run(state.user_id, keep.work, state.favourite, picked, now);
          db.prepare("DELETE FROM user_work_state WHERE user_id=? AND work_id=?").run(state.user_id, drop.work);
        }
        const pick = db.prepare("SELECT * FROM admin_work_pick WHERE work_id=?").get(drop.work);
        if (pick && !db.prepare("SELECT 1 FROM admin_work_pick WHERE work_id=?").get(keep.work))
          db.prepare("INSERT INTO admin_work_pick VALUES (?,?,?,?)").run(
            keep.work, pick.realization_id === drop.realization.id ? keep.realization.id : pick.realization_id, pick.actor_id, now,
          );
        db.prepare("DELETE FROM admin_work_pick WHERE work_id=?").run(drop.work);
        for (const { id } of db.prepare("SELECT id FROM realization_item WHERE realization_id=?").all(drop.realization.id))
          catalogue.detachItem(id, { dropRecording: true });
        for (const movement of workMovements(catalogue, drop.work))
          db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(now, now, movement.id);
        db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=?").run(drop.work);
        db.prepare("DELETE FROM credit WHERE target_id=?").run(drop.work);
        transferIdentities(db, keep.work, drop.work);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(now, now, drop.work);
        catalogue.audit("work.merge", drop.work, { into: keep.work, reason: "completion-split" }, actor);
        catalogue.audit("work.merge-into", keep.work, { from: drop.work, reason: "completion-split" }, actor);
      }
      // The kept work names only the composers every movement shares; its
      // own movements keep their other composers on their recordings.
      const metadata = new Metadata(catalogue);
      const index = catalogueIndex(catalogue);
      const group = { composers: [], composerIds: {} };
      for (const credit of db.prepare("SELECT id,contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'").all(keep.work)) {
        const name = resolvedName(catalogue, credit.contributor_id, "name");
        if (shared.includes(words(name))) group.composers.push(name);
        else db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
      }
      for (const row of db
        .prepare(
          `SELECT DISTINCT c.recording_id,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
           JOIN segment_content sc ON sc.segment_id=s.id JOIN recording_content c ON c.id=sc.content_id
           JOIN track_link t ON t.id=s.track_link_id WHERE i.realization_id=?`,
        )
        .all(keep.realization.id))
        creditMovementComposers(catalogue, metadata, index, row.recording_id, { composers: JSON.parse(row.evidence).hints?.composer || [] }, group);
      repaired += drops.length;
    });
  }
  return repaired;
}

// This only changes the plugin catalogue. It never writes the indexed media.
const INSTRUMENT =
  /\b(piano|violin|viola|cello|violoncello|double bass|flute|oboe|clarinet|bassoon|horn|trumpet|trombone|organ|harpsichord|guitar|harp|string|wind|piano and violin|violin and piano|cello and piano)\s+(?=(?:sonata|sonatina|concerto|quartet|quintet|trio|sextet|octet|suite|partita)\b)/i;
const KEY = /\bin\s+([a-h])(?:[\s-]?(flat|sharp|♭|♯))?\s+(major|minor)\b/i;
const CATALOGUE_TEXT =
  /\b(?:op(?:us|\.)?\s*\d+[a-z]?(?:\s*,?\s*no\.?\s*\d+)?|TWV\s*\d+(?:\s*:\s*[a-z]{0,3}\d+[a-z]?)?|(?:BWV|HWV|RV|WoO|K(?:V|\.)?|D\.?|Hob\.?\s*[IVXL]+[a-z]?:?)\s*\d+[a-z]?)/gi;
const tidyCatalogue = (value) =>
  clean(value)
    .replace(/^op(?:us|\.)?\s*/i, "Op. ")
    .replace(/\s*,?\s*no\.?\s*(\d)/i, " No. $1");
// Fields a work's title states outright: "Piano Sonata no. 1 in F minor, op. 2 no. 1".
export function workFieldsFromTitle(title) {
  const text = clean(title);
  const fields = {};
  const key = text.match(KEY);
  if (key)
    fields.key = `${key[1].toUpperCase()}${key[2] ? `-${key[2].toLowerCase().replace("♭", "flat").replace("♯", "sharp")}` : ""} ${key[3].toLowerCase()}`;
  const catalogue = [...new Set((text.match(CATALOGUE_TEXT) || []).map(tidyCatalogue))];
  if (catalogue.length) fields.catalogue = catalogue;
  const form = text.match(MULTI_MOVEMENT);
  if (form) fields.form = form[1].toLowerCase();
  const nickname = text.match(/["“„«]([^"”»]+)["”»]/);
  if (nickname) fields.nickname = clean(nickname[1]);
  const instrument = text.match(INSTRUMENT);
  if (instrument)
    fields.instrumentation = instrument[1]
      .toLowerCase()
      .split(/\s+and\s+/)
      .map((name) => name[0].toUpperCase() + name.slice(1));
  return fields;
}

// Fill a work's empty fields from its title. Fields with any value are kept.
export function deriveWorkFields(catalogue, work, metadata = new Metadata(catalogue)) {
  const title = resolvedName(catalogue, work, "title");
  if (typeof title !== "string") return 0;
  const known = catalogue.db.prepare("SELECT 1 FROM field_resolution WHERE target_id=? AND field=?");
  let filled = 0;
  for (const [field, value] of Object.entries(workFieldsFromTitle(title)))
    if (!known.get(work, field)) {
      metadata.derived(work, field, value);
      filled++;
    }
  return filled;
}

// Movement titles derived before stripWorkPrefix understood a title can
// still carry the work's name. Manual and provider titles are left alone.
// A movement inside a movement ("I. Inferno: 1. Lento") keeps its whole
// path. When one name is the other's end, the longer one says more.
function fullerTitle(fromTitle, shorter) {
  if (!shorter) return fromTitle;
  const long = words(fromTitle);
  const short = words(shorter);
  if (!short || long === short || !long.endsWith(` ${short}`)) return shorter;
  // Unless what it says more is another name of the work, with its number:
  // "Cinq Morceaux de fantaisie, op. 3 no. 1: Élégie" in the "Morceaux de
  // fantaisie, op. 3".
  const cut = String(fromTitle).lastIndexOf(": ");
  return cut > 0 && twinName(String(fromTitle).slice(0, cut)).numbers.size ? shorter : fromTitle;
}

export function repairMovementTitles(catalogue, { albumId = null } = {}) {
  const metadata = new Metadata(catalogue);
  // One album's match repairs only the works that album realizes.
  const rows = catalogue.db
    .prepare(
      `SELECT r.source_id AS work,r.target_id AS movement,a.value,a.source
       FROM relation r JOIN field_resolution f ON f.target_id=r.target_id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id
       WHERE r.kind='movement' AND a.source='derived'
       ${
         albumId == null
           ? ""
           : `AND r.source_id IN (SELECT re.work_id FROM realization re JOIN realization_item i ON i.realization_id=re.id
              JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
              WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)`
       }`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]));
  const titles = new Map();
  let repaired = 0;
  for (const row of rows) {
    if (!titles.has(row.work)) titles.set(row.work, resolvedName(catalogue, row.work, "title"));
    const workTitle = titles.get(row.work);
    const current = JSON.parse(row.value);
    if (typeof workTitle !== "string" || typeof current !== "string") continue;
    // "52: I. Allegro", cut from "Hob. XVI:52: I. Allegro" before L9 was
    // fixed: the number is the work's own catalogue number's.
    const cut = current.match(/^(\d+):\s*(\S.*)$/);
    if (cut && new RegExp(`\\b(?:[IVXLCDM]+[a-h]?|[A-Z]{1,3} ?\\d):${cut[1]}\\b`, "i").test(workTitle) && MOVEMENT_PREFIX.test(cut[2])) {
      metadata.derived(row.movement, "title", cut[2]);
      repaired++;
      continue;
    }
    // Only a title that still spells out its work ("Rachmaninoff: Piano
    // Concerto No. 1…: I. Vivace"); "IV. Menuet I - V. Menuet II" is
    // already the movement.
    if (!words(current).includes(words(workTitle)) && !PIECE_OF_SET.test(current)) continue;
    const stripped = stripWorkPrefix(current, workTitle);
    if (stripped && stripped !== current) {
      metadata.derived(row.movement, "title", stripped);
      repaired++;
    }
  }
  // Earlier repairs cut "I. Inferno: 1. Lento" to "1. Lento". Where the
  // album's track still spells out the longer path, it comes back.
  if (albumId != null)
    for (const row of catalogue.db
      .prepare(
        `SELECT DISTINCT i.movement_id AS movement,re.work_id AS work,t.evidence,a.value FROM realization_item i
         JOIN realization re ON re.id=i.realization_id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id
         JOIN field_resolution f ON f.target_id=i.movement_id AND f.field='title'
         JOIN assertion a ON a.id=f.assertion_id AND a.source='derived'
         WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
         -- A track holding several sections names none of them alone.
         AND NOT EXISTS(SELECT 1 FROM realization_item o WHERE o.segment_id=i.segment_id AND o.id!=i.id)`,
      )
      .all(String(albumId))) {
      const workTitle = resolvedName(catalogue, row.work, "title");
      const current = JSON.parse(row.value);
      if (typeof workTitle !== "string" || typeof current !== "string") continue;
      const hints = JSON.parse(row.evidence).hints || {};
      const fromTitle = movementTitle({ title: withoutComposer(hints.title, hints.composer), work: hints.work }, workTitle);
      const better = fullerTitle(fromTitle, current);
      if (better !== current) {
        metadata.derived(row.movement, "title", better);
        repaired++;
      }
    }
  return repaired;
}

// Work titles taken from MusicBrainz before the tags' own title won: when
// every track of a work agrees on a title naming the same catalogue number,
// use it. Manual and provider titles are left alone.
// A movement named only by its form ("I. Prelude", "II. Fugue") of a
// prelude and fugue says which it is with the work's key, as Apple Music
// Classical writes "I. Prelude in C Minor": "I. Prelude in E minor". Only a
// title matching gave it, and only when the work's title names a key.
const FORM_ONLY = /^((?:[ivxlc]+|\d+)[.)]\s+)?(prelude|praeludium|präludium|prélude|preludio|fugue|fuga|fuge|fughetta|fantasia|fantasie|fantaisie|toccata)$/iu;
const KEY_NAME = /(?<!\p{L})in\s+([a-g](?:[-‐ ](?:flat|sharp))?\s+(?:major|minor))(?!\p{L})/iu;
export function keyMovementTitles(catalogue, { albumId = null } = {}) {
  const metadata = new Metadata(catalogue);
  const rows = catalogue.db
    .prepare(
      `SELECT r.source_id AS work,r.target_id AS movement,a.value FROM relation r
       JOIN metadata_target m ON m.entity_id=r.target_id JOIN field_resolution f ON f.target_id=m.id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id AND a.source='derived'
       WHERE r.kind='movement'
       ${
         albumId == null
           ? ""
           : `AND r.source_id IN (SELECT re.work_id FROM realization re JOIN realization_item i ON i.realization_id=re.id
              JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
              WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)`
       }`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]));
  let keyed = 0;
  for (const row of rows) {
    const current = JSON.parse(row.value);
    const form = typeof current === "string" && clean(current).match(FORM_ONLY);
    if (!form) continue;
    // Only a prelude-and-fugue kind of work: a suite's "I. Prélude" is told
    // apart by its suite, as Apple Music Classical leaves it.
    const workTitle = String(resolvedName(catalogue, row.work, "title") || "");
    const key = WITH_FUGUE.test(workTitle) && workTitle.match(KEY_NAME);
    if (!key) continue;
    metadata.derived(row.movement, "title", `${form[1] || ""}${form[2]} in ${clean(key[1])}`);
    keyed++;
  }
  return keyed;
}

export function repairWorkTitles(catalogue) {
  const metadata = new Metadata(catalogue);
  const works = catalogue.db
    .prepare(
      `SELECT DISTINCT r.work_id AS id,a.value FROM realization r
       JOIN field_resolution f ON f.target_id=r.work_id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id WHERE a.source='derived'`,
    )
    .all();
  const tracks = catalogue.db.prepare(
    `SELECT t.evidence FROM realization r JOIN realization_item i ON i.realization_id=r.id
     JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
     WHERE r.work_id=?`,
  );
  let repaired = 0;
  for (const work of works) {
    const current = JSON.parse(work.value);
    const heads = new Set(
      tracks.all(work.id).map((row) => {
        const hints = JSON.parse(row.evidence).hints || {};
        return proposedWork(hints, true)?.title || "";
      }),
    );
    const [head] = heads;
    if (heads.size === 1 && head && head !== current && sameCatalogue(head, current)) {
      metadata.derived(work.id, "title", head);
      repaired++;
    }
  }
  return repaired;
}

// An Auto-match review whose tracks are all in a work now asks nothing:
// a later match (a fuller album, MusicBrainz, a corrected rule) settled it.
// It is closed, with an audit record; open ones with a track still out stay.
function resolveSettledReviews(catalogue, albumId, actor) {
  const db = catalogue.db;
  const attached = db.prepare("SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=? LIMIT 1");
  let resolved = 0;
  for (const review of db
    .prepare(
      `SELECT id,target_id,evidence FROM review_item WHERE kind='auto_match' AND status='open'
       ${albumId == null ? "" : "AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)]))) {
    const evidence = JSON.parse(review.evidence);
    const tracks = Array.isArray(evidence.tracks) && evidence.tracks.length ? evidence.tracks : [review.target_id];
    if (!tracks.every((track) => attached.get(track))) continue;
    db.prepare("UPDATE review_item SET status='resolved' WHERE id=?").run(review.id);
    catalogue.audit("review.auto_resolve", review.target_id, { review: review.id, reason: evidence.reason || null }, actor);
    resolved++;
  }
  return resolved;
}

// Earlier deletion undos could leave the same complete recording twice in
// one work. Compare the full ordered mapping, including ranges and repeats.
export function repairDuplicateRealizations(catalogue, { actor = null } = {}) {
  return transaction(catalogue.db, () => {
    const db = catalogue.db, seen = new Map();
    let repaired = 0;
    const items = db.prepare(`SELECT i.id,i.movement_id,i.occurrence,s.track_link_id,s.kind,s.start_ms,s.end_ms
      FROM realization_item i JOIN segment s ON s.id=i.segment_id
      WHERE i.realization_id=? ORDER BY i.sequence`);
    const realizations = db.prepare(`SELECT r.* FROM realization r
      JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
      JOIN relation pw ON pw.id=r.performance_work_id JOIN entity p ON p.id=pw.source_id
      ORDER BY p.created_at,r.rowid`).all();
    for (const realization of realizations) {
      const rows = items.all(realization.id);
      if (!rows.length) continue;
      const key = JSON.stringify([realization.work_id, rows.map(({ id, ...mapping }) => mapping)]);
      const keep = seen.get(key);
      if (!keep) { seen.set(key, realization.id); continue; }
      // Equivalent picks keep pointing at the surviving recording.
      db.prepare("UPDATE user_work_state SET picked_realization_id=? WHERE picked_realization_id=?").run(keep, realization.id);
      db.prepare("UPDATE admin_work_pick SET realization_id=? WHERE realization_id=?").run(keep, realization.id);
      for (const row of rows) catalogue.detachItem(row.id, { dropRecording: true });
      catalogue.audit("work.repair_duplicate_realization", realization.work_id, { keep, removed: realization.id }, actor);
      repaired++;
    }
    return repaired;
  });
}

// MusicBrainz artist IDs earlier versions paired with names by position on
// tracks naming several artists ("Beethoven — Argerich — Capuçon", the IDs
// in another order). An ID no track supports alone is taken off the record
// that holds it; a record that held only that, beside another of the same
// name, was made for the ID and joins it, unless someone edited it.
function repairTagArtistIds(catalogue, { albumId = null, actor = null } = {}) {
  const db = catalogue.db;
  const ids = new Set();
  for (const { evidence } of db
    .prepare(
      `SELECT evidence FROM track_link WHERE state='active' AND json_array_length(coalesce(json_extract(evidence,'$.hints.artistMbids'),'[]'))>1
       ${albumId == null ? "" : "AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?"}`,
    )
    .all(...(albumId == null ? [] : [String(albumId)])))
    for (const id of JSON.parse(evidence).hints?.artistMbids || []) ids.add(id);
  let index = null;
  for (const mbid of ids) {
    const holder = db
      .prepare(
        `SELECT x.entity_id AS id,x.evidence,e.kind FROM external_identity x JOIN entity e ON e.id=x.entity_id
         WHERE x.provider='musicbrainz' AND x.record_kind='artist' AND x.record_id=? AND x.state='active' AND e.deleted_at IS NULL AND e.kind IN ('person','ensemble')`,
      )
      .get(mbid);
    if (!holder || JSON.parse(holder.evidence).source !== "tags") continue;
    const names = new Set(
      [resolvedName(catalogue, holder.id, "name"), ...db.prepare("SELECT text FROM alias WHERE entity_id=?").all(holder.id).map((row) => row.text)]
        .filter((name) => typeof name === "string")
        .map(words),
    );
    const supported = db
      .prepare("SELECT evidence FROM track_link WHERE state='active' AND instr(evidence,?)>0")
      .all(mbid)
      .some(({ evidence }) => [...artistIds(JSON.parse(evidence).hints || {})].some(([name, id]) => id === mbid && names.has(name)));
    if (supported) continue;
    db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND record_id=?").run(holder.id, mbid);
    catalogue.audit("person.artist_id_unpaired", holder.id, { mbid }, actor);
    index ??= contributorIndex(catalogue);
    const name = contributorKey(resolvedName(catalogue, holder.id, "name") || "");
    const twins = (index[holder.kind].get(name) || []).filter((id) => id !== holder.id && db.prepare("SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL").get(id));
    const identified = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND state='active'").get(holder.id);
    if (twins.length !== 1 || identified) continue;
    // The record credited most keeps the name: the one the tags made first,
    // not the copy the misplaced ID made.
    const credits = (id) => db.prepare("SELECT count(*) AS n FROM credit WHERE contributor_id=? AND state='active'").get(id).n;
    const [keep, drop] = credits(twins[0]) >= credits(holder.id) ? [twins[0], holder.id] : [holder.id, twins[0]];
    const dropIdentified = db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND state='active'").get(drop);
    if (dropIdentified || hasManualEdits(catalogue, [drop])) continue;
    mergeContributor(catalogue, keep, drop, actor);
    index = null;
  }
}

// The work an album lands on when several fit its titles. Copies of one
// work two albums made under different titles ("Catfish Row" and "Catfish
// Row (Suite from Porgy and Bess)", the same five movements) merge first,
// when matching made both, nobody edited either and every movement lines
// up, by name or by number and the start of its name. Of what is left:
// the one titled as the album titles it, over one found by an alias ("Après une lecture du Dante, S158c", the early version,
// over the Années book that holds the later one); then the one with the
// album's catalogue number; then the one with most recordings.
function chooseWork(catalogue, known, group, actor, index) {
  const db = catalogue.db;
  const movementCount = (id) => workMovements(catalogue, id).length;
  const recordings = (id) => db.prepare("SELECT count(*) AS n FROM realization WHERE work_id=?").get(id).n;
  const auto = (id) =>
    Boolean(db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id)) &&
    !editedInEditor(catalogue, [id, ...workMovements(catalogue, id).map((m) => m.id)]) &&
    !hasManualEdits(catalogue, [id, ...workMovements(catalogue, id).map((m) => m.id)]);
  let left = [...known].sort((a, b) => movementCount(b) - movementCount(a) || recordings(b) - recordings(a));
  const keep = left[0];
  for (const other of left.slice(1))
    if (
      movementCount(other) &&
      auto(keep) &&
      auto(other) &&
      !keptDistinct(catalogue, keep, other) &&
      compatibleAutoWorks(catalogue, keep, other) &&
      mergeMapping(catalogue, keep, other, false, true)?.mapped.every(Boolean) &&
      mergeWork(catalogue, keep, other, actor, { loose: true })
    ) {
      left = left.filter((id) => id !== other);
      for (const [key, ids] of index.works) if (ids.includes(other)) index.works.set(key, ids.filter((id) => id !== other));
    }
  if (left.length === 1) return left[0];
  const titled = new Set(index.works.get(workKey(group.work || group.localTitle || "", group.composers)) || []);
  const subject = group.ownSubject || catalogueSubject(group.work || group.localTitle || "");
  const numbered = (id) => Boolean(subject) && catalogueSubject(String(resolvedName(catalogue, id, "title") || "")) === subject;
  const rank = (id) => [titled.has(id) ? 1 : 0, numbered(id) ? 1 : 0, recordings(id)];
  return left
    .map((id, order) => ({ id, order, rank: rank(id) }))
    .sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || b.rank[2] - a.rank[2] || a.order - b.order)[0].id;
}

// Questions earlier versions asked about who a name is: no page answers
// them. Each is settled when its album is matched, after the repair above:
// a name that now fits one record is credited where it was asked about;
// the rest wait on MusicBrainz's credits for the recording.
const REVIEW_ALBUMS = `SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album FROM relation pw
  JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
  JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
  WHERE pw.kind='performance_work' AND (pw.source_id=? OR pw.source_id IN (SELECT target_id FROM credit WHERE contributor_id=?)
   OR r.id IN (SELECT realization_id FROM realization_item i2 JOIN segment s2 ON s2.id=i2.segment_id JOIN segment_content sc ON sc.segment_id=s2.id
   JOIN recording_content rc ON rc.id=sc.content_id WHERE rc.recording_id=?))`;
function settleContributorReviews(catalogue, albumId, actor) {
  const db = catalogue.db;
  const reviews = db.prepare("SELECT id,target_id,evidence FROM review_item WHERE kind='contributor_identity' AND status='open'").all();
  if (!reviews.length) return;
  const index = contributorIndex(catalogue);
  for (const review of reviews) {
    const evidence = JSON.parse(review.evidence);
    const live = db.prepare("SELECT kind FROM entity WHERE id=? AND deleted_at IS NULL").get(review.target_id);
    const albums = live ? db.prepare(REVIEW_ALBUMS).all(review.target_id, review.target_id, review.target_id).map((row) => row.album) : [];
    if (albumId != null && albums.length && !albums.includes(String(albumId))) continue;
    const named = evidence.reason === "ambiguous-name" && live ? index[evidence.kind || "person"]?.get(contributorKey(evidence.name || "")) || [] : [];
    if (named.length === 1) {
      const role = evidence.role || "performer";
      const instrument = evidence.instrument ?? null;
      const credited = db.prepare("SELECT 1 FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ?").get(review.target_id, named[0], role, instrument);
      if (!credited) {
        const position = db.prepare("SELECT coalesce(max(position),0)+1 AS n FROM credit WHERE target_id=?").get(review.target_id).n;
        catalogue.credit(review.target_id, named[0], role, { instrument, position, source: "derived" });
      }
    }
    db.prepare("UPDATE review_item SET status='resolved' WHERE id=?").run(review.id);
    catalogue.audit("review.auto_resolve", review.target_id, { review: review.id, reason: "decided-by-rule" }, actor);
  }
}

// Same-titled tracks of a piece whose title names no form with movements
// ("The Bells, Op. 35" four times) are its parts, not takes of it: three or
// more, or two of clearly different lengths.
const partsNotTakes = (run) => {
  const lengths = run.map((item) => Number(item.evidence.durationMs) || 0);
  return run.length > 2 || Math.min(...lengths) < Math.max(...lengths) * 0.75;
};

// Different parts of a work with other pieces between them ("Les Boréades"
// here and there on a history of music, two of six songs without words) are
// one entry of the album, by the same people. Not where the album plays any
// part twice: which of them go together, nothing says.
const partsApart = (runs) => {
  const parts = runs.flat().map((item) => item.movement_id);
  return runs.length > 1 && parts.every(Boolean) && new Set(parts).size === parts.length;
};
// The same people: every name one track gives is on the other, or two are (an
// opera's scenes share the orchestra and conductor, not the singers). Tracks
// that name nobody could be anyone's.
const samePeople = (one, two) => {
  const [few, many] = [new Set(one), new Set(two)].sort((a, b) => a.size - b.size);
  const shared = [...few].filter((name) => many.has(name)).length;
  return shared > 0 && (shared === few.size || shared > 1);
};
const gathered = (runs, players) => {
  const groups = [];
  for (const run of runs) {
    const group = groups.find((other) => other.every((a) => run.every((b) => samePeople(players(a), players(b)))));
    if (group) group.push(...run);
    else groups.push([...run]);
  }
  return groups;
};

// One release Aurral lists as several albums (its artist twice in the
// Library, say), whose files share a folder, an album title and an album
// artist: a work whose tracks fall on both sides was two recordings of it.
// So was one whose files Aurral took in a few at a time (a copy replaced, a
// track found later), each lot matched on its own. Those are joined where the tracks follow one another in the folder, the
// same people play, and either no movement or title repeats or every track is
// titled with the same symphony (concerto…) alone; the latter take the work's
// movements in order once there are as many. A pick or favourite of one of
// them stands for the whole.
function joinSplitAlbums(catalogue, albumId, actor) {
  const db = catalogue.db;
  const releaseOf = (evidence) =>
    evidence.path && evidence.hints?.album
      ? JSON.stringify([evidence.path.slice(0, evidence.path.lastIndexOf("/")), words(evidence.hints.album), words(evidence.hints.albumArtist || "")])
      : null;
  const placeOf = ({ id, evidence: text }) => {
    const evidence = JSON.parse(text);
    return { track: id, evidence, release: releaseOf(evidence), albumId: String(evidence.albumId), discNumber: Number(evidence.hints?.discNumber) || 1, trackNumber: Number(evidence.hints?.trackNumber) };
  };
  // One Aurral album is one release, wherever its files are: a replaced file
  // can land in another folder, under another album artist.
  const onRelease = (track) => track.albumId === String(albumId) || here.has(track.release);
  const here = new Set(albumTracks(catalogue, albumId).map(({ evidence }) => releaseOf(evidence)).filter(Boolean));
  if (!here.size) return;
  const rows = db
    .prepare(
      `SELECT r.id AS realization,r.work_id AS work,r.performance_work_id AS pw,i.id AS item,i.segment_id AS segment,i.movement_id,i.sequence,t.id,t.evidence
       FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
       WHERE r.work_id IN (SELECT r2.work_id FROM realization r2 JOIN realization_item i2 ON i2.realization_id=r2.id
         JOIN segment s2 ON s2.id=i2.segment_id JOIN track_link t2 ON t2.id=s2.track_link_id
         WHERE CAST(json_extract(t2.evidence,'$.albumId') AS TEXT)=?)`,
    )
    .all(String(albumId))
    .map((row) => ({ ...row, ...placeOf(row) }));
  const inWork = [...Map.groupBy(rows.filter(onRelease), (row) => row.work).values()].filter(
    (items) => new Set(items.map((item) => item.realization)).size > 1,
  );
  if (!inWork.length) return;
  // Every place on the release, in order: a track missing from the Library
  // leaves no gap between those beside it.
  const folders = [...here].map((release) => `${JSON.parse(release)[0]}/`);
  const place = (track) => track.discNumber * 100000 + track.trackNumber;
  const places = [
    ...new Set(
      db
        .prepare(
          `SELECT DISTINCT id,evidence FROM track_link t WHERE state='active' AND (CAST(json_extract(evidence,'$.albumId') AS TEXT)=?
             OR EXISTS(SELECT 1 FROM json_each(?) f WHERE substr(json_extract(t.evidence,'$.path'),1,length(f.value))=f.value))`,
        )
        .all(String(albumId), JSON.stringify(folders))
        .map(placeOf)
        .filter((track) => onRelease(track) && Number.isSafeInteger(track.trackNumber))
        .map(place),
    ),
  ].sort((a, b) => a - b);
  const order = new Map(places.map((at, i) => [at, i]));
  const at = (item) => order.get(place(item));
  const filed = new Set(
    db
      .prepare(
        `SELECT DISTINCT t.id,t.evidence FROM track_link t JOIN segment s ON s.track_link_id=t.id JOIN realization_item i ON i.segment_id=s.id
         WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
      )
      .all(String(albumId))
      .map((row) => place(placeOf(row))),
  );
  const itemCount = db.prepare(
    `SELECT count(*) AS n FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
     WHERE i.realization_id=?`,
  );
  // Files that are gone, still in place on their recordings.
  const gone = db.prepare(
    `SELECT i.id AS item,i.movement_id,t.id,t.evidence FROM realization_item i JOIN segment s ON s.id=i.segment_id
     JOIN track_link t ON t.id=s.track_link_id AND t.state!='active' WHERE i.realization_id=? ORDER BY i.sequence`,
  );
  const chosen = db.prepare(
    "SELECT 1 FROM user_work_state WHERE picked_realization_id=? UNION SELECT 1 FROM admin_work_pick WHERE realization_id=? UNION SELECT 1 FROM user_recording_state WHERE performance_id=?",
  );
  const performanceOf = db.prepare("SELECT source_id FROM relation WHERE id=?");
  const composerNames = db.prepare(
    `SELECT json_extract(a.value,'$') AS name FROM credit k JOIN field_resolution f ON f.target_id=k.contributor_id AND f.field='name'
     JOIN assertion a ON a.id=f.assertion_id WHERE k.target_id=? AND k.role='composer' AND k.state='active'`,
  );
  // Who the tags say plays: none, for a file that names only its composer
  // (whose name the artist tag can spell another way than the composer tag).
  const players = ({ work, evidence: { hints } }) => {
    const names = [hints.conductor, ...(hints.performers || []).map((name) => String(name).replace(/\s*\([^()]*\)\s*$/, "")), ...performerNames(hints, composersOf(hints))];
    const wrote = new Set([...composersOf(hints), ...composerNames.all(work).map((row) => String(row.name))].map((name) => fold(name).split(" ").at(-1)));
    return names.filter((name) => typeof name === "string" && name.trim()).map((name) => fold(name).replace(/\bst\b/g, "saint")).filter((name) => !wrote.has(name.split(" ").at(-1)));
  };
  // An opera's scenes each name their singers.
  const scene = (item) => PLACE.test(splitTitle(clean(item.evidence.hints.title)).head || "");
  const together = (a, b) => {
    if (scene(a) && scene(b)) return true;
    const [one, two] = [players(a), players(b)];
    return !one.length || !two.length || one.some((name) => two.includes(name));
  };
  for (const items of inWork) {
    const { work } = items[0];
    // Two files at one place (two copies, say): which comes first is unclear.
    const held = new Map(items.map((item) => [item.track, at(item)]));
    if ([...held.values()].includes(undefined) || new Set(held.values()).size !== held.size) continue;
    items.sort((a, b) => at(a) - at(b) || a.sequence - b.sequence);
    // A track in between that no work has leaves no gap either.
    const between = (from, to) => places.slice(from + 1, to).some((spot) => filed.has(spot));
    const runs = [];
    for (const item of items) {
      const last = runs.at(-1)?.at(-1);
      const joins =
        last &&
        (runs.at(-1).some((other) => other.realization === item.realization) || (at(item) - at(last) <= 2 && !between(at(last), at(item)) && together(item, last)));
      if (joins) runs.at(-1).push(item);
      else runs.push([item]);
    }
    const title = String(resolvedName(catalogue, work, "title") || "");
    const movements = workMovements(catalogue, work);
    const ids = [work, ...movements.map((m) => m.id)];
    for (const run of partsApart(runs) ? gathered(runs, players) : runs) {
      const realizations = [...new Set(run.map((item) => item.realization))];
      if (realizations.length < 2) continue;
      // The whole of each recording, not its half in this run.
      if (realizations.some((id) => itemCount.get(id).n !== run.filter((item) => item.realization === id).length)) continue;
      const placed = run.filter((item) => item.movement_id);
      const titles = new Map(run.map((item) => [item.track, recordingTitle(item.evidence.hints.title)]));
      const different = new Set(titles.values()).size;
      const untitled = !placed.length && different === 1;
      if (untitled) {
        if (isCollectionLike(title) || (!MULTI_MOVEMENT.test(title) && !partsNotTakes(run))) continue;
        if (movements.length && run.length > movements.length) continue;
      } else if (new Set(placed.map((item) => item.movement_id)).size !== placed.length || (placed.length !== run.length && different !== titles.size)) continue;
      if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
      const performances = new Map(run.map((item) => [item.realization, performanceOf.get(item.pw).source_id]));
      const picks = realizations.filter((id) => chosen.get(id, id, performances.get(id)));
      if (picks.length > 1) continue;
      const target = picks[0] ?? realizations[0];
      const targetPw = run.find((item) => item.realization === target).pw;
      const inOrder = untitled && run.length === movements.length;
      const now = Date.now();
      transaction(db, () => {
        // A file here now takes the place of the one it replaced.
        const taken = new Set(run.flatMap((item) => [item.movement_id, place(item)]).filter(Boolean));
        const left = realizations.flatMap((id) => gone.all(id));
        const kept = left.filter((item) => {
          if (!taken.has(item.movement_id) && !taken.has(place(placeOf(item)))) return true;
          catalogue.detachItem(item.item, { dropRecording: true });
          return false;
        });
        kept.forEach((item, i) => db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 3000000 + i, item.item));
        run.forEach((item, i) => db.prepare("UPDATE realization_item SET realization_id=?,sequence=? WHERE id=?").run(target, 2000000 + i, item.item));
        run.forEach((item, i) => {
          const movement = inOrder ? movements[i].id : item.movement_id;
          db.prepare("UPDATE realization_item SET sequence=?,movement_id=?,occurrence=? WHERE id=?").run(i + 1, movement, movement ? 1 : i + 1, item.item);
          if (inOrder) db.prepare("UPDATE recording_content SET movement_id=? WHERE id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(movement, item.segment);
        });
        kept.forEach((item, i) => db.prepare("UPDATE realization_item SET sequence=?,occurrence=? WHERE id=?").run(run.length + i + 1, item.movement_id ? 1 : run.length + i + 1, item.item));
        for (const other of realizations) {
          if (other === target) continue;
          const { pw } = run.find((item) => item.realization === other);
          absorbPerformance(db, { targetPw, targetPerformance: performances.get(target), other, pw, performance: performances.get(other), now });
        }
        catalogue.audit("work.join_split_albums", work, { albums: [...new Set(run.map((item) => item.albumId))], joined: realizations.filter((id) => id !== target), into: target }, actor);
      });
    }
  }
}

// The movement lists of an album's works, once its tracks are filed. Only
// works matching made and nobody edited:
// - one movement listed twice (its number and name the same, no recording with
//   both) is one;
// - movements that are all numbered follow their numbers, whichever album
//   named them first;
// - a track on no movement goes on the one it names, though the rest of its
//   recording doesn't line up; and where a numbered list lacks its number
//   ("I., III., IV." and a track titled "II. Larghetto"), or only this release
//   has the work, the work takes the movement.
// Names an album gave a work and its movements, less what is the release's:
// "(Live)", "(2004 Remastered)", the work's own name again ("Chansons
// grises, 5. L'heure exquise"), and, where the Library has another
// recording, whose arrangement one album plays.
const ARRANGED_BY = /\s*(?:\s[-–—]\s*|[([]\s*)(?:arr\.|arranged|transcr\.|transcribed|\p{L}+ transcription)[^()[\]]*[)\]]?$/iu;
function tidyTitles(catalogue, albumId) {
  const { db } = catalogue;
  const metadata = new Metadata(catalogue);
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
       CROSS JOIN realization r ON r.id=i.realization_id JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(String(albumId));
  const recordings = db.prepare("SELECT count(DISTINCT realization_id) AS n FROM realization_item WHERE movement_id=?");
  for (const { id } of works) {
    const movements = workMovements(catalogue, id);
    const title = resolvedName(catalogue, id, "title");
    if (typeof title !== "string" || editedInEditor(catalogue, [id])) continue;
    const name = wholeWorkName(title);
    if (name !== title && !hasManualEdits(catalogue, [id])) metadata.derived(id, "title", name);
    for (const movement of movements) {
      const given = String(movement.title || "");
      let part = tidyName(given);
      // The work's name, a comma, and what the movement is called.
      const own = name.split(/[,(:]/)[0].trim();
      if (words(own).length > 5 && words(part).startsWith(`${words(own)} `)) {
        const rest = part.slice(part.search(/[,:]/) + 1).replace(/^\s*(?:op\.?\s*\d+\w*|[A-Z][A-Za-z]{0,3}\.?\s*\d+\w*)\s*[,:]\s*/, "").trim();
        if (/[,:]/.test(part) && words(part.slice(0, part.search(/[,:]/))) === words(own) && MOVEMENT_NAME.test(rest)) part = rest;
      }
      if (ARRANGED_BY.test(part) && recordings.get(movement.id).n > 1) part = tidyName(part.replace(ARRANGED_BY, ""));
      // An arrangement's own name says it once, for all its movements.
      const note = words(arrangedNote(part));
      if (note && note === words(arrangedNote(name))) part = tidyName(part.replace(ARRANGED_NOTE, ""));
      if (part && part !== given && !hasManualEdits(catalogue, [movement.id])) metadata.derived(movement.id, "title", part);
    }
  }
}
const MOVEMENT_NAME = /^(?:\d+[.)]\s*)?\p{Lu}[\p{L}'’ ]{3}/u;

// Another version of a movement ("VIII. Ihr Bild" twice, "IV. A major
// (alternative text)" after "VIII.") goes right after the one it is a version
// of, where that leaves the whole list in order. Movements that count from one
// again (a ballet's acts) stay as they are.
const VERSION_WORDS = /(?<!\p{L})(?:(?:first|second|third|alternative|other)\s+(?:version|text|setting)|no \d+)(?!\p{L})/giu;
export function besideTheirOriginals(movements, numberOf) {
  const numbers = movements.map(numberOf);
  if (!numbers.every(Boolean) || !numbers.some((n, i) => i && n < numbers[i - 1])) return movements;
  const core = (m) => clean(m.text.replace(VERSION_WORDS, " "));
  const versions = (a, b) => ` ${core(a)} `.startsWith(` ${core(b)} `) || ` ${core(b)} `.startsWith(` ${core(a)} `);
  const sorted = [];
  for (const m of movements) {
    const at = sorted.findLastIndex((other) => numberOf(other) === numberOf(m) && Boolean(core(m)) && versions(other, m));
    if (at < 0) sorted.push(m);
    else sorted.splice(at + 1, 0, m);
  }
  return sorted.every((m, i) => !i || numberOf(m) >= numberOf(sorted[i - 1])) ? sorted : movements;
}
function tidyMovements(catalogue, albumId, actor) {
  // Tracks all titled with the symphony alone, on the movements their places
  // on the disc give: all of them, or with one missing in between ("5, 6, 8" of
  // four). Where the first or last is missing, their lengths beside other
  // recordings' say which, if one way fits plainly better than the others.
  const untitledPlaces = (db, recording, movements, title) => {
    if (recording.length < 2 || movements.length < 2 || recording.some((item) => item.movement || !namesWhole(item.hints, title))) return [];
    if (new Set(recording.map((item) => `${item.release} ${Number(item.hints.discNumber) || 1} ${recordingTitle(item.hints.title)}`)).size > 1) return [];
    const spots = recording.map((item) => Number(item.hints.trackNumber));
    if (!spots.every(Number.isSafeInteger) || new Set(spots).size !== spots.length) return [];
    const first = Math.min(...spots);
    const spare = movements.length - (Math.max(...spots) - first + 1);
    if (spare < 0) return [];
    const from = (start) => recording.map((item, i) => [item, movements[spots[i] - first + start].id]);
    if (!spare) return from(0);
    const usual = movements.map((m) => {
      const lengths = db
        .prepare(
          `SELECT json_extract(t.evidence,'$.durationMs') AS ms FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
           WHERE i.movement_id=? AND (SELECT count(*) FROM realization_item o WHERE o.segment_id=i.segment_id)=1 AND ms>0 ORDER BY ms`,
        )
        .all(m.id);
      return lengths[lengths.length >> 1]?.ms;
    });
    if (!usual.every(Boolean) || !recording.every((item) => item.durationMs)) return [];
    const fits = Array.from({ length: spare + 1 }, (_, start) => ({
      start,
      off: recording.reduce((sum, item, i) => sum + Math.abs(Math.log(item.durationMs / usual[spots[i] - first + start])), 0) / recording.length,
    })).sort((a, b) => a.off - b.off);
    return fits[0].off < 0.2 && fits[1].off > fits[0].off * 2 ? from(fits[0].start) : [];
  };
  const db = catalogue.db;
  const works = db
    .prepare(
      `SELECT DISTINCT r.work_id AS id FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
       CROSS JOIN realization r ON r.id=i.realization_id JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       AND EXISTS(SELECT 1 FROM relation m WHERE m.kind='movement' AND m.source_id=r.work_id)
       AND EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=r.work_id AND x.record_kind='album-work')`,
    )
    .all(String(albumId))
    .map((row) => row.id);
  const holdsBoth = db.prepare(
    "SELECT 1 FROM realization_item a JOIN realization_item b ON b.realization_id=a.realization_id AND b.movement_id=? WHERE a.movement_id=? LIMIT 1",
  );
  const itemsOf = db.prepare(
    `SELECT i.id,i.realization_id AS realization,i.segment_id AS segment,i.movement_id AS movement,t.evidence FROM realization r
     CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
     WHERE r.work_id=? ORDER BY r.rowid,i.sequence`,
  );
  // The movements a correction names, by the words their titles begin or hold.
  // One of several spellings is enough; two movements are both the track's.
  const named = (names, movements) => {
    const found = [...new Set((names || []).flatMap((name) => movements.filter((m) => ` ${words(m.title)} `.includes(` ${words(name)} `)).slice(0, 1)))];
    return found.length ? found.sort((a, b) => movements.indexOf(a) - movements.indexOf(b)) : null;
  };
  // "I. Adagio – Allegro moderato – Poco adagio" is "1a. Adagio - Allegro
  // moderato" and "1b. Poco adagio" of another recording: every word of
  // movements that follow one another, none of them on another track.
  const inOneTrack = (part, movements, held) => {
    const text = movementParts(part || "").text;
    if (!text || movements.some((m) => m.text === text)) return null;
    for (let from = 0; from < movements.length; from++) {
      let joined = "";
      for (let to = from; to < movements.length && !held.has(movements[to].id) && movements[to].text; to++) {
        joined = joined ? `${joined} ${movements[to].text}` : movements[to].text;
        if (joined === text && to > from) return movements.slice(from, to + 1);
        if (!text.startsWith(`${joined} `)) break;
      }
    }
    return null;
  };
  // A track on one movement goes on the ones after it too.
  const alsoOn = (item, movements) => {
    const { performance_work_id: performanceWork } = db.prepare("SELECT performance_work_id FROM realization WHERE id=?").get(item.realization);
    const { recording } = db
      .prepare("SELECT c.recording_id AS recording FROM segment_content x JOIN recording_content c ON c.id=x.content_id WHERE x.segment_id=? AND c.performance_work_id=? LIMIT 1")
      .get(item.segment, performanceWork);
    placeTrack(catalogue, item.realization, performanceWork, recording, item.segment, movements, { more: true });
    // In playing order: each after the track's own place.
    const all = db.prepare("SELECT id,segment_id FROM realization_item WHERE realization_id=? ORDER BY sequence").all(item.realization);
    const extra = all.filter((row) => row.segment_id === item.segment && row.id !== item.id);
    const rest = all.filter((row) => !extra.includes(row));
    rest.splice(rest.findIndex((row) => row.id === item.id) + 1, 0, ...extra);
    const move = db.prepare("UPDATE realization_item SET sequence=? WHERE id=?");
    for (const shift of [1000000, 0]) rest.forEach((row, i) => move.run(shift + i + 1, row.id));
  };
  const place = db.prepare("UPDATE realization_item SET movement_id=?,occurrence=1 WHERE id=?");
  const placeContent = db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)");
  for (const work of works) {
    let movements = workMovements(catalogue, work);
    const ids = [work, ...movements.map((m) => m.id)];
    if (editedInEditor(catalogue, ids) || hasManualEdits(catalogue, ids)) continue;
    const title = String(resolvedName(catalogue, work, "title") || "");
    const setSubject = catalogueSubject(title);
    const numberOf = (m) => m.index ?? movementPiece(m, setSubject);
    transaction(db, () => {
      let merged = 0;
      const placesIn = (list) => publishedOrder(words(title), list.map((m) => m.text || words(m.title)));
      const spots = placesIn(movements);
      for (const [i, movement] of movements.entries()) {
        const spelled = spots && movements.slice(0, i).find((m, j) => m && spots[j] === spots[i]);
        const same = spelled || movement.index && movements.slice(0, i).find((m) => m && m.index === movement.index && Boolean(m.piece) === Boolean(movement.piece) && m.text && (m.text === movement.text || sameNameAbbreviated(m.title, movement.title)));
        if (!same || holdsBoth.get(same.id, movement.id)) continue;
        db.prepare("UPDATE realization_item SET movement_id=? WHERE movement_id=?").run(same.id, movement.id);
        db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(same.id, movement.id);
        db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=? AND target_id=?").run(work, movement.id);
        transferIdentities(db, same.id, movement.id);
        db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), movement.id);
        movements[i] = null;
        merged++;
      }
      movements = movements.filter(Boolean);
      const numbered = () => {
        const numbers = movements.map(numberOf);
        return numbers.every(Boolean) && new Set(numbers).size === numbers.length;
      };
      const before = movements.map((m) => m.id).join();
      if (numbered()) movements.sort((a, b) => numberOf(a) - numberOf(b));
      else movements = besideTheirOriginals(movements, numberOf);
      const published = placesIn(movements);
      if (published) {
        const at = new Map(movements.map((m, i) => [m.id, published[i]]));
        movements.sort((a, b) => at.get(a.id) - at.get(b.id));
      }
      const moved = movements.map((m) => m.id).join() !== before;
      const items = itemsOf.all(work).map((item) => {
        const evidence = corrected(JSON.parse(item.evidence));
        return { ...item, hints: evidence.hints || {}, durationMs: Number(evidence.durationMs) || 0, release: words(evidence.hints?.album) };
      });
      const oneRelease = new Set(items.map((item) => item.release)).size === 1;
      let placed = 0;
      let added = 0;
      for (const recording of Map.groupBy(items, (item) => item.realization).values()) {
        const run = untitledPlaces(db, recording, movements, title);
        for (const [item, movement] of run) {
          place.run(movement, item.id);
          placeContent.run(movement, item.segment);
          item.movement = movement;
          placed++;
        }
        const held = new Set(recording.map((item) => item.movement).filter(Boolean));
        for (const [i, item] of recording.entries()) {
          if (item.movement) continue;
          const part = partOf(withoutComposer(item.hints.title, item.hints.composer), title, item.hints.work);
          const covers = named(item.hints.movements, movements) || inOneTrack(part, movements, held);
          if (covers) {
            const { n } = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=? AND movement_id=?").get(item.realization, covers[0].id);
            place.run(covers[0].id, item.id);
            if (n) db.prepare("UPDATE realization_item SET occurrence=? WHERE id=?").run(n + 1, item.id);
            placeContent.run(covers[0].id, item.segment);
            if (covers.length > 1) alsoOn(item, covers.slice(1).map((m) => m.id));
            item.movement = covers[0].id;
            for (const m of covers) held.add(m.id);
            placed++;
            continue;
          }
          if (!part || sectionTitles(part).length > 1) continue;
          const free = movements.filter((m) => !held.has(m.id));
          // "1. Largo", "1. Allegro moderato": the first movement on two tracks.
          const before = recording[i - 1];
          const index = movementParts(part).index;
          const on = before?.movement && index && !movementParts(part).piece && movements.find((m) => m.id === before.movement && m.index === index);
          if (on && movements.filter((m) => m.index === index).length === 1 && movementParts(partOf(before.hints.title, title, before.hints.work)).index === index) {
            const { n } = db.prepare("SELECT count(*) AS n FROM realization_item WHERE realization_id=? AND movement_id=?").get(item.realization, on.id);
            db.prepare("UPDATE realization_item SET movement_id=?,occurrence=? WHERE id=?").run(on.id, n + 1, item.id);
            db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(on.id, item.segment);
            item.movement = on.id;
            placed++;
            continue;
          }
          let movement = loneMovement(free, { movementTitle: part, title: part }, setSubject, title, movements);
          if (!movement) {
            const number = movementParts(part).index ?? pieceNumber(part, setSubject);
            // "IV. Fuga" after "III. Adagio ma non troppo - Fuga" divides that
            // movement and adds none.
            const name = movementParts(part).text;
            const known = movements.some((m) => m.text && ` ${m.text} `.includes(` ${name} `) && (m.text === name ? !number || !m.index : true));
            let at = -1;
            if (number && !known && !asVariation(part).variation && numbered() && !movements.some((m) => numberOf(m) === number)) {
              at = movements.findIndex((m) => numberOf(m) > number);
              if (at < 0) at = movements.length;
            } else if (!number && !known && oneRelease && !movements.some(numberOf)) {
              const last = recording.slice(0, i).findLast((other) => other.movement)?.movement;
              at = movements.findIndex((m) => m.id === last) + 1;
            }
            if (at < 0) continue;
            movement = catalogue.createEntity("movement");
            new Metadata(catalogue).derived(movement, "title", part);
            catalogue.relate("movement", work, movement, { position: 1000000 + added++ });
            movements.splice(at, 0, { id: movement, title: part, ...movementParts(part) });
          }
          place.run(movement, item.id);
          placeContent.run(movement, item.segment);
          item.movement = movement;
          held.add(movement);
          placed++;
        }
      }
      if (moved || added || merged) {
        db.prepare("UPDATE relation SET position=position+3000000 WHERE kind='movement' AND source_id=?").run(work);
        movements.forEach((m, i) => db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(i + 1, work, m.id));
      }
      if (moved || added || merged || placed) catalogue.audit("work.tidy_movements", work, { albumId, merged, moved, added, placed }, actor);
    });
  }
}

export function autoMatchTaggedWorks(
  catalogue,
  {
    albumId = null,
    actor = null,
    allowStructuredTitles = false,
    providerMatches = new Map(),
    // MusicBrainz has been asked about every track of the album.
    settled = false,
  } = {},
) {
  // Before the completion repair, which joins the pieces it leaves sharing
  // a composer.
  repairCatalogueOwners(catalogue, albumId, actor, { rejoin: allowStructuredTitles });
  if (allowStructuredTitles) separateTranscriptions(catalogue, albumId, actor);
  if (allowStructuredTitles && albumId != null) separateArrangements(catalogue, albumId, actor);
  repairCompletionSplits(catalogue, albumId, actor);
  // Only a pass that reads structured titles can make the run again.
  if (allowStructuredTitles) repairUntitledRuns(catalogue, albumId, actor);
  const strays = albumId == null ? new Map() : strayWorkTags(albumTracks(catalogue, albumId));
  repairStrayTracks(catalogue, albumId, actor, strays);
  if (albumId != null) repairMisreadNumbers(catalogue, albumId, actor);
  repairSiblingJoins(catalogue, albumId, actor);
  joinSplitRecordings(catalogue, albumId, actor);
  joinSiblingRuns(catalogue, albumId, actor);
  // Before a track found later looks for its album's recording of the work.
  if (albumId != null) joinSplitAlbums(catalogue, albumId, actor);
  const groups = candidates(
    catalogue,
    albumId,
    allowStructuredTitles,
    providerMatches,
    null,
    settled,
  );
  repairMergedIdentities(catalogue);
  mergeDuplicateAutoWorks(catalogue, { actor, albumId });
  if (albumId == null) repairDuplicateRealizations(catalogue, { actor });
  // Titles stored before composer prefixes were read past ("Rachmaninoff:
  // …: I. Vivace") read as the movement again.
  if (albumId != null) repairMovementTitles(catalogue, { albumId });
  // Catalogue-wide repairs belong to the library pass, not to each album.
  if (albumId == null) {
    releaseRangeWorks(catalogue, { actor });
    fileCollectionsFromTags(catalogue, { actor });
    repairWorkTitles(catalogue);
    repairMovementTitles(catalogue);
    // Works an album made with several variations a movement: joined by
    // " / " or a dash, a range ("Variations 1-3") or a list ("Theme and Var.
    // 1"). Only unedited works matching made are split.
    const combinedWorks = new Set();
    for (const { work, value } of catalogue.db
      .prepare(
        `SELECT r.source_id AS work,a.value FROM relation r JOIN metadata_target m ON m.entity_id=r.target_id
         JOIN field_resolution f ON f.target_id=m.id AND f.field='title' JOIN assertion a ON a.id=f.assertion_id
         WHERE r.kind='movement'`,
      )
      .all())
      if (!combinedWorks.has(work) && sectionTitles(String(JSON.parse(value) ?? "")).length > 1) combinedWorks.add(work);
    for (const work of combinedWorks) splitCombinedMovements(catalogue, work, actor);
    const metadata = new Metadata(catalogue);
    for (const { id } of catalogue.db
      .prepare("SELECT id FROM entity WHERE kind='work' AND deleted_at IS NULL")
      .all())
      deriveWorkFields(catalogue, id, metadata);
  }
  if (albumId != null) placeVariations(catalogue, albumId, actor, strays);
  recordTaggedLeaves(catalogue, { albumId, strays });
  const index = catalogueIndex(catalogue);
  let created = 0;
  for (const group of groups)
    if (createGroup(catalogue, group, actor, index)) created++;
  // What this pass made from MusicBrainz's own links, put together at once.
  if (created && albumId != null) joinSiblingRuns(catalogue, albumId, actor);
  keyMovementTitles(catalogue, { albumId });
  // Who plays each newly matched performance, from its tags; and where the
  // tags now disagree with a conductor an admin set.
  repairTagArtistIds(catalogue, { albumId, actor });
  deriveCredits(catalogue, { albumId });
  if (albumId != null) joinSplitAlbums(catalogue, albumId, actor);
  if (albumId != null) {
    tidyTitles(catalogue, albumId);
    tidyMovements(catalogue, albumId, actor);
  }
  joinTwinNames(catalogue, actor);
  settleContributorReviews(catalogue, albumId, actor);
  // One performance on several releases, stored once its performers are known.
  linkReissues(catalogue, { albumId });
  resolveSettledReviews(catalogue, albumId, actor);
  return { created, candidates: groups.length };
}
