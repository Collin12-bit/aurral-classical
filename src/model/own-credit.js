// The artist credit this plugin writes, as its settings make it: names in
// the Name order's roles, joined with the Separator ("Composer — Soloist —
// Ensemble — Conductor" by default). Reading a credit back goes by those
// settings, never by the default, so a changed order or separator still
// reads. Set from the settings wherever the model starts (the worker and the
// album page); until then, and for settings that don't parse, the defaults.
import { parseOrder, parseSeparator } from "../settings.js";

let current = describe({});

function describe(settings) {
  let order;
  try {
    order = parseOrder(settings?.nameOrder);
  } catch {
    order = parseOrder("");
  }
  // A role holds any number of names, so the composer's place is certain
  // only at either end of the credit; in between it moves with the others.
  // "credited" (people with no role) ends the order unless placed earlier.
  const composerAt = order[0] === "composers" ? "first" : order.at(-1) === "composers" ? "last" : null;
  return { separator: parseSeparator(settings?.separator), composerAt, writesComposers: order.includes("composers") };
}

export function useOwnCredit(settings) {
  current = describe(settings);
}

export const ownCredit = () => current;

// The names a credit lists, split at the plugin's separator as well as at
// the ones other taggers use (";", a spaced dash).
export function creditParts(artist, generic) {
  const textValue = String(artist || "").trim();
  if (!textValue) return [];
  const { separator } = current;
  const pieces = separator.trim() ? textValue.split(separator) : [textValue];
  return pieces.flatMap((piece) => piece.split(generic)).map((piece) => piece.trim()).filter(Boolean);
}

// The composer the plugin's own credit names at its fixed place, or "".
export function creditedComposer(artist) {
  const { separator, composerAt, writesComposers } = current;
  if (!writesComposers || !composerAt || !separator.trim()) return "";
  const parts = String(artist || "").split(separator).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2) return "";
  return composerAt === "first" ? parts[0] : parts.at(-1);
}
