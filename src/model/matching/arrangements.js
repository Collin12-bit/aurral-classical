// Tells an arrangement or transcription from the piece it was made from.
import { catalogueNumber, catalogueOwner, catalogueOwners, tidyName } from "../../works.js";
import { clean } from "../../text.js";
import { ARRANGEMENT, catalogueOwnerCredit, catalogueSubject, splitTitle, surnameOf, twinName, withoutComposer, words } from "./titles.js";
import { resolvedName } from "./names.js";

// A transcription the arranger's own catalogue numbers ("Die Forelle, S564",
// credited to Schubert, Liszt and the pianist) filed as another work: the
// original MusicBrainz links it to, which others play as written.
export function transcribed(hints, workTitle, workComposers = []) {
  const title = withoutComposer(hints.title, hints.composer);
  // Its own set, whose parts name the originals: "Zwölf Lieder von Schubert,
  // S558: I. Sei mir gegrüsst, D741" in Liszt's S558.
  const set = catalogueOwner(title.split(/:\s/)[0]);
  if (workComposers.some((name) => set.includes(surnameOf(name)))) return false;
  const owner = catalogueOwnerCredit(title, hints, workComposers);
  if (!owner) return false;
  const surname = surnameOf(owner);
  return !catalogueOwners(workTitle).some((owners) => owners.includes(surname)) || workComposers.length > 0;
}

// The names a track credits: its composer tag and its artist fields.
// Composer names whole ("Bach, Johann Sebastian"); artist fields split.
export function creditedNames(hints, composers) {
  return [
    ...composers,
    ...[hints?.artist, hints?.albumArtist, ...(Array.isArray(hints?.artists) ? hints.artists : [])]
      .filter((value) => typeof value === "string")
      .flatMap((value) => value.split(/\s+[—–-]\s+|\s*[;\/&]\s*|,\s+/)),
  ]
    .map(clean)
    .filter(Boolean);
}
export const arrangement = (catalogue, id) => ARRANGEMENT.test(String(resolvedName(catalogue, id, "title") || ""));

// Transcriptions an earlier version filed under the original they transcribe,
// among recordings of the original itself: taken out, for this pass to file
// each under its own number, as its arranger's. A work made only of them is
// credited to the arranger above, in place.
// The tracks of one recording that play another version than the work's
// title numbers: "Symphony No. 7, Op. 92, S463d" beside "…, S464 No. 7". Both
// numbers must be on the recording, under one name and with a part in common,
// as a set ("BWV 846-893") and a piece's second Köchel number aren't.
export function otherVersion(items, title) {
  const number = catalogueNumber(title);
  if (!catalogueOwners(title).length || /\d\s*[-–‐]\s*\d/.test(title)) return [];
  const { name } = twinName(title);
  const other = [];
  for (const recording of Map.groupBy(items, (item) => item.realization).values()) {
    const read = recording.map((item) => {
      const [, head, part = ""] = String(item.hints.title).match(/^(.*?)(?::\s+(.*))?$/s);
      return { item, number: catalogueNumber(head), same: twinName(head).name === name, part: part.match(/^(?:[IVXL]+|\d+)(?=\.\s)/)?.[0] || words(part) };
    });
    const own = new Set(read.filter((row) => row.same && row.number === number).map((row) => row.part));
    for (const rows of Map.groupBy(read.filter((row) => row.same && row.number && row.number !== number), (row) => row.number).values())
      if (rows.some((row) => row.part && own.has(row.part))) other.push(...rows.map((row) => row.item));
  }
  return other;
}

// The other way round: a recording of the original an earlier version filed
// under its transcription, "Symphony no. 6, op. 68" with an orchestra under
// Liszt's S. 464 No. 6. Its title numbers the piece, but not as the arranger
// does; no tag credits the arranger; and MusicBrainz has it as another work
// than the one the transcription's own tracks play. (An encore of the
// transcription titled as the song it sets is the same work there.)
export function playsOriginal(item, title, composers, workIdsOf) {
  const arranger = catalogueOwner(title);
  if (!arranger.length || !composers.some((name) => arranger.includes(surnameOf(name)))) return false;
  const { hints } = item;
  const tagged = (Array.isArray(hints.composer) ? hints.composer : []).map(clean).filter(Boolean);
  if (!tagged.length || !hints.workId || !catalogueSubject(String(hints.title)) || catalogueOwners(hints.title).some((owners) => owners.some((name) => arranger.includes(name)))) return false;
  if (creditedNames(hints, tagged).some((name) => arranger.includes(surnameOf(name)))) return false;
  const others = workIdsOf(item.work, arranger);
  return others.size > 0 && !others.has(hints.workId);
}

// Whose arrangement a track's title says it is, at its end: "(Arr. Bagge for
// Piano 4-Hands)", "- Transcribed by Liszt", "[Version for Two Pianos]".
export const ARRANGED_NOTE =
  /\s*(?:\s[-–—]\s*|[([]\s*)((?:arr(?:\.|anged|angement)?|transcr(?:\.|ibed|iption)?|version for|version pour|fassung f[üu]r)(?!\p{L})[^()[\]]*|\p{L}+ (?:transcription|arrangement))[)\]]?$/iu;
export const arrangedNote = (title) => clean(tidyName(clean(title)).match(ARRANGED_NOTE)?.[1]);
// A name with the note an arrangement's title ends in, unless it says so itself.
export const withArrangement = (name, title) => (arrangedNote(title) && !ARRANGEMENT.test(name) ? `${name} (${arrangedNote(title)})` : name);
const workHeadOf = (hints) => String(hints.work || "").split(/\s*:\s*/, 1)[0];
// The tracks of a work whose movements, one after another on a disc, all
// carry the same note, in the title or the WORK tag: it is the work's, not a
// movement's. One track alone (a song, an encore) stays with its piece, and a
// transcription with a catalogue number of its own is told by that.
export function arrangedRuns(rows) {
  const found = new Map();
  const read = rows
    .map((row) => {
      const hints = row.evidence.hints || {};
      const title = withoutComposer(hints.title, hints.composer);
      const head = splitTitle(title).head || workHeadOf(hints);
      return { row, album: String(row.evidence.albumId), disc: Number(hints.discNumber) || 1, track: Number(hints.trackNumber), head: words(head), note: arrangedNote(title) || arrangedNote(workHeadOf(hints)), own: catalogueOwners(head).length > 0 };
    })
    .filter((item) => item.head && Number.isSafeInteger(item.track))
    .sort((a, b) => a.album.localeCompare(b.album) || a.disc - b.disc || a.track - b.track);
  let run = [];
  const close = () => {
    const notes = new Set(run.map((item) => words(item.note)));
    if (run.length > 1 && notes.size === 1 && run[0].note && !run[0].own) for (const { row } of run) found.set(row.id, run[0].note);
    run = [];
  };
  for (const item of read) {
    const last = run.at(-1);
    if (last && (last.album !== item.album || last.disc !== item.disc || last.track + 1 !== item.track || last.head !== item.head)) close();
    run.push(item);
  }
  close();
  return found;
}
const FORCES = /^(?:arr|arranged|arrangement|transcr|transcribed|transcription|version|fassung|by|von|par|for|f[uü]r|pour|and|und|et|solo|duo|duet|two|four|hands?|\d+|pianos?|pianoforte|violins?|violas?|cellos?|organ|guitar|orchestra|strings?|quartet|quintet|trio|ensemble|winds?|flute|clarinet|harp|voice)$/;
// False only when both titles name an arranger, and not the same one.
export function sameArranger(...titles) {
  const [a, b] = titles.map((title) => words(arrangedNote(title)).split(" ").filter((word) => word && !FORCES.test(word)));
  return !a.length || !b.length || a.some((name) => b.includes(name));
}
// Whether a group and a work under the same name or number are both the
// original, or both the same arrangement.
export function sameArrangement(group, title) {
  if (group.standalone || group.lone) return true;
  const other = arrangedNote(title);
  if (!group.arranged && !ARRANGEMENT.test(group.work)) return !other;
  if (!other) return ARRANGEMENT.test(title);
  return sameArranger(group.work, title);
}
