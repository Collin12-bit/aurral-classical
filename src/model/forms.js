// A work's musical form, for browsing: one of a fixed list, read from its
// title in the languages titles come in, unless the catalogue has a form
// for the work already (MusicBrainz's, or an editor's). A title that names
// none ("La Mer") has none.
import { fold } from "../search/normalize.js";

// [key, name of the list, words of folded text that name it]. A word may be
// the end of a German compound ("Klavierkonzert", "Festpolonaise").
const COMPOUND = "[a-z]*";
const FORMS = [
  ["symphony", "Symphonies", `symphon(?:y|ies|ien?)|sinfoni(?:a|as|e|en)|sinfonietta`],
  ["symphonic-poem", "Symphonic poems", `(?:symphonic|tone) poems?|symphonische dichtung(?:en)?|tondichtung(?:en)?|poemes? symphoniques?`],
  ["concerto", "Concertos", `concerto(?:s| grosso)?|concerti(?: grossi)?|concertinos?|conciertos?|${COMPOUND}konzerte?|konzertstucke?|concertstucke?`],
  ["overture", "Overtures", `ouvertures?|overtures?|${COMPOUND}ouverturen?|obertura`],
  ["suite", "Suites and partitas", `suites?|${COMPOUND}suiten?|partitas?|partiten`],
  ["serenade", "Serenades", `serenad(?:e|es|en|a)|divertiment[oi]s?|cassations?`],
  ["variations", "Variations", `variations?|variazioni|${COMPOUND}variationen`],
  ["rhapsody", "Rhapsodies", `rhapsod(?:y|ies|ien?)|raps?odi(?:e|es|a|as)|rapszodia(?:k)?`],
  ["fantasy", "Fantasies", `(?:f|ph)antas(?:y|ies|ias?|ien?)|fantaisies?`],
  ["sonata", "Sonatas", `sonat(?:as?|es?|en|inas?|inen?)|${COMPOUND}sonaten?`],
  ["string-quartet", "String quartets", `string quartets?|streichquartette?|quatuors? a cordes|quartett[oi] d archi`],
  ["quartet", "Quartets", `quartets?|${COMPOUND}quartette?|quartett[oi]|quatuors?`],
  ["trio", "Trios", `trios?|${COMPOUND}trios?`],
  ["quintet", "Quintets", `quintets?|${COMPOUND}quintette?|quintett[oi]`],
  ["ensemble", "Sextets, septets and octets", `(?:sex|sep|oc|no?n)tets?|(?:sex|sep|ok|no?n)tette?|septuors?|sextuors?|octuors?`],
  ["prelude", "Preludes", `preludes?|preludios?|preludi(?:en)?|praludi(?:um|en)|${COMPOUND}vorspiele?`],
  ["toccata", "Toccatas", `toccatas?|tokkaten?`],
  ["fugue", "Fugues", `fugues?|fug(?:a|as|en?)`],
  ["etude", "Études", `etudes?|${COMPOUND}etuden?|stud(?:y|ies|ien|io|i)|estudios?`],
  ["nocturne", "Nocturnes", `nocturnes?|nott?urn[oi]s?`],
  ["ballade", "Ballades", `ballades?|balladen`],
  ["impromptu", "Impromptus", `impromptus?`],
  ["scherzo", "Scherzos", `scherz(?:os?|i)`],
  ["rondo", "Rondos", `rondos?|rondino|rondeaux?`],
  ["caprice", "Caprices", `caprices?|capricci(?:os?)?`],
  ["bagatelle", "Bagatelles", `bagatelles?|bagatellen`],
  ["waltz", "Waltzes", `waltz(?:es|er)?|${COMPOUND}walzern?|valses?|valzer`],
  ["mazurka", "Mazurkas", `mazurkas?|mazurken|mazurek`],
  ["polonaise", "Polonaises", `(?<!melodie )${COMPOUND}polonaisen?|polonaises`],
  ["march", "Marches", `march(?:es?)?|${COMPOUND}marsch|marsche|marci[ae]`],
  [
    "dance",
    "Dances",
    `(?<!\\bwe )danc(?:e|es)|dans[ea]s?|danz(?:as?|e|on)|${COMPOUND}tanze?|tancok|csardas|${COMPOUND}polkas?|${COMPOUND}quadrilles?|minuets?|menuets?|menuett[eo]?|landler|gigues?|galops?|tarantell[ae]s?|tarentelles?|boleros?`,
  ],
  ["album-leaf", "Album leaves", `album lea(?:f|ves)|albumblatt(?:er)?|feuilles? d album`],
  ["songs", "Songs", `(?:(?:folk)?songs?|${COMPOUND}lieder|lied)(?! (?:without|ohne) )|lied(?:erkreis|erspiel)|gesange?|chansons?|canciones|canti|melodies|ariette[sn]?|spirituals?`],
  ["opera", "Operas", `operas?|operettas?|opern?|singspiel|zarzuelas?|dramma lirico|^musical$`],
  ["ballet", "Ballets", `ballets?|ballett|balletto`],
  ["requiem", "Requiems", `(?:mess[ae] d[ae] |missa pro )?requiems?`],
  ["mass", "Masses", `mass(?:es)?|missa|messa|${COMPOUND}messen?`],
  ["oratorio", "Oratorios and passions", `oratori(?:os?|um|en)|${COMPOUND}passions?`],
  ["cantata", "Cantatas", `cantat(?:as?|es?)|${COMPOUND}kantaten?`],
  ["motet", "Motets", `motets?|motetten?|mottett[oi]`],
  ["madrigal", "Madrigals", `madrigal[es]?s?|libro de(?: i)? madrigali`],
  ["sacred", "Sacred choral works", `magnificat|te deum|stabat mater|gloria|vespers|vespro|vesperae|psalms?|ave (?:maria|verum(?: corpus)?|maris stella)|salve regina|miserere|litan(?:y|ies|ei|iae)|hymn(?:s|e|us|en)?|chorale?s?|chorale`],
  ["transcription", "Paraphrases and transcriptions", `reminiscences?|paraphrases?|transcriptions?|transkriptionen?|illustrations? (?=d|a)`],
  // Last, so any form above that starts at the same word goes first.
  [
    "piece",
    "Character pieces",
    `(?:${COMPOUND}klavier|orchester|fantasie|phantasie|charakter)?stucke?|(?:lyric |piano |short |easy )?pieces?|morceaux?|berceuses?|cradle songs?|wiegenlied|lullab(?:y|ies)|eleg(?:y|ies|ien?|ia)|barcarolles?|barkarole|romances?|romanzen?|romanza|intermezz[oi]|consolations?|(?:songs?|lieder|romances?) (?:without words|ohne worte|sans paroles)|humores(?:que|ke)s?|arabes(?:que|ke)s?|moments? musica(?:l|ux)|novelett(?:e|es|en)|legendes?|apparitions?|aquarell(?:e|en)|marchenbilder`,
  ],
].map(([key, name, words]) => ({ key, name, words: new RegExp(`(?<![a-z])(?:${words})(?![a-z])`, "g") }));

// What a work without one of those is for, by who plays it (scoring.js).
const BROAD = [
  ["stage-works", "Stage works"],
  ["orchestral-works", "Orchestral works"],
  ["chamber-works", "Chamber works"],
  ["piano-works", "Piano works"],
  ["organ-works", "Organ works"],
  ["vocal-works", "Vocal works"],
  ["choral-works", "Choral works"],
].map(([key, name]) => ({ key, name }));
const byKey = new Map([...FORMS, ...BROAD].map((form) => [form.key, form]));
export const isBroad = (key) => BROAD.some((form) => form.key === key);
export const formName = (key) => byKey.get(key)?.name || "";
export const isForm = (key) => byKey.has(key);

// What follows one of these names another piece, or what this one is made
// from or for: "Cadenza for the first movement of the Piano Concerto",
// "Marche de l'opéra …", "Sechs Lieder von …".
const ABOUT = /(?<=\S )(?:for the|of|by|on|from|after|to|de|du|des|d|di|da|del|sur|pour|von|vom|aus|uber|nach|zu|zur|zum)(?= )/;
// A subtitle in quotes is a name, not a form ("Album-Leaf 'Serenade'").
const QUOTED = /["“„«][^"”“»]*["”“»]|(?<![\p{L}\p{N}])['‘][^'’]*(?:['’](?=\p{L})[^'’]*)*['’](?!\p{L})|\{[^}]*\}|\[[^\]]*\]/gu;
const BRACKETED = /\(([^)]*)\)/g;
// The keyboard Sinfonias are inventions, and Liszt's Les Préludes is a poem.
const NOT_WHAT_IT_SAYS = [[/^sinfonia .*\bbwv (?:7[89]\d|80[01])\b/, ""], [/^les preludes\b/, "symphonic-poem"]];

function formIn(text) {
  const whole = fold(text);
  const known = NOT_WHAT_IT_SAYS.find(([title]) => title.test(whole));
  if (known) return known[1];
  // Part by part: "L'oiseau de feu. Suite pour piano" is a suite.
  return text.split(/[.:;,]\s/).map(formInPart).find(Boolean) || "";
}
function formInPart(text) {
  const folded = fold(text.replaceAll("&", " and "));
  const end = folded.search(ABOUT);
  const named = FORMS.flatMap(({ key, words }) => [...folded.matchAll(words)].map((match) => ({ key, start: match.index, end: match.index + match[0].length })))
    .filter((match) => end < 0 || match.start < end)
    // At one place the longer name: "string quartet" over "quartet".
    .sort((a, b) => a.start - b.start || b.end - a.end);
  let found = named[0];
  // Side by side, the last says what it is: "Ballet Suite", "Dance Symphony".
  for (const next of named) if (found && next.start === found.end + 1) found = next;
  return found?.key || "";
}

// The form key of a work, or "": `stored` is the catalogue's own. Lists ask
// for every work in the Library, so what a title says is kept.
const read = new Map();
export function formOf(title, stored = "") {
  const key = `${stored || ""}\n${title || ""}`;
  if (!read.has(key)) {
    if (read.size >= 20_000) read.clear();
    read.set(key, readForm(title, stored));
  }
  return read.get(key);
}
function readForm(title, stored) {
  const text = String(title || "").replace(QUOTED, " ");
  return (stored && formIn(stored)) || formIn(text.replace(BRACKETED, " ")) || [...text.matchAll(BRACKETED)].map((part) => formIn(part[1])).find(Boolean) || "";
}
