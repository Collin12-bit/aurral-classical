// Reads and writes tags much as Aurral does (backend/services/audioTags.ts):
// Picard's field names, only the fields that change, and a copy beside the
// file that is renamed into place. Aurral reads with music-metadata; the
// plugin writes with node-taglib-sharp.
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ByteVector,
  File,
  Id3v2FrameClassType,
  Id3v2FrameIdentifier,
  Id3v2FrameIdentifiers,
  Id3v2Settings,
  Id3v2UnknownFrame,
  Id3v2UserTextInformationFrame,
  Mpeg4AppleDataBoxFlagType,
  ReadStyle,
  StringType,
  TagTypes,
} from "node-taglib-sharp";

Id3v2Settings.useNumericGenres = false;
const READ_STYLE = ReadStyle.None | ReadStyle.PictureLazy;
// Reading also needs the audio's length, which ReadStyle.None skips.
const READ_WITH_PROPERTIES = ReadStyle.Average | ReadStyle.PictureLazy;
const ADDED_TAG_TYPES = TagTypes.Id3v1 | TagTypes.Ape | TagTypes.MovieId | TagTypes.DivX;
const ITUNES_MEAN = "com.apple.iTunes";
const MUSICBRAINZ_UFID_OWNER = "http://musicbrainz.org";

export const AUDIO_EXTENSIONS = new Set([".flac", ".mp3", ".m4a", ".mp4", ".ogg", ".oga", ".opus"]);
// Music all the same, whose tags the plugin doesn't write.
export const isOtherAudio = (file) => /\.(?:wav|aiff?|ape|wv|dsf|dff|wma|alac|tta|mka)$/i.test(file);
export const isAudioPath = (file) => AUDIO_EXTENSIONS.has(path.extname(file).toLowerCase());

const text = (value) => (value == null ? "" : String(value).trim());
const texts = (value) => (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
const positive = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

const xiphOf = (file) => file.getTag(TagTypes.Xiph, false);
const id3Of = (file) => file.getTag(TagTypes.Id3v2, false);
const appleOf = (file) => file.getTag(TagTypes.Apple, false);

function userTextFrames(id3, description) {
  const wanted = description.toLowerCase();
  return id3
    .getFramesByClassType(Id3v2FrameClassType.UserTextInformationFrame)
    .filter((frame) => frame.description.toLowerCase() === wanted);
}

// A tag taglib has no property for, named as MusicBrainz Picard writes it: a
// Vorbis comment, an ID3 TXXX frame, and an iTunes atom (a QuickTime box such
// as ©wrk, or a freeform ----:com.apple.iTunes:<name> atom).
function textField(xiphName, id3Description, apple) {
  const box = apple.box ? ByteVector.fromString(apple.box, StringType.Latin1) : null;
  return {
    read(file) {
      const xiph = xiphOf(file);
      const id3 = id3Of(file);
      const appleTag = appleOf(file);
      for (const values of [
        xiph?.getField(xiphName),
        id3 && userTextFrames(id3, id3Description).flatMap((frame) => frame.text || []),
        appleTag && (box ? appleTag.getQuickTimeStrings(box) : appleTag.getItunesStrings(ITUNES_MEAN, apple.name)),
      ]) {
        const found = texts(values ?? []);
        if (found.length) return found;
      }
      return [];
    },
    write(file, values) {
      const xiph = xiphOf(file);
      if (xiph) xiph.setFieldAsStrings(xiphName, ...values);
      const appleTag = appleOf(file);
      if (appleTag) {
        if (box) appleTag.setQuickTimeStrings(box, values);
        else appleTag.setItunesStrings(ITUNES_MEAN, apple.name, ...values);
      }
      const id3 = id3Of(file);
      if (id3) {
        for (const frame of userTextFrames(id3, id3Description)) id3.removeFrame(frame);
        if (values.length) {
          const frame = Id3v2UserTextInformationFrame.fromDescription(id3Description);
          frame.text = values;
          id3.addFrame(frame);
        }
      }
    },
  };
}

const workField = textField("WORK", "WORK", { box: "©wrk" });
const workIdField = textField("MUSICBRAINZ_WORKID", "MusicBrainz Work Id", { name: "MusicBrainz Work Id" });
const artistIdsField = textField("MUSICBRAINZ_ARTISTID", "MusicBrainz Artist Id", { name: "MusicBrainz Artist Id" });
const albumArtistIdsField = textField("MUSICBRAINZ_ALBUMARTISTID", "MusicBrainz Album Artist Id", { name: "MusicBrainz Album Artist Id" });

// taglib has no property for these ID3 frames, so they are read and written
// as their own bytes: a text encoding, then texts separated by a null.
const isFrame = (frame, name) => frame.frameId.toString() === name;
function frameTexts(id3, name) {
  const frame = id3.frames.find((entry) => isFrame(entry, name));
  if (!frame) return [];
  // The frame as the file has it, after its 10-byte header. Reading a text
  // frame's own `text` would make taglib write it back its own way.
  const bytes = Buffer.from(frame.render(id3.version).toByteArray()).subarray(10);
  const body = bytes.subarray(1);
  if (bytes[0] === 0) return body.toString("latin1").split("\0");
  if (bytes[0] === 3) return body.toString("utf8").split("\0");
  // UTF-16: each text may start with its byte order.
  const swapped = bytes[0] === 2 || (body[0] === 0xfe && body[1] === 0xff);
  const even = Buffer.from(body.subarray(0, body.length - (body.length % 2)));
  return (swapped ? even.swap16() : even)
    .toString("utf16le")
    .split("\0")
    .map((value) => value.replace(/^\ufeff/, ""));
}
const dropFrames = (id3, name) => {
  for (const frame of id3.frames.filter((entry) => isFrame(entry, name))) id3.removeFrame(frame);
};
function setFrameTexts(id3, identifier, values) {
  dropFrames(id3, identifier.toString());
  if (!values.length) return;
  const encoding = id3.version >= 4 ? StringType.UTF8 : StringType.UTF16;
  const parts = [ByteVector.fromByte(encoding)];
  values.forEach((value, i) => {
    if (i) parts.push(ByteVector.getTextDelimiter(encoding));
    parts.push(ByteVector.fromString(value, encoding));
  });
  id3.addFrame(Id3v2UnknownFrame.fromData(identifier, ByteVector.concatenate(...parts)));
}

// Movement fields as Picard writes them: MOVEMENTNAME, MOVEMENT and
// MOVEMENTTOTAL in Vorbis comments, the ID3 frames MVNM and MVIN ("2/4"),
// and Apple's own atoms.
const MVNM = new Id3v2FrameIdentifier("MVNM", "MVNM", undefined);
const MVIN = new Id3v2FrameIdentifier("MVIN", "MVIN", undefined);
const appleBox = (name) => ByteVector.fromString(name, StringType.Latin1);
// ID3v2.2 has no frame for movements or performers.
const newerId3 = (file) => (id3Of(file)?.version ?? 4) >= 3;

const movementNameField = {
  supports: newerId3,
  read(file) {
    const id3 = id3Of(file);
    const apple = appleOf(file);
    return [xiphOf(file)?.getField("MOVEMENTNAME"), id3 && frameTexts(id3, "MVNM"), apple?.getQuickTimeStrings(appleBox("©mvn"))]
      .map((values) => texts(values ?? []))
      .find((values) => values.length) || [];
  },
  write(file, values) {
    xiphOf(file)?.setFieldAsStrings("MOVEMENTNAME", ...values);
    appleOf(file)?.setQuickTimeStrings(appleBox("©mvn"), values);
    if (id3Of(file)) setFrameTexts(id3Of(file), MVNM, values);
  },
};
// `part`: 0 the number, 1 the total; ID3 keeps both in one frame.
const movementCountField = (xiphName, box, part) => ({
  supports: newerId3,
  read(file) {
    const id3 = id3Of(file);
    const apple = appleOf(file);
    return [
      xiphOf(file)?.getField(xiphName),
      id3 && [(frameTexts(id3, "MVIN")[0] || "").split("/")[part]],
      apple?.getQuickTimeData(appleBox(box), Mpeg4AppleDataBoxFlagType.ForTempo).map((data) => data.toByteArray().reduce((n, byte) => n * 256 + byte, 0) || ""),
    ]
      .map((values) => texts(values ?? []))
      .find((values) => values.length) || [];
  },
  write(file, values) {
    xiphOf(file)?.setFieldAsStrings(xiphName, ...values);
    const number = positive(values[0]);
    appleOf(file)?.setQuickTimeData(appleBox(box), number ? [ByteVector.fromUshort(number)] : [], Mpeg4AppleDataBoxFlagType.ForTempo);
    const id3 = id3Of(file);
    if (id3) {
      const parts = (frameTexts(id3, "MVIN")[0] || "").split("/");
      parts[part] = values[0] || "";
      const joined = `${parts[0] || ""}${parts[1] ? `/${parts[1]}` : ""}`;
      setFrameTexts(id3, MVIN, joined ? [joined] : []);
    }
  },
});
// A work's catalogue number has no Picard field (CATALOGNUMBER is the
// release's): it is the plugin's own CLASSICAL_CATALOGUE. Nor has the work a
// movement belongs to: PARENTWORK.
const catalogueField = textField("CLASSICAL_CATALOGUE", "CLASSICAL_CATALOGUE", { name: "CLASSICAL_CATALOGUE" });
const parentWorkField = textField("PARENTWORK", "PARENTWORK", { name: "PARENTWORK" });

// Performers, one value each, "Name (instrument)", as Picard writes them:
// PERFORMER in Vorbis comments, and in ID3 pairs of instrument and name, in
// TMCL (ID3v2.4) or IPLS (ID3v2.3, which also holds producers and the
// like). MP4 has no standard atom: a freeform PERFORMER.
const NO_INSTRUMENT = "performer";
// Who IPLS names that doesn't play.
const NOT_PLAYING = /\b(?:produ[ck]|engineer|mix|master|arrang|orchestrat|lyric|librett|compos|writer|edit|programm|design|artwork|photo|liner|a&r|executive|recorded|recording)/i;
const performersField = {
  supports: newerId3,
  read(file) {
    const xiph = xiphOf(file);
    if (xiph) return texts(xiph.getField("PERFORMER") ?? []);
    const apple = appleOf(file);
    if (apple) return texts(apple.getItunesStrings(ITUNES_MEAN, "PERFORMER") ?? []);
    const id3 = id3Of(file);
    if (!id3) return [];
    const pairs = frameTexts(id3, id3.version >= 4 ? "TMCL" : "TIPL");
    const out = [];
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const [instrument, name] = [text(pairs[i]), text(pairs[i + 1])];
      if (name) out.push(instrument && instrument !== NO_INSTRUMENT ? `${name} (${instrument})` : name);
    }
    return out;
  },
  write(file, values) {
    xiphOf(file)?.setFieldAsStrings("PERFORMER", ...values);
    appleOf(file)?.setItunesStrings(ITUNES_MEAN, "PERFORMER", ...values);
    const id3 = id3Of(file);
    if (!id3 || xiphOf(file)) return;
    const pairs = values.flatMap((value) => {
      const match = value.match(/^(.*\S)\s*\(([^()]*)\)$/);
      return match ? [match[2], match[1]] : [NO_INSTRUMENT, value];
    });
    setFrameTexts(id3, id3.version >= 4 ? Id3v2FrameIdentifiers.TMCL : Id3v2FrameIdentifiers.TIPL, pairs);
  },
};

// Fields the plugin writes. Each value is a list of strings.
const WRITERS = {
  title: {
    read: (file) => texts(file.tag.title),
    write: (file, values) => (file.tag.title = values[0] ?? undefined),
  },
  artist: {
    read: (file) => texts(file.tag.performers),
    write: (file, values) => (file.tag.performers = values),
  },
  // A FLAC file's ALBUMARTIST alone. Some taggers also write ALBUM ARTIST
  // (albumArtistSpaced), and a file can disagree with itself: taglib reads
  // ALBUMARTIST, but Aurral takes whichever of the two comes first in the
  // file and files the album under that name. Each is read, written and kept for Remove on its own.
  // taglib's setter also writes ALBUM ARTIST and ENSEMBLE when present; they
  // are put back, so writing this field changes only ALBUMARTIST.
  albumArtist: {
    read(file) {
      const xiph = xiphOf(file);
      return xiph ? texts(xiph.getField("ALBUMARTIST") ?? []) : texts(file.tag.albumArtists);
    },
    write(file, values) {
      const xiph = xiphOf(file);
      const kept = xiph ? ["ALBUM ARTIST", "ENSEMBLE"].filter((name) => xiph.fieldNames.includes(name)).map((name) => [name, xiph.getField(name)]) : [];
      file.tag.albumArtists = values;
      for (const [name, old] of kept) xiph.setFieldAsStrings(name, ...old);
    },
  },
  albumArtistSpaced: {
    read: (file) => texts(xiphOf(file)?.getField("ALBUM ARTIST") ?? []),
    write(file, values) {
      xiphOf(file)?.setFieldAsStrings("ALBUM ARTIST", ...values);
    },
  },
  // MUSICBRAINZ_ALBUMARTISTID as the file has it (one value, or one per artist).
  albumArtistIds: { read: (file) => albumArtistIdsField.read(file), write: (file, values) => albumArtistIdsField.write(file, values) },
  composer: {
    read: (file) => texts(file.tag.composers),
    write: (file, values) => (file.tag.composers = values),
  },
  composerSort: {
    read: (file) => texts(file.tag.composersSort),
    write: (file, values) => (file.tag.composersSort = values),
  },
  conductor: {
    read: (file) => texts(file.tag.conductor),
    write: (file, values) => (file.tag.conductor = values[0] ?? undefined),
  },
  performers: performersField,
  movementName: movementNameField,
  movementNumber: movementCountField("MOVEMENT", "©mvi", 0),
  movementTotal: movementCountField("MOVEMENTTOTAL", "©mvc", 1),
  parentWork: parentWorkField,
  catalogue: catalogueField,
  work: { read: (file) => workField.read(file), write: (file, values) => workField.write(file, values) },
  workId: { read: (file) => workIdField.read(file), write: (file, values) => workIdField.write(file, values) },
  recordingMbid: {
    read: (file) => texts(file.tag.musicBrainzTrackId),
    write: (file, values) => {
      const id3 = id3Of(file);
      for (const frame of id3?.getFramesByClassType(Id3v2FrameClassType.UniqueFileIdentifierFrame) || []) {
        if (frame.owner === MUSICBRAINZ_UFID_OWNER) id3.removeFrame(frame);
      }
      file.tag.musicBrainzTrackId = values[0] ?? undefined;
    },
  },
};

// taglib grows the header of a fragmented MP4 without moving the data offsets
// its fragments point at, which breaks the audio. Aurral refuses them too.
function isFragmentedMp4(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    for (let offset = 0; offset + 8 <= size; ) {
      readSync(fd, header, 0, 16, offset);
      const type = header.toString("latin1", 4, 8);
      if (offset === 0 && type !== "ftyp") return false;
      if (type === "moof") return true;
      const boxSize = header.readUInt32BE(0);
      const length = boxSize === 1 ? Number(header.readBigUInt64BE(8)) : boxSize === 0 ? size - offset : boxSize;
      if (length < 8) return false;
      offset += length;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

export class UnsupportedFormat extends Error {}

// `asPath` names the format when the file itself is a temp copy.
function openFile(filePath, readStyle = READ_STYLE, asPath = filePath) {
  if (!isAudioPath(asPath)) throw new UnsupportedFormat(`can't tag ${path.extname(asPath) || "this kind of"} files`);
  if (isFragmentedMp4(filePath)) throw new UnsupportedFormat("can't tag fragmented MP4 files");
  try {
    return File.createFromPath(filePath, `taglib/${path.extname(asPath).slice(1).toLowerCase()}`, readStyle);
  } catch (error) {
    if (/unsupported format/i.test(String(error?.message))) throw new UnsupportedFormat("can't tag this kind of file");
    throw error;
  }
}

// The current values of fields the plugin writes: { field: string[] }.
export function readValues(filePath, fields) {
  const file = openFile(filePath);
  try {
    return Object.fromEntries(fields.map((field) => [field, WRITERS[field].read(file)]));
  } finally {
    file.dispose();
  }
}

// The fields of `fields` this file's kind of tag can hold.
export function supportedFields(filePath, fields) {
  const file = openFile(filePath);
  try {
    return fields.filter((field) => WRITERS[field].supports?.(file) ?? true);
  } finally {
    file.dispose();
  }
}

// One frame of a file's ID3v2.3 tag, as its bytes after the frame header;
// null for a tag stored any other way.
export function rawId3v23Frame(filePath, name) {
  const fd = openSync(filePath, "r");
  try {
    const header = Buffer.alloc(10);
    readSync(fd, header, 0, 10, 0);
    // Version 2.3 with no flags: not unsynchronized, no extended header.
    if (header.toString("latin1", 0, 3) !== "ID3" || header[3] !== 3 || header[5]) return null;
    const tag = Buffer.alloc(((header[6] & 0x7f) << 21) | ((header[7] & 0x7f) << 14) | ((header[8] & 0x7f) << 7) | (header[9] & 0x7f));
    readSync(fd, tag, 0, tag.length, 10);
    for (let at = 0; at + 10 <= tag.length && tag[at]; ) {
      const size = tag.readUInt32BE(at + 4);
      if (tag.toString("latin1", at, at + 4) === name) return tag[at + 9] || at + 10 + size > tag.length ? null : Buffer.from(tag.subarray(at + 10, at + 10 + size));
      at += 10 + size;
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

// taglib rewrites ID3's musician credits (TMCL) from a list of its own on
// every save, which drops the ones the file has. It also joins an ID3v2.3
// file's genres its own way: they are put back as the file's own bytes.
function keepId3Frames(id3, filePath) {
  const genres = id3.version === 3 && rawId3v23Frame(filePath, "TCON");
  const frame = genres && id3.frames.find((entry) => isFrame(entry, "TCON"));
  if (frame) {
    id3.removeFrame(frame);
    id3.addFrame(Id3v2UnknownFrame.fromData(frame.frameId, ByteVector.fromByteArray(genres)));
  }
  const setTextFrame = id3.setTextFrame;
  id3.setTextFrame = (identifier, ...values) => {
    if (identifier !== Id3v2FrameIdentifiers.TMCL) setTextFrame.call(id3, identifier, ...values);
  };
}

// Who plays, "Name (instrument)", without the producers and engineers an
// ID3v2.3 file lists beside them.
const playersOf = (file) => performersField.read(file).filter((value) => !NOT_PLAYING.test(value.match(/\(([^()]*)\)$/)?.[1] || ""));

// What the plugin needs to know about a file.
export function readTags(filePath) {
  const file = openFile(filePath, READ_WITH_PROPERTIES);
  try {
    const tag = file.tag;
    return {
      title: text(tag.title),
      artist: text(tag.performers?.[0]),
      albumArtist: text(tag.albumArtists?.[0]),
      album: text(tag.album),
      recordingMbid: text(tag.musicBrainzTrackId),
      releaseMbid: text(tag.musicBrainzReleaseId),
      releaseGroupMbid: text(tag.musicBrainzReleaseGroupId),
      // Every album artist ID: taglib's own property has only the first.
      albumArtistMbids: [...new Set([...albumArtistIdsField.read(file), text(tag.musicBrainzReleaseArtistId)].flatMap((v) => texts(v.split(/[;/]/))))],
      artistMbids: artistIdsField.read(file).flatMap((value) => texts(value.split(/[;/]/))),
      conductor: text(tag.conductor),
      // One value a performer, often with the instrument in brackets:
      // "Martha Argerich (piano)".
      performers: playersOf(file),
      genres: texts(tag.genres ?? []).flatMap((genre) => texts(genre.split(";"))),
      composer: texts(tag.composers ?? []),
      work: workField.read(file)[0] ?? "",
      // Some taggers put the work here and leave WORK empty.
      grouping: text(tag.grouping),
      workId: workIdField.read(file)[0] ?? "",
      trackNumber: positive(tag.track),
      discNumber: positive(tag.disc),
      durationMs: Math.round(file.properties?.durationMilliseconds || 0),
      year: Number.isSafeInteger(tag.year) && tag.year > 0 ? tag.year : null,
      label: text(tag.publisher),
    };
  } finally {
    file.dispose();
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// An M4A file keeps a field's values as one text joined by "; ", and taglib
// splits that text at every ";" when it reads it back. So "Chopin; Martha
// Argerich", a MusicBrainz credit, is written as given but reads back as two
// values. On an M4A file both sides are compared in that stored form.
const stored = (file, values) => (appleOf(file) && !xiphOf(file) ? texts(values.join("; ").split(";")) : values);
const sameOnFile = (file, read, wanted) => same(stored(file, read), stored(file, wanted));

// Of `values`, the fields that hold just that on the file.
export function heldFields(filePath, values) {
  const file = openFile(filePath);
  try {
    return Object.keys(values).filter((field) => sameOnFile(file, WRITERS[field].read(file), texts(values[field])));
  } finally {
    file.dispose();
  }
}

// The copies writeTags works on: `.aurral-classical-<uuid>.tagging` beside
// the file, and before 4.0.0 `.<the file's name>.<uuid>.tagging`, which was
// too long a name for a file whose own is long.
const COPY = /^\.(?:aurral-classical-|.+\.)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tagging$/;
const COPY_DEAD_MS = 60 * 60_000;
const cleared = new Set();

// A crash or a restart while a file was being tagged leaves its copy, as big
// as the file and hidden. No copy is worked on for an hour, so older ones go.
export async function clearDeadCopies(folder, names = null) {
  for (const name of names ?? (await fs.readdir(folder).catch(() => []))) {
    if (!COPY.test(name)) continue;
    const copy = path.join(folder, name);
    const stat = await fs.lstat(copy).catch(() => null);
    if (stat?.isFile() && Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) > COPY_DEAD_MS) await fs.rm(copy, { force: true }).catch(() => {});
  }
}

// The file was replaced, moved or written by something else meanwhile.
export class FileChanged extends Error {
  constructor() {
    super("the file changed while it was being tagged");
  }
}
const statOf = (file) =>
  fs.stat(file).catch((error) => {
    if (error.code === "ENOENT") throw new FileChanged();
    throw error;
  });

// Writes `values` ({ field: string[] }) and returns the fields that changed.
// Every other tag, cover art included, stays as it was. Writes to a copy
// beside the file and moves it into place, so a crash never leaves half a
// file, and a hard-linked file gets its own copy while the other link keeps
// its tags. The copy takes the file's place only while the file is still the
// one that was read (`since`, its stat then): a better download that arrived
// meanwhile stays, and a file that was moved doesn't come back.
export async function writeTags(filePath, values, { since = null } = {}) {
  const source = path.resolve(filePath);
  const before = since ?? (await statOf(source));
  const unchanged = async () => {
    const now = await statOf(source);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) throw new FileChanged();
  };
  if (since) await unchanged();
  const preview = openFile(source);
  let changed;
  try {
    changed = Object.keys(values).filter((field) => !sameOnFile(preview, WRITERS[field].read(preview), texts(values[field])));
  } finally {
    preview.dispose();
  }
  if (!changed.length) return [];
  // The copy has no audio extension, so a Library scan running meanwhile
  // never indexes it: a scan that did kept the old artist on the track,
  // since the copy's path sorts first, until a full rescan.
  const folder = path.dirname(source);
  if (!cleared.has(folder)) {
    cleared.add(folder);
    await clearDeadCopies(folder);
  }
  const working = path.join(folder, `.aurral-classical-${randomUUID()}.tagging`);
  await fs.copyFile(source, working, fs.constants.COPYFILE_FICLONE);
  try {
    const file = openFile(working, READ_STYLE, source);
    try {
      file.removeTags(ADDED_TAG_TYPES & ~file.tagTypesOnDisk);
      const id3 = id3Of(file);
      if (id3 && !(file.tagTypesOnDisk & TagTypes.Id3v2)) id3.version = 4;
      if (id3) keepId3Frames(id3, source);
      for (const field of changed) WRITERS[field].write(file, texts(values[field]));
      file.save();
    } finally {
      file.dispose();
    }
    const verified = openFile(working, READ_STYLE, source);
    try {
      for (const field of changed) {
        if (!sameOnFile(verified, WRITERS[field].read(verified), texts(values[field])))
          throw new Error(`Tag verification failed for ${field}`);
      }
    } finally {
      verified.dispose();
    }
    await unchanged();
    await fs.rename(working, source);
  } catch (error) {
    await fs.rm(working, { force: true }).catch(() => {});
    throw error;
  }
  return changed;
}
