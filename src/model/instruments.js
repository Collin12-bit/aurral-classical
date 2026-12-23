// The instruments a work is for, for browsing: those its title names ("Cello
// Concerto", "Sonate für Flöte und Klavier"), and those its recordings in the
// Library feature. A player in an orchestra or a string quartet isn't
// featured, nor is a pianist who accompanies: the soloist is.
import { fold } from "../search/normalize.js";
import { CHOIR, GROUP, KEYBOARD, ORCHESTRA, ORGAN, VOICE, creditsOf, usualParts } from "./scoring.js";

// [key, name of the list, folded words that name it in a title, a credit's
// instrument if that differs]. Voices are read from credits alone: "bass" and
// "alto" in a title say too little.
const NEVER = "(?!)";
const INSTRUMENTS = [
  ["piano", "Piano", "pianos?|pianofortes?|fortepianos?|(?<!wohltemperi?e?rte )klavier[a-z]*", "(?:grand |prepared |upright )?piano|fortepiano"],
  ["organ", "Organ", "organ|orgel[a-z]*|orgue|organo", "(?:chamber |pipe )?organ"],
  ["harpsichord", "Harpsichord", "harpsichords?|(?:clavi)?cembal[oi]|clavecins?"],
  ["violin", "Violin", "violins?|violinen?|violin(?:konzert|sonate|romanze)[a-z]*|violin[oi]|violons?", "violin|baroque violin"],
  ["viola", "Viola", "violas?(?! d)|bratschen?[a-z]*", "viola"],
  ["cello", "Cello", "(?:violon)?cell(?:os?|i|es?)|(?:violon)?cello(?:konzert|sonate|suite)[a-z]*", "(?:baroque )?(?:violon)?cello"],
  ["double-bass", "Double bass", "double bass(?:es)?|[ck]ontrabas(?:s|se|so)?|contrebasses?"],
  ["viola-da-gamba", "Viola da gamba", "viol[ae]s? da gamba|gamben?[a-z]*|bass viol", "viola da gamba|(?:bass|tenor|treble) viol"],
  ["guitar", "Guitar", "guitars?|guitarra|guitares?|gitarren?[a-z]*|chitarra", "(?:classical |acoustic )?guitar"],
  ["lute", "Lute", "lutes?|lauten?|liuto|luth|theorbo", "lute|theorbo|archlute"],
  ["harp", "Harp", "harps?|harfen?[a-z]*|harpes?|arpa"],
  ["flute", "Flute", "(?<!magic )(?<!alto )flutes?|floten?|floten(?:konzert|sonate)[a-z]*|flaut[oi]", "(?:transverse |baroque )?flute|traverso"],
  ["recorder", "Recorder", "recorders?|blockfloten?[a-z]*", "(?:alto |tenor |bass |soprano |treble )?recorder"],
  ["oboe", "Oboe", "oboes?|oboen?(?:konzert|sonate)?[a-z]*|hautbois", "(?:baroque )?oboe"],
  ["clarinet", "Clarinet", "clarinets?|[ck]larinetten?|klarinetten[a-z]*|clarinett[oi]", "(?:bass |basset )?clarinet"],
  ["bassoon", "Bassoon", "bassoons?|fagott[a-z]*|bassons?"],
  ["saxophone", "Saxophone", "saxophones?|saxophon[a-z]*", "(?:soprano |alto |tenor |baritone )?saxophone"],
  ["horn", "French horn", "(?<!english )(?<!basset )horns?|horner|hornkonzert[a-z]*|waldhorn|corn[oi]", "(?:french |natural )?horn"],
  ["trumpet", "Trumpet", "trumpets?|trompeten?[a-z]*|trompettes?|tromb[ae]"],
  ["trombone", "Trombone", "trombones?|posaunen?[a-z]*|trombon[ei]"],
  ["tuba", "Tuba", "tubas?"],
  ["accordion", "Accordion", "accordions?|akkordeon|accordeon|bandoneon", "accordion|bandoneon"],
  ["percussion", "Percussion", "percussion|schlagzeug|timpani|marimba|vibraphone", "percussion|timpani|marimba|vibraphone"],
  ["soprano", "Soprano", NEVER, "soprano"],
  ["mezzo-soprano", "Mezzo-soprano and alto", NEVER, "mezzo ?soprano|contralto|alto"],
  ["countertenor", "Countertenor", NEVER, "counter ?tenor"],
  ["tenor", "Tenor", NEVER, "tenor"],
  ["baritone", "Baritone", NEVER, "(?:bass )?baritone"],
  ["bass", "Bass", NEVER, "bass"],
].map(([key, name, titled, played = titled]) => ({ key, name, titled: new RegExp(`(?<![a-z])(?:${titled})(?![a-z])`), played: new RegExp(`^(?:${played})$`) }));

const byKey = new Map(INSTRUMENTS.map((instrument) => [instrument.key, instrument]));
export const isInstrument = (key) => byKey.has(key);
export const instrumentName = (key) => byKey.get(key)?.name || "";

// A nickname names no instrument ("Harp" Quartet).
const QUOTED = /["“„«][^"”“»]*["”“»]/gu;
export function instrumentsNamed(title) {
  const text = fold(String(title || "").replace(QUOTED, " "));
  return INSTRUMENTS.filter(({ titled }) => titled.test(text)).map(({ key }) => key);
}

// Whom one recording features, from its credits [{ id, role, instrument,
// name }]: a singer alone, a soloist or two, up to three players without a
// keyboard, or a keyboard alone. [] for one that features nobody (an
// orchestra), null for one whose credits don't say.
const FEW = 3;
function featured(credits, usual) {
  let group = false;
  const parts = new Map();
  for (const { id, role, instrument, name } of credits) {
    const played = fold(instrument || "") || (role === "performer" || role === "soloist" ? usual.get(id) || "" : "");
    const who = fold(name || "");
    if (role === "choir" || CHOIR.test(who)) return [];
    if (["orchestra", "conductor", "ensemble"].includes(role) || played === "conductor" || ORCHESTRA.test(who) || GROUP.test(who)) group = true;
    // Someone credited with two instruments plays both.
    else if (played) parts.set(`${id}|${played}`, played);
  }
  if (!group && !parts.size) return null;
  const all = [...parts.values()];
  const voices = all.filter((played) => VOICE.test(played));
  const players = all.filter((played) => !VOICE.test(played));
  const others = players.filter((played) => !KEYBOARD.test(played) && !ORGAN.test(played));
  const shown = voices.length ? voices : others.length ? others : players;
  const kinds = new Set(shown);
  if (voices.length ? voices.length > 1 : group ? kinds.size > 1 : others.length > FEW) return [];
  return INSTRUMENTS.filter(({ played }) => [...kinds].some((kind) => played.test(kind))).map(({ key }) => key);
}

// The instrument keys of these works { id, title, instrumentation }, by ID:
// what the title or the catalogue names, and what at least half of the
// recordings whose credits say feature.
export function instrumentsOf(c, works) {
  const usual = usualParts(c);
  const recordings = Map.groupBy(creditsOf(c, works.map((work) => work.id)), (row) => row.work);
  return new Map(
    works.map(({ id, title, instrumentation = [] }) => {
      const found = new Set([title, ...instrumentation].flatMap(instrumentsNamed));
      const heard = [...Map.groupBy(recordings.get(id) || [], (row) => row.realization).values()].map((credits) => featured(credits, usual)).filter(Boolean);
      for (const key of new Set(heard.flat())) if (heard.filter((keys) => keys.includes(key)).length * 2 >= heard.length) found.add(key);
      return [id, found];
    }),
  );
}
