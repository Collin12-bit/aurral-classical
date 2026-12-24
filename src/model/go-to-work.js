// Go to work, in a track's menu: opens the page of the work the track plays.
import { openForPage } from "./album-groups.js";
import { modelFolder } from "./album-scan.js";
import { resolvedName } from "./matching/names.js";
import { readTransaction } from "./database.js";
import { hostHas, workPageKey } from "./page-keys.js";
import { clip } from "./presentation.js";

const NAMED = 3;
const MESSAGE = 500;

// The works those Library tracks play, each once: in the tracks' order, and
// in the order one track plays them.
export function worksOfTracks(c, trackIds) {
  const find = c.db.prepare(
    `SELECT r.work_id AS id FROM track_link t JOIN classification k ON k.target_id=t.id AND k.state='classical'
     JOIN segment s ON s.track_link_id=t.id JOIN realization_item i ON i.segment_id=s.id
     JOIN realization r ON r.id=i.realization_id JOIN entity w ON w.id=r.work_id AND w.deleted_at IS NULL
     WHERE t.state='active' AND t.core_id=? GROUP BY r.id ORDER BY min(s.start_ms),min(i.sequence),r.id`,
  );
  const ids = new Set(trackIds.flatMap((trackId) => find.all(String(trackId)).map((row) => row.id)));
  return [...ids].map((id) => {
    const title = resolvedName(c, id, "title");
    return { id, title: typeof title === "string" && title.trim() ? title.trim() : "Untitled work" };
  });
}

const quoted = ({ title }) => `“${clip(title, 100)}”`;
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

export async function goToWork(input) {
  const tracks = input.tracks || [];
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  if (!c) return { message: "The classical catalogue isn't ready. Try again in a few minutes." };
  let works;
  try {
    works = readTransaction(c.db, () => worksOfTracks(c, tracks.map((track) => track.id)));
  } finally {
    c.close();
  }
  const [first, ...others] = works;
  if (!first) return { message: tracks.length === 1 ? "This track isn't in a classical work." : "None of these tracks is in a classical work." };
  if (!hostHas(input, "pages")) return { message: `This Aurral has no plugin pages. Update Aurral to open ${quoted(first)}.` };
  const destination = { type: "page", page: workPageKey(first.id) };
  if (!others.length) return { destination };
  const more = others.length - NAMED;
  const names = [...others.slice(0, NAMED).map(quoted), ...(more > 0 ? [`${more} more`] : [])];
  return { destination, message: clip(`Opened ${quoted(first)}. ${tracks.length === 1 ? "This track also plays" : "These tracks also play"} ${listed(names)}.`, MESSAGE) };
}
