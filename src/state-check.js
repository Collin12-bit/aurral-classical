// The plugin's own records that nothing else could make again: the saved
// tags, the filled-in tags, the files left alone, the works set by hand. One
// that can't be read stops what would write over it, so an admin is told.
import { Ledger } from "./store.js";
import { readManualWorks } from "./model/manual-work-store.js";
import { fillsFile, originalsFile, readLeftAlone } from "./tagger.js";

const RECORDS = [
  { stops: "Tagging and undoing tags", read: (ctx) => Ledger.open(originalsFile(ctx)) },
  { stops: "Tagging and filling in tags", read: (ctx) => Ledger.open(fillsFile(ctx)) },
  { stops: "Tagging", read: readLeftAlone },
  { stops: "Set classical work…", read: readManualWorks },
];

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
