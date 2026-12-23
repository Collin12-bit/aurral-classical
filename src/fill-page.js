// The page Fill in classical tags opens, at `fill/<request>`: what would be
// written to each track, before anything is. For admins only.
import { FILL_LABELS, fillCounts, isWorking, readFill } from "./fill-tags.js";
import { clip } from "./model/presentation.js";
import { LIMITS, listener, pageActions } from "./model/work-pages.js";

const PREFIX = "fill/";
// Sections of tracks; the page's limit leaves room for the rest.
const TRACK_SECTIONS = 8;
export const fillPageKey = (id) => `${PREFIX}${id}`;
export const fillIdOf = (page) => (typeof page === "string" && page.startsWith(PREFIX) ? page.slice(PREFIX.length) : null);

const fit = (text, max) => (text.length <= max ? text : clip(text, max).trim());
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
// The work ID says nothing to a person; the counts have it.
const describe = (values) =>
  Object.entries(FILL_LABELS)
    .filter(([field]) => field !== "workId" && values[field])
    .map(([field, label]) => `${label}: ${values[field].join(", ")}`)
    .join(" · ") || `${FILL_LABELS.workId}: ${values.workId[0]}`;

export async function fillPage(input, { declared = [] } = {}) {
  if (listener(input.user).role !== "admin") return null;
  const ctx = { dataFolder: input.dataFolder };
  const id = fillIdOf(input.page);
  const request = await readFill(ctx, id);
  if (!request) return null;
  const can = pageActions(input, declared);
  const button = (action, label, payload) => (can.has(action) ? [{ id: action, label, ...(payload && { payload }) }] : []);
  const counts = fillCounts(request);
  const looked = `${request.files.length} of ${plural(request.tracks.length, "track")} looked up`;
  const working = request.state !== "done" && (await isWorking(ctx, id));
  let detail;
  let actions = [];
  if (request.state === "done") detail = request.message;
  else if (request.state === "looking") {
    detail = request.unreachable && !working ? `MusicBrainz couldn't be reached. ${looked}.` : `Looking up MusicBrainz: ${looked}. ${working ? "Reload the page to see more." : "Keep looking goes on from there."}`;
    if (!working) actions = [...button("classical-fill-step", "Keep looking"), ...button("classical-fill-discard", "Discard")];
  } else {
    detail = counts.tags ? `${plural(counts.tags, "blank tag")} to fill in on ${plural(counts.tracks, "track")}. Nothing is written yet, and tags that have a value stay as they are.` : "No blank tags that MusicBrainz can fill in.";
    if (!working) actions = [...(counts.tags ? button("classical-fill-step", "Write these tags", { write: true }) : []), ...button("classical-fill-discard", "Discard")];
  }

  const facts = [
    ...Object.entries(FILL_LABELS).filter(([field]) => counts.fields[field]).map(([field, label]) => ({ label, value: plural(counts.fields[field], "track") })),
    ...(counts.complete ? [{ label: "Nothing to fill in", value: plural(counts.complete, "track") }] : []),
    ...Object.entries(counts.skipped).map(([reason, count]) => ({ label: "Skipped", value: `${plural(count, "track")}: ${reason}` })),
  ].slice(0, 30);
  const sections = facts.length ? [{ type: "text", id: "summary", title: request.state === "done" ? "Filled in" : "To fill in", items: facts }] : [];
  const fills = request.files.map((entry, index) => ({ ...entry, index })).filter((entry) => entry.status === "fill");
  for (let at = 0; at < fills.length && at < TRACK_SECTIONS * LIMITS.items; at += LIMITS.items) {
    const part = fills.slice(at, at + LIMITS.items);
    sections.push({
      type: "links",
      id: `tracks-${at / LIMITS.items + 1}`,
      title: fills.length > LIMITS.items ? `Tracks ${at + 1} to ${at + part.length} of ${fills.length}` : "Tracks",
      items: part.map((entry) => ({ id: `track-${entry.index}`, title: fit(entry.title.trim() || "Untitled track", 200), detail: fit(describe(entry.values), 300) })),
    });
  }
  const skipped = request.files.map((entry, index) => ({ ...entry, index })).filter((entry) => entry.status === "skipped");
  if (skipped.length)
    sections.push({
      type: "links",
      id: "skipped",
      title: "Left alone",
      ...(skipped.length > LIMITS.items && { detail: `The first ${LIMITS.items} of ${skipped.length} tracks.` }),
      items: skipped.slice(0, LIMITS.items).map((entry) => ({ id: `track-${entry.index}`, title: fit(entry.title.trim() || "Untitled track", 200), detail: fit(entry.reason, 300) })),
    });
  return {
    header: {
      title: "Fill in classical tags",
      ...(String(request.album.title || "").trim() && { label: fit(request.album.title.trim(), 120) }),
      detail: fit(detail, 400),
      ...(Number.isSafeInteger(Number(request.album.id)) && Number(request.album.id) > 0 && { destination: { type: "album", albumId: Number(request.album.id) } }),
      ...(actions.length && { actions }),
    },
    sections,
  };
}
