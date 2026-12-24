// The plugin's own records that nothing else could make again: the saved
// tags, the filled-in tags, the files left alone, the works set by hand. One
// that can't be read stops what would write over it, so an admin is told.
import fs from "node:fs/promises";
import path from "node:path";
import { Ledger, readJson, writeJson } from "./store.js";
import { readManualWorks } from "./model/manual-work-store.js";
import { fillsFile, originalsFile, readLeftAlone } from "./tagger.js";

const RECORDS = [
  { stops: "Tagging and undoing tags", read: (ctx) => Ledger.open(originalsFile(ctx)) },
  { stops: "Tagging and filling in tags", read: (ctx) => Ledger.open(fillsFile(ctx)) },
  { stops: "Tagging", read: readLeftAlone },
  { stops: "Set classical work…", read: readManualWorks },
];

// Why the catalogue's background work last stopped, kept until a run ends
// well, for the admin page: a disk that is full, or a catalogue that can't be
// opened, leaves it with nothing else to show.
const troubleFile = (ctx) => path.join(ctx.dataFolder, "model", "trouble.json");
export async function noteTrouble(ctx, error) {
  if (error) await writeJson(troubleFile(ctx), { at: Date.now(), message: String(error.message || error) }).catch(() => {});
  else await fs.rm(troubleFile(ctx), { force: true }).catch(() => {});
}
export const readTrouble = (ctx) => readJson(troubleFile(ctx), null);

// What is wrong, in a sentence or two each. Usually nothing.
export async function unreadableRecords(ctx) {
  const found = [];
  for (const { stops, read } of RECORDS)
    try {
      await read(ctx);
    } catch (error) {
      found.push(`${error.message} ${stops} waits until then.`);
    }
  return found;
}
