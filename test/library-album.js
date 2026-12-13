// A small tagged album on disk, and the album object Aurral's albumTarget()
// gives the plugin for it (backend/services/plugins/pluginContext.ts).
import path from "node:path";
import { File } from "node-taglib-sharp";
import { copyFixture } from "./helpers.js";
import { writeTags } from "../src/tags.js";

let nextTrackId = 1000;

// tracks: [{ title, artist?, composer?: [], genres?: [], work?, number?, disc?, mbid? }]
export async function tagAlbum(folder, { id, title, artist = "", tracks }, { firstId = (nextTrackId += 100) } = {}) {
  const listed = [];
  for (const [index, track] of tracks.entries()) {
    const number = track.number ?? index + 1;
    const disc = track.disc ?? 1;
    const file = await copyFixture("sine.flac", path.join(folder, `${disc}-${String(number).padStart(2, "0")}.flac`));
    const tagged = File.createFromPath(file);
    try {
      tagged.tag.title = track.title;
      tagged.tag.performers = [track.artist ?? artist];
      tagged.tag.albumArtists = [artist];
      tagged.tag.album = title;
      tagged.tag.composers = track.composer ?? [];
      tagged.tag.genres = track.genres ?? ["Classical"];
      tagged.tag.track = number;
      tagged.tag.disc = disc;
      tagged.save();
    } finally {
      tagged.dispose();
    }
    if (track.work) await writeTags(file, { work: [track.work] });
    listed.push({
      id: firstId + index,
      path: file,
      title: track.title,
      artist: track.artist ?? artist,
      album: title,
      durationMs: 1000,
      mbid: track.mbid ?? null,
      trackNumber: number,
      discNumber: disc,
    });
  }
  return { id, title, artist, mbid: null, releaseGroupMbid: null, year: null, tracks: listed };
}

const FIFTH = "Symphony No. 5 in C minor, Op. 67";
export const fifth = (movements = ["Allegro con brio", "Andante con moto", "Scherzo. Allegro", "Allegro"]) => ({
  title: "Beethoven: Symphony No. 5",
  artist: "Berliner Philharmoniker",
  tracks: movements.map((movement, i) => ({
    title: `${FIFTH}: ${["I", "II", "III", "IV"][i]}. ${movement}`,
    composer: ["Ludwig van Beethoven"],
    work: FIFTH,
  })),
});
