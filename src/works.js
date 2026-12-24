// Helpers for classical metadata: catalogue numbers, parent works, names.

// A number's own suffix is part of it: Liszt's S172, S172a and S172b, or
// S504i and S504ii, are different pieces, as are S543 and S543bis. Only
// letters written straight after the digits count ("S. 161 no" is S161).
const SUFFIX = "(?:[a-z]{1,3}(?![a-z]))?";
// "op. 67", "BWV 1007", "K. 550", "D 960", "Hob. XVI:52", "RV 269"...
const CATALOGUES = [
  // Before "D": the "D1" in Telemann's "TWV 55:D1" is a key, not a D number.
  [/\bTWV\s*(\d+(?:\s*:\s*[A-Za-z]{0,3}\d+[a-z]?)?)/i, "TWV"],
  [/\bBWV\s*(\d+[a-z]?)/i, "BWV"],
  // Schmieder's own initial, as older tags have it ("Suite no. 1, S. 1007").
  // Searle's numbers for Liszt stop before 1000.
  [/\bS(?:\.\s*|(?=\d))(1[01]\d\d[a-z]?)\b/, "BWV"],
  [/\bHWV\s*(\d+[a-z]?)/i, "HWV"],
  [/\bRV\s*(\d+[a-z]?)/i, "RV"],
  [/\bK(?:V|\.)?\s*(\d+[a-z]?)\b/, "K"],
  // Not the key and the next movement's number ("Suite in D 2. Air").
  [/(?<!\b(?:in|en)\s+(?=D\.?\s*\d{1,2}(?!\d)))\bD\.?\s*(\d+[a-z]?)\b/, "D"],
  [/\bHob\.?\s*([IVXL]+[a-z]?:\s*\d+[a-z]?)/i, "Hob"],
  [new RegExp(`\\bWoO\\s*(\\d+${SUFFIX})`, "i"), "WoO"],
  // "S. 161", and Hyperion's "S161", "S166r" or "S534ii/bis". Searle's own
  // sub-numbers after a slash name a piece too ("S. 534/2b", "S. 385/3",
  // "S163d/ii").
  [new RegExp(`\\bS(?:\\.\\s*|(?=\\d)|(?<=[,(]\\s*S)\\s+(?=\\d))(\\d+${SUFFIX}(?:\\/(?:bis|[ivx]{1,4}(?![a-z])|\\d+${SUFFIX}))?)`), "S"],
  [new RegExp(`\\bSz\\.?\\s*(\\d+${SUFFIX})`, "i"), "Sz"],
  [new RegExp(`\\bBB\\s*(\\d+${SUFFIX})`), "BB"],
  [new RegExp(`\\bTrV\\s*(\\d+${SUFFIX})`, "i"), "TrV"],
  [new RegExp(`\\bL(?:\\.\\s*|(?<=[,(]\\s*L)\\s*(?=\\d))(\\d+${SUFFIX})`), "L"],
  [new RegExp(`\\bFP\\s*(\\d+${SUFFIX})`), "FP"],
  // Ravel's (Marnat): "Boléro, M 81", "Pavane…, M.19". Capital M only.
  // "M. 63/2" is the second of M. 63's pieces.
  [new RegExp(`(?<![\\p{L}\\d])M(?:\\.\\s*|\\s+)(\\d+${SUFFIX}(?:\\/\\d+)?)(?![\\d])`, "u"), "M"],
];
const OPUS = /\bop(?:us|\.)?\s*(\d+[a-z]?)(?:\s*,?\s*(?:no\.?|nr\.?|n°)\s*(\d+))?/i;
// A number within the catalogue number that follows it: "S164e No. 2",
// "S160 No. 4bis".
const PIECE = /^\s*,?\s*(?:no\.?|nr\.?|n°)\s*(\d+[a-z]{0,3})(?![a-z\d])/i;

function catalogueMatch(title) {
  const text = String(title || "");
  for (const [pattern, prefix] of CATALOGUES) {
    const match = text.match(pattern);
    if (match) return { prefix, number: match[1].replace(/\s+/g, ""), end: match.index + match[0].length, text };
  }
  return null;
}

// Whose catalogue each prefix numbers, by surname: a piece with a Searle
// number is Liszt's even when it transcribes Schubert. Opus and WoO numbers
// belong to everyone, and K. is Scarlatti's (Kirkpatrick) as well as
// Mozart's, as S. is Ives's (Sinclair), so an owner is only ever taken when the track credits them.
const OWNERS = {
  TWV: ["telemann"], BWV: ["bach"], HWV: ["handel", "haendel"], RV: ["vivaldi"], K: ["mozart"], D: ["schubert"],
  Hob: ["haydn"], S: ["liszt", "ives"], Sz: ["bartok"], BB: ["bartok"], TrV: ["strauss"], L: ["debussy"], FP: ["poulenc"], M: ["ravel"],
};
// The surnames whose catalogue numbers this title, or [].
export function catalogueOwner(title) {
  return OWNERS[catalogueMatch(title)?.prefix] || [];
}

// Every catalogue a title gives a number of, with whose it is: "Symphony No. 5,
// Op. 67, S. 464" is numbered by Searle as Liszt's.
export function catalogueOwners(title) {
  const text = String(title || "");
  return CATALOGUES.filter(([pattern, prefix]) => OWNERS[prefix] && pattern.test(text)).map(([, prefix]) => OWNERS[prefix]);
}

// The catalogue number as search words: "op 67", "op 10 no 3", "BWV 1007".
export function catalogueNumber(title) {
  const match = catalogueMatch(title);
  if (match) return `${match.prefix} ${match.number}`;
  const opus = String(title || "").match(OPUS);
  if (opus) return `op ${opus[1]}${opus[2] ? ` no ${opus[2]}` : ""}`;
  return "";
}

// A catalogue number for comparing: case doesn't matter, except in the key
// letter of a TWV number ("TWV 55:D1" is D major, "TWV 55:d1" d minor).
export function foldedCatalogue(title) {
  const number = catalogueNumber(title);
  return number.startsWith("TWV ") ? `twv ${number.slice(4)}` : number.toLowerCase();
}

// The number of the piece within that catalogue number, as "S164e No. 2"
// names, or "" without one. Opus numbers carry theirs already.
export function cataloguePiece(title) {
  const match = catalogueMatch(title);
  return match ? match.text.slice(match.end).match(PIECE)?.[1]?.toLowerCase() || "" : "";
}

// "Symphony no. 5 in C minor, op. 67: I. Allegro con brio" -> "Symphony 5".
export function shortWorkTitle(title) {
  let text = String(title || "").split(":")[0];
  text = text.replace(OPUS, " ");
  for (const [pattern] of CATALOGUES) text = text.replace(pattern, " ");
  text = text
    .replace(/\bin\s+[A-G](?:[- ]?(?:flat|sharp|♭|♯|b|#))?\s*(?:major|minor|maj|min|dur|moll)\b/gi, " ")
    .replace(/\b(?:no|nr|n°)\.?\s*(?=\d)/gi, " ")
    .replace(/[“”"'’,;()[\]]/g, " ");
  return searchWords(text);
}

// Words Soulseek can match: letters and digits only.
export function searchWords(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

// "Beethoven, Ludwig van" -> "Beethoven"; "Berlin Philharmonic" stays whole.
export function surname(person) {
  if (!person) return "";
  const sort = String(person.sortName || "");
  if (sort.includes(",")) return searchWords(sort.split(",")[0]);
  return searchWords(person.name);
}

export function creditString(credit) {
  return (credit || []).map((entry) => `${entry.name ?? entry.artist?.name ?? ""}${entry.joinphrase ?? ""}`).join("").trim();
}

// The Work a movement belongs to, or the work itself.
// A MusicBrainz work that is another entry for the same piece rather than a
// piece of its own: a translation MusicBrainz files as a translated other
// version of the original ("La traviata", english lyrics). { id } names the
// original. Null for anything else, as for a work of its own: an
// arrangement, its catch-all included (Trifonov and Babayan's two-piano
// Adagio is not the orchestral symphony), a revision (Petrushka, 1946), a
// named edition (Britten's Fairy Queen), or a translation MusicBrainz
// doesn't link to an original ("Aida", English lyrics).
export function originalVersion(work) {
  if (!work) return null;
  const translated = (work.relations || []).filter(
    (rel) => rel.type === "other version" && rel.direction === "backward" && rel.work?.id && (rel.attributes || []).includes("translated"),
  );
  return translated.length === 1 ? { id: translated[0].work.id, kind: "translation" } : null;
}

export async function topWork(mb, work, depth = 0, inc = "artist-rels+work-rels", { stop = () => false } = {}) {
  if (!work || depth >= 3) return work;
  const parent = (work.relations || []).find((rel) => rel.type === "parts" && rel.direction === "backward" && rel.work?.id);
  if (!parent) return work;
  const data = await mb.get("work", parent.work.id, inc);
  return data && !stop(data, work) ? topWork(mb, data, depth + 1, inc, { stop }) : work;
}

export const RELEASE_INC = "recordings+artist-credits+release-groups+media";

export function releaseYear(date) {
  const year = Number(String(date || "").slice(0, 4));
  return Number.isInteger(year) && year > 0 ? year : null;
}

// What a release adds to a work's or movement's name, and typing slips in
// it: "Violin Concerto, Op. 14 (2004 Remastered)" and "II. Largo - Live" are
// the concerto and its Largo, "Adagio - attacca:" and "op. 34," end early,
// "The The Nutcracker Suite" stutters, and Hyperion's braces are brackets.
const RELEASE_NOTE =
  /\s*(?:\s[-–—]\s*|[([]\s*)(?:(?:[Rr]ecorded\s+)?[Ll]ive(?:\s*(?:\/|at|in|from|on|version|recording)(?=\s|\/)[^()[\]]*)?|(?:(?:19|20)\d\d\s+)?(?:[Dd]igital(?:ly)?\s+|[Nn]ewly\s+)?[Rr]e-?[Mm]aster(?:ed|ing)?(?:\s+(?:[Vv]ersion|[Ee]dition|in|(?:19|20)\d\d))*|[Mm]ono(?:\s+[Vv]ersion)?|[Ss]tereo(?:\s+[Vv]ersion)?|[Bb]onus\s+[Tt]rack|(?:with|feat\.?|featuring)\s+\p{Lu}[\p{L}.'’‐-]+(?:\s+\p{Lu}[\p{L}.'’‐-]+)+(?:(?:\s*[,&;]\s*|\s+and\s+)\p{Lu}[^()[\]]*)?)\s*[)\]]?\s*$/u;
const count = (text, sign) => text.split(sign).length - 1;
export function tidyName(name) {
  const given = String(name || "").trim();
  let text = given.replaceAll("{", "(").replaceAll("}", ")");
  for (let before = null; before !== text; ) {
    before = text;
    text = text
      .replace(RELEASE_NOTE, "")
      .replace(/(?<=\p{L}{3}\P{L}(?:.*\P{L})?|\p{L}{3}\P{L}*)(?:[-–—,:;]+\s*)?attacca\s*:?$/iu, "")
      .replace(/(?<=\S)(?:\s*[,;:]|\s+[-–—]+)+$/, "")
      .trim();
  }
  text = text.replace(/^(the|an?|l[ae]|les|die|der|das)\s+\1\s+/i, "$1 ");
  // A bracket cut off with what followed it, or left from what came before.
  if (count(text, "(") === count(text, ")") + 1) text += ")";
  else if (count(text, ")") === count(text, "(") + 1 && text.endsWith(")")) text = text.slice(0, -1).trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : given;
}
// A work's name less the act or part of it an album holds: "Messiah, HWV 56,
// part II". A work divided into named parts keeps them ("Music in Twelve
// Parts, Part 1").
export function wholeWorkName(name) {
  const text = tidyName(name);
  const whole = text.replace(/\s*[,:;.]\s*(?:act|part|pt\.?|akt|atto|acte|teil)\s+(?:[IVX]+|\d+|one|two|three|four)$/i, "");
  return whole !== text && /\p{L}{3}/u.test(whole) && !/\b(?:parts|teile|acts)\b/i.test(whole) ? whole : text;
}
