// When each composer lived, for their page ("1873–1943"): MusicBrainz's life
// span for every composer with works in the Library and a MusicBrainz ID.
// Asked once each, in the background when nothing else waits, like who plays
// each recording (performer-lookup.js), and kept on the composer's record
// with the ID it was asked for, so it is asked again only when the ID (or
// DATES_VERSION) changes.
import { answered } from "../mb.js";
import { enqueueLookup, runLookup } from "./background-lookup.js";
import { OWNED_WORKS } from "./composers.js";
import { findComposer, giveArtistId, markNamed, unidentifiedComposers } from "./composer-ids.js";
import { latinName } from "./contributors.js";

export const DATES = "composer_dates";
export const DATES_VERSION = "d1";

const UNCHECKED = `SELECT e.id AS composer,a.record_id AS mbid FROM entity e
  JOIN external_identity a ON a.entity_id=e.id AND a.provider='musicbrainz' AND a.record_kind='artist' AND a.state='active'
  WHERE e.kind IN ('person','ensemble') AND e.deleted_at IS NULL
    AND coalesce(json_extract(e.data,'$.life.checked'),'')!=?||':'||a.record_id
    AND e.id IN (SELECT x.contributor_id FROM ${OWNED_WORKS})
  GROUP BY e.id`;

export const undatedComposers = (catalogue) => catalogue.db.prepare(`${UNCHECKED} ORDER BY e.id`).all(DATES_VERSION);

// `search`: composers without an ID count as well, as they are looked for.
export const enqueueDatesIfIdle = (catalogue, { search = false } = {}) =>
  enqueueLookup(catalogue, DATES, DATES_VERSION, () => catalogue.db.prepare(`${UNCHECKED} LIMIT 1`).get(DATES_VERSION) || (search && unidentifiedComposers(catalogue).length));

const year = (date) => String(date || "").match(/^\d{4}(?!\d)/)?.[0] || null;
// A person's years, from their MusicBrainz artist. A group's (the Strauss
// family, a collective) say when it was formed, so they aren't kept.
export function lifeOf(artist) {
  if (artist?.type !== "Person") return {};
  const span = artist["life-span"] || {};
  return { born: year(span.begin), died: year(span.end), ended: span.ended === true || Boolean(span.end) };
}

// "1873–1943"; "born 1947" for someone living, or whose death has no date;
// "died 1594"; or "".
export function lifeText(life) {
  if (life?.born && life.died) return `${life.born}–${life.died}`;
  if (life?.born) return `born ${life.born}`;
  return life?.died ? `died ${life.died}` : "";
}

export const runComposerDates = (ctx, catalogue, jobs, job, deadline, interrupt) =>
  runLookup(ctx, jobs, job, { label: "Composer dates", progress: { asked: 0 }, deadline, interrupt }, async (run) => {
    const { progress } = run;
    // First who they are, for those no work's entry named: then they have
    // dates to ask for.
    for (const { id, name } of typeof ctx.mb?.query === "function" ? unidentifiedComposers(catalogue) : []) {
      await run.next();
      const mbid = await findComposer(ctx.mb, name);
      if (mbid === undefined) {
        run.failed(`MusicBrainz didn't answer for ${name}`);
        continue;
      }
      markNamed(catalogue, id, name);
      if (mbid && giveArtistId(catalogue, id, mbid, "model-names", { source: "name" })) progress.named = (progress.named || 0) + 1;
      run.answered();
    }
    const save = catalogue.db.prepare("UPDATE entity SET data=json_set(data,'$.life',json(?)) WHERE id=?");
    for (const { composer, mbid } of undatedComposers(catalogue)) {
      await run.next();
      const { value, whole } = await answered(ctx.mb, async () => {
        const artist = await ctx.resolver.getArtist(mbid);
        const missing = !artist && ctx.mb.lastResult === "missing";
        return { artist, missing, person: artist && (await ctx.resolver.person?.(artist)) };
      });
      const { artist, missing, person } = value;
      if (!whole || !(artist || missing)) {
        run.failed(`MusicBrainz didn't answer for artist ${mbid}`);
        continue;
      }
      if (person?.name) latinName(catalogue, composer, person.name);
      save.run(JSON.stringify({ checked: `${DATES_VERSION}:${mbid}`, ...lifeOf(artist) }), composer);
      progress.asked++;
      run.answered();
    }
  });
