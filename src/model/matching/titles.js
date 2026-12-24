// Reads a classical title: the work and the movement it names, the catalogue
// number and key that say which work it is, and names compared for sameness.
// Text only; nothing here knows the catalogue.
import { createHash } from "node:crypto";
import { catalogueNumber, catalogueOwner, catalogueOwners, cataloguePiece, foldedCatalogue } from "../../works.js";
import { clean, fromRoman, withoutAccents } from "../../text.js";

export const MULTI_MOVEMENT =
  /\b(symphon(?:y|ie)|sinfonia|sonata|sonatina|concerto|suite|partita|quartet|quintet|sextet|septet|octet|nonet|trio|serenade|divertimento|cassation|mass|missa|requiem|stabat mater|magnificat|te deum|vespers|cantata|oratorio|passion|variations?|ballet)\b/i;
// Letter boundaries, not \b, which doesn't see "É" as part of a word.
const COLLECTION_LIKE = /(?<!\p{L})(etudes?|études?|preludes?|préludes?|songs?|lieder)(?!\p{L})/iu;
export const isCollectionLike = (value) => COLLECTION_LIKE.test(clean(value));
// "Di Madridi" and "Mi chiamano Mimì" begin with words, not numerals.
export const MOVEMENT_PREFIX = /^(?:(?:[IVXLCDM]+|\d+)[.)\s:-]|[IVXLCDMivxlcdm]+[.):-])/;
export const normalized = (value) => withoutAccents(clean(value)).toLowerCase();
export const sameCatalogue = (a, b) => {
  const number = foldedCatalogue(a);
  return Boolean(number) && number === foldedCatalogue(b);
};
export const identity = (...values) =>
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
export function standalonePiece(hints, workTitle, tag = hints.work) {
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
export const isCatalogueRange = (text) =>
  /\d+[a-z]?\s*[-–—]\s*\d+/i.test(text) ||
  [...String(text).matchAll(/\b(\d+)\s*\/\s*(\d+)\b(?![a-z])/gi)].some(([, a, b]) => Number(b) > Number(a));
// A name reads as a work when it names a form ("Sonata") or carries a
// catalogue number ("The Bells, op. 35"); a set such as "Études" never does.
export const catalogued = (text) => Boolean(catalogueNumber(text)) && !isCatalogueRange(text);
// A set named in the plural with its own catalogue number ("Waltzes, op.
// 34", "24 Préludes, op. 28") is one work; a set's name alone ("Études") is
// not, and "Prelude No. 1, Op. 23/1" is one piece of a set.
export const catalogueSet = (text) => NUMBERED_SET.test(text) && catalogued(text);
// A collection's name ("Lieder", "Song Cycle") is too loose to be a work;
// a counted one with a catalogue number of its own is one ("Zwölf Lieder
// von Fr. Schubert, S558bis").
const COUNTED_COLLECTION = /(?<!\p{L})(?:\d+|zwei|drei|vier|fünf|sechs|sieben|acht|neun|zehn|elf|zwölf|dreizehn|vierzehn|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|douze|two|three|four|five|six|seven|eight|nine|ten|twelve)\s+(?:\p{L}+\s+)?(?:lieder|songs?|mélodies|melodies|chants|gesänge)(?!\p{L})/iu;
// A prelude with its fugue (or fughetta) and a number of its own is one
// work, "Prelude" in its name notwithstanding: "Prelude & Fugue in E minor
// (Well‐Tempered Clavier, Book I, no. 10), BWV 855".
export const WITH_FUGUE = /(?<!\p{L})(?:fugue|fuga|fuge|fughetta)(?!\p{L})/iu;
export const readsAsWork = (text) =>
  Boolean(text) &&
  ((!isCollectionLike(text) && (MULTI_MOVEMENT.test(text) || catalogued(text))) ||
    catalogueSet(text) ||
    ((COUNTED_COLLECTION.test(text) || WITH_FUGUE.test(text)) && catalogued(text)));
// The book a title names in brackets: "(Well‐Tempered Clavier, Book I, no.
// 10)" is the book "Well‐Tempered Clavier, Book I", and the work's title
// goes without it.
const BOOK_IN_BRACKETS = /\s*\(([^()]*?(?:book|livre|teil|heft|vol\.?|volume)\s+(?:[ivx]+|\d+))(?:[^()]*)\)/iu;
export function withBook(title) {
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
// A title made of nothing but forms, tempos, keys and numbers names no piece
// by itself: "Prelude in E minor", "Allegro ma non troppo", "Finale".
const LOOSE_WORD =
  /^(?:in|and|und|et|e|con|ma|non|di|del|della|a|al|alla|the|il|la|le|un|poco|piu|molto|assai|troppo|quasi|sempre|tempo|moto|brio|fuoco|spirito|grazia|giusto|primo|first|second|third|no|nr|op|posth|[a-h]|flat|sharp|major|minor|dur|moll|es|as|cis|fis|is|\d+|[ivxlc]+|allegr\p{L}*|andant\p{L}*|adagi\p{L}*|larg\p{L}*|lent\p{L}*|prest\p{L}*|viva\p{L}*|vivo|modera\p{L}*|grave|maestoso|agitato|cantabile|sostenuto|animato|tranquillo|scherz\p{L}*|men[ue]\p{L}*|minuet\p{L}*|finale?|intro\p{L}*|theme|tema|coda|trio|aria|arie|recitativ\p{L}*|chorus|coro|chorale|choral|interlude|interludio|intermezz\p{L}*|entr|acte|entracte|promenade|overture|ouverture|sinfonia|prologue?|epilogue?|prelud\p{L}*|praelud\p{L}*|präludium|fug\p{L}*|etude|étude|study|nocturne|notturno|waltz|valse|walzer|mazurka|polonaise|ballade|impromptu|rondo|romance|romanza|romanze|bagatelle|capriccio|caprice|toccata|gavotte|polka|galop|galopp|csárdás|csardas|tarantell\p{L}*|barcarolle|hymn|hymne|elegy|élégie|elegie|humoresque|humoreske|pastorale?|fanfare|ländler|bolero|tango|habanera|vocalise|bourr\p{L}*|gigue|sarabande|courante|allemande|march|marche|marsch|marcia|dance|danse|tanz|song|lied|lullaby|berceuse|serenade|melody|mélodie|melodie|sonata|sonate|symphony|concerto|suite|quartet|quintet|variations?|var|movement|mvt|part|act|scene|kyrie|gloria|credo|sanctus|benedictus|agnus|dei|applause|encore|bonus|track|untitled|speech|introduction|tuning|interview|ave|maria|pie|jesu|salve|regina)$/u;
export const namesNothing = (title) =>
  !catalogueNumber(title) &&
  words(clean(title).replace(/\([^()]*\)/g, " "))
    .split(" ")
    .filter(Boolean)
    .every((word) => LOOSE_WORD.test(word));

// The composer whose catalogue numbers this work, as the track credits
// them, when the composer tag names someone else: Liszt for his Searle-
// numbered transcriptions ("Sechs Melodien von Franz Schubert, S563"),
// which MusicBrainz credits to the composer of each original with Liszt as
// arranger. Only a name the track's own artist credits carry; null
// otherwise, and when the tag already names the owner.
export const UNNAMED = /^\[?(?:unknown|anonymous|anon\.?)\]?$/i;
export const surnameOf = (name) => words(name).split(" ").at(-1) || "";
export function catalogueOwnerCredit(title, hints, composers) {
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

// Identity keys shared across albums. Album placement never changes which
// work a performance realizes, so two albums of the same work share it.
export const words = (value) =>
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
// "Symphony No. 104 in D: 2. Andante" is not D. 2.
const KEY_THEN_NUMBER = /(?<!\p{L})in\s+D(?=\s*[:;,.–—-]\s*\d{1,2}(?!\d)|\s+\d{1,2}[.):])/giu;
// The catalogue number a work's identity rests on, or "" without one.
export function catalogueSubject(title) {
  const twv = String(title || "").match(TWV);
  if (twv) return `cat:twv:${twv[1]}:${twv[2]}`;
  // "Op. 27/2" is "Op. 27 No. 2", not op. 27; "Op. 2/3" too. A second
  // number above both is a range ("Op. 30/31").
  const slashed = String(title || "").match(/\bop(?:us|\.)?\s*(\d+[a-z]?)\s*\/\s*(\d+)\b(?![a-z])/i);
  if (slashed && (Number(slashed[2]) < Number.parseInt(slashed[1], 10) || Number(slashed[2]) <= 12)) return `cat:op:${slashed[1].toLowerCase()}:${slashed[2]}`;
  const cat = words(String(title || "").replace(KEY_THEN_NUMBER, "in")).match(CATALOGUE);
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
// A name's key counts only where nothing else tells two works apart: "Symphony
// No. 5 in C minor" is "Symphony No. 5", but Pachelbel's "Partie (suite) in G
// major" and "Partie (suite) in E Minor" are two suites.
export function titleKey(title) {
  const plain = words(title);
  const keyless = plain.replace(KEY_PHRASE, " ").replace(/\s+/g, " ").trim();
  return /\d/.test(keyless) ? keyless : plain;
}
// A transcription is its arranger's number, not the original's opus: Liszt
// made two of Beethoven's Op. 67, S. 463a and S. 464 No. 5.
export const arrangedSubject = (title, composers) =>
  composers.some((name) => surnameOf(name) === "liszt") && /\bop(?:us|\.)?\s*\d/i.test(title) && catalogueNumber(title).startsWith("S ")
    ? `cat:${catalogueNumber(title).toLowerCase().replace(/\s+/g, ":")}${cataloguePiece(title) ? `:${cataloguePiece(title)}` : ""}`
    : "";
export const workKey = (title, composers) =>
  JSON.stringify([
    [...new Set(composers.map(words))].filter(Boolean).sort(),
    arrangedSubject(title, composers) || catalogueSubject(title) || `title:${titleKey(title)}`,
  ]);

export function romanValue(value) {
  // Letters that spell no number: "Il segreto" is no forty-ninth movement.
  if (!/^c{0,3}(?:xc|xl|l?x{0,4})(?:ix|iv|v?i{0,4})$/.test(value)) return null;
  return fromRoman(value) || null;
}
const I_AM = /^I(?:['’]|\s+(?:am|was|will|would|have|had|do|did|can|could|shall|should|must|may|know|think|want|love|see|saw|hear|heard|feel|dream|dreamt|dreamed|wish|hope|remember|never|always|only|still|got|said|wonder|wander|wandered|sing|sang|went|stood|told|believe|and)(?!\p{L}))/iu;
// A movement's number and, in small letters, which version of it: "VIii.".
export const VERSION_NUMERAL = /^([IVXLC]+)([ivx]+)[.)]\s+(.*)$/;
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
export const PIECE_OF_SET = /^(.+?),?\s+(op\.?\s*\d+[a-z]?)[,\s/]+(?:no\.?|nr\.?|n°)\s*(\d+)(?:[.,]?\s+(.+))?$/i;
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
// The opus a numbered piece is of: "cat:op:23" for "Op. 23, No. 6".
export const opusOf = (title) => catalogueSubject(title).match(/^(cat:op:\d+[a-z]?):\d+$/)?.[1] || null;

// A work titled with a range of numbers ("The Well-Tempered Clavier, BWV
// 846–893") that one album holds several recordings of: identification
// before 1.0.43 climbed MusicBrainz's tree past each prelude and fugue up to
// the collection, and put three different ones on its "I. Prelude / II.
// Fugue". An unedited matching-made one lets its recordings go, so the next
// identification places each on its own work; the work goes too. A book of
// madrigals, one recording of several of its pieces, stays.
export const CATALOGUE_RANGE = /(?<!\p{L})(?:BWV|HWV|SV|K|KV|D|Op\.?|RV|S|Hob\.?)\s*\d+[a-z]?\s*[-–—]\s*\d+/iu;
export const namesCatalogueRange = (title) => CATALOGUE_RANGE.test(String(title || ""));
// A collection's name without its range of numbers: "The Well-Tempered
// Clavier, Book I, BWV 846–869" is "The Well-Tempered Clavier, Book I".
export const collectionTitle = (title) =>
  clean(
    String(title || "")
      .replace(/,?\s*(?<!\p{L})(?:BWV|HWV|SV|K|KV|D|Op\.?|RV|S|Hob\.?)\s*\d+[a-z]?\s*[-–—]\s*\d+[a-z]?/giu, "")
      .replace(/[,\s]+$/, ""),
  );

// A work goes into the collection matching found above it ("The
// Well-Tempered Clavier, Book I"): the one with that MusicBrainz work, else
// the one of that name, else a new one. A work already in a collection keeps
// it (an admin may have chosen it).
// "Well‐Tempered Clavier, Book I" and "The Well-Tempered Clavier, Book I"
// are one book.
export const bookName = (title) => words(String(title || "")).replace(/^(?:the|das|der|die|le|la|les|il)\s+/, "");
// Every word of one name in the other, apart from the work's own name:
// "Nessun dorma" in "Atto III. “Nessun dorma!”", "Overture" in
// "Il barbiere di Siviglia: Overture. Sinfonia".
const ACT_WORD = /^(?:act|atto|akt|acte|aufzug|scene|scena|szene|prologue|prolog|prologo)$/;
export function namesWithin(a, b, workTitle) {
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

export const ARRANGEMENT = /\b(?:arr(?:\.|anged|angement)?|transcr(?:\.|ibed|iption)?|version for|versions? pour|fassung f[üu]r|reduction|orchestrated|orch\.)(?=\s|$|\b)/i;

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
export const FORM_WORD = /^(?:a|an|the|le|la|les|der|die|das|il|i|in|of|de|du|des|d|for|pour|per|fur|and|et|und|no|nr|op|opus|major|minor|dur|moll|flat|sharp|[a-h]|\d+|[ivx]+|two|three|four|five|six|deux|trois|quatre|cinq|sei|sechs|douze|piano|pianoforte|klavier|violin|viola|cello|violoncello|flute|clarinet|oboe|organ|orchestra|orchestre|strings?|solo|grand|grande?s|petite?s?|small|little|short|works?|pieces?|pezzi|stucke|morceaux|symphon\w*|sinfoni\w*|concert\w*|konzert\w*|sonat\w*|suites?|partitas?|partie|quartets?|quintets?|trios?|duos?|sextets?|octets?|nocturnes?|preludes?|preludio\w*|etudes?|studies|study|waltz\w*|valses?|mazurkas?|polonaises?|ballades?|scherz\w*|impromptus?|rhapsod\w*|fantas\w*|fugues?|fuga|toccatas?|variations?|variationen|intermezz\w*|romances?|romanz\w*|songs?|lieder|lied|melodies?|dances?|danses?|tanze?|marche?s?|minuets?|menuets?|bagatelles?|caprice?s?|capricci\w*|serenades?|overtures?|ouvertures?|images|book|livre|heft|volume|mass|messe|missa|requiem|motets?|cantatas?|psalms?|hymns?|ave|maria|pater|noster|elegie|elegy|reverie|berceuse|barcarolle|album|leaf|albumblatt|klavierstuck\w*)$/;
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
