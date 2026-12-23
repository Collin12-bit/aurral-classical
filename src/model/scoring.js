// The broad group of a work whose title and catalogue name no form ("La Mer",
// "Au bord de l'eau"): who plays its recordings in the Library says whether it
// is for orchestra, choir, voice, a few instruments or one. Only read when a
// page groups works, so it always fits the recordings as they are now.
import { fold } from "../search/normalize.js";

export const KEYBOARD = /^(?:(?:grand |prepared |upright )?piano|fortepiano|harpsichord|clavichord|celesta|keyboard)$/;
export const ORGAN = /^(?:chamber )?organ$/;
export const VOICE = /^(?:soprano|mezzo ?-?soprano|contralto|alto|countertenor|tenor|baritone|bass ?-?baritone|bass|treble|vocals?|lead vocals|voice|spoken|narrator)$/;
export const ORCHESTRA = /(?<![a-z])(?:orch(?:estra|estre|ester)|orquesta|orkest(?:er)?|philharmoni\w*|filarmonica|sinfoni(?:a|etta|ker)|symphoni(?:ker|c)|staatskapelle|camerata|academy of)(?![a-z])/;
export const CHOIR = /(?<![a-z])(?:choirs?|chorus|choeurs?|coro|chor|singers|\w+chor|cantorey|kantorei|schola)(?![a-z])/;
export const GROUP = /(?<![a-z])(?:quartet\w*|quintet\w*|trio|duo|ensemble|consort|players|band|quatuor)(?![a-z])/;
// "Act I", "Atto primo": staged.
const ACT = /(?<!\p{L})(?:act|acte|atto|akt)\s+(?:[ivx]+|\d+|one|two|three|four|five|prim[oa]|second[oa]|terz[oa]|quart[oa])(?!\p{L})|(?<!\p{L})(?:erster|zweiter|dritter)\s+(?:akt|aufzug)(?!\p{L})/iu;
// Its overture is all most Libraries have of many an opera.
const ITS_OVERTURE = /\S:\s+["“]?(?:overtura|overture|ouverture|ouvertüre|obertura|sinfonia|prelude to act|vorspiel zum|introduzione)(?!\p{L})/iu;

// What one recording needs, from its credits: [{ role, instrument, name }].
function scoringOf(credits, usual) {
  const has = { orchestra: false, choir: false, voice: false };
  const instruments = new Set();
  let players = 0;
  for (const { id, role, instrument, name } of credits) {
    const played = fold(instrument || "") || (role === "performer" || role === "soloist" ? usual.get(id) || "" : "");
    const who = fold(name || "");
    if (role === "orchestra" || role === "conductor" || played === "conductor" || ORCHESTRA.test(who)) has.orchestra = true;
    else if (role === "choir" || CHOIR.test(who)) has.choir = true;
    else if (role === "ensemble" || GROUP.test(who)) players += 2;
    else if (VOICE.test(played)) has.voice = true;
    else if (played) {
      instruments.add(played);
      players++;
    }
  }
  if (has.choir) return "choral-works";
  if (has.orchestra) return has.voice ? "vocal-works" : "orchestral-works";
  if (has.voice) return "vocal-works";
  if (!players) return "";
  const every = (kind) => instruments.size > 0 && [...instruments].every((played) => kind.test(played));
  if (every(KEYBOARD)) return "piano-works";
  if (every(ORGAN)) return "organ-works";
  return "chamber-works";
}

// Who is on each recording of these works, but the composer: { work,
// realization, id, role, instrument, name }.
export const creditsOf = (c, workIds) =>
  c.db
    .prepare(
      `SELECT r.work_id AS work,r.id AS realization,k.contributor_id AS id,k.role,k.instrument,(SELECT json_extract(a.value,'$') FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id WHERE f.target_id=k.contributor_id AND f.field='name') AS name
       FROM json_each(?) j CROSS JOIN realization r ON r.work_id=j.value JOIN relation p ON p.id=r.performance_work_id
       JOIN credit k ON k.target_id=p.source_id AND k.state='active' AND k.role<>'composer'`,
    )
    .all(JSON.stringify(workIds));

// What someone credited only as a performer on one recording plays everywhere
// else, by their ID.
export function usualParts(c) {
  const usual = new Map();
  for (const { id, played } of c.db
    .prepare(
      `SELECT id,played,max(n) FROM (SELECT contributor_id AS id,CASE WHEN role='conductor' THEN 'conductor' ELSE instrument END AS played,count(*) AS n
         FROM credit WHERE state='active' AND (role='conductor' OR instrument IS NOT NULL) GROUP BY 1,2) GROUP BY id`,
    )
    .all())
    usual.set(id, fold(played));
  return usual;
}

// The broad groups of these works, by ID: those whose recordings say. A work
// played in several ways is what most of them make it, and orchestral before
// an arrangement for piano where they are even.
const FULLEST = ["choral-works", "vocal-works", "orchestral-works", "chamber-works", "organ-works", "piano-works"];
export function scoringsOf(c, workIds) {
  const found = new Map();
  if (!workIds.length) return found;
  const rows = creditsOf(c, workIds);
  const usual = usualParts(c);
  const staged = new Set(
    c.db
      .prepare(
        `SELECT DISTINCT r.work_id AS work,json_extract(t.evidence,'$.hints.title') AS title FROM json_each(?) j CROSS JOIN realization r ON r.work_id=j.value
         JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'`,
      )
      .all(JSON.stringify(workIds))
      .filter((row) => ACT.test(row.title || "") || ITS_OVERTURE.test(row.title || ""))
      .map((row) => row.work),
  );
  for (const [work, credits] of Map.groupBy(rows, (row) => row.work)) {
    const kinds = [...Map.groupBy(credits, (row) => row.realization).values()].map((of) => scoringOf(of, usual)).filter(Boolean);
    if (!kinds.length) continue;
    const count = (kind) => kinds.filter((one) => one === kind).length;
    const kind = FULLEST.reduce((best, one) => (count(one) > count(best) ? one : best));
    found.set(work, staged.has(work) && !["piano-works", "organ-works"].includes(kind) ? "stage-works" : kind);
  }
  for (const work of staged) if (!found.has(work)) found.set(work, "stage-works");
  return found;
}

// Works with a `form`, those with none given their broad group.
export function withScoring(c, works) {
  const groups = scoringsOf(c, works.filter((work) => !work.form).map((work) => work.id));
  return works.map((work) => (work.form ? work : { ...work, form: groups.get(work.id) || "" }));
}
