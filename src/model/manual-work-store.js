// The works people set by hand for files (Set classical work…), by file
// path, and how a scan reads them in: as if the file's WORK tag (and
// MusicBrainz work ID tag) said so. Kept apart from manual-works.js, which
// the scan code can't import without a cycle.
import fs from "node:fs/promises";
import path from "node:path";
import { readState, withLock, writeJson } from "../store.js";

const FILE = "manual-works.json";

const fileOf = (ctx) => path.join(ctx.dataFolder, "model", FILE);
export const readManualWorks = (ctx) => readState(fileOf(ctx), {});

export async function updateManualWorks(ctx, change) {
  const file = fileOf(ctx);
  await withLock(`${file}.lock`, 30_000, async () => {
    const all = await readState(file, {});
    change(all);
    await writeJson(file, all, { durable: true });
  });
}

const sameTitle = (a, b) => Boolean(a) && String(a).trim().toLowerCase() === String(b || "").trim().toLowerCase();

// `all`, with the works set by hand for files that have since been moved or
// renamed now under their new paths. A file is the one a work was set for when
// it is the same Aurral track; or, where Aurral took the album in again under
// new IDs, the same MusicBrainz recording on an album of that title. Never
// while the old file is still there.
export async function followMovedFiles(ctx, catalogue, files, all) {
  const here = new Set(files.map((file) => file.path));
  const without = files.filter((file) => !all[file.path]);
  const links = catalogue.db.prepare("SELECT core_id,state,evidence FROM track_link WHERE json_extract(evidence,'$.path')=?");
  const moves = [];
  for (const old of without.length ? Object.keys(all) : []) {
    if (here.has(old)) continue;
    const known = links.all(old).map((row) => ({ track: row.core_id, active: row.state === "active", ...JSON.parse(row.evidence) }));
    const same = without.filter((file) => known.some((link) => link.track === String(file.coreId)));
    const again = same.length ? same : without.filter((file) => file.recordingMbid && known.some((link) => link.recordingMbid === file.recordingMbid && sameTitle(link.album, file.album)));
    if (again.length !== 1 || moves.some((move) => move.to === again[0].path)) continue;
    if (await Promise.any([old, ...known.map((link) => link.readPath).filter(Boolean)].map((file) => fs.access(file))).then(() => true, () => false)) continue;
    // Its old album may only be offline, and still have it.
    moves.push({ old, to: again[0].path, keep: !same.length && known.some((link) => link.active) });
  }
  if (!moves.length) return all;
  let now = all;
  await updateManualWorks(ctx, (saved) => {
    for (const { old, to, keep } of moves) {
      if (!saved[old] || saved[to]) continue;
      saved[to] = saved[old];
      if (!keep) delete saved[old];
    }
    now = { ...saved };
  });
  return now;
}

// The work an earlier reading of a file had set by hand, for while the list of
// them can't be read.
export const keptManualWork = (hints) => (hints?.manualWork ? { work: hints.work, workId: hints.workId, composer: hints.composer } : undefined);

// A scanned file's evidence with the work set by hand for it, if any. What
// the tags said is kept aside (`tagged`), so a reused reading or a cleared
// work goes back to the tags.
export function withManualWork(evidence, entry) {
  const hints = evidence?.hints;
  if (!hints) return evidence;
  const { tagged, manualWork, ...rest } = hints;
  const own = { ...rest, ...(tagged || {}) };
  if (!entry) return { ...evidence, hints: own };
  const composer = entry.composer?.length ? entry.composer : own.composer || [];
  return {
    ...evidence,
    hints: {
      ...own,
      work: entry.work || "",
      workId: entry.workId || "",
      composer,
      composerDistinct: composer.length > 0 && !composer.includes(own.artist),
      manualWork: true,
      tagged: { work: own.work ?? "", workId: own.workId ?? "", composer: own.composer ?? [], composerDistinct: own.composerDistinct ?? false },
    },
  };
}
