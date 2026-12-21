import path from "node:path";
import { transaction } from "./database.js";
import { NUMBERED_SET, numberedPiece, movementTitle, splitTitle, withoutComposer } from "./auto-match.js";
import { catalogueNumber, foldedCatalogue } from "../works.js";
import { composersOf } from "./credits.js";
import { groupRecordings, ownedRecordings, reissueState } from "../search/engine.js";
import { performerNames } from "./contributors.js";

const text = (value, fallback) =>
  typeof value === "string" && value.trim() ? value.trim() : fallback;
// Pages only read. Every write path stores its resolution in
// field_resolution, so reading it avoids a write transaction per name.
export class DisplayValues {
  constructor(c) {
    this.statement = c.db.prepare(
      `SELECT a.value FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id
       WHERE f.target_id=? AND f.field=?`,
    );
  }
  resolve(id, field) {
    const row = this.statement.get(id, field);
    return { value: row ? JSON.parse(row.value) : undefined };
  }
}
const entityValue = (metadata, id, field, fallback) =>
  text(metadata.resolve(id, field).value, fallback);
const evidenceOf = (row) => JSON.parse(row.evidence);

// Core rejects a whole page whose text or movement lists run past its limits,
// and editor titles, field edits and tags can be longer. Pages are cut to fit.
const TEXT_LIMIT = 500;
const MOVEMENT_LIMIT = 200;
export function clip(value, max = TEXT_LIMIT) {
  if (typeof value !== "string" || value.length <= max) return value;
  // Never end on half a surrogate pair.
  const cut = value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "");
  return `${cut.trimEnd()}…`;
}
const fitMovement = (movement) => ({ ...movement, title: clip(movement.title) });
const fitMovements = (movements) => movements.slice(0, MOVEMENT_LIMIT).map(fitMovement);
const fitCredit = (credit) => ({ ...credit, name: clip(credit.name), instrument: clip(credit.instrument, 200) });
const fitItem = (item) => ({
  ...item,
  title: clip(item.title),
  artist: clip(item.artist),
  performer: clip(item.performer),
  album: clip(item.album),
});
function fitWork(view) {
  const { work } = view;
  return {
    ...view,
    work: {
      ...work,
      title: clip(work.title),
      nickname: clip(work.nickname),
      description: clip(work.description, 10000),
      credits: work.credits.map(fitCredit),
      movements: fitMovements(work.movements),
      collections: work.collections.map((collection) => ({ ...collection, title: clip(collection.title) })),
    },
    recordings: view.recordings.map((recording) => ({
      ...recording,
      label: clip(recording.label),
      performer: clip(recording.performer),
      recordLabel: clip(recording.recordLabel, 200),
      credits: recording.credits.map(fitCredit),
      parts: recording.parts.slice(0, MOVEMENT_LIMIT),
      releases: recording.releases.map((release) => ({ ...release, album: clip(release.album) })),
      items: recording.items.map(fitItem),
      missing: fitMovements(recording.missing),
    })),
  };
}
const fitGroup = (group) => ({
  ...group,
  title: clip(group.title),
  composer: clip(group.composer),
  items: group.items.map(fitItem),
  missing: fitMovements(group.missing),
});
const trackTitle = (evidence) =>
  text(evidence.hints?.title, path.basename(evidence.path || "Track"));

function realizationRows(c, realizationId = null, workId = null, albumId = null) {
  // Only the filters in use go into the query, so SQLite can start from the
  // album or work index instead of every realization.
  const filters = [
    [realizationId, "r.id=?"],
    [workId, "r.work_id=?"],
    [albumId, "CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?"],
  ].filter(([value]) => value !== null);
  return c.db
    .prepare(
      `SELECT r.id AS realization_id,r.work_id,r.performance_work_id,r.label AS realization_label,
        i.id AS item_id,i.movement_id,i.sequence,i.occurrence,i.segment_id,s.start_ms,s.end_ms,s.kind AS segment_kind,
        t.id AS track_link_id,t.core_id,t.file_id,t.evidence
      FROM realization r
      JOIN realization_item i ON i.realization_id=r.id
      JOIN segment s ON s.id=i.segment_id
      JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
      JOIN classification c ON c.target_id=t.id AND c.state='classical'
      ${filters.length ? `WHERE ${filters.map(([, sql]) => sql).join(" AND ")}` : ""}
      ORDER BY r.id,i.sequence,i.occurrence,i.id`,
    )
    .all(...filters.map(([value]) => value))
    .reduce((rows, row) => {
      // A track holding several movements in turn ("Theme / II. / III.") is
      // one row and is played once.
      const last = rows.at(-1);
      if (last && last.realization_id === row.realization_id && last.segment_id === row.segment_id) last.movement_ids.push(row.movement_id);
      else rows.push({ ...row, movement_ids: [row.movement_id] });
      return rows;
    }, []);
}

const words = (value) =>
  String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
// "Ludwig van Beethoven — Igor Levit" -> "Igor Levit": the composer already
// heads the work, so rows name only who plays.
function performerOf(hints) {
  const artist = text(hints?.artist, text(hints?.albumArtist, ""));
  const performers = performerNames(hints || {}, composersOf(hints || {}), words);
  return performers.length ? performers.join(", ") : artist;
}

// `workTitle` is given when this track is one of several parts of one
// movement ("Ia. Maestoso", "Ib. Allegro…"): the row names its own part.
// `ofWork`, the work's title, shortens a movement an earlier scan named with
// the track's whole title ("Sonata No.1 …, Op.45, MWV Q27, Andante").
function queueItem(metadata, row, workTitle = null, links = null, ofWork = "") {
  const evidence = evidenceOf(row);
  const movementName = (id) => {
    const name = entityValue(metadata, id, "title", trackTitle(evidence));
    return ofWork && name === trackTitle(evidence) ? movementTitle({ title: name, work: "" }, ofWork) || name : name;
  };
  return {
    id: row.item_id,
    trackId: String(row.core_id),
    fileId: String(row.file_id),
    albumId: String(evidence.albumId ?? ""),
    title: workTitle
      ? movementTitle({ title: withoutComposer(trackTitle(evidence), composersOf(evidence.hints || {})), work: evidence.hints?.work }, workTitle)
      : row.movement_ids?.length > 1
        ? row.movement_ids.map((id) => entityValue(metadata, id, "title", "")).filter(Boolean).join(" / ")
        : row.movement_id
          ? movementName(row.movement_id)
          : // On no movement of the work its title names: its own part of
            // the title ("II. Allemande"), not the work's name again.
            (ofWork && movementTitle({ title: withoutComposer(trackTitle(evidence), composersOf(evidence.hints || {})), work: evidence.hints?.work }, ofWork)) ||
            trackTitle(evidence),
    artist: text(evidence.hints?.artist, text(evidence.hints?.albumArtist, "")),
    performer: performerOf(evidence.hints),
    album: text(evidence.hints?.album, ""),
    durationMs: Number(evidence.durationMs) || null,
    startMs: row.start_ms,
    endMs: row.end_ms,
    ...(links?.length && { links }),
  };
}

// Where a playing movement leads: its work, this recording of it, its
// composers and who plays, six places at most. They travel with the track
// into the queue, so the player's menu offers them too (core "Links on
// items"). `workLabel` tells two works on one track apart.
const CLASSICAL_PAGE = "classical";
const LINK_ROLES = ["soloist", "performer", "accompanist", "conductor", "orchestra", "ensemble", "choir"];
const place = (resourceId) => ({ type: "resource", pageId: CLASSICAL_PAGE, resourceId });
const goTo = (name) => clip(`Go to ${name}`, 80);
export function itemLinks(c, metadata, { workId, realizationId, performanceId }, workLabel = "Go to Work") {
  const links = [
    { label: workLabel, link: place(`work:${workId}`) },
    { label: "Go to Recording", link: place(`recording:${realizationId}`) },
  ];
  const kindOf = c.db.prepare("SELECT kind FROM entity WHERE id=? AND deleted_at IS NULL");
  for (const credit of credits(c, metadata, workId).filter((entry) => entry.role === "composer").slice(0, 2))
    links.push({ label: goTo(credit.name), link: place(`composer:${credit.id}`) });
  const seen = new Set();
  // By role, then name: credits can share a position, and the menu must not
  // follow their random ids.
  const rank = (role) => (LINK_ROLES.indexOf(role) + 1 || LINK_ROLES.length + 1);
  const performers = (performanceId ? credits(c, metadata, performanceId) : []).sort((a, b) => rank(a.role) - rank(b.role) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  for (const credit of performers) {
    if (links.length >= 6) break;
    const kind = credit.role === "composer" || seen.has(credit.id) ? null : kindOf.get(credit.id)?.kind;
    if (kind !== "person" && kind !== "ensemble") continue;
    seen.add(credit.id);
    links.push({ label: goTo(credit.name), link: place(`${kind}:${credit.id}`) });
  }
  return links.filter((entry) => entry.link.resourceId.length <= 200);
}
const performanceOf = (c, performanceWorkId) => c.db.prepare("SELECT source_id FROM relation WHERE id=?").get(performanceWorkId)?.source_id ?? null;

export function workMovements(c, metadata, workId) {
  return c.db
    .prepare(
      `SELECT target_id,position FROM relation
       WHERE kind='movement' AND source_id=? ORDER BY position,occurrence,id`,
    )
    .all(workId)
    .map((row) => ({
      id: row.target_id,
      title: entityValue(metadata, row.target_id, "title", "Untitled movement"),
      position: row.position,
    }));
}

export function credits(c, metadata, targetId) {
  return c.db
    .prepare(
      `SELECT role,instrument,contributor_id FROM credit
       WHERE target_id=? AND state='active' ORDER BY position,id`,
    )
    .all(targetId)
    .map((row) => ({
      role: row.role,
      instrument: row.instrument,
      id: row.contributor_id,
      name: entityValue(
        metadata,
        row.contributor_id,
        "name",
        "Unknown contributor",
      ),
    }));
}

const albumPosition = (row) => {
  const hints = evidenceOf(row).hints || {};
  return (Number(hints.discNumber) || 1) * 10000 + (Number(hints.trackNumber) || 9999);
};

const ACT = /,\s*(?:act|akt|atto|acte|part|pt\.?|teil|scene|szene)\s*[ivxlc\d]+\b.*$/i;
// "Tristan und Isolde" and "Tristan und Isolde, WWV 90": the same name before
// the comma, and only one of them carries a catalogue number.
const nameBeforeComma = (title) => words(String(title).split(",")[0]);
function sameNamedWork(a, b) {
  if (a === b) return true;
  const catalogueA = foldedCatalogue(a);
  const catalogueB = foldedCatalogue(b);
  if (catalogueA && catalogueB) return catalogueA === catalogueB;
  // The shorter must be the longer cut at a comma: "Études, Book 1" and
  // "Études, Book 3" are different books.
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const name = nameBeforeComma(long);
  return name.length >= 4 && words(short) === name && long.includes(",");
}

// The same people in any order credit the same piece. One catalogue number
// is one work even when its movements credit different completers, as long
// as a composer runs through all of them.
function sameCredits(last, heading, names) {
  const these = new Set(names.map(words));
  if (last.names.length === these.size && last.names.every((name) => these.has(name))) return true;
  const shared = last.names.filter((name) => these.has(name));
  const same = shared.length > 0 && Boolean(catalogueNumber(last.title)) && catalogueNumber(last.title) === catalogueNumber(heading);
  // Later movements must share the composer every earlier one named, and
  // the heading names only those.
  if (same) {
    last.composer = last.credited.filter((name) => shared.includes(words(name))).join(", ");
    last.names = shared;
  }
  return same;
}

// Classical tracks outside every work become pieces, as Apple Music
// Classical shows a recital: neighbouring tracks of one set share a block
// headed by the set ("Études, Book 1"), and a lone piece heads itself.
const LOOSE_HEAD = /^(?:motets?|motetten|chansons?|madrigals?|madrigali|canzonas?|canzoni|songs?|lieder|dances?|airs?|ayres|carols?|hymns?|anthems?|psalms?|villancicos?)$/iu;
// "Music for Recorders" gathers anonymous pieces, but "Music for 18
// Musicians" and "Music for Strings, Percussion and Celesta" are works: only
// without a composer is it a collection.
const MUSIC_FOR = /^(?:music|works|pieces)\s+for\s+\S/iu;
const looseHead = (head, composers) => LOOSE_HEAD.test(head) || (!composers.length && MUSIC_FOR.test(head));
function pieceGroups(c, album, following) {
  const rows = c.db
    .prepare(
      `SELECT t.id AS track_link_id,t.core_id,t.file_id,t.evidence FROM track_link t
       JOIN classification c ON c.target_id=t.id AND c.state='classical'
       WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?
       AND NOT EXISTS(SELECT 1 FROM segment s WHERE s.track_link_id=t.id)`,
    )
    .all(album)
    .sort((a, b) => albumPosition(a) - albumPosition(b));
  const pieces = [];
  for (const row of rows) {
    const evidence = evidenceOf(row);
    // A WORK tag names the work outright; otherwise the title's head does.
    const workTag = text(evidence.hints?.work, "");
    const work = workTag.split(/\s*:\s*/)[0];
    const title = withoutComposer(trackTitle(evidence), composersOf(evidence.hints || {}));
    let split = splitTitle(title);
    // A genre or collection word ("Motets: Nuper rosarum flores", "Music for
    // Recorders: Bandera") gathers pieces; each piece heads itself. So does a
    // name above one ("Dreams in the Pleasure Garden: Chansons: Tant
    // doucement"): the CD it was taken from.
    if (!work && split.head) {
      const inner = splitTitle(split.tail);
      const composers = composersOf(evidence.hints || {});
      if (looseHead(split.head, composers)) split = { head: "", tail: split.tail };
      else if (inner.head && looseHead(inner.head, composers)) split = { head: "", tail: inner.tail };
    }
    const fullHead = work || split.head;
    const ownTail = work ? movementTitle({ title }, work) : split.tail;
    const taggedTail = work ? movementTitle({ title, work: workTag }, work) : ownTail;
    const fullTail = words(ownTail).endsWith(` ${words(taggedTail)}`) ? taggedTail : ownTail;
    // "24 Préludes, op. 28 no. 6 in B minor" alone is one piece of a set:
    // it heads as the set and reads as "No. 6 in B minor".
    const numbered = fullHead ? null : numberedPiece(fullTail);
    const tail = numbered?.part ?? fullTail;
    const names = composersOf(evidence.hints || {});
    // An opera is one work across its acts: "La traviata, Act II" heads as
    // "La traviata", the way Apple Music Classical shows it.
    const head = numbered?.set ?? fullHead.replace(ACT, "");
    const heading = head || tail;
    const composer = names.join(", ");
    const last = pieces.at(-1);
    const item = {
      id: `piece:${row.track_link_id}`,
      trackId: String(row.core_id),
      fileId: String(row.file_id),
      albumId: String(evidence.albumId ?? ""),
      title: tail,
      artist: text(evidence.hints?.artist, text(evidence.hints?.albumArtist, "")),
      performer: performerOf(evidence.hints),
      album: text(evidence.hints?.album, ""),
      durationMs: Number(evidence.durationMs) || null,
      startMs: 0,
      endMs: null,
      position: albumPosition(row),
    };
    // Neighbours of one work share a block, even spelled differently
    // ("Theme by Paganini, Op. 43" and "Theme of Paganini, Op. 43").
    const sameWork = last && sameNamedWork(last.title, heading);
    if (head && sameWork && sameCredits(last, heading, names) && following.get(last.next) === item.position)
      last.items.push(item);
    else
      pieces.push({ id: item.id, workId: null, title: heading, composer, names: names.map(words), credited: names, items: [item], missing: [] });
    pieces.at(-1).next = item.position;
  }
  return pieces.map(({ next, names, credited, items, ...piece }) => ({
    ...piece,
    first: items[0].position,
    items: items.map(({ position, ...item }) => item),
    movementCount: items.length,
    // Changed from the aurral-classical branch: no "Not matched to a work"
    // note, which pointed to the editor; this plugin has none.
  }));
}

// Works and pieces follow the album: by each one's first disc and track.
// Two recordings can start on the same track (one complete, one a
// fragment); the longer block comes first, then the id, so the order never
// depends on the random ids alone.
export function compareAlbumGroups(a, b) {
  return (
    a.first - b.first ||
    b.items.length - a.items.length ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export function renderAlbumPresentation(c, albumId, capabilities = {}) {
  const metadata = new DisplayValues(c);
  const album = String(albumId);
  // Filter in SQL: this runs on every album page view.
  const allRows = realizationRows(c, null, null, album);
  const grouped = new Map();
  for (const row of allRows) {
    const group = grouped.get(row.realization_id) || [];
    group.push(row);
    grouped.set(row.realization_id, group);
  }
  // A work's tracks share a block only while they sit together on the
  // album; a work that returns later gets another block there, as Apple
  // Music Classical shows Iberia twice on a recital.
  const positions = c.db
    .prepare(
      `SELECT evidence FROM track_link WHERE state='active'
       AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?`,
    )
    .all(album)
    .map(albumPosition)
    .sort((a, b) => a - b)
    .filter((position, index, all) => position !== all[index - 1]);
  const following = new Map(positions.map((position, index) => [position, positions[index + 1]]));
  const works = [...grouped.entries()].flatMap(([realizationId, rows]) => {
    const workId = rows[0].work_id;
    const movements = workMovements(c, metadata, workId);
    // Each movement's place in its work, counted from 1.
    const order = new Map(movements.map((movement, index) => [movement.id, index + 1]));
    const present = new Set(rows.flatMap((row) => row.movement_ids).filter(Boolean));
    const runs = [];
    for (const row of [...rows].sort((a, b) => albumPosition(a) - albumPosition(b))) {
      const run = runs.at(-1);
      const last = run && albumPosition(run.at(-1));
      if (run && (last === albumPosition(row) || following.get(last) === albumPosition(row))) run.push(row);
      else runs.push([row]);
    }
    // A set of independent pieces ("13 Preludes, Op. 32") an album plays
    // only a few of is no incomplete recording: its other pieces are not
    // listed as missing on the album page (the work's own page has them).
    // The collection a work belongs to subtitles it, as Apple Music Classical
    // shows "Prelude & Fugue No. 10 … · “The Well-tempered Clavier, Book 1”".
    const name = entityValue(metadata, workId, "title", "Untitled work");
    const collections = c.db.prepare("SELECT source_id FROM relation WHERE kind='collection_member' AND target_id=?").all(workId);
    const book = collections.length === 1 ? entityValue(metadata, collections[0].source_id, "title", "") : "";
    // Not when the title says it already ("Préludes, Livre I" in "Préludes").
    const title = book && !` ${words(name)} `.includes(` ${words(book)} `) ? `${name} · “${book}”` : name;
    // Nor is one excerpt (an overture, an aria) a recording of the rest.
    // Hosts that show item links get each work's places on its heading and
    // on every row.
    const links = capabilities?.itemLinks >= 1 ? itemLinks(c, metadata, { workId, realizationId, performanceId: performanceOf(c, rows[0].performance_work_id) }) : null;
    const excerpts =
      (NUMBERED_SET.test(name) && present.size * 2 < movements.length) ||
      Boolean(
        c.db
          .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work' AND json_extract(evidence,'$.albumId')=? AND json_extract(evidence,'$.excerpt')=1")
          .get(workId, album),
      );
    return runs.map((run, index) => ({
      id: index ? `${realizationId}:${index}` : realizationId,
      workId,
      title,
      composer:
        credits(c, metadata, workId).find(
          (credit) => credit.role === "composer",
        )?.name || "",
      items: run.map((row) => ({
        ...queueItem(
          metadata,
          row,
          row.movement_id && rows.filter((other) => other.movement_id === row.movement_id).length > 1
            ? entityValue(metadata, workId, "title", "")
            : null,
          links,
          name,
        ),
        movementNumbers: row.movement_ids.map((id) => order.get(id)).filter(Boolean),
      })),
      ...(links && { links }),
      missing: index || excerpts ? [] : movements.filter((movement) => !present.has(movement.id)),
      movementCount: Math.max(1, movements.length),
      first: albumPosition(run[0]),
    }));
  });
  const groups = [...works, ...pieceGroups(c, album, following)]
    .sort(compareAlbumGroups)
    .map(({ first, ...group }) => group);
  // Matched works have work pages even when each work occupies one track.
  if (!groups.some((group) => group.workId || group.items.length > 1)) return null;
  return { version: 1, albumId: album, supportsToggle: true, groups: groups.map(fitGroup) };
}

export function renderWork(c, workId, user) {
  return fitWork(workPage(c, workId, user));
}

// Everything a work's page shows, uncut: work-pages.js lays it out as an
// Aurral plugin page and fits it to Aurral's limits there.
export function workData(c, workId, user) {
  return workPage(c, workId, user);
}

function workPage(c, workId, user) {
  c.entity(workId, "work");
  const metadata = new DisplayValues(c);
  const movements = workMovements(c, metadata, workId);
  const rows = realizationRows(c, null, workId);
  const byRealization = new Map();
  for (const row of rows) {
    const current = byRealization.get(row.realization_id) || [];
    current.push(row);
    byRealization.set(row.realization_id, current);
  }
  const state = c.db
    .prepare("SELECT * FROM user_work_state WHERE user_id=? AND work_id=?")
    .get(user.id, workId);
  const recordings = recordingsOf(c, metadata, workId, movements, byRealization);
  // A pick names a realization; one heard on another release of the same
  // recording points at the entry shown for it.
  const shown = (realization) => recordings.find((r) => r.id === realization || r.releases.some((release) => release.realizationId === realization))?.id ?? realization;
  const userPick = state?.picked_realization_id ? shown(state.picked_realization_id) : null;
  const rawAdminPick = c.db
    .prepare("SELECT realization_id FROM admin_work_pick WHERE work_id=?")
    .get(workId)?.realization_id;
  const adminPick = rawAdminPick ? shown(rawAdminPick) : null;
  return {
    version: 1,
    work: {
      id: workId,
      title: entityValue(metadata, workId, "title", "Untitled work"),
      nickname: entityValue(metadata, workId, "nickname", ""),
      description: entityValue(metadata, workId, "description", ""),
      credits: credits(c, metadata, workId),
      movements,
      collections: c.db
        .prepare(
          `SELECT source_id FROM relation
           WHERE kind='collection_member' AND target_id=? ORDER BY position,id`,
        )
        .all(workId)
        .map((row) => ({
          id: row.source_id,
          title: entityValue(
            metadata,
            row.source_id,
            "title",
            "Untitled collection",
          ),
        })),
    },
    favourite: state?.favourite === 1,
    pickedRealizationId: userPick || adminPick || null,
    adminPickId: adminPick || null,
    pickScope: userPick
      ? "user"
      : adminPick
        ? "admin"
        : null,
    recordings,
  };
}

// Owned recordings of a work, one per performance: the same recording on
// several releases is one entry listing every release (search's rule:
// same MusicBrainz recordings, or the same performers with every part
// within two seconds; never two on one album). It plays from its first
// release; picks keep naming that realization.
function recordingsOf(c, metadata, workId, movements, byRealization) {
  const facts = new Map(ownedRecordings(c, undefined, undefined, { workId }).map((r) => [r.id, r]));
  const groups = groupRecordings([...byRealization.keys()].map((id) => facts.get(id)).filter(Boolean), reissueState(c));
  const grouped = new Map(groups.flatMap((group) => group.realizations.map((r) => [r.id, group])));
  const seen = new Set();
  const out = [];
  for (const [id, entries] of byRealization) {
    const group = grouped.get(id);
    if (group && seen.has(group.key)) continue;
    if (group) seen.add(group.key);
    const releases = (group?.realizations ?? [facts.get(id)].filter(Boolean)).flatMap((r) =>
      r.albums.map((albumId) => ({ albumId: String(albumId), album: r.album || "", realizationId: r.id })),
    );
    out.push(recordingEntry(c, metadata, workId, movements, id, entries, facts.get(id), releases, out.length));
  }
  // The most complete first: every movement (or the whole work in one or
  // more untitled tracks), then partial ones by how many movements they
  // have. Ties keep the order above.
  const have = (recording) =>
    recording.complete || recording.items.every((item) => !item.movementIds.length)
      ? Infinity
      : movements.length - recording.missing.length;
  return out
    .map((recording, index) => ({ recording, index, have: have(recording) }))
    .sort((a, b) => b.have - a.have || a.index - b.index)
    .map(({ recording }) => recording);
}

function recordingEntry(c, metadata, workId, movements, id, entries, fact, releases, index) {
  const present = new Set(entries.flatMap((entry) => entry.movement_ids).filter(Boolean));
  const performanceId = c.db.prepare("SELECT source_id FROM relation WHERE id=?").get(entries[0].performance_work_id)?.source_id;
  const recordingIds = c.db
    .prepare("SELECT source_id FROM relation WHERE kind='recording_performance' AND target_id=? ORDER BY source_id")
    .all(performanceId)
    .map((row) => row.source_id);
  const performers = credits(c, metadata, performanceId).filter((credit) => credit.role !== "composer");
  const first = evidenceOf(entries[0]);
  const album = text(entries[0].realization_label, text(first.hints?.album, ""));
  const artist = performers.length
    ? performers.map((credit) => credit.name).join(", ")
    : text(first.hints?.artist, text(first.hints?.albumArtist, ""));
  const items = entries.map((entry) =>
    queueItem(
      metadata,
      entry,
      entry.movement_id && entries.filter((other) => other.movement_id === entry.movement_id).length > 1
        ? entityValue(metadata, workId, "title", "")
        : null,
      null,
      entityValue(metadata, workId, "title", ""),
    ),
  );
  entries.forEach((entry, i) => (items[i].movementIds = entry.movement_ids.filter(Boolean)));
  return {
    id,
    performanceId,
    label: [artist, album].filter(Boolean).join(" · ") || `Recording ${index + 1}`,
    albumId: first.albumId == null ? null : String(first.albumId),
    recordingIds,
    credits: credits(c, metadata, performanceId),
    performer: fact?.performerNames?.join(", ") || artist,
    year: fact?.year ?? null,
    recordLabel: fact?.label || "",
    durationMs: fact?.durationMs || null,
    parts: movements.map((movement) => ({ movementId: movement.id, durationMs: fact?.parts.get(movement.id) ?? null })),
    releases,
    items,
    missing: movements.filter((movement) => !present.has(movement.id)),
    complete: movements.length === 0 || movements.every((movement) => present.has(movement.id)),
  };
}

// One change from a work page's actions (work-pages.js): `favourite`
// (`value`), `pick` and `admin-pick` (`realizationId`, or null to clear).
export function applyWorkMutation(c, change, user) {
  return transaction(c.db, () => {
    const workId = String(change?.workId || "");
    c.entity(workId, "work");
    const command = change?.command;
    const realizationId = change?.realizationId || null;
    if (realizationId) {
      const row = c.db
        .prepare("SELECT 1 FROM realization WHERE id=? AND work_id=?")
        .get(realizationId, workId);
      if (!row) throw new Error("Recording does not belong to this work");
    }
    if (command === "favourite") {
      const favourite = change.value === true ? 1 : 0;
      c.db
        .prepare(
          `INSERT INTO user_work_state(user_id,work_id,favourite,updated_at) VALUES (?,?,?,?)
           ON CONFLICT(user_id,work_id) DO UPDATE SET favourite=excluded.favourite,updated_at=excluded.updated_at`,
        )
        .run(user.id, workId, favourite, Date.now());
    } else if (command === "pick") {
      c.db
        .prepare(
          `INSERT INTO user_work_state(user_id,work_id,favourite,picked_realization_id,updated_at)
           VALUES (?,?,0,?,?) ON CONFLICT(user_id,work_id) DO UPDATE SET
           picked_realization_id=excluded.picked_realization_id,updated_at=excluded.updated_at`,
        )
        .run(user.id, workId, realizationId, Date.now());
    } else if (command === "admin-pick" && user.role === "admin") {
      if (realizationId)
        c.db
          .prepare(
            `INSERT INTO admin_work_pick VALUES (?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET
             realization_id=excluded.realization_id,actor_id=excluded.actor_id,updated_at=excluded.updated_at`,
          )
          .run(workId, realizationId, user.id, Date.now());
      else
        c.db.prepare("DELETE FROM admin_work_pick WHERE work_id=?").run(workId);
    } else if (command === "admin-pick")
      throw new Error("Only admins can set the admin pick");
    else throw new Error("Unknown work action");
    return { ok: true };
  });
}

// Core's `trackLinks` hook: the same places for Library tracks queued from
// ordinary pages. A track that plays parts of two works names both.
export function renderTrackLinks(c, trackIds) {
  const ids = [...new Set((Array.isArray(trackIds) ? trackIds : []).map(String))].filter((id) => id && id.length <= 200).slice(0, 100);
  if (!ids.length) return { version: 1, tracks: {} };
  const metadata = new DisplayValues(c);
  const rows = c.db
    .prepare(
      `SELECT DISTINCT t.core_id,r.id AS realization_id,r.work_id,r.performance_work_id,min(i.sequence) AS first
       FROM track_link t JOIN classification k ON k.target_id=t.id AND k.state='classical'
       JOIN segment s ON s.track_link_id=t.id JOIN realization_item i ON i.segment_id=s.id
       JOIN realization r ON r.id=i.realization_id JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
       WHERE t.state='active' AND CAST(t.core_id AS TEXT) IN (${ids.map(() => "?").join(",")})
       GROUP BY t.core_id,r.id ORDER BY t.core_id,min(s.start_ms),first,r.id`,
    )
    .all(...ids);
  const byTrack = new Map();
  for (const row of rows) byTrack.set(String(row.core_id), [...(byTrack.get(String(row.core_id)) || []), row]);
  const tracks = {};
  for (const [trackId, found] of byTrack) {
    // One recording of each work the track plays.
    const works = found.filter((row, at) => found.findIndex((other) => other.work_id === row.work_id) === at);
    const target = (row) => ({ workId: row.work_id, realizationId: row.realization_id, performanceId: performanceOf(c, row.performance_work_id) });
    const links =
      works.length === 1
        ? itemLinks(c, metadata, target(works[0]))
        : works.slice(0, 6).map((row) => itemLinks(c, metadata, target(row), goTo(`Work: ${entityValue(metadata, row.work_id, "title", "Untitled work")}`))[0]);
    if (links.length) tracks[trackId] = links;
  }
  return { version: 1, tracks };
}
