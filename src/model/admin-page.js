// The admin page, at `admin`: what the catalogue holds, and what its rules
// decided or left out, with the admin's overrides. The rules ask no one
// (CHANGELOG 3.1), so nothing here waits for an answer; each list is
// something an admin may want to look at, and change, only if they wish.
//
// Like a work's page, it only reads the catalogue, within the page's 5
// seconds. Its buttons change the catalogue as a work page's do: straight
// away when the catalogue allows, or by the model worker
// (admin-changes.js), and then read the album again.
import { randomUUID } from "node:crypto";
import { openForPage } from "./album-groups.js";
import { readTransaction } from "./database.js";
import fs from "node:fs/promises";
import path from "node:path";
import { PRIORITY, modelFolder, requestAlbumListing, requestScanOf } from "./album-scan.js";
import { canCrawl } from "./crawl.js";
import { resolvedName } from "./auto-match.js";
import { conductorConflicts } from "./contributors.js";
import { albumListing, readCatalogue } from "./manual-works.js";
import { IDENTIFY, RULES } from "./identify-queue.js";
import { fillTotals } from "../fill-tags.js";
import { readTrouble, unreadableRecords } from "../state-check.js";
import { clip } from "./presentation.js";
import { hostHas, workPageKey } from "./page-keys.js";
import { ALBUM_STATES } from "./admin-changes.js";
import { LIMITS, listener, pageActions, writeWorkMutation } from "./work-pages.js";

export const ADMIN_PAGE = "admin";
const RECENT = 20;

const fit = (value, max) => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : clip(trimmed, max).trim();
};
const compact = (object) =>
  Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const day = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : undefined);

// Each album's title and artist, as its tracks were read.
function albumNames(c, ids) {
  const names = new Map();
  const list = [...new Set(ids.map(String))];
  for (let at = 0; at < list.length; at += 200) {
    const part = list.slice(at, at + 200);
    const rows = c.db
      .prepare(
        `SELECT CAST(json_extract(evidence,'$.albumId') AS TEXT) AS album,
                min(json_extract(evidence,'$.album')) AS title,
                min(coalesce(json_extract(evidence,'$.hints.albumArtist'),json_extract(evidence,'$.artist'))) AS artist
         FROM track_link WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT) IN (${part.map(() => "?").join(",")})
         GROUP BY album`,
      )
      .all(...part);
    for (const row of rows) names.set(row.album, { title: row.title, artist: row.artist });
  }
  return names;
}

// Albums by their own classification: `where` filters it.
function albumStates(c, where) {
  return c.db
    .prepare(
      `SELECT json_extract(m.album_ref,'$[1]') AS albumId, k.state, k.evidence, k.updated_at AS at
       FROM classification k JOIN metadata_target m ON m.id=k.target_id
       WHERE m.album_ref IS NOT NULL AND ${where}
         AND EXISTS (SELECT 1 FROM album_source a WHERE a.album_id=json_extract(m.album_ref,'$[1]'))`,
    )
    .all()
    .map((row) => ({ ...row, albumId: String(row.albumId), trackStates: JSON.parse(row.evidence).trackStates || [] }));
}

const workTitle = (c, id) => resolvedName(c, id, "title") || resolvedName(c, id, "name");
const live = (c, id) => Boolean(c.db.prepare("SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL").get(id));
const workOfPerformance = (c, performance) =>
  c.db
    .prepare(
      `SELECT r.work_id AS id FROM relation pw JOIN realization r ON r.performance_work_id=pw.id
       WHERE pw.kind='performance_work' AND pw.source_id=? LIMIT 1`,
    )
    .get(performance)?.id ?? null;

// What a change in the audit log was, for the Decided lately list.
function recentChange(c, row, albums) {
  const data = JSON.parse(row.data || "{}");
  const work = (id) => (id && live(c, id) ? workPageKey(id) : null);
  switch (row.action) {
    case "work.merge": {
      const keep = data.into;
      const title = workTitle(c, keep);
      const dropped = workTitle(c, row.target_id);
      return {
        title,
        detail: dropped && dropped !== title ? `Took in "${dropped}", the same work under another title` : "Merged a copy of it the catalogue held twice",
        page: work(keep),
      };
    }
    case "person.merge":
      return { title: resolvedName(c, data.into, "name"), detail: "Merged two records of the same person" };
    case "person.artist_id_unpaired":
      return { title: resolvedName(c, row.target_id, "name"), detail: "Dropped a MusicBrainz artist ID that its tags gave several names at once" };
    case "identity.declined":
      return {
        title: workTitle(c, row.target_id),
        detail: `Didn't take MusicBrainz ${data.recordKind || "record"} ${String(data.recordId || "").slice(0, 8)}: ${data.heldBy ? "another record holds it" : "not sure enough"}`,
        page: work(row.target_id),
      };
    case "classification.pin":
    case "classification.unpin": {
      const album = albums.get(String(data.albumId));
      const said = { classical: "Set to classical", not_classical: "Set to not classical", rules: "Left to the rules" };
      return { title: album?.title, detail: `${said[data.state] || "Changed"} by an admin`, album: data.albumId };
    }
    case "credit.remove": {
      const id = workOfPerformance(c, row.target_id);
      return { title: id && workTitle(c, id), detail: "An admin let the tags name the conductor", page: work(id) };
    }
    default:
      return null;
  }
}

// Everything the page shows, in one read.
export function readAdmin(c) {
  const count = (sql) => c.db.prepare(sql).get().n;
  const status = {
    // Works and recordings the classical views show: on a classical track.
    ...c.db
      .prepare(
        `SELECT count(DISTINCT r.work_id) AS works, count(DISTINCT r.id) AS recordings
         FROM realization r JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
         WHERE EXISTS (SELECT 1 FROM realization_item i JOIN segment s ON s.id=i.segment_id
           JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
           JOIN classification k ON k.target_id=t.id AND k.state='classical' WHERE i.realization_id=r.id)`,
      )
      .get(),
    people: count("SELECT count(*) AS n FROM entity WHERE kind IN ('person','ensemble') AND deleted_at IS NULL"),
    albums: count("SELECT count(*) AS n FROM album_source"),
    lastRead: c.db.prepare("SELECT max(scanned_at) AS at FROM album_source").get().at,
    states: Object.fromEntries(
      c.db
        .prepare(
          `SELECT k.state, count(*) AS n FROM classification k JOIN metadata_target m ON m.id=k.target_id
           WHERE m.album_ref IS NOT NULL AND EXISTS (SELECT 1 FROM album_source a WHERE a.album_id=json_extract(m.album_ref,'$[1]'))
           GROUP BY k.state`,
        )
        .all()
        .map((row) => [row.state, row.n]),
    ),
    jobs: c.db
      .prepare("SELECT type, count(*) AS n FROM model_job WHERE state IN ('queued','running','retry') GROUP BY type")
      .all(),
  };
  const failed = c.db
    .prepare(
      `SELECT id,type,error,CAST(json_extract(input,'$.albumId') AS TEXT) AS albumId,max(created_at,lease_until,next_run_at) AS at
       FROM model_job WHERE state='failed' ORDER BY at DESC,rowid DESC`,
    )
    .all();

  // Albums with tracks the rules couldn't call.
  const undecided = albumStates(c, "k.pinned=0 AND k.state='unsure'")
    .map((album) => ({
      ...album,
      unsure: album.trackStates.filter((state) => state === "unsure").length,
      classical: album.trackStates.filter((state) => state === "classical").length,
    }))
    .filter((album) => album.unsure > 0)
    // Albums partly classical already first: most likely classical throughout.
    .sort((a, b) => (b.classical > 0) - (a.classical > 0) || b.unsure - a.unsure || Number(a.albumId) - Number(b.albumId));
  const pinned = albumStates(c, "k.pinned=1").sort((a, b) => b.at - a.at);

  // Classical tracks in no work, by album. Applause is no work, and nothing
  // to look into.
  const unplaced = c.db
    .prepare(
      `SELECT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS albumId, count(*) AS n
       FROM track_link t JOIN classification k ON k.target_id=t.id AND k.state='classical'
       WHERE t.state='active' AND NOT EXISTS (SELECT 1 FROM segment s JOIN realization_item i ON i.segment_id=s.id WHERE s.track_link_id=t.id)
       AND lower(trim(coalesce(json_extract(t.evidence,'$.hints.title'),''),' []().')) NOT IN ('applause','applaus','applaudissements','aplausos','applausi','audience applause')
       GROUP BY albumId ORDER BY n DESC, CAST(albumId AS INTEGER)`,
    )
    .all()
    .filter((row) => row.albumId != null);

  const conductors = conductorConflicts(c).map((conflict) => {
    const work = workOfPerformance(c, conflict.performance);
    return {
      ...conflict,
      work,
      title: work && workTitle(c, work),
      credited: conflict.credited.map((id) => resolvedName(c, id, "name")).filter(Boolean),
    };
  });

  const audit = c.db
    .prepare(
      `SELECT * FROM audit_event WHERE action IN ('work.merge','person.merge','person.artist_id_unpaired','identity.declined',
        'classification.pin','classification.unpin','credit.remove') ORDER BY id DESC LIMIT ?`,
    )
    .all(RECENT * 2);
  const albums = albumNames(c, [
    ...undecided.map((a) => a.albumId),
    ...pinned.map((a) => a.albumId),
    ...unplaced.slice(0, LIMITS.items).map((a) => a.albumId),
    ...audit.filter((row) => row.action.startsWith("classification.")).map((row) => String(JSON.parse(row.data).albumId)),
    ...failed.slice(0, LIMITS.items).map((job) => job.albumId).filter(Boolean),
  ]);
  // An album none of whose tracks is in the Library now is left out.
  const listed = (album) => albums.has(album.albumId);
  const recent = audit
    .map((row) => ({ ...recentChange(c, row, albums), at: row.created_at, id: row.id }))
    .filter((change) => change.title)
    .slice(0, RECENT);

  return { status, undecided: undecided.filter(listed), pinned: pinned.filter(listed), unplaced, conductors, recent, failed, albums };
}

const JOBS = {
  album_scan: "Albums to read",
  album_identify: "Albums to look up on MusicBrainz",
  album_identify_baseline: "First MusicBrainz lookups",
  library_scan: "Library reads",
  library_crawl: "Library listings",
  album_list: "Albums to list again",
  work_english: "English work names",
  composer_dates: "Composer dates",
  performer_lookup: "Performer lookups",
  work_introductions: "Work introductions",
};

// Why a job gave up, in words. Its own message where it has one.
const failure = (error) => (!error || error === "ATTEMPTS_EXHAUSTED" ? "It was cut off each time at the same place, by the plugin being turned off or restarted or by an error." : `It stopped with: ${error}`);

const albumDestination = (id) => (Number.isSafeInteger(Number(id)) && Number(id) > 0 ? { type: "album", albumId: Number(id) } : undefined);

function albumItem(data, album, detail, actions) {
  const name = data.albums.get(album.albumId);
  return compact({
    id: `album-${album.albumId}`,
    title: fit(name?.title, 200) || `Album ${album.albumId}`,
    label: fit(name?.artist, 120),
    detail: fit(detail, 300),
    destination: albumDestination(album.albumId),
    actions: actions.length ? actions : undefined,
  });
}

const more = (total, shown, what) => (total > shown ? `The first ${shown} of ${total} ${what}.` : undefined);

const troubleSection = ({ at, message }) => ({
  type: "text",
  id: "trouble",
  title: "Background work stopped",
  body: fit(`On ${day(at)}, with: ${message}`, 4000),
});
const unreadableSection = (unreadable) => ({ type: "text", id: "unreadable", title: "Records that can't be read", body: fit(unreadable.join("\n\n"), 4000) });

// Before there is a catalogue to show, or while it is being changed for a new
// version: what it waits for, and what went wrong.
function buildWaitingPage({ exists, unreadable, trouble, crawl }) {
  const waits = exists
    ? "The catalogue can't be read right now. An update may be changing its format, which takes a few minutes; open this page again then."
    : crawl
      ? "The catalogue isn't made yet. The plugin reads the Library in the background, starting within 15 minutes of being turned on; open this page again then."
      : "The catalogue isn't made yet. Without Aurral API access, which is off for this plugin, it reads only the albums someone opens. Turn on API access in the plugin's settings and it reads the whole Library.";
  return {
    header: { title: "Classical catalogue", label: "Admin" },
    sections: [unreadable.length && unreadableSection(unreadable), trouble && troubleSection(trouble), { type: "text", id: "waiting", title: "Catalogue", body: waits }].filter(Boolean),
  };
}

export function buildAdminPage(data, { actions = new Set() } = {}) {
  const can = (id) => actions.has(id);
  const { status } = data;
  const classical = status.states.classical || 0;
  const mixed = status.states.unsure || 0;
  const facts = [
    { label: "Albums read", value: String(status.albums) },
    { label: "Classical albums", value: `${classical}${mixed ? `, and ${mixed} partly classical` : ""}` },
    { label: "Works", value: String(status.works) },
    { label: "Recordings", value: String(status.recordings) },
    { label: "Performers", value: String(status.people) },
    status.lastRead && { label: "Last album read", value: day(status.lastRead) },
    ...status.jobs.map(({ type, n }) => ({ label: JOBS[type] || type, value: `${n} waiting` })),
  ].filter(Boolean);

  const sections = [{ type: "text", id: "catalogue", title: "Catalogue", items: facts }];
  if (data.trouble) sections.unshift(troubleSection(data.trouble));
  if (data.unreadable?.length)
    sections.unshift(unreadableSection(data.unreadable));

  if (data.filled?.tracks)
    sections.push({
      type: "links",
      id: "filled",
      title: "Filled-in tags",
      detail: "Blank tags the plugin filled in, from an album's menu or automatically. Undo filled-in tags in an album's menu clears that album's.",
      items: [
        compact({
          id: "filled-all",
          title: `${plural(data.filled.tags, "tag")} on ${plural(data.filled.tracks, "track")}`,
          detail: "Undo all clears them on every album and keeps any changed since.",
          actions: can("classical-fill-step") ? [{ id: "classical-fill-step", label: "Undo all", payload: { undoAll: true } }] : undefined,
        }),
      ],
    });

  if (data.undecided.length) {
    const shown = data.undecided.slice(0, LIMITS.items);
    sections.push(
      compact({
        type: "links",
        id: "undecided",
        title: "Tracks the rules couldn't decide",
        detail: fit(
          [
            "They stay out of the classical views. Choose for the whole album, or leave them.",
            more(data.undecided.length, shown.length, "albums"),
          ]
            .filter(Boolean)
            .join(" "),
          300,
        ),
        items: shown.map((album) =>
          albumItem(
            data,
            album,
            `${plural(album.unsure, "track")} of ${album.trackStates.length} undecided${album.classical ? `, ${album.classical} classical` : ""}`,
            can("classical-album-state")
              ? [
                  { id: "classical-album-state", label: "All classical", payload: { album: album.albumId, state: "classical" } },
                  { id: "classical-album-state", label: "Not classical", payload: { album: album.albumId, state: "not_classical" } },
                ]
              : [],
          ),
        ),
      }),
    );
  }

  if (data.unplaced.length) {
    const shown = data.unplaced.slice(0, LIMITS.items);
    const tracks = data.unplaced.reduce((n, row) => n + row.n, 0);
    sections.push(
      compact({
        type: "links",
        id: "unplaced",
        title: "Classical tracks in no work",
        detail: fit(
          [
            `${plural(tracks, "track")} on ${plural(data.unplaced.length, "album")}. Rescan looks them up on MusicBrainz again; Set classical work… on a track names its work by hand.`,
            more(data.unplaced.length, shown.length, "albums"),
          ]
            .filter(Boolean)
            .join(" "),
          300,
        ),
        items: shown.map((row) =>
          albumItem(
            data,
            row,
            `${plural(row.n, "track")} in no work`,
            can("classical-album-rescan") ? [{ id: "classical-album-rescan", label: "Rescan", payload: { album: row.albumId } }] : [],
          ),
        ),
      }),
    );
  }

  if (data.conductors.length) {
    const shown = data.conductors.slice(0, LIMITS.items);
    sections.push(
      compact({
        type: "links",
        id: "conductors",
        title: "Conductor differs from the tags",
        detail: fit(
          [
            "A conductor set by hand, where every track's tags name someone else. Use the tags to credit theirs instead.",
            more(data.conductors.length, shown.length, "recordings"),
          ]
            .filter(Boolean)
            .join(" "),
          300,
        ),
        items: shown.map((conflict) =>
          compact({
            id: `performance-${conflict.performance}`,
            title: fit(conflict.title, 200) || "A recording",
            detail: fit(`Tags: ${conflict.tagged} · Credited: ${conflict.credited.join(", ") || "no one"}`, 300),
            destination: conflict.work ? { type: "page", page: workPageKey(conflict.work) } : undefined,
            actions: can("classical-conductor-tags")
              ? [{ id: "classical-conductor-tags", label: "Use the tags", payload: { performance: conflict.performance } }]
              : undefined,
          }),
        ),
      }),
    );
  }

  if (data.failed?.length) {
    const shown = data.failed.slice(0, LIMITS.items);
    sections.push(
      compact({
        type: "links",
        id: "failed",
        title: "Background work that failed",
        detail: fit(
          ["Rescan tries an album again. Each goes from here once it works, or after a month.", more(data.failed.length, shown.length, "failures")].filter(Boolean).join(" "),
          300,
        ),
        items: shown.map((job) => {
          const item = job.albumId ? albumItem(data, job, failure(job.error), can("classical-album-rescan") ? [{ id: "classical-album-rescan", label: "Rescan", payload: { album: job.albumId } }] : []) : { title: JOBS[job.type] || job.type, detail: fit(failure(job.error), 300) };
          return compact({ ...item, id: `failed-${job.id}`, label: job.albumId ? fit(JOBS[job.type] || job.type, 120) : undefined, meta: day(job.at) });
        }),
      }),
    );
  }

  if (data.pinned.length) {
    const shown = data.pinned.slice(0, LIMITS.items);
    sections.push(
      compact({
        type: "links",
        id: "pinned",
        title: "Albums an admin decided",
        detail: more(data.pinned.length, shown.length, "albums"),
        items: shown.map((album) =>
          albumItem(
            data,
            album,
            album.state === "classical" ? "Classical" : album.state === "not_classical" ? "Not classical" : "Partly classical",
            can("classical-album-state")
              ? [{ id: "classical-album-state", label: "Let the rules decide", payload: { album: album.albumId, state: "rules" } }]
              : [],
          ),
        ),
      }),
    );
  }

  if (data.recent.length)
    sections.push({
      type: "links",
      id: "recent",
      title: "Decided lately",
      detail: "Changes the rules made on their own, and an admin's choices here.",
      items: data.recent.map((change) =>
        compact({
          id: `change-${change.id}`,
          title: fit(change.title, 200),
          detail: fit(change.detail, 300),
          meta: day(change.at),
          destination: change.page ? { type: "page", page: change.page } : change.album != null ? albumDestination(change.album) : undefined,
        }),
      ),
    });

  return {
    header: compact({
      title: "Classical catalogue",
      label: "Admin",
      detail: fit(`${plural(status.works, "work")} · ${plural(status.recordings, "recording")} · ${plural(classical, "classical album")}`, 400),
    }),
    sections: sections.slice(0, LIMITS.sections),
  };
}

// page({ page: "admin", user, dataFolder, hostFeatures }): for admins only;
// anyone else gets Aurral's not-found page.
export async function adminPage(input, { declared = [] } = {}) {
  if (input?.page !== ADMIN_PAGE) return null;
  if (listener(input.user).role !== "admin") return null;
  let c = null;
  let broken = null;
  try {
    c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  } catch (error) {
    broken = { at: Date.now(), message: error.message };
  }
  const [unreadable, trouble] = await Promise.all([unreadableRecords(input), readTrouble(input)]);
  if (!c) {
    const exists = await fs.access(path.join(modelFolder(input), "classical.sqlite")).then(() => true, () => false);
    return buildWaitingPage({ exists, unreadable, trouble: trouble || broken, crawl: canCrawl(input) });
  }
  let data;
  try {
    data = readTransaction(c.db, () => readAdmin(c));
  } finally {
    c.close();
  }
  Object.assign(data, { unreadable, trouble });
  data.filled = await fillTotals(input).catch(() => null);
  return buildAdminPage(data, { actions: pageActions(input, declared) });
}

// The page's buttons. An album is listed again from Aurral's API and then
// scanned, as the crawl does, since the catalogue's own listing can name
// files moved since: scanning those would take the album's tracks for gone.
// Without API access, the catalogue's listing is scanned only when every
// file in it is still there. Returns how many albums will be read again.
async function scanAlbums(input, albumIds, { lookUp = false } = {}) {
  const ctx = { dataFolder: input.dataFolder, api: input.api };
  const match = (albumId) => (lookUp ? `${IDENTIFY}:${RULES}:manual:${albumId}:${randomUUID()}` : null);
  if (canCrawl(ctx)) {
    for (const albumId of albumIds) await requestAlbumListing(ctx, albumId, { priority: PRIORITY.action, match: match(albumId) });
    return albumIds.length;
  }
  const listings = (await readCatalogue(ctx, (c) => albumIds.map((albumId) => ({ albumId, files: albumListing(c, albumId) })))) || [];
  let scanned = 0;
  for (const { albumId, files } of listings) {
    const there = await Promise.all(files.map((file) => fs.stat(file.readPath || file.path).then((stat) => stat.isFile(), () => false)));
    if (!files.length || !there.every(Boolean)) continue;
    const id = match(albumId);
    await requestScanOf(ctx, albumId, files, { priority: PRIORITY.action, force: true, ...(id && { match: id }) });
    scanned++;
  }
  return scanned;
}
const OPEN_IT = "Open the album in Aurral so the plugin reads it again, or turn on Aurral API access for the plugin.";

const albumIdOf = (payload) => {
  const id = String(payload?.album ?? "");
  if (!/^\d+$/.test(id)) throw new Error("Choose an album on the admin page");
  return id;
};

export async function adminAction(input, command, { startWorker = () => {} } = {}) {
  const user = listener(input?.user);
  if (user.role !== "admin" || !user.id) throw new Error("Only an admin can do this");
  const dataFolder = input.dataFolder;
  const done = (message, state) => ({
    message: (state === "queued" ? `${message} The catalogue is busy, so it shows in a moment.` : message).slice(0, 500),
    ...(hostHas(input, "actionResults") && { refresh: "page" }),
  });
  if (command === "album-state") {
    const albumId = albumIdOf(input.payload);
    const state = String(input.payload?.state || "");
    if (!ALBUM_STATES.includes(state)) throw new Error("Choose classical or not classical");
    const saved = await writeWorkMutation(dataFolder, { kind: "admin", command, albumId, state, user });
    const read = await scanAlbums(input, [albumId]);
    startWorker();
    const said = {
      classical: "This album's tracks are all classical now.",
      not_classical: "This album isn't classical now.",
      rules: "The rules decide this album again.",
    };
    return done(`${said[state]} ${read ? "It's read again in the background." : OPEN_IT}`, saved);
  }
  if (command === "album-rescan") {
    const albumId = albumIdOf(input.payload);
    const scanned = await scanAlbums(input, [albumId], { lookUp: true });
    if (!scanned) return done(`Its files have moved since the plugin read them. ${OPEN_IT}`);
    startWorker();
    return done("Reading the album again and looking it up on MusicBrainz, in the background.");
  }
  if (command === "conductor-tags") {
    const performanceId = String(input.payload?.performance ?? "");
    if (!performanceId) throw new Error("Choose a recording on the admin page");
    const albums =
      (await readCatalogue({ dataFolder }, (c) =>
        c.db
          .prepare(
            `SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album FROM relation pw
             JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
             JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
             WHERE pw.kind='performance_work' AND pw.source_id=?`,
          )
          .all(performanceId)
          .map((row) => row.album)
          .filter(Boolean),
      )) || [];
    const saved = await writeWorkMutation(dataFolder, { kind: "admin", command, performanceId, user });
    const read = await scanAlbums(input, albums);
    startWorker();
    return done(`The tags name this recording's conductor once its album is read again. ${read ? "That happens in the background." : OPEN_IT}`, saved);
  }
  throw new Error("Unknown admin action");
}
