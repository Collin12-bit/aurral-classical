// Which movement of a work a track is, by its title, number and place.
import { prepared as prepareOnce } from "../database.js";
import { clean } from "../../text.js";
import { MOVEMENT_PREFIX, catalogueSubject, movementParts, movementTitle, namesNothing, namesWithin, normalized, romanValue, splitTitle, stripWorkPrefix, withoutComposer, words } from "./titles.js";
import { resolvedName } from "./names.js";

// Two movement titles with a word in common beyond numbers, keys and the
// smallest words, whose numbers, where both give some, share one ("Var. 1.
// a 1 Clav." and "II. Variatio 1 a 1 clav."; not "II. Allemande" and "I.
// Prélude", nor "No. 2 in B-flat minor" and "No. 3 in C-sharp minor").
const ROMAN_WORD = /^[ivxlc]+$/;
const KEY_WORDS = new Set(["major", "minor", "flat", "sharp", "dur", "moll", "majeur", "mineur", "maggiore", "minore", "the", "and", "from", "for", "with"]);
export function sharesWord(a, b) {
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
export function pieceNumber(title, setSubject) {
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
export const movementPiece = (movement, setSubject) => pieceNumber(movement.title || "", setSubject) ?? movement.index ?? null;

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
export function sameNameAbbreviated(a, b) {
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
export const BARE_TEMPO = /^(?:(?:molto|poco|piu|un poco) )?(?:allegro|allegretto|andante|andantino|adagio|adagietto|largo|larghetto|lento|grave|presto|prestissimo|vivace|vivo|moderato|menuet|menuett?o|minuet|scherzo|finale|rondo)\b/;
const otherTempo = (m, parts) => Boolean(parts.index && m.index && m.index !== parts.index && !m.piece && !parts.piece && BARE_TEMPO.test(parts.text));
export function namedMovement(movements, title, used, setSubject) {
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
export const combined = (movement) => sectionTitles(movement.title || "").length > 1;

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
export function asVariation(title) {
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
export function mapVariations(movements, tracks) {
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

export const albumOrder = (a, b) =>
  a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.id.localeCompare(b.id);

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
export function loneMovement(movements, track, setSubject, workTitle, listed = movements) {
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
