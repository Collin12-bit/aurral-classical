// What a work's title says outright: its catalogue numbers, its key and its
// nickname, for the pages and the search. Read when they are shown, never
// stored, so they are right for every work and follow a title that changes;
// a value the catalogue holds itself (MusicBrainz's, or an editor's) comes
// first. A work's form is read the same way (forms.js).
import { catalogueKeys } from "../search/normalize.js";
import { formName, formOf } from "./forms.js";

const KEY = /(?<!\p{L})in\s+([a-h])(?:[\s-]?(flat|sharp)(?!\p{L})|([♭♯b#]))?\s*[-\s]\s*(major|minor)(?!\p{L})/iu;
const QUOTED = /["“„«]([^"“”„»]+)["”“»]/u;

const tidyNumber = (text) =>
  text
    .replace(/^op(?:us|p)?\b\.?\s*/i, "Op. ")
    .replace(/\s*,?\s*(?:no|nr|n°)\.?\s*(?=\d)/i, " No. ")
    .trim();

// "Piano Sonata no. 14 in C-sharp minor, op. 27 no. 2 “Moonlight”":
// { catalogue: ["Op. 27 No. 2"], key: "C-sharp minor", nickname: "Moonlight" }.
export function factsIn(title) {
  const text = String(title || "");
  const numbers = catalogueKeys(text).map(({ start, end }) => {
    // The rest of a suffix the key leaves off: "S. 543bis".
    const suffix = text.slice(end).match(/^(?:[a-z]{1,3}(?![a-z])|\/(?:bis|ter|[ivx]+)\b)*/)[0];
    return tidyNumber(text.slice(start, end) + suffix);
  });
  const key = text.match(KEY);
  const quoted = text.match(QUOTED);
  // Quotes around all there is to the title aren't a nickname.
  const named = quoted && /\p{L}{3}/u.test(text.slice(0, quoted.index)) ? quoted[1].trim() : "";
  const accidental = key && (key[2]?.toLowerCase() || { "♭": "flat", b: "flat", "♯": "sharp", "#": "sharp" }[key[3]]);
  return {
    catalogue: [...new Set(numbers)],
    key: key ? `${key[1].toUpperCase()}${accidental ? `-${accidental}` : ""} ${key[4].toLowerCase()}` : "",
    nickname: named,
  };
}

// The same, with what the catalogue holds for the work in front.
export function workFacts(title, { catalogue = [], key = "", nickname = "", form = "" } = {}) {
  const read = factsIn(title);
  return {
    catalogue: catalogue.length ? catalogue : read.catalogue,
    key: key || read.key,
    nickname: nickname || read.nickname,
    form: formName(formOf(title, form)) || form,
  };
}
