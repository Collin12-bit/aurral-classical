// The works people set by hand for files (Set classical work…), by file
// path, and how a scan reads them in: as if the file's WORK tag (and
// MusicBrainz work ID tag) said so. Kept apart from manual-works.js, which
// the scan code can't import without a cycle.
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
