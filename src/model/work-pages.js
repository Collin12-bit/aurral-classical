// Aurral's plugin pages (lklynet/aurral#3011): a work's page, at
// `works/<workId>`. Built from `workData`, the same view the catalogue keeps
// for every work, and checked against upstream's page contract
// (backend/services/plugins/pluginContract.ts): a call has 5 seconds, so it
// only reads the catalogue, and never creates or upgrades it.
//
// Favourites and picks are page actions, shown where the manifest declares
// them (`PAGE_ACTIONS` in src/page-actions.js) and the host says it has pages
// and action results.
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { openForPage } from "./album-groups.js";
import { readTransaction } from "./database.js";
import { WORK_CHANGE, modelFolder } from "./album-scan.js";
import {
  DisplayValues,
  applyWorkMutation,
  clip,
  workData,
} from "./presentation.js";
import { catalogueKeys, fold } from "../search/normalize.js";
import { applyAdminMutation } from "./admin-changes.js";
import { hasOwnedWork, readComposer, withRecordings } from "./composers.js";
import { periodName, periodsOf } from "./periods.js";
import { formOf } from "./forms.js";
import { isPerformer } from "./performers.js";
import { workFacts } from "./work-facts.js";
import { LICENCE, introductionOf } from "./introductions.js";
import {
  aboutPageKey,
  composerPageKey,
  personPageKey,
  hostHas,
  isUuid,
  parsePageKey,
  recordingPageKey,
  recordingsPageKey,
  workIdOf,
  workPageKey,
} from "./page-keys.js";

export { hostHas, parsePageKey, workIdOf, workPageKey } from "./page-keys.js";

// Upstream's limits.
export const LIMITS = {
  sections: 12,
  items: 50,
  featured: 6,
  itemTrackIds: 200,
  pageTrackIds: 1000,
  rowActions: 3,
  bytes: 512 * 1024,
};
export const SIZE = {
  itemTitle: 200,
  itemLabel: 120,
  itemDetail: 300,
  itemMeta: 120,
  headerTitle: 200,
  headerLabel: 120,
  headerDetail: 400,
  sectionTitle: 120,
  sectionDetail: 300,
  actionLabel: 40,
  body: 4000,
};
// Room left under 512 KiB for what JSON adds around the text.
const BYTES = LIMITS.bytes - 16 * 1024;

// Trimmed and cut to fit; empty text is left out, as upstream allows no
// empty strings.
export function fit(value, max) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : clip(trimmed, max).trim();
}
export const compact = (object) =>
  Object.fromEntries(
    Object.entries(object).filter(([, value]) => value !== undefined),
  );
// A contributor's part: their instrument, else their role.
const ROLES = {
  composer: "Composer",
  soloist: "Soloist",
  performer: "Performer",
  accompanist: "Accompanist",
  conductor: "Conductor",
  orchestra: "Orchestra",
  ensemble: "Ensemble",
  choir: "Choir",
  arranger: "Arranger",
};
export const part = (credit) => {
  const instrument =
    typeof credit.instrument === "string" ? credit.instrument.trim() : "";
  return instrument
    ? instrument[0].toUpperCase() + instrument.slice(1)
    : ROLES[credit.role] || "";
};
export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const words = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// A recording's tracks in movement order: by each track's first movement in
// the work, where every track has one; otherwise as the catalogue lists them.
function trackIdsOf(recording, positions) {
  const items = recording.items.map((item, index) => ({
    id: Number(item.trackId),
    at: Math.min(
      ...(item.movementIds || []).map((id) => positions.get(id) ?? Infinity),
    ),
    index,
  }));
  if (items.every((item) => Number.isFinite(item.at)))
    items.sort((a, b) => a.at - b.at || a.index - b.index);
  return [
    ...new Set(
      items
        .map((item) => item.id)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
}

// The movements a recording lacks. A track on no movement may be any of
// them, so with one of those nothing is said to be missing.
const lacking = (recording) =>
  recording.items.every((item) => item.movementIds?.length)
    ? recording.missing
    : [];

// The page's own copy of a work: everything its pages show, uncut.
export function readWork(c, workId, user) {
  if (
    !c.db
      .prepare(
        "SELECT 1 FROM entity WHERE id=? AND kind='work' AND deleted_at IS NULL",
      )
      .get(workId)
  )
    return null;
  const data = workData(c, workId, user);
  const metadata = new DisplayValues(c);
  const field = (id, name) => metadata.resolve(id, name).value;
  const list = (value) =>
    []
      .concat(value ?? [])
      .filter((entry) => typeof entry === "string" && entry.trim());
  const one = (value) => list(value)[0] || "";
  // Each contributor's MusicBrainz artist, for their portrait and page.
  const artist = c.db.prepare(
    "SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active' LIMIT 1",
  );
  const withMbid = (credits = []) =>
    credits.map((credit) => ({
      ...credit,
      mbid: artist.get(credit.id)?.record_id || "",
    }));
  const performers = new Map();
  const performs = (id) => {
    if (!performers.has(id)) performers.set(id, isPerformer(c, id));
    return performers.get(id);
  };
  // Covers come from Aurral after the read (see addPictures).
  const recordings = data.recordings.map((recording) => ({
    ...recording,
    credits: withMbid(recording.credits).map((credit) =>
      performs(credit.id) ? { ...credit, page: personPageKey(credit.id) } : credit,
    ),
    artworkUrl: null,
  }));
  const composer = data.work.credits.find((credit) => credit.role === "composer");
  // An editor's own description comes before Wikipedia's.
  const introduction = data.work.description?.trim()
    ? null
    : introductionOf(c, workId);
  return {
    ...data,
    introduction,
    work: {
      ...data.work,
      ...(introduction && { description: introduction.text }),
      // Each composer's own page, for the header and "On this recording".
      credits: withMbid(data.work.credits).map((credit) =>
        credit.role === "composer" && hasOwnedWork(c, credit.id)
          ? { ...credit, page: composerPageKey(credit.id) }
          : credit,
      ),
    },
    recordings,
    ...workFacts(data.work.title, {
      catalogue: list(field(workId, "catalogue")),
      key: one(field(workId, "key")),
      form: one(field(workId, "form")),
    }),
    date: one(field(workId, "date")),
    // The catalogue's own, else the composer's.
    period:
      one(field(workId, "period")) ||
      periodsOf((composer && readComposer(c, composer.id)) || {})
        .map(periodName)
        .join(", "),
    related: relatedWorks(c, metadata, workId, data.work.credits),
  };
}

const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The 500px thumbnail. Browsers load covers straight from the Cover Art
// Archive, and Aurral turns a 250px thumbnail link into the full-size scan
// (often 1-2 MB for a 40px row); 500px it leaves alone, at 30-100 KB.
const coverArt = (releaseGroup, release) =>
  MBID.test(releaseGroup || "")
    ? `https://coverartarchive.org/release-group/${releaseGroup.toLowerCase()}/front-500`
    : MBID.test(release || "")
      ? `https://coverartarchive.org/release/${release.toLowerCase()}/front-500`
      : null;

// Pictures from Aurral's API: each recording's cover, by its first album's
// MusicBrainz release group (or release), from the Cover Art Archive; and
// each related work's composer, as Aurral's artist pages show them. Each is
// asked once an hour, a few at a time, and the page stops waiting after
// PICTURE_WAIT_MS: a page without pictures is better than a slow one.
const PICTURE_WAIT_MS = 1500;
const PICTURE_TTL_MS = 60 * 60 * 1000;
const PICTURES_KEPT = 5000;
const pictures = new Map();

async function lookUp(api, keys, route, pick, { now, fetchImpl, signal }) {
  const found = new Map();
  const wanted = [];
  for (const key of new Set(keys)) {
    const known = pictures.get(`${route}:${key}`);
    if (known && now - known.at < PICTURE_TTL_MS) found.set(key, known.url);
    else wanted.push(key);
  }
  const ask = async (key) => {
    try {
      const response = await fetchImpl(
        `${api.url}${route}`.replace("{}", encodeURIComponent(key)),
        {
          headers: { "X-Api-Key": api.key },
          signal,
        },
      );
      if (!response.ok) {
        if (response.status === 404)
          pictures.set(`${route}:${key}`, { url: null, at: now });
        return;
      }
      const url = pick(await response.json()) || null;
      pictures.set(`${route}:${key}`, { url, at: now });
      found.set(key, url);
    } catch {
      // Timed out or unreachable: no picture this time.
    }
  };
  for (let i = 0; i < wanted.length && !signal.aborted; i += 8)
    await Promise.all(wanted.slice(i, i + 8).map(ask));
  return found;
}

const portrait = (answer) => {
  const images = (Array.isArray(answer?.images) ? answer.images : [])
    .map((image) => ({ ...image, url: image?.image || image?.url }))
    .filter(
      (image) => typeof image.url === "string" && /^https:\/\//.test(image.url),
    );
  return (images.find((image) => image.front) || images[0])?.url;
};

export async function pagePictures(
  api,
  { albums = [], composers = [] } = {},
  { now = Date.now(), fetchImpl = fetch, waitMs = PICTURE_WAIT_MS } = {},
) {
  if (!api?.url || !api?.key)
    return { covers: new Map(), portraits: new Map() };
  const options = {
    now,
    fetchImpl,
    signal: AbortSignal.timeout(waitMs),
  };
  const [covers, portraits] = await Promise.all([
    lookUp(
      api,
      albums.map(String),
      "/library/albums/{}",
      (album) => coverArt(album?.releaseGroupMbid, album?.mbid),
      options,
    ),
    lookUp(
      api,
      composers
        .filter((mbid) => MBID.test(mbid))
        .map((mbid) => mbid.toLowerCase()),
      "/artists/{}/cover",
      portrait,
      options,
    ),
  ]);
  while (pictures.size > PICTURES_KEPT)
    pictures.delete(pictures.keys().next().value);
  return { covers, portraits };
}

// Aurral's Library artists by folded name: { id, mbid }. Listed once an
// hour; the list keeps loading after a page stops waiting for it, so the
// next page has it.
const ARTISTS_TTL_MS = 60 * 60 * 1000;
let artists = { at: 0, byName: new Map(), loading: null };
export function libraryArtists(
  api,
  { now = Date.now(), fetchImpl = fetch, waitMs = PICTURE_WAIT_MS } = {},
) {
  if (now - artists.at < ARTISTS_TTL_MS) return Promise.resolve(artists.byName);
  artists.loading ??= fetchImpl(`${api.url}/library/artists`, {
    headers: { "X-Api-Key": api.key },
    signal: AbortSignal.timeout(30_000),
  })
    .then((response) =>
      response.ok
        ? response.json()
        : Promise.reject(new Error(`HTTP ${response.status}`)),
    )
    .then((list) => {
      const byName = new Map();
      for (const artist of Array.isArray(list) ? list : []) {
        const key = fold(artist?.name || artist?.artistName);
        const id = Number(artist?.id);
        if (key && Number.isSafeInteger(id) && id > 0 && !byName.has(key))
          byName.set(key, {
            id,
            mbid: MBID.test(artist?.mbid || "")
              ? artist.mbid.toLowerCase()
              : "",
          });
      }
      artists = { at: Date.now(), byName, loading: null };
      return byName;
    })
    .catch(() => {
      // Asked again in five minutes.
      artists = {
        ...artists,
        at: Date.now() - ARTISTS_TTL_MS + 5 * 60 * 1000,
        loading: null,
      };
      return artists.byName;
    });
  return Promise.race([
    artists.loading,
    new Promise((resolve) =>
      setTimeout(() => resolve(artists.byName), waitMs).unref?.(),
    ),
  ]);
}

// Covers for the first page's worth of recordings, and the pick and the open
// one wherever they fall; portraits for the related works' composers.
async function addPictures(input, data, also = [], open = null) {
  const albumOf = (recording) => {
    const id = Number(recording.releases[0]?.albumId);
    return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  };
  const shown = data.recordings.filter(
    (recording, index) => index <= LIMITS.items || also.includes(recording.id),
  );
  const albums = shown.map(albumOf).filter(Boolean);
  const composers = (data.related || [])
    .map((entry) => entry.composerMbid?.toLowerCase())
    .filter(Boolean);
  // A recording's own page: every album it's on, and who made it.
  let recording = open ? findRecording(data.recordings, open) : null;
  if (recording) {
    // Performers the catalogue has no MusicBrainz artist for, found by name
    // among Aurral's Library artists (the albums' own artists).
    const missing = recording.credits.filter((credit) => !credit.mbid);
    if (missing.length && input?.api?.url && input?.api?.key) {
      const library = await libraryArtists(input.api);
      const named = (credit) => library.get(fold(credit.name));
      const credits = recording.credits.map((credit) =>
        credit.mbid || !named(credit)
          ? credit
          : {
              ...credit,
              mbid: named(credit).mbid || "",
              artistId: named(credit).id,
            },
      );
      recording = { ...recording, credits };
      data = {
        ...data,
        recordings: data.recordings.map((entry) =>
          entry.id === recording.id ? recording : entry,
        ),
      };
    }
    albums.push(
      ...recording.releases
        .map((release) => String(release.albumId))
        .filter((id) => /^[1-9]\d*$/.test(id)),
    );
    composers.push(
      ...[
        ...data.work.credits.filter((credit) => credit.role === "composer"),
        ...recording.credits,
      ]
        .map((credit) => credit.mbid?.toLowerCase())
        .filter(Boolean),
    );
  }
  if (!albums.length && !composers.length) return data;
  const { covers, portraits } = await pagePictures(input?.api, {
    albums,
    composers,
  });
  return {
    ...data,
    covers,
    portraits,
    recordings: data.recordings.map((recording) => ({
      ...recording,
      artworkUrl: covers.get(albumOf(recording)) ?? null,
    })),
    related: (data.related || []).map((entry) => ({
      ...entry,
      portraitUrl: portraits.get(entry.composerMbid?.toLowerCase()) ?? null,
    })),
  };
}

const findRecording = (recordings, id) =>
  recordings.find(
    (entry) =>
      entry.id === id ||
      entry.releases.some((release) => release.realizationId === id),
  );

// The works of a form, by their titles or what the catalogue has for them.
const TITLES = `SELECT t.target_id AS id,t.value AS title,f.value AS form FROM
  (SELECT r.target_id,a.value FROM field_resolution r JOIN assertion a ON a.id=r.assertion_id JOIN entity e ON e.id=r.target_id AND e.kind='work' AND e.deleted_at IS NULL WHERE r.field='title') t
  LEFT JOIN (SELECT r.target_id,a.value FROM field_resolution r JOIN assertion a ON a.id=r.assertion_id WHERE r.field='form') f ON f.target_id=t.target_id`;
const parsed = (value) => {
  const read = value == null ? "" : JSON.parse(value);
  return typeof read === "string" ? read : "";
};
const formOfWork = (c, workId) => {
  const row = c.db.prepare(`${TITLES} WHERE t.target_id=?`).get(workId);
  return row ? formOf(parsed(row.title), parsed(row.form)) : "";
};
const worksOfForm = (c, form) =>
  c.db
    .prepare(TITLES)
    .all()
    .filter((row) => formOf(parsed(row.title), parsed(row.form)) === form)
    .map((row) => row.id);

// Other works you own: the composer's first, then works of the same form by
// others, each with how many recordings of it you have.
const RELATED = 4;
function relatedWorks(c, metadata, workId, credits) {
  const owned = `SELECT r.work_id AS id,count(DISTINCT r.performance_work_id) AS n FROM realization r
    JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL WHERE r.work_id!=?
    AND EXISTS(SELECT 1 FROM realization_item i JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
      JOIN classification k ON k.target_id=t.id AND k.state='classical' WHERE i.realization_id=r.id)
    AND r.work_id IN`;
  const composers = credits
    .filter((credit) => credit.role === "composer")
    .map((credit) => credit.id);
  const byComposer = composers.length
    ? c.db
        .prepare(
          `${owned} (SELECT target_id FROM credit WHERE role='composer' AND state='active' AND contributor_id IN (${composers.map(() => "?").join(",")})) GROUP BY r.work_id ORDER BY n DESC,r.work_id LIMIT ${RELATED * 4}`,
        )
        .all(workId, ...composers)
    : [];
  const form = formOfWork(c, workId);
  const byForm = form
    ? c.db
        .prepare(
          `${owned} (SELECT value FROM json_each(?))
           ${composers.length ? `AND r.work_id NOT IN (SELECT target_id FROM credit WHERE role='composer' AND state='active' AND contributor_id IN (${composers.map(() => "?").join(",")}))` : ""}
           GROUP BY r.work_id ORDER BY n DESC,r.work_id LIMIT ${RELATED * 4}`,
        )
        .all(workId, JSON.stringify(worksOfForm(c, form)), ...composers)
    : [];
  const composerOf = c.db.prepare(
    "SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active' ORDER BY position,id LIMIT 1",
  );
  const mbidOf = c.db.prepare(
    "SELECT record_id FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='artist' AND state='active' LIMIT 1",
  );
  const text = (id, name) => {
    const value = metadata.resolve(id, name).value;
    return typeof value === "string"
      ? value
      : Array.isArray(value) && typeof value[0] === "string"
        ? value[0]
        : "";
  };
  // The same work can stand twice in the catalogue (under two spellings of
  // its composer, say): one entry per title, and never this work's own.
  const seen = new Set([fold(text(workId, "title"))]);
  const pick = (rows) =>
    rows
      .map((row) => {
        const composer = composerOf.get(row.id)?.contributor_id;
        return {
          id: row.id,
          title: text(row.id, "title"),
          nickname: text(row.id, "nickname"),
          catalogue: text(row.id, "catalogue"),
          composer: composer ? text(composer, "name") : "",
          composerMbid: composer ? (mbidOf.get(composer)?.record_id ?? "") : "",
        };
      })
      .filter((work) => {
        const key = fold(work.title);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, RELATED);
  // One recording on two releases counts once, as on the work's own page.
  return withRecordings(c, [...pick(byComposer), ...pick(byForm)]).works;
}

// Yours, else the admin's, else the first complete one.
const pickedOf = ({ recordings, pickedRealizationId }) =>
  recordings.find((recording) => recording.id === pickedRealizationId) || null;
const leadOf = (data) =>
  pickedOf(data) ||
  data.recordings.find(
    (recording) => recording.complete && recording.items.length,
  ) ||
  null;

// The tracks Play on a work's page plays; [] when no recording is complete.
export function leadTrackIds(c, workId, user, reads) {
  const data = workData(c, workId, user, reads);
  const lead = leadOf(data);
  const positions = new Map(
    data.work.movements.map((movement, index) => [movement.id, index]),
  );
  return lead ? trackIdsOf(lead, positions).slice(0, LIMITS.itemTrackIds) : [];
}

// What the pages share: who wrote it, its pick, and how to name things.
function context(data, user, actions) {
  const { work, recordings } = data;
  const positions = new Map(
    work.movements.map((movement, index) => [movement.id, index]),
  );
  const composers = [
    ...new Set(
      work.credits
        .filter((credit) => credit.role === "composer")
        .map((credit) => credit.name),
    ),
  ];
  const picked = pickedOf(data);
  const lead = leadOf(data);
  const mine = data.pickScope === "user" ? data.pickedRealizationId : null;
  const action = (id, label, payload) =>
    actions.has(id)
      ? [compact({ id, label: fit(label, SIZE.actionLabel), payload })]
      : [];
  // A row's own Play, by its chevron: Aurral's play button would take the
  // place of the cover. An action's answer plays up to 200 tracks.
  const playAction = (recording) => {
    const tracks = trackIdsOf(recording, positions).length;
    return tracks > 0 && tracks <= LIMITS.itemTrackIds
      ? action("work-play", "Play", { recording: recording.id })
      : [];
  };
  const pickActions = (recording) =>
    [
      ...(mine === recording.id
        ? action("work-pick", "Clear my recording", { clear: true })
        : action("work-pick", "Make this my recording", {
            recording: recording.id,
          })),
      ...(user?.role === "admin"
        ? data.adminPickId === recording.id
          ? action("work-default", "Clear the default", { clear: true })
          : action("work-default", "Set as default", {
              recording: recording.id,
            })
        : []),
    ].slice(0, LIMITS.rowActions);
  const movements = work.movements.length;
  const partial = (recording) => {
    const missing = lacking(recording).length;
    const present = movements - missing;
    return missing && movements > 1 && present > 0
      ? `${present} of ${plural(movements, "movement")}`
      : undefined;
  };
  // A list row's meta: "2007 · 4 tracks · 26 min", and "3 of 4 movements"
  // for a partial one. Beside the chevron: on a phone Aurral puts the
  // chevron on a line of its own under the title, so it goes there with
  // these rather than alone.
  const rowMeta = (recording) => {
    const tracks = recording.items.length;
    const ms = recording.items.reduce(
      (sum, entry) => sum + (Number(entry.durationMs) || 0),
      0,
    );
    return fit(
      [
        recording.year,
        tracks && plural(tracks, "track"),
        ms >= 60_000 && `${Math.round(ms / 60_000)} min`,
        partial(recording),
      ]
        .filter(Boolean)
        .join(" · "),
      SIZE.itemMeta,
    );
  };
  const year = (recording) =>
    fit(
      [recording.year, recording.recordLabel].filter(Boolean).join(" · "),
      SIZE.itemDetail,
    ) || fit(recording.releases[0]?.album, SIZE.itemDetail);
  const performers = (recording) =>
    fit(recording.performer, SIZE.itemTitle) ||
    fit(recording.label, SIZE.itemTitle) ||
    "Unknown performers";
  return {
    work,
    recordings,
    positions,
    composers,
    picked,
    lead,
    mine,
    action,
    playAction,
    pickActions,
    partial,
    rowMeta,
    year,
    performers,
    movements,
  };
}

const headerOf = (ctx, extra = {}) =>
  compact({
    title: fit(ctx.work.title, SIZE.headerTitle) || "Untitled work",
    label: fit(ctx.composers.join(", "), SIZE.headerLabel),
    ...extra,
  });

// Drops what runs past 512 KiB, from the end of the named section.
function fitBytes(page, sectionId) {
  const list = page.sections.find((section) => section.id === sectionId);
  while (list?.items?.length && Buffer.byteLength(JSON.stringify(page)) > BYTES)
    list.items.pop();
  return page;
}

// The start of a description: its first paragraph, cut at a sentence.
const EXCERPT = 280;
export function excerpt(text) {
  const first = String(text || "")
    .trim()
    .split(/\n\s*\n/)[0]
    .replace(/\s+/g, " ");
  if (first.length <= EXCERPT)
    return { text: first, cut: first.length < String(text).trim().length };
  const sentence = first.slice(0, EXCERPT).match(/^.*[.!?](?=\s)/)?.[0];
  return {
    text: sentence && sentence.length > 80 ? sentence : clip(first, EXCERPT),
    cut: true,
  };
}

// The work's page: its pick, a few of your recordings, its description and
// related works. Buttons live on each recording's own page.
const SHORT_LIST = 6;
export function buildWorkPage(data, user, { actions = new Set() } = {}) {
  const ctx = context(data, user, actions);
  const { work, recordings, picked, lead, positions } = ctx;
  const titled = catalogueKeys(work.title).map(({ key }) => key);
  const catalogue = data.catalogue?.find(
    (number) =>
      !` ${words(work.title)} `.includes(` ${words(number)} `) &&
      !catalogueKeys(number).some(({ key }) => titled.includes(key)),
  );
  // The (first) composer's page.
  const composerPage = work.credits.find((credit) => credit.page)?.page;
  const header = headerOf(ctx, {
    detail: fit(
      [
        work.nickname &&
          !words(work.title).includes(words(work.nickname)) &&
          `“${work.nickname}”`,
        catalogue,
        fit(data.date, 40),
        ctx.movements > 1 ? plural(ctx.movements, "movement") : null,
      ]
        .filter(Boolean)
        .join(" · "),
      SIZE.headerDetail,
    ),
    destination: composerPage
      ? { type: "page", page: composerPage }
      : undefined,
    trackIds: lead
      ? trackIdsOf(lead, positions).slice(0, LIMITS.itemTrackIds)
      : undefined,
    actions: data.favourite
      ? ctx.action("work-unfavourite", "Remove from favourites")
      : ctx.action("work-favourite", "Add to favourites"),
  });
  if (!header.trackIds?.length) delete header.trackIds;
  if (!header.actions?.length) delete header.actions;
  const sections = [];

  if (work.description?.trim()) {
    const { text, cut } = excerpt(work.description);
    // Wikipedia's licence asks for credit beside its text; About has the
    // link to the article.
    const more = (cut || data.introduction) && aboutPageKey(work.id);
    sections.push(
      compact({
        type: "text",
        id: "about",
        detail: data.introduction ? `From Wikipedia, ${LICENCE}` : undefined,
        body: fit(text, SIZE.body),
        more: more
          ? { label: "More", destination: { type: "page", page: more } }
          : undefined,
      }),
    );
  }

  // Every track ID counts once against the page's 1,000; a recording past
  // them still links to its own page, where it plays.
  const used = new Set(header.trackIds || []);
  const playable = (ids) => {
    if (!ids.length || ids.length > LIMITS.itemTrackIds) return undefined;
    if (
      ids.filter((id) => !used.has(id)).length + used.size >
      LIMITS.pageTrackIds
    )
      return undefined;
    ids.forEach((id) => used.add(id));
    return ids;
  };
  const item = (recording, extra = {}) => {
    const page = recordingPageKey(work.id, recording.id);
    return compact({
      id: recording.id,
      title: ctx.performers(recording),
      detail: ctx.year(recording),
      meta: ctx.partial(recording),
      artworkUrl: recording.artworkUrl,
      trackIds: playable(trackIdsOf(recording, positions)),
      destination: page ? { type: "page", page } : undefined,
      ...extra,
    });
  };

  // A row as Apple Music Classical lists recordings: the cover, who plays
  // it, "2007 · 4 tracks · 26 min", Play, and a chevron to its own page.
  const row = (recording) => {
    const buttons = ctx.playAction(recording);
    return compact({
      ...item(recording),
      trackIds: undefined,
      detail: undefined,
      meta: ctx.rowMeta(recording),
      actions: buttons.length ? buttons : undefined,
    });
  };

  if (picked) {
    sections.push({
      type: "featured",
      id: "pick",
      items: [
        item(picked, {
          label:
            data.pickScope === "user" ? "Your recording" : "Household pick",
        }),
      ],
    });
  }

  const others = recordings.filter((recording) => recording !== picked);
  if (others.length) {
    const shown = others.slice(0, SHORT_LIST);
    const all = recordingsPageKey(work.id);
    sections.push(
      compact({
        type: "recordings",
        id: "recordings",
        title: "In your Library",
        items: shown.map((recording) => row(recording)),
        more:
          others.length > shown.length && all
            ? {
                label: `See all ${recordings.length}`,
                destination: { type: "page", page: all },
              }
            : undefined,
      }),
    );
  }

  // Rows like the recordings above: the composer's portrait, the work and
  // its composer, and how many recordings of it you have by the chevron.
  const related = (data.related || []).flatMap((entry) => {
    const page = workPageKey(entry.id);
    const title = fit(entry.title, SIZE.itemTitle);
    if (!page || !title) return [];
    return [
      compact({
        id: entry.id,
        title,
        detail: fit(entry.composer, SIZE.itemDetail),
        meta: plural(entry.recordings, "recording"),
        artworkUrl: entry.portraitUrl || undefined,
        destination: { type: "page", page },
      }),
    ];
  });
  if (related.length)
    sections.push({
      type: "links",
      id: "related",
      title: "Related works",
      items: related,
    });

  return { header, sections: sections.slice(0, LIMITS.sections) };
}

// Every recording you own, in rows like the work page's: the cover, who
// plays it, "2007 · 4 tracks · 26 min" and a chevron to its own page, where
// it plays (a row with tracks would show a play button in place of its
// cover). Your recording and the household pick are named above theirs.
export function buildRecordingsPage(data, user, { actions = new Set() } = {}) {
  const ctx = context(data, user, actions);
  const { work, recordings, picked } = ctx;
  const rows = [];
  // The pick first, then the rest as the catalogue lists them, while they fit.
  for (const recording of picked
    ? [picked, ...recordings.filter((entry) => entry !== picked)]
    : recordings) {
    if (rows.length >= LIMITS.items) break;
    const page = recordingPageKey(work.id, recording.id);
    const buttons = [
      ...ctx.playAction(recording),
      ...ctx.pickActions(recording),
    ].slice(0, LIMITS.rowActions);
    rows.push(
      compact({
        id: recording.id,
        label:
          ctx.mine === recording.id
            ? "Your recording"
            : data.adminPickId === recording.id
              ? "Household pick"
              : undefined,
        title: ctx.performers(recording),
        meta: ctx.rowMeta(recording),
        artworkUrl: recording.artworkUrl,
        destination: page ? { type: "page", page } : undefined,
        actions: buttons.length ? buttons : undefined,
      }),
    );
  }
  const back = workPageKey(work.id);
  const page = {
    header: headerOf(ctx, {
      detail: plural(recordings.length, "recording") + " in your Library",
      destination: back ? { type: "page", page: back } : undefined,
    }),
    sections: [
      compact({
        type: "recordings",
        id: "recordings",
        title: "Recordings",
        items: rows,
      }),
    ],
  };
  fitBytes(page, "recordings");
  const left = recordings.length - page.sections[0].items.length;
  if (left > 0)
    page.sections[0].detail = fit(
      `Showing ${page.sections[0].items.length} of ${recordings.length}; ${left} more didn't fit on one page.`,
      SIZE.sectionDetail,
    );
  return page;
}

// One recording: its tracks in movement order, its albums, and its picks.
export function buildRecordingPage(
  data,
  user,
  recordingId,
  { actions = new Set() } = {},
) {
  const ctx = context(data, user, actions);
  const { work, positions } = ctx;
  const recording = findRecording(ctx.recordings, recordingId);
  if (!recording) return null;
  const ids = trackIdsOf(recording, positions);
  const covers = data.covers || new Map();
  const portraits = data.portraits || new Map();
  // As Apple Music Classical heads a recording: the composer, the work, who
  // plays it and when.
  const marks = [
    ctx.performers(recording),
    recording.year,
    ctx.mine === recording.id
      ? "Your recording"
      : data.adminPickId === recording.id
        ? "Household pick"
        : null,
    ctx.partial(recording),
  ].filter(Boolean);
  const back = workPageKey(work.id);
  const header = compact({
    label: fit(ctx.composers.join(", "), SIZE.headerLabel),
    title: fit(work.title, SIZE.itemTitle) || "Untitled work",
    detail: fit(marks.join(" · "), SIZE.headerDetail),
    artworkUrl: recording.artworkUrl,
    destination: back ? { type: "page", page: back } : undefined,
    trackIds: ids.length ? ids.slice(0, LIMITS.itemTrackIds) : undefined,
  });
  const buttons = ctx.pickActions(recording);
  if (buttons.length) header.actions = buttons;
  // Each track on its own, so any movement plays alone.
  const order = new Map(ids.map((id, index) => [id, index]));
  const items = [...recording.items]
    .filter((entry) => order.has(Number(entry.trackId)))
    .sort((a, b) => order.get(Number(a.trackId)) - order.get(Number(b.trackId)))
    .filter(
      (entry, index, all) =>
        all.findIndex((other) => other.trackId === entry.trackId) === index,
    );
  // Tracks no movement is named for that all carry one title (a box set
  // titling each movement with the symphony alone) are its parts, in order.
  const unnamed = items.filter((entry) => !entry.movementIds?.length);
  const sameTitle = (entry) =>
    unnamed.filter((other) => fold(other.title || "") === fold(entry.title || "")).length > 1;
  const partOf = (entry) =>
    !entry.movementIds?.length && sameTitle(entry)
      ? `Part ${unnamed.filter((other) => fold(other.title || "") === fold(entry.title || "")).indexOf(entry) + 1}`
      : null;
  const tracks = items.slice(0, LIMITS.items).map((entry, index) =>
    compact({
      id: String(entry.trackId),
      title: partOf(entry) || fit(entry.title, SIZE.itemTitle) || `Track ${index + 1}`,
      trackIds: [Number(entry.trackId)],
    }),
  );
  const lacks = lacking(recording);
  const missing = lacks.length
    ? fit(
        `Missing ${lacks.map((movement) => movement.title).join(", ")}`,
        SIZE.sectionDetail,
      )
    : undefined;
  // The facts under the movements: when, how long, and on which label.
  const ms = items.reduce(
    (sum, entry) => sum + (Number(entry.durationMs) || 0),
    0,
  );
  const facts = [
    ["Released", recording.year ? String(recording.year) : ""],
    [
      "Length",
      [
        items.length && plural(items.length, "track"),
        ms >= 60_000 && plural(Math.round(ms / 60_000), "minute"),
      ]
        .filter(Boolean)
        .join(", "),
    ],
    ["Label", recording.recordLabel],
  ].flatMap(([label, value]) =>
    fit(value, 500) ? [{ label, value: fit(value, 500) }] : [],
  );
  // From the album: its cover, its name, and the year beside the chevron
  // (on a phone Aurral puts the chevron on a line of its own).
  const albums = [
    ...new Map(
      recording.releases.map((release) => [release.albumId, release]),
    ).values(),
  ]
    .slice(0, LIMITS.items)
    .flatMap((release) => {
      const album = Number(release.albumId);
      return Number.isSafeInteger(album) && album > 0
        ? [
            compact({
              id: `album-${album}`,
              title: fit(release.album, SIZE.itemTitle) || "Album",
              meta: recording.year ? String(recording.year) : undefined,
              artworkUrl: covers.get(String(album)) || undefined,
              destination: { type: "album", albumId: album },
            }),
          ]
        : [];
    });
  // On this recording: the composer, then who plays it, each with their
  // portrait and their part beside the chevron. Each opens their page here, or
  // without one their artist page.
  const people = [
    ...work.credits.filter((credit) => credit.role === "composer"),
    ...recording.credits.filter((credit) => credit.role !== "composer"),
  ]
    .filter(
      (credit, index, all) =>
        all.findIndex(
          (other) => other.id === credit.id && other.role === credit.role,
        ) === index,
    )
    .slice(0, LIMITS.items)
    .map((credit) => {
      const mbid = MBID.test(credit.mbid || "")
        ? credit.mbid.toLowerCase()
        : "";
      return compact({
        id: `${credit.role}-${credit.id}`,
        title: fit(credit.name, SIZE.itemTitle) || "Unknown",
        meta: fit(part(credit), SIZE.itemMeta),
        artworkUrl: (mbid && portraits.get(mbid)) || undefined,
        destination: credit.page
          ? { type: "page", page: credit.page }
          : mbid
            ? { type: "artist", mbid }
            : credit.artistId
              ? { type: "artist", artistId: credit.artistId }
              : undefined,
      });
    });
  const sections = [
    compact({
      type: "recordings",
      id: "tracks",
      title: "Movements",
      detail: missing,
      items: tracks,
    }),
    ...(facts.length ? [{ type: "text", id: "facts", items: facts }] : []),
    ...(albums.length
      ? [
          {
            type: "links",
            id: "albums",
            title: "From the album",
            items: albums,
          },
        ]
      : []),
    ...(people.length
      ? [
          {
            type: "links",
            id: "people",
            title: "On this recording",
            items: people,
          },
        ]
      : []),
  ];
  return fitBytes({ header, sections }, "tracks");
}

// The work's description and what the catalogue knows of it.
export function buildAboutPage(data, user) {
  const ctx = context(data, user, new Set());
  const { work } = ctx;
  const { introduction } = data;
  const facts = [
    ["Catalogue", data.catalogue?.join(", ")],
    ["Composed", data.date],
    ["Key", data.key],
    ["Form", data.form],
    ["Period", data.period],
    ["Movements", ctx.movements > 1 ? String(ctx.movements) : ""],
    ["Text", introduction && `The opening of “${introduction.title}” on Wikipedia, by its contributors`],
    ["Licence", introduction && `${LICENCE} (creativecommons.org/licenses/by-sa/4.0)`],
  ].flatMap(([label, value]) =>
    fit(value, 500) ? [{ label, value: fit(value, 500) }] : [],
  );
  const back = workPageKey(work.id);
  return {
    header: headerOf(ctx, {
      destination: back ? { type: "page", page: back } : undefined,
    }),
    sections: [
      compact({
        type: "text",
        id: "about",
        more: introduction
          ? {
              label: "Read on Wikipedia",
              destination: { type: "url", url: introduction.url },
            }
          : undefined,
        body: fit(work.description, SIZE.body),
        items: facts.length ? facts : undefined,
      }),
    ].filter((section) => section.body || section.items),
  };
}

// The page actions this call can show: declared in the manifest, and a host
// that has pages and reads action results.
export function pageActions(input, declared) {
  return hostHas(input, "pages") && hostHas(input, "actionResults")
    ? new Set(declared)
    : new Set();
}

export const listener = (user) => ({
  id: Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : 0,
  role: user?.role === "admin" ? "admin" : "user",
});

// page({ page, user, dataFolder, hostFeatures }): one of a work's pages, or
// null for any page this plugin doesn't have.
export async function workPage(input, { declared = [] } = {}) {
  const key = parsePageKey(input?.page);
  if (!key?.workId) return null;
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  if (!c) return null;
  const user = listener(input.user);
  const actions = pageActions(input, declared);
  let data;
  try {
    data = readTransaction(c.db, () => readWork(c, key.workId, user));
  } finally {
    c.close();
  }
  if (!data) return null;
  if (key.view === "about")
    return data.work.description?.trim() ? buildAboutPage(data, user) : null;
  data = await addPictures(
    input,
    data,
    [data.pickedRealizationId, key.recordingId],
    key.view === "recording" ? key.recordingId : null,
  );
  if (key.view === "recordings")
    return buildRecordingsPage(data, user, { actions });
  if (key.view === "recording")
    return buildRecordingPage(data, user, key.recordingId, { actions });
  return buildWorkPage(data, user, { actions });
}

// Favourites and picks.
//
// The model worker holds the catalogue's write lock for seconds at a time
// while it scans. A write from this thread waits at most a quarter second at
// a time, between which this thread is free; after WRITE_WAIT_MS it leaves
// the change for the worker, which applies it between its jobs.
const WRITE_WAIT_MS = 4000;
const TRY_MS = 250;
const busy = (error) =>
  /SQLITE_BUSY|database is locked/i.test(
    `${error?.code || ""} ${error?.message || ""}`,
  );
const requestsFolder = (dataFolder) =>
  path.join(modelFolder({ dataFolder }), "requests");
const PREFIX = WORK_CHANGE;
// A work page's change, or one from the admin page (admin-changes.js).
const applyChange = (c, change) =>
  change?.kind === "admin"
    ? applyAdminMutation(c, change, change.user)
    : applyWorkMutation(c, change, change.user);

async function pending(dataFolder) {
  const names = await fs.readdir(requestsFolder(dataFolder)).catch(() => []);
  return names.some(
    (name) =>
      name.startsWith(PREFIX) &&
      (name.endsWith(".json") || name.endsWith(".claim")),
  );
}

let queued = 0;
async function queueMutation(dataFolder, change) {
  const folder = requestsFolder(dataFolder);
  await fs.mkdir(folder, { recursive: true });
  // Named by time, so the worker applies them in the order they were made:
  // in microseconds, then by a count, as several can come in one millisecond.
  const at = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  const file = path.join(
    folder,
    `${PREFIX}${String(at).padStart(18, "0")}-${String(++queued).padStart(9, "0")}-${randomUUID()}.json`,
  );
  const staged = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(staged, JSON.stringify(change));
  await fs.rename(staged, file);
}

// Applies one change now if the catalogue lets it within WRITE_WAIT_MS.
// Returns "saved", "queued" (the worker applies it), or throws.
export async function writeWorkMutation(
  dataFolder,
  change,
  { waitMs = WRITE_WAIT_MS, tryMs = TRY_MS } = {},
) {
  // Changes already left for the worker go first.
  if (await pending(dataFolder)) {
    await queueMutation(dataFolder, change);
    return "queued";
  }
  const c = await openForPage(modelFolder({ dataFolder }), {
    busyTimeoutMs: tryMs,
  });
  if (!c)
    throw new Error(
      "The classical catalogue isn't ready yet. Try again once it has read your Library.",
    );
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      try {
        applyChange(c, change);
        return "saved";
      } catch (error) {
        if (!busy(error)) throw error;
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, tryMs));
      }
    }
  } finally {
    c.close();
  }
  await queueMutation(dataFolder, change);
  return "queued";
}

// The model worker: applies the changes left for it, oldest first. A claim
// a stopped worker left is applied again; each change sets a value, so
// applying one twice changes nothing.
export async function applyQueuedMutations(ctx, catalogue) {
  const folder = requestsFolder(ctx.dataFolder);
  const names = (await fs.readdir(folder).catch(() => []))
    .filter(
      (name) =>
        name.startsWith(PREFIX) &&
        (name.endsWith(".json") || name.endsWith(".claim")),
    )
    .sort();
  let applied = 0;
  for (const name of names) {
    const file = path.join(folder, name);
    const claim = name.endsWith(".claim")
      ? file
      : `${file}.${randomUUID()}.claim`;
    if (
      claim !== file &&
      !(await fs.rename(file, claim).then(
        () => true,
        () => false,
      ))
    )
      continue;
    try {
      const change = JSON.parse(await fs.readFile(claim, "utf8"));
      applyChange(catalogue, change);
      applied++;
    } catch (error) {
      ctx.log?.(`Classical work change skipped: ${error.message}`);
    }
    await fs.rm(claim, { force: true });
  }
  return applied;
}

const MESSAGES = {
  favourite: (value) =>
    value ? "Added to your favourites" : "Removed from your favourites",
  pick: (value) =>
    value
      ? "This is now your recording of this work"
      : "Cleared your recording",
  "admin-pick": (value) =>
    value
      ? "This is now the default recording for everyone"
      : "Cleared the default recording",
};

// actions["work-play"]({ page, payload }): plays one recording of the page's
// work, or on a performer's page of the row's, in movement order. It only
// reads the catalogue.
export async function playRecording(input) {
  const ofRow = parsePageKey(input?.page)?.personId && input.payload?.work;
  const workId = workIdOf(input?.page) || (isUuid(ofRow) ? ofRow : null);
  if (!workId) throw new Error("This works only on a work's or performer's page");
  const id = String(input.payload?.recording || "");
  if (!isUuid(id)) throw new Error("Choose a recording on the work's page");
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  if (!c)
    return {
      message:
        "The classical catalogue isn't ready. Try again in a few minutes.",
    };
  let data;
  try {
    data = readTransaction(c.db, () =>
      readWork(c, workId, listener(input.user)),
    );
  } finally {
    c.close();
  }
  const recording = data && findRecording(data.recordings, id);
  const positions = new Map(
    data?.work.movements.map((movement, index) => [movement.id, index]),
  );
  const trackIds = recording
    ? trackIdsOf(recording, positions).slice(0, LIMITS.itemTrackIds)
    : [];
  if (!trackIds.length)
    return {
      message: "That recording isn't in your Library any more.",
      refresh: "page",
    };
  return {
    playback: {
      mode: "play",
      trackIds,
      label: fit(data.work.title, SIZE.itemTitle) || "Untitled work",
    },
  };
}

// actions.<id>({ page, payload, user }): one change to the listener's
// favourite or pick, or the admin's default.
export async function workAction(
  input,
  command,
  value,
  { startWorker = () => {} } = {},
) {
  const workId = workIdOf(input?.page);
  if (!workId) throw new Error("This works only on a work's page");
  const user = listener(input.user);
  if (!user.id) throw new Error("Aurral didn't say who is listening");
  if (command === "admin-pick" && user.role !== "admin")
    throw new Error("Only an admin can set the default recording");
  const recording =
    value === true && command !== "favourite"
      ? String(input.payload?.recording || "")
      : null;
  if (value === true && command !== "favourite" && !isUuid(recording))
    throw new Error("Choose a recording on the work's page");
  const change = {
    workId,
    command,
    value: value === true,
    realizationId: recording,
    user,
  };
  const state = await writeWorkMutation(input.dataFolder, change);
  if (state === "queued") startWorker();
  const message = MESSAGES[command](value === true);
  return {
    message:
      state === "queued"
        ? `${message}. The catalogue is busy, so it shows in a moment.`
        : message,
    ...(hostHas(input, "actionResults") && { refresh: "page" }),
  };
}
