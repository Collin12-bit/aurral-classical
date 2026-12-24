// Small text helpers shared by the whole plugin. Search has its own reading
// of a word (`fold` in src/search/normalize.js), which also turns Cyrillic
// and letters like "ø" into Latin ones.

// Single spaces, none at the ends.
export const clean = (value) => String(value || "").trim().replace(/\s+/g, " ");

export const withoutAccents = (value) => String(value || "").normalize("NFKD").replace(/\p{M}/gu, "");

// What two spellings of a name have in common: lower case, no accents,
// letters and digits only, single spaces.
export const plainWords = (value) => withoutAccents(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

const ROMAN = [
  [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"],
  [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
];
const VALUES = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
// 14 -> "XIV"
export function roman(number) {
  let rest = number;
  let out = "";
  for (const [value, numeral] of ROMAN)
    while (rest >= value) {
      out += numeral;
      rest -= value;
    }
  return out;
}
// "XIV" or "xiv" -> 14, and "IIII" -> 4. Only for text known to be a numeral:
// what else it could be is for the caller to rule out.
export const fromRoman = (text) => {
  const values = [...text.toUpperCase()].map((letter) => VALUES[letter]);
  return values.reduce((sum, value, i) => sum + (value < (values[i + 1] || 0) ? -value : value), 0);
};
