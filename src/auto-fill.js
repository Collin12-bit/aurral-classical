// Fill in missing tags automatically: the setting's runs over new downloads
// and the Library, which write only blank tags (src/fill-tags.js) where Tag
// new downloads automatically writes over what is there. No one looks at the
// values first, so a file is left alone for more reasons than from the menu.
import fsp from "node:fs/promises";
import { planFile, recordOf, Unreachable, writeOne } from "./fill-tags.js";
import { allowedPath, HARD_LINKED, sameStat, statKey, withTagging } from "./tagger.js";
import { isAudioPath } from "./tags.js";

export const fillsAutomatically = (settings) => settings?.fillMissingTags === true;

// Fills one file's blanks. Like a queued job's result: false when MusicBrainz
// has stopped answering, "later" when this file waits for another run.
async function fillFile(session, file, counts) {
  const { ctx, state } = session;
  const real = await allowedPath(ctx, file);
  if (!real || !isAudioPath(real)) return true;
  const stat = await fsp.stat(real);
  if (sameStat(state.fillChecked[real], stat)) return true;
  const done = (now, result) => {
    state.fillChecked[real] = { ...statKey(now), ...result, at: Date.now() };
    session.dirty++;
    return true;
  };
  const count = (reason) => (counts.skipped[reason] = (counts.skipped[reason] || 0) + 1);
  const skip = (reason) => {
    count(reason);
    return done(stat, { status: "skipped", reason });
  };
  let entry;
  try {
    entry = await planFile(ctx, { path: real }, {
      automatic: true,
      leave: (tags) => (state.excluded[tags.recordingMbid] ? "classical tags removed" : state.fillExcluded[tags.recordingMbid] ? "filled-in tags undone" : null),
    });
  } catch (error) {
    if (!(error instanceof Unreachable)) throw error;
    return ctx.mb.disabled ? false : "later";
  }
  // Looked at again next time: making it writable doesn't change the file.
  if (entry.reason === "read-only") return true;
  if (entry.reason === HARD_LINKED) {
    count(HARD_LINKED);
    return true;
  }
  if (entry.status === "skipped") return skip(entry.reason);
  // A tag filled in before and blank now was cleared by someone.
  const key = await recordOf(state, real, entry.recording);
  const cleared = key ? state.fills[key].written : {};
  entry.values = Object.fromEntries(Object.entries(entry.values).filter(([field]) => !(field in cleared)));
  const fields = Object.keys(entry.values);
  if (!fields.length) return done(stat, { status: "complete" });
  try {
    // A reason not to write: the file changed since it was planned.
    if (await state.exclusive(real, () => writeOne(session, real, entry))) return "later";
  } catch (error) {
    ctx.log(`Couldn't fill in tags of ${real}: ${error.message}`);
    return skip("couldn't write tags");
  }
  counts.files++;
  counts.tags += fields.length;
  return done(await fsp.stat(real), { status: "filled" });
}

const newCounts = () => ({ files: 0, tags: 0, skipped: {} });
function describe({ files, tags, skipped }) {
  const parts = [`${tags} blank tag${tags === 1 ? "" : "s"} filled in on ${files} file${files === 1 ? "" : "s"}`];
  for (const [reason, count] of Object.entries(skipped)) parts.push(`${count} left alone (${reason})`);
  return parts.join(", ");
}

const drain = (session, until, counts) => session.drainQueue(until, null, (job) => fillFile(session, job.path, counts));

// New downloads. What was done in words, or null when there was nothing to
// say or another run has the lock.
export async function fillQueue(ctx, budgetMs) {
  const until = Date.now() + budgetMs;
  const counts = newCounts();
  const stats = await withTagging(ctx, (session) => drain(session, until, counts));
  return stats && counts.files ? describe(counts) : null;
}

// The schedule: the queue first, then the Library.
export async function fillLibrary(ctx, budgetMs) {
  const until = Date.now() + budgetMs;
  const counts = newCounts();
  const stats = await withTagging(ctx, async (session) => {
    if (!(await drain(session, until, counts))) return;
    const pending = await session.scan(until, (path, stat) => sameStat(session.state.fillChecked[path], stat));
    if (session.linked) counts.skipped[HARD_LINKED] = session.linked;
    for (const file of pending) {
      if (Date.now() > until || (await session.shouldYield())) break;
      if (!(await fillFile(session, file, counts))) break;
      await session.save();
    }
  });
  return stats && describe(counts);
}
