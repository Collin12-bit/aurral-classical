// Aurral's plugin pages (lklynet/aurral#3011): a work's page, at
// `works/<workId>`. Built from `workData`, the same view the catalogue keeps
// for every work, and checked against upstream's page contract
// (backend/services/plugins/pluginContract.ts): a call has 5 seconds, so it
// only reads the catalogue, and never creates or upgrades it.
//
// Favourites and picks are page actions. Aurral 3.4.x rejects a manifest that
// declares an action with `target: "page"`, so they show only where the
// manifest declares them (`PAGE_ACTIONS` in src/page-actions.js) and the host
// says it has pages and action results.
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { openForPage } from "./album-groups.js";
import { readTransaction } from "./database.js";
import { WORK_CHANGE, modelFolder } from "./album-scan.js";
import { DisplayValues, applyWorkMutation, clip, workData } from "./presentation.js";
import { hostHas, isUuid, workIdOf } from "./page-keys.js";

export { hostHas, workIdOf, workPageKey } from "./page-keys.js";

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
const SIZE = { itemTitle: 200, itemLabel: 120, itemDetail: 300, itemMeta: 120, headerTitle: 200, headerLabel: 120, headerDetail: 400, sectionTitle: 120, sectionDetail: 300, actionLabel: 40, body: 4000 };
// Room left under 512 KiB for what JSON adds around the text.
const BYTES = LIMITS.bytes - 16 * 1024;

// Trimmed and cut to fit; empty text is left out, as upstream allows no
// empty strings.
function fit(value, max) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : clip(trimmed, max).trim();
}
const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
const words = (value) =>
  String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// A recording's tracks in movement order: by each track's first movement in
// the work, where every track has one; otherwise as the catalogue lists them.
function trackIdsOf(recording, positions) {
  const items = recording.items.map((item, index) => ({
    id: Number(item.trackId),
    at: Math.min(...(item.movementIds || []).map((id) => positions.get(id) ?? Infinity)),
    index,
  }));
  if (items.every((item) => Number.isFinite(item.at))) items.sort((a, b) => a.at - b.at || a.index - b.index);
  return [...new Set(items.map((item) => item.id).filter((id) => Number.isSafeInteger(id) && id > 0))];
}

// The page's own copy of a work: everything it shows, uncut.
export function readWork(c, workId, user) {
  if (!c.db.prepare("SELECT 1 FROM entity WHERE id=? AND kind='work' AND deleted_at IS NULL").get(workId)) return null;
  const data = workData(c, workId, user);
  const catalogue = new DisplayValues(c).resolve(workId, "catalogue").value;
  return { ...data, catalogue: [].concat(catalogue ?? []).filter((value) => typeof value === "string" && value.trim()) };
}

// The work's page. `actions` is the set of page actions this host can run
// for this plugin; none on hosts that can't.
export function buildWorkPage(data, user, { actions = new Set() } = {}) {
  const { work, recordings } = data;
  const admin = user?.role === "admin";
  const positions = new Map(work.movements.map((movement, index) => [movement.id, index]));
  const composers = [...new Set(work.credits.filter((credit) => credit.role === "composer").map((credit) => credit.name))];
  const catalogue = data.catalogue.find((number) => !` ${words(work.title)} `.includes(` ${words(number)} `));
  const movements = work.movements.length;

  // Yours, else the admin's, else the first complete one.
  const picked = recordings.find((recording) => recording.id === data.pickedRealizationId) || null;
  const lead = picked || recordings.find((recording) => recording.complete && recording.items.length) || null;
  const mine = data.pickScope === "user" ? data.pickedRealizationId : null;

  const action = (id, label, payload) => (actions.has(id) ? [compact({ id, label: fit(label, SIZE.actionLabel), payload })] : []);
  const recordingActions = (recording) =>
    [
      ...(mine === recording.id ? action("work-unpick", "Clear my recording") : action("work-pick", "Make this my recording", { recording: recording.id })),
      ...(admin ? (data.adminPickId === recording.id ? action("work-undefault", "Clear the default") : action("work-default", "Set as default", { recording: recording.id })) : []),
    ].slice(0, LIMITS.rowActions);

  const item = (recording, trackIds) => {
    const present = movements - recording.missing.length;
    const marks = [
      !recording.complete && movements > 1 && present > 0 ? `${present} of ${plural(movements, "movement")}` : null,
      mine === recording.id ? "Your recording" : data.adminPickId === recording.id ? "Default" : null,
    ].filter(Boolean);
    const album = Number(recording.albumId);
    const rowActions = recordingActions(recording);
    return compact({
      id: recording.id,
      title: fit(recording.performer, SIZE.itemTitle) || fit(recording.label, SIZE.itemTitle) || "Unknown performers",
      detail: fit([recording.year, recording.recordLabel].filter(Boolean).join(" · "), SIZE.itemDetail) || fit(recording.releases[0]?.album, SIZE.itemDetail),
      meta: fit(marks.join(" · "), SIZE.itemMeta),
      trackIds: trackIds.length ? trackIds : undefined,
      destination: Number.isSafeInteger(album) && album > 0 ? { type: "album", albumId: album } : undefined,
      actions: rowActions.length ? rowActions : undefined,
    });
  };

  const header = compact({
    title: fit(work.title, SIZE.headerTitle) || "Untitled work",
    label: fit(composers.join(", "), SIZE.headerLabel),
    detail: fit([work.nickname && `“${work.nickname}”`, catalogue, movements > 1 ? plural(movements, "movement") : null].filter(Boolean).join(" · "), SIZE.headerDetail),
    trackIds: lead ? trackIdsOf(lead, positions).slice(0, LIMITS.itemTrackIds) : undefined,
    actions: data.favourite ? action("work-unfavourite", "Remove from favourites") : action("work-favourite", "Add to favourites"),
  });
  if (!header.trackIds?.length) delete header.trackIds;
  if (!header.actions.length) delete header.actions;

  // Every track ID counts once against the page's 1,000.
  const used = new Set(header.trackIds || []);
  const fits = (ids) => [...ids].filter((id) => !used.has(id)).length + used.size <= LIMITS.pageTrackIds;
  const sections = [];

  if (picked) {
    const ids = trackIdsOf(picked, positions).slice(0, LIMITS.itemTrackIds);
    if (fits(ids)) {
      ids.forEach((id) => used.add(id));
      sections.push({ type: "featured", id: "featured", title: data.pickScope === "user" ? "Your recording" : "Default recording", items: [item(picked, ids)] });
    }
  }

  // The pick first, then the rest as the catalogue lists them, while they fit.
  const ordered = picked ? [picked, ...recordings.filter((recording) => recording !== picked)] : recordings;
  const rows = [];
  for (const recording of ordered) {
    if (rows.length >= LIMITS.items) break;
    const ids = trackIdsOf(recording, positions);
    // A recording past 200 tracks, or past the page's 1,000, is left out
    // rather than shown as one that won't play.
    if (ids.length > LIMITS.itemTrackIds || !fits(ids)) continue;
    ids.forEach((id) => used.add(id));
    rows.push(item(recording, ids));
  }
  if (recordings.length) {
    const left = recordings.length - rows.length;
    sections.push(compact({
      type: "recordings",
      id: "recordings",
      title: "Recordings in your Library",
      detail: left > 0 ? fit(`Showing ${rows.length} of ${recordings.length} recordings; ${left} more didn't fit on one page.`, SIZE.sectionDetail) : undefined,
      items: rows,
    }));
  }

  if (movements > 1) {
    const shown = work.movements.slice(0, LIMITS.items);
    sections.push(compact({
      type: "links",
      id: "movements",
      title: "Movements",
      detail: movements > shown.length ? `The first ${shown.length} of ${movements} movements` : undefined,
      items: shown.map((movement, index) => ({ id: fit(String(movement.id), 120) || `movement-${index + 1}`, title: fit(movement.title, SIZE.itemTitle) || `Movement ${index + 1}` })),
    }));
  }

  const body = fit(work.description, SIZE.body);
  if (body) sections.push({ type: "text", id: "about", title: "About", body });

  const page = { header, sections: sections.slice(0, LIMITS.sections) };
  // A page of long names can still run past 512 KiB: drop recordings from the
  // end until it fits.
  const list = page.sections.find((section) => section.id === "recordings");
  while (list?.items.length && Buffer.byteLength(JSON.stringify(page)) > BYTES) {
    list.items.pop();
    list.detail = fit(`Showing ${list.items.length} of ${recordings.length} recordings; the rest didn't fit on one page.`, SIZE.sectionDetail);
  }
  return page;
}

// The page actions this call can show: declared in the manifest, and a host
// that has pages and reads action results.
export function pageActions(input, declared) {
  return hostHas(input, "pages") && hostHas(input, "actionResults") ? new Set(declared) : new Set();
}

const listener = (user) => ({ id: Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : 0, role: user?.role === "admin" ? "admin" : "user" });

// page({ page, user, dataFolder, hostFeatures }): a work's page, or null for
// any page this plugin doesn't have.
export async function workPage(input, { declared = [] } = {}) {
  const workId = workIdOf(input?.page);
  if (!workId) return null;
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  if (!c) return null;
  const user = listener(input.user);
  try {
    const data = readTransaction(c.db, () => readWork(c, workId, user));
    return data ? buildWorkPage(data, user, { actions: pageActions(input, declared) }) : null;
  } finally {
    c.close();
  }
}

// Favourites and picks.
//
// The model worker holds the catalogue's write lock for seconds at a time
// while it scans. A write from this thread waits at most a quarter second at
// a time, between which this thread is free; after WRITE_WAIT_MS it leaves
// the change for the worker, which applies it between its jobs.
const WRITE_WAIT_MS = 4000;
const TRY_MS = 250;
const busy = (error) => /SQLITE_BUSY|database is locked/i.test(`${error?.code || ""} ${error?.message || ""}`);
const requestsFolder = (dataFolder) => path.join(modelFolder({ dataFolder }), "requests");
const PREFIX = WORK_CHANGE;

async function pending(dataFolder) {
  const names = await fs.readdir(requestsFolder(dataFolder)).catch(() => []);
  return names.some((name) => name.startsWith(PREFIX) && (name.endsWith(".json") || name.endsWith(".claim")));
}

async function queueMutation(dataFolder, change) {
  const folder = requestsFolder(dataFolder);
  await fs.mkdir(folder, { recursive: true });
  // Named by time, so the worker applies them in the order they were made.
  const file = path.join(folder, `${PREFIX}${String(Date.now()).padStart(15, "0")}-${randomUUID()}.json`);
  const staged = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(staged, JSON.stringify(change));
  await fs.rename(staged, file);
}

// Applies one change now if the catalogue lets it within WRITE_WAIT_MS.
// Returns "saved", "queued" (the worker applies it), or throws.
export async function writeWorkMutation(dataFolder, change, { waitMs = WRITE_WAIT_MS, tryMs = TRY_MS } = {}) {
  // Changes already left for the worker go first.
  if (await pending(dataFolder)) {
    await queueMutation(dataFolder, change);
    return "queued";
  }
  const c = await openForPage(modelFolder({ dataFolder }), { busyTimeoutMs: tryMs });
  if (!c) throw new Error("The classical catalogue isn't ready yet. Try again once it has read your Library.");
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      try {
        applyWorkMutation(c, change, change.user);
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
  const names = (await fs.readdir(folder).catch(() => [])).filter((name) => name.startsWith(PREFIX) && (name.endsWith(".json") || name.endsWith(".claim"))).sort();
  let applied = 0;
  for (const name of names) {
    const file = path.join(folder, name);
    const claim = name.endsWith(".claim") ? file : `${file}.${randomUUID()}.claim`;
    if (claim !== file && !(await fs.rename(file, claim).then(() => true, () => false))) continue;
    try {
      const change = JSON.parse(await fs.readFile(claim, "utf8"));
      applyWorkMutation(catalogue, change, change.user);
      applied++;
    } catch (error) {
      ctx.log?.(`Classical work change skipped: ${error.message}`);
    }
    await fs.rm(claim, { force: true });
  }
  return applied;
}

const MESSAGES = {
  favourite: (value) => (value ? "Added to your favourites" : "Removed from your favourites"),
  pick: (value) => (value ? "This is now your recording of this work" : "Cleared your recording"),
  "admin-pick": (value) => (value ? "This is now the default recording for everyone" : "Cleared the default recording"),
};

// actions.<id>({ page, payload, user }): one change to the listener's
// favourite or pick, or the admin's default.
export async function workAction(input, command, value, { startWorker = () => {} } = {}) {
  const workId = workIdOf(input?.page);
  if (!workId) throw new Error("This works only on a work's page");
  const user = listener(input.user);
  if (!user.id) throw new Error("Aurral didn't say who is listening");
  if (command === "admin-pick" && user.role !== "admin") throw new Error("Only an admin can set the default recording");
  const recording = value === true && command !== "favourite" ? String(input.payload?.recording || "") : null;
  if (value === true && command !== "favourite" && !isUuid(recording)) throw new Error("Choose a recording on the work's page");
  const change = { workId, command, value: value === true, realizationId: recording, user };
  const state = await writeWorkMutation(input.dataFolder, change);
  if (state === "queued") startWorker();
  const message = MESSAGES[command](value === true);
  return {
    message: state === "queued" ? `${message}. The catalogue is busy, so it shows in a moment.` : message,
    ...(hostHas(input, "actionResults") && { refresh: "page" }),
  };
}
