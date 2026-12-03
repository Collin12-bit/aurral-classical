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
  Id3v2Settings,
  Id3v2UserTextInformationFrame,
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

// v0.3 8.2. Movement fields as Picard writes them to Vorbis comments.
// Picard's ID3 frames for them (MVNM, MVIN) are not frames node-taglib-sharp
// can write, so MP3 leaves them out (FORMAT_FIELDS). A work's catalogue
// number has no Picard field (CATALOGNUMBER is the release's): it is the
// plugin's own CLASSICAL_CATALOGUE.
const movementNameField = textField("MOVEMENTNAME", "MOVEMENTNAME", { name: "MOVEMENTNAME" });
const movementNumberField = textField("MOVEMENT", "MOVEMENT", { name: "MOVEMENT" });
const movementTotalField = textField("MOVEMENTTOTAL", "MOVEMENTTOTAL", { name: "MOVEMENTTOTAL" });
const catalogueField = textField("CLASSICAL_CATALOGUE", "CLASSICAL_CATALOGUE", { name: "CLASSICAL_CATALOGUE" });

// Performers as Picard writes them to Vorbis comments: PERFORMER, one value
// each, "Name (instrument)". Picard's ID3 frame for them (TMCL) is dropped by
// node-taglib-sharp when it saves, so MP3 leaves them out (FORMAT_FIELDS).
const performersField = {
  read: (file) => texts(xiphOf(file)?.getField("PERFORMER") ?? []),
  write(file, values) {
    xiphOf(file)?.setFieldAsStrings("PERFORMER", ...values);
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
  movementNumber: movementNumberField,
  movementTotal: movementTotalField,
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

// What each format may be written for classical tags (v0.3 8.2): FLAC, and
// MP3 without the movement fields and performers (no Picard ID3 frame this
// library writes). Other formats are listed as unsupported until their
// round-trip tests pass.
export const CLASSICAL_FIELDS = ["composer", "composerSort", "work", "movementName", "movementNumber", "movementTotal", "performers", "conductor", "catalogue", "workId"];
const NOT_ID3 = new Set(["movementName", "movementNumber", "movementTotal", "performers"]);
export const FORMAT_FIELDS = {
  ".flac": CLASSICAL_FIELDS,
  ".mp3": CLASSICAL_FIELDS.filter((field) => !NOT_ID3.has(field)),
};
export const writableFields = (filePath) => FORMAT_FIELDS[path.extname(String(filePath || "")).toLowerCase()] || [];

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
      // Vorbis PERFORMER, one value a performer, often with the instrument
      // in brackets: "Martha Argerich (piano)".
      performers: texts(xiphOf(file)?.getField("PERFORMER") ?? []),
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

// Writes `values` ({ field: string[] }) and returns the fields that changed.
// Every other tag, cover art included, stays as it was. Writes to a copy
// beside the file and moves it into place, so a crash never leaves half a
// file, and a hardlinked file gets its own copy while the other link keeps
// its tags.
export async function writeTags(filePath, values) {
  const source = path.resolve(filePath);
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
  const extension = path.extname(source);
  const working = path.join(path.dirname(source), `.${path.basename(source, extension)}.${randomUUID()}.tagging`);
  await fs.copyFile(source, working, fs.constants.COPYFILE_FICLONE);
  try {
    const file = openFile(working, READ_STYLE, source);
    try {
      file.removeTags(ADDED_TAG_TYPES & ~file.tagTypesOnDisk);
      const id3 = id3Of(file);
      if (id3 && !(file.tagTypesOnDisk & TagTypes.Id3v2)) id3.version = 4;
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
    await fs.rename(working, source);
  } catch (error) {
    await fs.rm(working, { force: true }).catch(() => {});
    throw error;
  }
  return changed;
}
