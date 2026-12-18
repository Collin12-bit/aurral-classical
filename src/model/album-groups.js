// Aurral's `albumGroups` capability: a Library album's By work tab. Each
// work is a heading (its composer above it) over its movements, named by
// movement and credited to who plays them. Upstream validates the answer
// (backend/services/plugins/pluginAlbumGroups.ts) and calls this with a
// 5 second limit, so it only reads the catalogue: an album the catalogue
// doesn't hold yet, or holds from an older listing, is asked for in the
// background and shows By work once its scan is done.
import fs from "node:fs/promises";
import path from "node:path";
import { Catalogue } from "./catalogue.js";
import { SCHEMA_VERSION, readTransaction } from "./database.js";
import { clip, renderAlbumPresentation } from "./presentation.js";
import { useOwnCredit } from "./own-credit.js";
import { hostHas, workPageKey } from "./page-keys.js";
import { PRIORITY, albumFiles, albumSignature, modelFolder, requestAlbumScan } from "./album-scan.js";

export const TAB = "By work";
// Upstream's limits, counted after trimming.
const LINE = 200;
const NUMBER = 12;
const TAB_LIMIT = 30;
const MAX_TRACKS = 5000;

const busy = (error) => /SQLITE_BUSY|database is locked/i.test(`${error?.code || ""} ${error?.message || ""}`);

// The catalogue as it is, or null: no catalogue yet, or one a newer or
// older plugin made. Never creates or upgrades it; the model worker does.
export async function openForPage(folder, { busyTimeoutMs = 1500 } = {}) {
  const filename = path.join(folder, "classical.sqlite");
  if (!(await fs.access(filename).then(() => true, () => false))) return null;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA foreign_keys=ON`);
    if (db.prepare("PRAGMA user_version").get().user_version !== SCHEMA_VERSION) {
      db.close();
      return null;
    }
    return new Catalogue(db, filename);
  } catch (error) {
    db.close();
    if (busy(error)) return null;
    throw error;
  }
}

// Trimmed and cut to fit, never ending on a space or half a character.
function line(value, max = LINE) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : clip(trimmed, max).trim();
}

const ROMAN = [
  [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"],
  [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
];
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
// "I", or "I–III" for a track that holds several movements in turn.
function movementNumber(numbers) {
  const first = roman(numbers[0]);
  const last = roman(numbers.at(-1));
  const number = numbers.length > 1 && last !== first ? `${first}–${last}` : first;
  return number.length <= NUMBER ? number : "";
}

// The places a track's own title gives it in its work, from the first
// numeral after the work's name: "…, op. 20: III. Allegro moderato" is
// III, "Requiem: III. Sequentia: Tuba mirum" III, "Die Schöpfung: Erster
// Teil. Ia. Einleitung" Ia, and "II. Allemande / III. Courante" II and III.
// Null when any part has none ("Corrente", "no. 1 C-dur").
const TAGGED = /^(?:[^.:/]{1,25}\.\s+)?(?:([IVXLC]+)|(\d{1,2}))([a-z]?)\s*[.:)]\s+(?=\S)/;
function fromRoman(text) {
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100 };
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    const value = values[text[i]];
    total += value < (values[text[i + 1]] || 0) ? -value : value;
  }
  return roman(total) === text ? total : 0;
}
function place(text) {
  const match = TAGGED.exec(text.trim());
  if (!match) return null;
  const n = match[1] ? fromRoman(match[1]) : Number(match[2]);
  return n > 0 && n <= 99 ? { n, part: match[3] } : null;
}
// A numbered piece named with its part: "Matthäus‐Passion, BWV 244, part I
// no. 6: Aria" is no. 6.
const PART_NUMBER = /,\s*(?:part|pt\.?|teil)\s+[IVXLC\d]+,?\s+no\.?\s*(\d{1,3})$/i;
// A section variations and suites name rather than number: "Introduction:
// Allegro vivace / I. (Precedente)", "Theme: L'istesso tempo / II. …",
// "XIII. Agitato / Intermezzo: A tempo rubato / XIV. Andante".
const SECTION = /^(?:introduction|introduzione|einleitung|theme|thema|tema|thème|intermezzo|coda)(?=\s*(?:[:.]|$|\s[-–—]\s))/i;
export function taggedPlaces(title) {
  if (typeof title !== "string") return null;
  const segments = title.split(": ");
  const part = segments.length > 1 && PART_NUMBER.exec(segments[0]);
  if (part) return [{ n: Number(part[1]), part: "" }];
  for (let i = 0; i < segments.length; i++) {
    if (!place(segments[i]) && !SECTION.test(segments[i])) continue;
    // The numbered parts give the places; a named section among them adds none.
    const parts = segments.slice(i).join(": ").split(" / ");
    const places = parts.map((text) => place(text) || (SECTION.test(text) ? "section" : null));
    if (!places.every(Boolean)) return null;
    const numbered = places.filter((p) => p !== "section");
    return numbered.length ? numbered : null;
  }
  return null;
}
// A piece's number in its set, where the title gives one and no movement
// numeral: "No. 6: Sleepless Nights", "no. 7 “How Fair This Spot”",
// "Auf Flügeln des Gesanges, Op.34, No.2", "Suleika, Op.34/4".
// "No. 12a, Chocolate" is XIIa.
const PIECE_NUMBER = [/^(?:no|nr|n[°º])\.?\s*(\d{1,2})([a-z]?)\b/i, /(?:^|[\s,])(?:no|nr|n[°º])\.?\s*(\d{1,2})()\s*$/i, /\bop\.?\s*\d+\s*\/\s*(\d{1,2})()\s*$/i];
// A variation named by number: "Var. 1", "Variation 12: Tempo di minuetto",
// "Variation IV".
const VARIATION = /^(?:var\.?|variation|variazione|variación)\s*(\d{1,2}|[IVXLC]+)\b/i;
function namedPlaces(title) {
  const tagged = taggedPlaces(title);
  if (tagged || typeof title !== "string") return tagged;
  // The whole title, or its part after the work: "…, Act I: No. 1, …".
  const tail = title.split(": ").at(-1).trim();
  for (const pattern of PIECE_NUMBER) {
    const match = pattern.exec(title.trim()) || pattern.exec(tail);
    const n = Number(match?.[1]);
    if (n > 0) return [{ n, part: (match[2] || "").toLowerCase(), piece: true }];
  }
  const variation = (VARIATION.exec(title.trim()) || VARIATION.exec(tail))?.[1];
  const n = variation && (/^\d/.test(variation) ? Number(variation) : fromRoman(variation.toUpperCase()));
  return n > 0 && n <= 99 ? [{ n, part: "", variation: true }] : null;
}
const order = (a, b) => a.n - b.n || (a.part < b.part ? -1 : a.part > b.part ? 1 : 0);
// In album order, a place may repeat (a finale's sections, each "IV").
const rising = (lists) => lists.flat().every((p, i, all) => !i || order(all[i - 1], p) <= 0);
const same = (tagged, known) =>
  tagged.length === known.length && tagged.every((places, i) => places.map((p) => (p.part ? NaN : p.n)).join() === (known[i] || []).join());
// "Ia", or "II–III" for a track that holds several in turn.
function taggedNumber(places) {
  const show = (p) => `${roman(p.n)}${p.part}`;
  const first = show(places[0]);
  const last = show(places.at(-1));
  const number = places.length > 1 && last !== first ? `${first}–${last}` : first;
  return number.length <= NUMBER ? number : "";
}

// Upstream shows `number` in place of the track number, so a numbered
// movement's name drops the numeral it starts with ("I. Allegro" → "Allegro").
const LEADING_NUMBER = /^(?:(?:[Nn][or]\.?|[Nn][°º])\s*)?(?:[IVXLCDM]+|\d+)\s*[.:)]\s+(?=\S)/;
const withoutNumber = (title) => title.split(" / ").map((part) => part.replace(LEADING_NUMBER, "")).join(" / ");

// The catalogue's view of an album, as upstream's album groups. Only tracks
// Aurral listed for this album now are named, each once (a track that plays
// parts of two works heads under the first); groups left empty are dropped.
// With `pages`, each work's heading links to its page (`works/<workId>`).
export function toAlbumGroups(presentation, album, { pages = false } = {}) {
  const tracks = new Map(
    (album?.tracks || [])
      .map((track) => [Number(track?.id), track])
      .filter(([id]) => Number.isSafeInteger(id)),
  );
  // The places of each work's movements on this album, in every group.
  const here = new Map();
  for (const group of presentation?.groups || [])
    for (const item of group.items || [])
      if (group.workId && tracks.has(Number(item.trackId)))
        for (const n of item.movementNumbers || []) here.set(group.workId, (here.get(group.workId) || new Set()).add(n));
  const used = new Set();
  const groups = [];
  let total = 0;
  for (const group of presentation?.groups || []) {
    const items = (group.items || []).filter((item) => {
      const id = Number(item.trackId);
      if (!Number.isSafeInteger(id) || !tracks.has(id) || used.has(id) || total >= MAX_TRACKS) return false;
      used.add(id);
      total++;
      return true;
    });
    if (!items.length) continue;
    // Movement numbers only where every track of a work has its place in
    // it. The tracks' own titles say it best ("III. Allegro moderato"): the
    // catalogue can count a movement's sections as movements of their own.
    // Otherwise no number: Aurral's track number would read as a movement's
    // ("14" for a sonata on a second disc).
    const tagged = items.map((item) => taggedPlaces(tracks.get(Number(item.trackId))?.title));
    const known = items.map((item) => item.movementNumbers || []);
    const modelled = Boolean(group.workId) && group.movementCount > 1 && known.every((numbers) => numbers.length);
    // Unless the catalogue has the whole work, one movement a track, and the
    // titles repeat a numeral a typo could have ("I. II. II. IV.").
    const whole = modelled && !(group.missing || []).length && known.every((numbers, i) => numbers.length === 1 && numbers[0] === i + 1);
    // The catalogue's places are the order of the albums it read. When this
    // album has every movement the catalogue knows, but not as one run
    // (Le Cygne twice on a box set, the outer movements of a sonata), or a
    // title names a number past the catalogue's count ("No. 6" and "No. 9"
    // of two), the places are only this album's order: a title's number
    // shows instead ("XIII. Le Cygne", "No. 6"), or none.
    const found = items.map((item, i) => tagged[i] || namedPlaces(tracks.get(Number(item.trackId))?.title) || namedPlaces(item.title));
    // In a work numbering its pieces ("No. 14, Pas de deux"), "Variation I"
    // is a part of one of them, not the work's first.
    const pieces = found.some((places) => places?.[0].piece);
    const named = found.map((places) => (pieces && places?.[0].variation ? null : places));
    const albumOrder =
      (here.get(group.workId)?.size === group.movementCount && !(whole && items.length === group.movementCount)) ||
      named.some((places) => places?.some((p) => p.n > group.movementCount)) ||
      // A piece or variation number ("No. 6", "Var. 1") says which it is; only
      // a movement numeral ("II. Larghetto") can be a typo the count corrects.
      named.some((places, i) => places && !tagged[i] && !same([places], [known[i]]));
    const strictly = tagged.every(Boolean) && tagged.flat().every((p, i, all) => !i || order(all[i - 1], p) < 0);
    const fromTags = items.length > 1 && tagged.every(Boolean) && rising(tagged) && (strictly || !whole);
    // A selection ("Messiah: 5. Air") the catalogue counts 1, 2, 3 … in album
    // order: the titles' own numbers where they have one, none elsewhere.
    const someTags = tagged.filter(Boolean);
    const disagree = modelled && tagged.some((places, i) => places && !same([places], [known[i]]));
    const partly = !fromTags && items.length > 1 && someTags.length && disagree && rising(someTags) && !(whole && someTags.length === items.length);
    const title = line(group.title) || line(items[0].title) || "Untitled work";
    const label = line(group.composer);
    const missing = Array.isArray(group.missing) ? group.missing.length : 0;
    // "4 of 6 movements" only when the catalogue's count agrees with the tags.
    const counted = modelled && !partly && (!fromTags || same(tagged, known));
    const detail = counted && missing && group.movementCount > missing ? line(`${group.movementCount - missing} of ${group.movementCount} movements`) : "";
    const page = pages && group.workId ? workPageKey(group.workId) : null;
    groups.push({
      ...(label && { label }),
      title,
      ...(detail && { detail }),
      ...(page && { page }),
      tracks: items.map((item, index) => {
        const id = Number(item.trackId);
        const own = line(tracks.get(id)?.title);
        const number = fromTags ? taggedNumber(tagged[index]) : partly ? (tagged[index] ? taggedNumber(tagged[index]) : "") : modelled ? (!albumOrder ? movementNumber(known[index]) : named[index] ? taggedNumber(named[index]) : "") : "";
        const name = line(number ? withoutNumber(item.title || "") : item.title);
        const artist = line(item.performer);
        return {
          trackId: id,
          ...(name && name !== own && { title: name }),
          number,
          ...(artist && { artist }),
        };
      }),
    });
  }
  return groups.length ? { tab: line(TAB, TAB_LIMIT), groups } : null;
}

// albumGroups({ album, dataFolder, hostFeatures, ... }). `startWorker` runs the model
// worker in the background once a scan was asked for.
export async function albumGroups(input, { startWorker = () => {}, log = () => {} } = {}) {
  const album = input?.album;
  if (album?.id == null || !Array.isArray(album.tracks)) return null;
  useOwnCredit(input.settings);
  const files = albumFiles(album);
  if (!files.length) return null;
  const ctx = { dataFolder: input.dataFolder, log };
  const signature = albumSignature(files);
  let scanned = null;
  let presentation = null;
  const c = await openForPage(modelFolder(ctx));
  if (c) {
    try {
      ({ scanned, presentation } = readTransaction(c.db, () => ({
        scanned: c.db.prepare("SELECT signature FROM album_source WHERE album_id=?").get(String(album.id))?.signature ?? null,
        presentation: renderAlbumPresentation(c, album.id),
      })));
    } catch (error) {
      // A scan is writing: this view goes without, the next one has it.
      if (!busy(error)) throw error;
      scanned = signature;
    } finally {
      c.close();
    }
  }
  if (scanned !== signature) {
    await requestAlbumScan(ctx, album, { priority: PRIORITY.opened });
    startWorker();
  }
  // Only a host that opens plugin pages from album groups gets the links;
  // an older one would reject the answer.
  const pages = hostHas(input, "albumGroupPages") && hostHas(input, "pages");
  return presentation ? toAlbumGroups(presentation, album, { pages }) : null;
}
