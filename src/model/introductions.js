// A short introduction for a work's page: the opening of its article on
// English Wikipedia (CC BY-SA 4.0), credited and linked there.
//
// A wrong article is worse than none, so nothing is searched for by name.
// Wikidata says which article is about a MusicBrainz work, and it is taken
// only when
// - the work's MusicBrainz ID is its recorded identity, or its tracks' Work
//   ID tags lead to an entry with the same composer and the same catalogue
//   number (or, where the title has none, the same title);
// - one Wikidata item has that ID, and its composer is the work's;
// - Wikipedia's article is about that very item, not where a link leads on to
//   (an aria's to its opera), and its title gives no other catalogue number:
//   Wikidata files Fauré's op. 7 no. 1 under the set, "Trois Mélodies, Op. 7".
// An arrangement gets none, as the article would be about the original.
//
// Asked in the background once nothing else waits, like composers' dates
// (composer-dates.js), and kept on the work with the title and ID it was
// asked for. Text an editor wrote as the work's description comes first.
import { answered } from "../mb.js";
import { ModelJobs } from "./jobs.js";
import { ARRANGEMENT, catalogueSubject, spellingsAgree } from "./auto-match.js";
import { OWNED_WORKS } from "./composers.js";
import { fold } from "../search/normalize.js";

export const INTRODUCTIONS = "work_introductions";
export const INTRODUCTIONS_VERSION = "i1";
export const LICENCE = "CC BY-SA 4.0";
const INTRODUCTIONS_PRIORITY = -1;
const RETRY_MS = 60 * 60 * 1000;
// Articles are corrected and new ones written: each is asked for again.
const REFRESH_MS = 180 * 24 * 60 * 60 * 1000;
// Works asked about in one Wikidata request.
const BATCH = 50;

// What a work's page shows: { text, title, url }, or null.
export function introductionOf(c, workId) {
  const kept = JSON.parse(c.db.prepare("SELECT json_extract(data,'$.introduction') AS value FROM entity WHERE id=?").get(workId)?.value || "null");
  return kept?.text && kept.url ? { text: kept.text, title: kept.title, url: kept.url } : null;
}

// Works in the Library never asked about under their present title and ID,
// or not for a long time.
export function worksToIntroduce(catalogue, now = Date.now()) {
  return catalogue.db
    .prepare(
      `SELECT e.id,json_extract(a.value,'$') AS title,json_extract(e.data,'$.introduction.key') AS asked,json_extract(e.data,'$.introduction.at') AS at,
         (SELECT record_id FROM external_identity x WHERE x.entity_id=e.id AND x.provider='musicbrainz' AND x.record_kind='work' AND x.state='active' LIMIT 1) AS mbid
       FROM entity e JOIN metadata_target m ON m.entity_id=e.id JOIN field_resolution f ON f.target_id=m.id AND f.field='title' JOIN assertion a ON a.id=f.assertion_id
       WHERE e.id IN (SELECT w.id FROM ${OWNED_WORKS}) ORDER BY e.id`,
    )
    .all()
    .map(({ id, title, asked, at, mbid }) => ({ id, title: String(title || ""), mbid, asked, at, key: `${INTRODUCTIONS_VERSION}:${mbid || ""}:${title}` }))
    .filter(({ asked, at, key }) => asked !== key || !(now - at < REFRESH_MS));
}

// Queued when no other job waits and a work is left to ask about.
export function enqueueIntroductionsIfIdle(catalogue) {
  const db = catalogue.db;
  if (db.prepare("SELECT 1 FROM model_job WHERE state IN ('queued','running','retry') AND type NOT IN ('scan_chunk','tag_write') LIMIT 1").get()) return false;
  // A run that got no answer is tried again an hour later.
  if (db.prepare("SELECT 1 FROM model_job WHERE type=? AND json_extract(progress,'$.stopped') IS NOT NULL AND created_at>? LIMIT 1").get(INTRODUCTIONS, Date.now() - RETRY_MS)) return false;
  if (!worksToIntroduce(catalogue).length) return false;
  db.prepare("DELETE FROM model_job WHERE type=? AND state IN ('done','cancelled','failed')").run(INTRODUCTIONS);
  new ModelJobs(catalogue).enqueue(INTRODUCTIONS, `${INTRODUCTIONS}:${INTRODUCTIONS_VERSION}:${Date.now()}`, { priority: INTRODUCTIONS_PRIORITY }, { maxAttempts: 5 });
  return true;
}

// The work's composers: [{ name, mbid }].
const composersOf = (catalogue, work) =>
  catalogue.db
    .prepare(
      `SELECT json_extract(a.value,'$') AS name,
         (SELECT record_id FROM external_identity x WHERE x.entity_id=k.contributor_id AND x.provider='musicbrainz' AND x.record_kind='artist' AND x.state='active' LIMIT 1) AS mbid
       FROM credit k JOIN metadata_target m ON m.entity_id=k.contributor_id JOIN field_resolution f ON f.target_id=m.id AND f.field='name' JOIN assertion a ON a.id=f.assertion_id
       WHERE k.target_id=? AND k.role='composer' AND k.state='active'`,
    )
    .all(work)
    .map(({ name, mbid }) => ({ name: String(name || ""), mbid: (mbid || "").toLowerCase() }));

// Whether the MusicBrainz entry a work's tracks are tagged with is the work.
export function sameWork(entry, title, composers) {
  const credited = (entry?.relations || []).filter((rel) => rel.type === "composer" && rel.artist?.id).map((rel) => rel.artist);
  const same = composers.some(({ name, mbid }) => credited.some((artist) => (mbid ? artist.id.toLowerCase() === mbid : fold(artist.name) === fold(name) || spellingsAgree(artist.name, name))));
  if (!same) return false;
  const names = [entry.title, ...(entry.aliases || []).map((alias) => alias.name)].filter(Boolean);
  const subject = catalogueSubject(title);
  return subject ? names.some((name) => catalogueSubject(name) === subject) : names.some((name) => fold(name) === fold(title));
}

// The ID to ask about: the entry's own, or for a movement (a track on none is
// tagged with its movement, which has the same number) the whole work's.
export function wholeWorkId(entry, title) {
  const subject = catalogueSubject(title);
  const above = subject && (entry.relations || []).find((rel) => rel.type === "parts" && rel.direction === "backward" && rel.work?.id && catalogueSubject(rel.work.title) === subject);
  return above ? above.work.id : entry.id;
}

// Whether a title is one piece of what an article is about: the article's own
// title has another number of the same catalogue ("Op. 7" for op. 7 no. 1),
// or the piece is "from" a numbered work ("Jesu, Joy of Man's Desire, from
// BWV 147").
export function isPieceOf(title, article) {
  if (catalogueSubject(title.match(/\bfrom\s+(.*)$/i)?.[1])) return true;
  const [ours, theirs] = [title, article].map(catalogueSubject);
  const system = (subject) => subject.split(":")[1];
  return Boolean(ours && theirs) && ours !== theirs && system(ours) === system(theirs);
}

// Whether an article is by one of the work's composers: Wikidata's composer
// where both have a MusicBrainz ID, else the surname in the article's opening.
export function byComposer(composers, wikidata, opening) {
  const known = composers.map(({ mbid }) => mbid).filter(Boolean);
  if (known.length && wikidata.length) return known.some((mbid) => wikidata.includes(mbid));
  const text = ` ${fold(`${opening.about} ${opening.text}`)} `;
  return composers.some(({ name }) => {
    const surname = fold(name).replace(/ (?:i{1,3}|iv|jr|sr)$/, "").split(" ").pop();
    return surname && text.includes(` ${surname} `);
  });
}

// `entryFor(ctx, catalogue, work)` finds a work's MusicBrainz entry through
// its tracks' tags, as English names do.
export async function runIntroductions(ctx, catalogue, jobs, job, deadline, interrupt, { entryFor }) {
  try {
    const progress = { asked: 0, found: 0, unanswered: 0, ...job.progress };
    const save = catalogue.db.prepare("UPDATE entity SET data=json_set(data,'$.introduction',json(?)) WHERE id=?");
    const keep = (work, opening = null) => {
      save.run(JSON.stringify({ key: work.key, at: Date.now(), ...(opening && { text: opening.text, title: opening.title, url: opening.url }) }), work.id);
      progress.asked++;
      if (opening) progress.found++;
    };
    // Works already answered have left the list, so a run that was stopped
    // goes on from here; what MusicBrainz said meanwhile is in its cache.
    let asked = progress.asked;
    const paused = async () => {
      jobs.checkpoint(job, progress, { leaseMs: 60_000, advanced: progress.asked > asked });
      asked = progress.asked;
      if (Date.now() < deadline && !(await interrupt())) return false;
      jobs.yield(job);
      return true;
    };
    const works = worksToIntroduce(catalogue);
    let failures = 0;
    const failed = (message) => {
      progress.unanswered++;
      ctx.log(`Introduction skipped: ${message}`);
      return ++failures >= 3;
    };
    let down = false;
    for (let start = 0; start < works.length && !down; start += BATCH) {
      const asking = [];
      for (const work of works.slice(start, start + BATCH)) {
        if (await paused()) return;
        const composers = composersOf(catalogue, work.id);
        let { mbid } = work;
        if (ARRANGEMENT.test(work.title)) mbid = null;
        else if (!mbid) {
          const { value, whole } = await answered(ctx.mb, () => entryFor(ctx, catalogue, work.id));
          const { entry } = value;
          if (!whole || (!entry && ctx.mb?.lastResult === "failed")) {
            if ((down = failed("MusicBrainz didn't answer"))) break;
            continue;
          }
          failures = 0;
          if (entry && sameWork(entry, work.title, composers)) mbid = wholeWorkId(entry, work.title);
        }
        if (mbid) asking.push({ ...work, composers, mbid: mbid.toLowerCase() });
        else keep(work);
      }
      if (down || !asking.length) continue;
      if (await paused()) return;
      let articles;
      try {
        articles = await ctx.wikimedia.articlesFor(asking.map(({ mbid }) => mbid));
      } catch (error) {
        progress.unanswered += asking.length;
        ctx.log(`Introductions stopped: ${error.message}`);
        break;
      }
      for (const work of asking) {
        const [article, another] = articles.get(work.mbid) || [];
        if (!article || another) {
          keep(work);
          continue;
        }
        if (await paused()) return;
        try {
          const opening = await ctx.wikimedia.opening(article.article);
          const fits = opening?.item === article.item && !isPieceOf(work.title, opening.title) && byComposer(work.composers, article.composers, opening);
          keep(work, fits ? opening : null);
          failures = 0;
        } catch (error) {
          if ((down = failed(error.message))) break;
        }
      }
    }
    // Those that got no answer are asked again in an hour.
    jobs.checkpoint(job, progress.unanswered ? { ...progress, stopped: `${progress.unanswered} unanswered` } : progress, { done: true, leaseMs: 60_000 });
  } catch (error) {
    jobs.fail(job, error.message);
    ctx.log(`Introductions failed: ${error.message}`);
  }
}
