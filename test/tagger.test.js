import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { File, TagTypes, Id3v2UserTextInformationFrame } from "node-taglib-sharp";
import plugin, { makeContext, waitForBackgroundTagging, waitForScheduledTagging } from "../src/index.js";
import { DEFAULT_ORDER, ROLES } from "../src/roles.js";
import { parseOrder, separatorFrom } from "../src/settings.js";
import { readTags, readValues, writeTags } from "../src/tags.js";
import { enqueue, readProcessed, runQueue, withTagging } from "../src/tagger.js";
import { baseSettings, copyFixture, EXPECTED_ARTIST, fakeFetch, RECORDING, symphonyEntities, tempFolders, waitFor } from "./helpers.js";

let folders;
let fetchImpl;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  folders = await tempFolders();
  fetchImpl = fakeFetch({ entities: symphonyEntities() });
  globalThis.fetch = fetchImpl;
});
afterEach(async () => {
  await waitForBackgroundTagging();
  globalThis.fetch = realFetch;
  await fs.rm(folders.root, { recursive: true, force: true });
});

const input = (extra = {}) => ({ settings: baseSettings, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, ...extra });

// The album and artist menu actions only plan (v0.3 8.7); `act` chooses one
// and then confirms its request, as an admin does in the editor. Returns the
// confirmed run's message, or the plan's when nothing was planned.
async function act(name, request) {
  const { listRequests, applyRequest } = await import("../src/tag-requests.js");
  const before = new Set(listRequests(request).map((entry) => entry.id));
  const planned = await plugin.actions[name](request);
  const made = listRequests(request).find((entry) => !before.has(entry.id));
  if (!made) return planned;
  return applyRequest(makeContext(request), made.id, request.user);
}

test("enabling the plugin without file-write opt-in never tags existing media", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "readonly-default.flac"));
  const before = await fs.readFile(file);
  const settings = { mbMirror: baseSettings.mbMirror };
  await plugin.events["download.finished"](input({ settings, track: { path: file } }));
  await plugin.scheduled(input({ settings }));
  assert.deepEqual(await fs.readFile(file), before);
});

for (const scenario of ["legacy rename", "legacy tag fill", "rename and tag fill", "rename and retag", "MP3 tag fill", "M4A tag fill", "Opus tag fill"]) {
  test(`original tags follow a file after ${scenario}`, async () => {
    const ext = { "MP3 tag fill": "mp3", "M4A tag fill": "m4a", "Opus tag fill": "opus" }[scenario] ?? "flac";
    const old = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, `manual.${ext}`));
    const file = path.join(folders.libraryFolder, `01 - Allegro.${ext}`);
    const user = { id: 1, role: "admin" };
    const request = (file) => input({ user, album: { title: "Moved album", tracks: [{ path: file }] } });
    const original = { artist: ["Custom artist"], composer: ["Custom composer"], work: ["Custom work"] };
    await writeTags(old, original);
    await act("tag-album", request(old));
    assert.equal(readTags(old).artist, EXPECTED_ARTIST);

    const backupFile = path.join(folders.dataFolder, "originals.json");
    if (scenario.startsWith("legacy")) {
      const backups = JSON.parse(await fs.readFile(backupFile, "utf8"));
      delete backups[old].fingerprint;
      delete backups[old].position;
      await fs.writeFile(backupFile, JSON.stringify(backups));
    }
    if (scenario !== "legacy rename") {
      // Aurral can write missing tags before moving the file.
      const audio = File.createFromPath(old);
      audio.tag.comment = "Make the file different without changing audio";
      audio.save();
      audio.dispose();
    }
    await fs.rename(old, file);
    if (scenario === "legacy tag fill") {
      for (const action of ["tag-album", "untag-album"]) {
        const result = await act(action, request(file));
        assert.match(result.message, /could not verify the saved tag backup/);
      }
      const backups = JSON.parse(await fs.readFile(backupFile, "utf8"));
      assert.deepEqual(Object.keys(backups), [old]);
      return;
    }
    if (scenario === "rename and retag") await act("tag-album", request(file));

    const result = await act("untag-album", request(file));
    assert.match(result.message, /1 restored/);
    assert.deepEqual(readValues(file, Object.keys(original)), original);
    assert.deepEqual(JSON.parse(await fs.readFile(backupFile, "utf8")), {});
  });
}

test("a moved file never claims an ambiguous original tag backup", async () => {
  const [first, second] = await Promise.all(["first.flac", "second.flac"].map(
    (name) => copyFixture("sine.flac", path.join(folders.libraryFolder, name)),
  ));
  const user = { id: 1, role: "admin" };
  const request = (...files) => input({ user, album: { title: "Two copies", tracks: files.map((path) => ({ path })) } });
  await writeTags(first, { artist: ["First original"] });
  await writeTags(second, { artist: ["Second original"] });
  await act("tag-album", request(first, second));

  const moved = path.join(folders.libraryFolder, "moved.flac");
  await fs.rename(first, moved);
  await fs.unlink(second);
  const backupFile = path.join(folders.dataFolder, "originals.json");
  const before = await fs.readFile(backupFile, "utf8");

  for (const action of ["tag-album", "untag-album"]) {
    const result = await act(action, request(moved));
    assert.match(result.message, /multiple saved tag backups match this file/);
  }
  assert.equal(readTags(moved).artist, EXPECTED_ARTIST);
  assert.equal(await fs.readFile(backupFile, "utf8"), before);
});

test("a failed atomic replacement preserves original audio and the persisted backup", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder,"failure.flac"));
  const album = {title:"Failure",tracks:[{path:file}]};
  await act("tag-album", input({user:{id:1,role:"admin"},album}));
  const before = await fs.readFile(file);
  const backup = await fs.readFile(path.join(folders.dataFolder,"originals.json"));
  const rename = fs.rename;
  fs.rename = async (source, target) => {
    if (String(source).endsWith(".tagging")) throw Object.assign(new Error("Read-only fixture"),{code:"EROFS"});
    return rename(source,target);
  };
  try {
    const result = await act("untag-album", input({user:{id:1,role:"admin"},album}));
    assert.match(result.message,/1 skipped/);
  } finally { fs.rename = rename; }
  assert.deepEqual(await fs.readFile(file),before);
  assert.deepEqual(await fs.readFile(path.join(folders.dataFolder,"originals.json")),backup);
});

test("conductor, performer and artist ID tags are read in each format that has them", async () => {
  for (const ext of ["flac", "mp3"]) {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, `credits.${ext}`));
    const f = File.createFromPath(file);
    try {
      f.tag.conductor = "Claudio Abbado";
      const xiph = f.getTag(TagTypes.Xiph, false);
      if (xiph) {
        xiph.setFieldAsStrings("PERFORMER", "Maurizio Pollini (piano)", "Wiener Philharmoniker");
        xiph.setFieldAsStrings("MUSICBRAINZ_ARTISTID", "id-1; id-2");
      }
      f.save();
    } finally {
      f.dispose();
    }
    const tags = readTags(file);
    assert.equal(tags.conductor, "Claudio Abbado", ext);
    assert.deepEqual(tags.performers, ext === "flac" ? ["Maurizio Pollini (piano)", "Wiener Philharmoniker"] : [], ext);
    assert.deepEqual(tags.artistMbids, ext === "flac" ? ["id-1", "id-2"] : [], ext);
  }
  // Who plays, in the other formats' own ways; not who else a file credits.
  for (const [ext, version] of [["mp3", 4], ["mp3", 3], ["m4a"], ["opus"]]) {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, `players-${version}.${ext}`));
    if (version) {
      const f = File.createFromPath(file);
      f.getTag(TagTypes.Id3v2, true).version = version;
      f.save();
      f.dispose();
    }
    await writeTags(file, { performers: ["Maurizio Pollini (piano)", "Wiener Philharmoniker", "Rainer Brock (producer)", "Günter Hermanns (recording engineer)"] });
    assert.deepEqual(readTags(file).performers, ["Maurizio Pollini (piano)", "Wiener Philharmoniker"], `${ext} ${version ?? ""}`);
  }
  const plain = readTags(await copyFixture("sine.flac", path.join(folders.libraryFolder, "plain.flac")));
  assert.deepEqual([plain.conductor, plain.performers], ["", []]);
});

function otherTags(file) {
  const f = File.createFromPath(file);
  try {
    const xiph = f.getTag(TagTypes.Xiph, false);
    return {
      artists: xiph?.getField("ARTISTS") ?? null,
      genres: f.tag.genres,
      pictures: f.tag.pictures.length,
      aurralIds: xiph?.getField("AURRAL_IDS") ?? null,
    };
  } finally {
    f.dispose();
  }
}

for (const ext of ["flac", "mp3", "m4a", "opus"]) {
  test(`download.finished tags a ${ext} in the background and keeps every other tag`, async () => {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, "Beethoven", `01 Allegro.${ext}`));
    // Some taggers put the work in GROUPING: the model reads it in every format.
    const grouped = File.createFromPath(file);
    try {
      grouped.tag.grouping = "Symphony No. 5 in C minor, op. 67";
      grouped.save();
    } finally {
      grouped.dispose();
    }
    const before = otherTags(file);
    const started = Date.now();
    await plugin.events["download.finished"](input({ event: "download.finished", track: { path: file, mbid: RECORDING }, source: "test" }));
    assert.ok(Date.now() - started < 1000, "the event answers right away");
    await waitFor(async () => (await readProcessed(makeContext(input())))[await fs.realpath(file)]);
    const tags = readTags(file);
    assert.equal(tags.artist, EXPECTED_ARTIST);
    assert.deepEqual(tags.composer, ["Ludwig van Beethoven"]);
    assert.equal(tags.work, "Symphony No. 5 in C minor, op. 67: I. Allegro con brio");
    assert.equal(tags.workId, "mvt1");
    assert.equal(tags.grouping, "Symphony No. 5 in C minor, op. 67");
    assert.equal(tags.recordingMbid, RECORDING);
    assert.equal(tags.title, "Symphony No. 5: I.");
    assert.deepEqual(otherTags(file), before);
    const leftovers = (await fs.readdir(path.dirname(file))).filter((n) => n.startsWith("."));
    assert.deepEqual(leftovers, []);
  });
}

test("the schedule finds classical files nobody queued, once", async () => {
  const classical = await copyFixture("sine.flac", path.join(folders.libraryFolder, "a", "classical.flac"));
  await plugin.scheduled(input());
  assert.equal(readTags(classical).artist, EXPECTED_ARTIST);
  const calls = fetchImpl.mbCalls().length;
  await plugin.scheduled(input());
  assert.equal(fetchImpl.mbCalls().length, calls, "nothing is looked up again");
});

test("the schedule skips files whose genres say they aren't classical, without lookups", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "rock.flac"));
  const f = File.createFromPath(file);
  f.tag.genres = ["rock"];
  f.save();
  f.dispose();
  await plugin.scheduled(input());
  assert.equal(fetchImpl.mbCalls().length, 0);
  const processed = await readProcessed(makeContext(input()));
  assert.equal(processed[await fs.realpath(file)].reason, "non-classical");
  assert.equal(readTags(file).artist, "Berliner Philharmoniker, Herbert von Karajan");
});

test("a recording without a composer is left alone and recorded", async () => {
  const entities = symphonyEntities();
  entities["work:mvt1"].relations = [];
  entities["work:sym5"].relations = [];
  globalThis.fetch = fakeFetch({ entities });
  const file = await copyFixture("sine.mp3", path.join(folders.libraryFolder, "x.mp3"));
  const before = await fs.readFile(file);
  await plugin.scheduled(input());
  assert.deepEqual(await fs.readFile(file), before);
  const processed = await readProcessed(makeContext(input()));
  assert.equal(processed[await fs.realpath(file)].reason, "no composer");
});

test("MusicBrainz being down leaves files queued for later", async () => {
  globalThis.fetch = async () => new Response("down", { status: 503 });
  const ctx = makeContext(input());
  ctx.mb.retryWaitMs = 1;
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "x.flac"));
  await enqueue(ctx, [file]);
  const stats = await runQueue(ctx, 5000);
  assert.equal(stats.tagged, 0);
  assert.equal(stats.left, 1);
});

test("files outside the Library are never written", async () => {
  const outside = await copyFixture("sine.flac", path.join(folders.root, "elsewhere", "x.flac"));
  const before = await fs.readFile(outside);
  const ctx = makeContext(input());
  await enqueue(ctx, [outside]);
  const stats = await runQueue(ctx, 5000);
  assert.equal(stats.skipped["outside the Library"], 1);
  assert.deepEqual(await fs.readFile(outside), before);
});

test("only one process tags at a time", async () => {
  const ctx = makeContext(input());
  let second;
  await withTagging(ctx, async () => {
    second = await runQueue(ctx, 1000);
  });
  assert.equal(second, null);
});

test("Tag as classical on an album retags its files", async () => {
  const file = await copyFixture("sine.opus", path.join(folders.libraryFolder, "album", "01.opus"));
  const result = await act("tag-album", 
    input({ user: { id: 1, role: "admin" }, album: { title: "Symphony No. 5", tracks: [{ path: file }, { path: null }] } }),
  );
  assert.match(result.message, /1 tagged/);
  assert.ok(result.message.length < 500);
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("Tag as classical on an artist finds the artist's files", async () => {
  const mine = await copyFixture("sine.flac", path.join(folders.libraryFolder, "Ludwig van Beethoven", "01.flac"));
  const other = await copyFixture("sine.flac", path.join(folders.libraryFolder, "Someone Else", "01.flac"));
  const f = File.createFromPath(other);
  f.tag.albumArtists = ["Someone Else"];
  f.save();
  f.dispose();
  const result = await act("tag-artist", 
    input({ user: { id: 1, role: "admin" }, artist: { id: 3, name: "Ludwig van Beethoven", mbid: null, albums: [] } }),
  );
  assert.match(result.message, /^Ludwig van Beethoven: 1 tagged/);
  assert.equal(readTags(mine).artist, EXPECTED_ARTIST);
  assert.equal(readTags(other).artist, "Berliner Philharmoniker, Herbert von Karajan");
});

test("settings change the separator and order", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "x.flac"));
  const settings = { ...baseSettings, separator: "/", nameOrder: "composer, conductor, ensemble" };
  await plugin.scheduled(input({ settings }));
  assert.equal(readTags(file).artist, "Ludwig van Beethoven / Herbert von Karajan / Berlin Philharmonic");
});

test("changing Name order or Separator has the Library pass tag files again in the new format", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "fmt.flac"));
  await plugin.scheduled(input());
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
  await plugin.scheduled(input({ settings: { ...baseSettings, separator: "/", nameOrder: "conductor, ensemble, composer" } }));
  assert.equal(readTags(file).artist, "Herbert von Karajan / Berlin Philharmonic / Ludwig van Beethoven");
  // Back to the defaults: tagged again the default way.
  await plugin.scheduled(input());
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("the Names setting writes names as MusicBrainz lists them, and tags the Library again when it changes", async () => {
  const setting = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8")).settings.find((entry) => entry.key === "names");
  const [english, local] = setting.options.map((option) => option.value);
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "names.flac"));
  await plugin.scheduled(input());
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
  const { mtimeMs } = await fs.stat(file);
  await plugin.scheduled(input({ settings: { ...baseSettings, names: english } }));
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs, "the default is what a file tagged before the setting has");
  await plugin.scheduled(input({ settings: { ...baseSettings, names: local } }));
  assert.equal(readTags(file).artist, EXPECTED_ARTIST.replace("Berlin Philharmonic", "Berliner Philharmoniker"));
  await plugin.scheduled(input());
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("Name order is chips: the default and the suggestions are the plugin's own roles", async () => {
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const setting = manifest.settings.find((entry) => entry.key === "nameOrder");
  assert.equal(setting.type, "tags");
  assert.deepEqual([...setting.suggestions, "credited"], ROLES);
  assert.deepEqual(parseOrder(setting.default), DEFAULT_ORDER);
  assert.equal(setting.placeholder, setting.default);
  assert.ok(setting.placeholder.length <= 60 && setting.help.length <= 300, "Aurral's limits");
});

test("Separator is a dropdown, and one typed before it still wins", async () => {
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const choice = manifest.settings.find((entry) => entry.key === "separatorChoice");
  // Aurral shows the first option when nothing was chosen.
  assert.equal(separatorFrom({ separatorChoice: choice.options[0].value }), separatorFrom({}));
  assert.deepEqual(choice.options.map(({ value }) => separatorFrom({ separatorChoice: value })), [" — ", "; ", ", ", " / "]);
  assert.equal(manifest.settings.find((entry) => entry.key === "separator").type, "text");
  assert.equal(separatorFrom({ separator: "|" }), " | ");
  assert.equal(separatorFrom({ separator: "|", separatorChoice: ";" }), " | ");
  assert.equal(separatorFrom({ separator: " ", separatorChoice: ";" }), "; ");

  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "dropdown.flac"));
  await plugin.scheduled(input({ settings: { ...baseSettings, separatorChoice: "/" } }));
  assert.equal(readTags(file).artist, EXPECTED_ARTIST.replaceAll(" — ", " / "));
});

test("a file tagged with no Name order set isn't tagged again for the manifest's default", async () => {
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  const nameOrder = manifest.settings.find((entry) => entry.key === "nameOrder").default;
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "chips.flac"));
  await plugin.scheduled(input());
  const { mtimeMs } = await fs.stat(file);
  await plugin.scheduled(input({ settings: { ...baseSettings, nameOrder } }));
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("a mistyped Name order stops tagging, with a reason, but nothing else", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "typo.flac"));
  const before = readTags(file).artist;
  const typo = input({ settings: { ...baseSettings, nameOrder: "composser, conductor" } });
  await assert.rejects(plugin.test(typo), /"composser" isn't a role.*Downloads still work/);
  const result = await act("tag-album", { ...typo, user: { id: 1, role: "admin" }, album: { title: "Typo", tracks: [{ path: file }] } });
  assert.match(result.message, /isn't a role.*Nothing was tagged/);
  await plugin.scheduled(typo);
  assert.equal(readTags(file).artist, before, "the Library pass waits too");
});

test("a recording MusicBrainz doesn't have is recorded, not retried", async () => {
  globalThis.fetch = fakeFetch({ entities: {} });
  const ctx = makeContext(input());
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "gone.flac"));
  await enqueue(ctx, [file]);
  const stats = await runQueue(ctx, 5000);
  assert.equal(stats.skipped["not on MusicBrainz"], 1);
  assert.equal(stats.left, 0);
});

const tagsOf = (file) => {
  const t = readTags(file);
  return { artist: t.artist, composer: t.composer, work: t.work, workId: t.workId, recording: t.recordingMbid, title: t.title };
};

for (const ext of ["flac", "mp3", "m4a", "opus"]) {
  test(`restore preserves seven original classical values in ${ext}`, async () => {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, `restore.${ext}`));
    const values = Array.from({ length: 7 }, (_, i) => `Original ${i + 1}`);
    const original = { composer: values, work: values, workId: values };
    await writeTags(file, original);
    const album = { title: "Restore", tracks: [{ path: file }] };
    await act("tag-album", input({ user: { id: 1, role: "admin" }, album }));
    const result = await act("untag-album", input({ user: { id: 1, role: "admin" }, album }));
    assert.match(result.message, /1 restored/);
    assert.deepEqual(readValues(file, Object.keys(original)), original);
  });

  test(`Remove leaves an untouched ${ext}'s own composer, work and artist alone`, async () => {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, `seven.${ext}`));
    const values = Array.from({ length: 7 }, (_, i) => `Value ${i + 1}`);
    await writeTags(file, { composer: values, work: values, workId: values });
    const before = await fs.readFile(file);
    const result = await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Seven", tracks: [{ path: file }] } }));
    assert.match(result.message, /nothing to write \(1 skipped \(no saved original tags\)\)/);
    assert.doesNotMatch(result.message, /cleared/);
    assert.deepEqual(await fs.readFile(file), before);
  });

  test(`a second Remove leaves a restored ${ext} as the first put it back`, async () => {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, `twice.${ext}`));
    await writeTags(file, { composer: ["Their composer"], work: ["Their work"] });
    const album = { title: "Twice", tracks: [{ path: file }] };
    await act("tag-album", input({ user: { id: 1, role: "admin" }, album }));
    assert.equal(readTags(file).artist, EXPECTED_ARTIST);
    assert.match((await act("untag-album", input({ user: { id: 1, role: "admin" }, album }))).message, /1 restored/);
    const restored = await fs.readFile(file);
    const second = await act("untag-album", input({ user: { id: 1, role: "admin" }, album }));
    assert.match(second.message, /nothing to write \(1 skipped \(no saved original tags\)\)/);
    assert.deepEqual(await fs.readFile(file), restored);
    assert.deepEqual(readValues(file, ["composer", "work"]), { composer: ["Their composer"], work: ["Their work"] });
  });
}

for (const ext of ["flac", "mp3", "m4a"]) {
  test(`Remove classical tags restores a ${ext} exactly, and it stays untagged`, async () => {
    const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, "album", `01.${ext}`));
    const before = tagsOf(file);
    const others = otherTags(file);
    await plugin.scheduled(input());
    assert.equal(readTags(file).artist, EXPECTED_ARTIST);
    const album = { title: "Symphony No. 5", tracks: [{ path: file }] };
    const result = await act("untag-album", input({ user: { id: 1, role: "admin" }, album }));
    assert.match(result.message, /^"Symphony No. 5": 1 restored/);
    assert.deepEqual(tagsOf(file), before);
    assert.deepEqual(otherTags(file), others);
    // The schedule leaves it alone from now on...
    await plugin.scheduled(input());
    assert.deepEqual(tagsOf(file), before);
    // ...until an admin tags it as classical again.
    await act("tag-album", input({ user: { id: 1, role: "admin" }, album }));
    assert.equal(readTags(file).artist, EXPECTED_ARTIST);
  });
}

test("an untouched file with the plugin's exact artist credit keeps its tags byte-for-byte", async () => {
  const entities = symphonyEntities();
  entities["release:rel1"] = {
    id: "rel1",
    media: [{ position: 1, tracks: [{ position: 1, recording: { id: RECORDING }, "artist-credit": [
      { name: "Berliner Philharmoniker", joinphrase: ", ", artist: { id: "bpo" } }, { name: "Herbert von Karajan", artist: { id: "kara" } },
    ] }] }],
  };
  globalThis.fetch = fakeFetch({ entities });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "old", "01.flac"));
  await writeTags(file, { artist: [EXPECTED_ARTIST], composer: ["Ludwig van Beethoven"], work: ["Symphony No. 5"] });
  const f = File.createFromPath(file);
  f.tag.musicBrainzReleaseId = "rel1";
  f.save();
  f.dispose();
  const before = await fs.readFile(file);
  for (let i = 0; i < 2; i++) {
    const result = await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Old", tracks: [{ path: file }] } }));
    assert.match(result.message, /nothing to write \(1 skipped \(no saved original tags\)\)/);
    assert.deepEqual(await fs.readFile(file), before);
  }
  // A processed record and matching artist alone do not establish a match.
  const real = await fs.realpath(file);
  const stat = await fs.stat(real);
  await fs.writeFile(
    path.join(folders.dataFolder, "processed.json"),
    JSON.stringify({ [real]: { mtimeMs: Math.round(stat.mtimeMs), size: stat.size, status: "tagged", recording: RECORDING, artist: EXPECTED_ARTIST } }),
  );
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Old", tracks: [{ path: file }] } }));
  assert.deepEqual(await fs.readFile(file), before);
});

test("Remove rebuilds the release track credit after reinstalling without an originals backup", async () => {
  const entities = tchaikovskyEntities();
  entities["release:rel1"] = {
    id: "rel1",
    media: [{ tracks: [{ recording: { id: RECORDING }, "artist-credit": [{ name: "Release performer" }] }] }],
  };
  globalThis.fetch = fakeFetch({ entities });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "reinstall.flac"));
  await writeTags(file, { artist: ["Custom artist"], composer: ["Custom composer"], work: ["Custom work"] });
  await withAlbumArtist(file, ["Custom album artist"], ["pti"]);
  const taggedFile = File.createFromPath(file);
  taggedFile.tag.musicBrainzReleaseId = "rel1";
  taggedFile.save();
  taggedFile.dispose();

  const request = input({ user: { id: 1, role: "admin" }, album: { title: "Reinstall", tracks: [{ path: file }] } });
  await act("tag-album", request);
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
  assert.equal(readTags(file).albumArtist, "Pyotr Tchaikovsky");

  const afterReinstall = { ...request, dataFolder: path.join(folders.root, "reinstalled") };
  await fs.mkdir(afterReinstall.dataFolder);
  const result = await act("untag-album", afterReinstall);
  assert.match(result.message, /1 rebuilt from MusicBrainz/);
  assert.deepEqual(readValues(file, ["artist", "composer", "work", "workId"]), {
    artist: ["Release performer"], composer: [], work: [], workId: [],
  });
  assert.equal(readTags(file).albumArtist, "Пётр Ильич Чайковский");
  const restored = await fs.readFile(file);
  assert.match((await act("untag-album", afterReinstall)).message, /nothing to write/);
  assert.deepEqual(await fs.readFile(file), restored);
});

test("a second Remove leaves a file whose own tags were already in the plugin's format", async () => {
  // As on a Library an earlier tagger wrote in the plugin's format: the
  // file's own tags look like the plugin's.
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "earlier", "01.flac"));
  await writeTags(file, { artist: [EXPECTED_ARTIST], composer: ["Ludwig van Beethoven"], work: ["Their work"] });
  const album = { title: "Earlier", tracks: [{ path: file }] };
  await plugin.scheduled(input());
  await act("tag-album", input({ user: { id: 1, role: "admin" }, album }));
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album }));
  const restored = await fs.readFile(file);
  assert.deepEqual(readValues(file, ["artist", "composer", "work"]), { artist: [EXPECTED_ARTIST], composer: ["Ludwig van Beethoven"], work: ["Their work"] });
  const second = await act("untag-album", input({ user: { id: 1, role: "admin" }, album }));
  assert.match(second.message, /1 skipped \(no saved original tags\)/);
  assert.deepEqual(await fs.readFile(file), restored);
});

test("files with no evidence of being classical are left alone, unless an admin says so", async () => {
  const entities = symphonyEntities();
  delete entities["artist:beet"]["life-span"];
  delete entities["work:sym5"].type;
  globalThis.fetch = fakeFetch({ entities });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "unsure", "01.flac"));
  // Its genre tags don't count as evidence either.
  const f = File.createFromPath(file);
  f.tag.genres = [];
  f.save();
  f.dispose();
  await plugin.scheduled(input());
  const processed = await readProcessed(makeContext(input()));
  assert.equal(processed[await fs.realpath(file)].reason, "not clearly classical");
  assert.equal(readTags(file).artist, "Berliner Philharmoniker, Herbert von Karajan");
  await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Unsure", tracks: [{ path: file }] } }));
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("a song isn't classical for its composer's dates alone, unless they are early", async () => {
  // Berlin and Porter were born before 1900 too.
  const tagged = async (born, type) => {
    const entities = symphonyEntities();
    entities["artist:beet"]["life-span"] = { begin: born };
    entities["work:sym5"].type = type;
    globalThis.fetch = fakeFetch({ entities });
    const folder = path.join(folders.libraryFolder, `${born}-${type}`);
    const file = await copyFixture("sine.flac", path.join(folder, "01.flac"));
    await fs.rm(path.join(folders.dataFolder, "mb-cache"), { recursive: true, force: true });
    await plugin.scheduled(input());
    return readTags(file).artist === EXPECTED_ARTIST;
  };
  assert.equal(await tagged("1888-05-11", "Song"), false);
  assert.equal(await tagged("1888-05-11", null), true);
  assert.equal(await tagged("1797-01-31", "Song"), true);
});

test("tagging and removing tags are for admins, whatever Aurral lets through", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "guarded.flac"));
  const before = await fs.readFile(file);
  const album = { id: 1, title: "Guarded", tracks: [{ path: file }] };
  const artist = { id: 1, name: "Ludwig van Beethoven", albums: [] };
  for (const user of [{ id: 2, role: "user" }, undefined])
    for (const [name, target] of [["tag-album", { album }], ["untag-album", { album }], ["tag-artist", { artist }]])
      await assert.rejects(plugin.actions[name](input({ user, ...target })), /Only an admin/, name);
  assert.deepEqual(await fs.readFile(file), before);
});

test("an album too large to look up in one run is tagged as far as it got, and the next run goes on", async () => {
  const { applyRequest, requestTags } = await import("../src/tag-requests.js");
  const files = [];
  for (const n of [1, 2, 3]) files.push(await copyFixture("sine.flac", path.join(folders.libraryFolder, "box", `0${n}.flac`)));
  const context = makeContext(input());
  // Time runs out while the second file is looked up.
  let asked = 0;
  const resolve = context.resolver.resolve.bind(context.resolver);
  const until = { valueOf: () => (asked >= 2 ? 0 : Infinity) };
  context.resolver.resolve = (...args) => (asked++, resolve(...args));
  const planned = await requestTags(context, files, { mode: "tag", what: "Box", actor: { id: 1 }, until });
  assert.ok(planned.notes.includes("1 left for lack of time: choose it again to go on"), planned.notes.join());
  assert.match((await applyRequest(context, planned.id, { id: 1 })).message, /^Box: 2 tagged/);
  assert.deepEqual(files.map((file) => readTags(file).artist === EXPECTED_ARTIST), [true, true, false]);
  const user = { id: 1, role: "admin" };
  await plugin.actions["tag-album"](input({ user, album: { id: 1, title: "Box", tracks: files.map((file) => ({ path: file })) } }));
  assert.ok(files.every((file) => readTags(file).artist === EXPECTED_ARTIST));
});

test("soundtracks and Christmas albums are never tagged, even by Tag as classical", async () => {
  for (const album of [{ "secondary-types": ["Soundtrack"] }, { genres: [{ name: "christmas music", count: 2 }, { name: "classical", count: 3 }] }]) {
    const entities = symphonyEntities();
    entities["release-group:rg-x"] = { id: "rg-x", ...album };
    globalThis.fetch = fakeFetch({ entities });
    const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, `x-${Math.random()}`, "01.flac"));
    const f = File.createFromPath(file);
    f.tag.musicBrainzReleaseGroupId = "rg-x";
    f.save();
    f.dispose();
    const result = await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
    assert.match(result.message, /skipped \(non-classical\)/);
    assert.equal(readTags(file).artist, "Berliner Philharmoniker, Herbert von Karajan");
  }
});

test("Aurral is asked to rescan the Library after tags change, and only then", async () => {
  const refreshes = [];
  globalThis.fetch = fakeFetch({
    entities: symphonyEntities(),
    // The classical model's scheduled sync also asks for a library snapshot; this test is about refreshes.
    aurral: (method, route, body) => (route.includes("/user-operations/") || refreshes.push([method, route, body]), new Response("{}", { status: 202 })),
  });
  const api = { url: "http://aurral.test/api", key: "plugin-key" };
  await copyFixture("sine.flac", path.join(folders.libraryFolder, "a", "01.flac"));
  await plugin.scheduled(input({ api }));
  assert.deepEqual(refreshes, [["POST", "/library/refresh", { mode: "quick" }]]);
  await plugin.scheduled(input({ api }));
  assert.equal(refreshes.length, 1, "nothing changed the second time");
});

test("the copy being tagged has no audio extension, so a Library scan never picks it up", async () => {
  const fsp = (await import("node:fs/promises")).default;
  const copies = [];
  const realCopy = fsp.copyFile;
  fsp.copyFile = (from, to, mode) => (copies.push(to), realCopy(from, to, mode));
  try {
    for (const ext of ["flac", "mp3", "m4a", "opus"]) {
      const file = await copyFixture(`sine.${ext}`, path.join(folders.libraryFolder, "t", `01.${ext}`));
      copies.length = 0;
      const { writeTags } = await import("../src/tags.js");
      assert.deepEqual(await writeTags(file, { artist: ["Someone — Else"] }), ["artist"]);
      assert.equal(readTags(file).artist, "Someone — Else");
      assert.equal(copies.length, 1);
      assert.match(path.basename(copies[0]), /^\.aurral-classical-[0-9a-f-]+\.tagging$/);
    }
  } finally {
    fsp.copyFile = realCopy;
  }
});

async function withAlbumArtist(file, names, ids, releaseGroup = null) {
  const f = File.createFromPath(file);
  f.tag.albumArtists = names;
  const xiph = f.getTag(TagTypes.Xiph, false);
  xiph.setFieldAsStrings("MUSICBRAINZ_ALBUMARTISTID", ...ids);
  if (releaseGroup) xiph.setFieldAsStrings("MUSICBRAINZ_RELEASEGROUPID", releaseGroup);
  f.save();
  f.dispose();
}
const tchaikovskyEntities = () => {
  const e = symphonyEntities();
  e["artist:pti"] = { id: "pti", name: "Пётр Ильич Чайковский", "sort-name": "Tchaikovsky, Pyotr Ilyich", aliases: [{ name: "Pyotr Ilyich Tchaikovsky", locale: "en", primary: true }] };
  e["release-group:ptigroup"] = {
    id: "ptigroup",
    "artist-credit": [
      { name: "Pyotr Ilyich Tchaikovsky", joinphrase: "; ", artist: { id: "pti" } },
      { name: "Berlin Philharmonic Orchestra", joinphrase: ", ", artist: { id: "bpo" } },
      { name: "Claudio Abbado", artist: { id: "abbado" } },
    ],
  };
  return e;
};

test("the scheduled Library pass answers Aurral in time and keeps working afterwards, one pass at a time", async () => {
  const fetchHere = fakeFetch({ entities: tchaikovskyEntities() });
  globalThis.fetch = fetchHere;
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "later", "01.flac"));
  await withAlbumArtist(file, ["Пётр Ильич Чайковский"], ["pti"]);
  // The call may answer before the pass is done: here at once.
  await plugin.scheduled(input({ scheduleCallMs: 0 }));
  await plugin.scheduled(input({ scheduleCallMs: 0 }));
  await waitForScheduledTagging();
  assert.equal(readTags(file).albumArtist, "Pyotr Tchaikovsky", "tagged after the call returned");
  const recordingCalls = fetchHere.calls.filter((c) => c.url.includes("/recording/")).length;
  assert.ok(recordingCalls <= 2, `one pass looked the recording up, not two (${recordingCalls})`);
});

test("an album Aurral files under one artist gets that artist's English name", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "pti", "01.flac"));
  await withAlbumArtist(file, ["Пётр Ильич Чайковский"], ["pti"]);
  await plugin.scheduled(input());
  assert.equal(readTags(file).albumArtist, "Pyotr Tchaikovsky");
  // Remove classical tags puts it back.
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.equal(readTags(file).albumArtist, "Пётр Ильич Чайковский");
});

const credit = "Pyotr Ilyich Tchaikovsky; Berlin Philharmonic Orchestra, Claudio Abbado";

test("an album credited to several artists keeps every credited artist, so Aurral shows it under each", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "credit", "01.flac"));
  await withAlbumArtist(file, [credit], ["abbado", "bpo", "pti"], "ptigroup");
  await plugin.scheduled(input());
  const tags = readTags(file);
  assert.equal(tags.artist, EXPECTED_ARTIST, "tagged as classical");
  assert.equal(tags.albumArtist, credit);
  assert.deepEqual(tags.albumArtistMbids, ["abbado", "bpo", "pti"]);
});

test("a file credited to one of the album's several artists, as Aurral downloads them, gets the whole credit", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "requested", "01.flac"));
  await withAlbumArtist(file, ["Pyotr Ilyich Tchaikovsky"], ["pti"], "ptigroup");
  await plugin.scheduled(input());
  assert.equal(readTags(file).albumArtist, credit);
  assert.deepEqual(readTags(file).albumArtistMbids, ["pti", "bpo", "abbado"]);
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.equal(readTags(file).albumArtist, "Pyotr Ilyich Tchaikovsky");
  assert.deepEqual(readTags(file).albumArtistMbids, ["pti"]);
});

test("a file 2.0 cut down to one album artist gets every credited artist back on the next schedule", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "cut", "01.flac"));
  await withAlbumArtist(file, [credit], ["abbado", "bpo", "pti"], "ptigroup");
  await plugin.scheduled(input());
  // As 2.0.1 left it: the original credit saved, the file cut to its first artist.
  const { writeTags } = await import("../src/tags.js");
  await writeTags(file, { albumArtist: ["Pyotr Tchaikovsky"], albumArtistIds: ["pti"] });
  const real = await fs.realpath(file);
  const stat = await fs.stat(real);
  const processed = await readProcessed(makeContext(input()));
  processed[real] = { ...processed[real], v: 4, mtimeMs: Math.round(stat.mtimeMs), size: stat.size };
  await fs.writeFile(path.join(folders.dataFolder, "processed.json"), JSON.stringify(processed));
  await plugin.scheduled(input());
  const tags = readTags(file);
  assert.equal(tags.albumArtist, credit);
  assert.deepEqual(tags.albumArtistMbids, ["abbado", "bpo", "pti"]);
  assert.equal(tags.artist, EXPECTED_ARTIST);
});

test("a file an older version tagged keeps its album artist IDs through a new tag and a Remove", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "older", "01.flac"));
  await withAlbumArtist(file, [credit], ["abbado", "bpo", "pti"], "ptigroup");
  // Originals as version 1.3.2 kept them: no album artist IDs.
  const real = await fs.realpath(file);
  const { readValues } = await import("../src/tags.js");
  const old = readValues(real, ["artist", "albumArtist", "composer", "work", "workId"]);
  await fs.writeFile(path.join(folders.dataFolder, "originals.json"), JSON.stringify({ [real]: old }));
  await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.deepEqual(readTags(file).albumArtistMbids, ["abbado", "bpo", "pti"]);
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.equal(readTags(file).albumArtist, credit);
  assert.deepEqual(readTags(file).albumArtistMbids, ["abbado", "bpo", "pti"]);
});

test("files tagged by an older version get the album artist on the next schedule", async () => {
  const fetchHere = fakeFetch({ entities: tchaikovskyEntities() });
  globalThis.fetch = fetchHere;
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "old", "01.flac"));
  await withAlbumArtist(file, ["Пётр Ильич Чайковский"], ["pti"]);
  await plugin.scheduled(input());
  // Pretend an older version tagged it: no album artist and no version.
  const { writeTags } = await import("../src/tags.js");
  await writeTags(file, { albumArtist: ["Пётр Ильич Чайковский"] });
  const ctx = makeContext(input());
  const processed = await readProcessed(ctx);
  const real = await fs.realpath(file);
  const stat = await fs.stat(real);
  processed[real] = { ...processed[real], v: undefined, mtimeMs: Math.round(stat.mtimeMs), size: stat.size };
  await fs.writeFile(path.join(folders.dataFolder, "processed.json"), JSON.stringify(processed));
  await plugin.scheduled(input());
  assert.equal(readTags(file).albumArtist, "Pyotr Tchaikovsky");
  const processedNow = await readProcessed(makeContext(input()));
  assert.equal(processedNow[real].v, 5);
  const calls = fetchHere.calls.length;
  await plugin.scheduled(input());
  assert.equal(fetchHere.calls.length, calls, "and only once");
});

test("an admin action runs while another is still going, instead of waiting for it", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "busy", "01.flac"));
  const ctx = makeContext(input());
  let release;
  const gate = new Promise((r) => (release = r));
  // A long admin action, like Tag as classical on a big artist.
  const long = withTagging(ctx, () => gate, { priority: true });
  await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  const tagged = await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Busy", tracks: [{ path: file }] } }));
  assert.match(tagged.message, /1 tagged/);
  const untagged = await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Busy", tracks: [{ path: file }] } }));
  assert.match(untagged.message, /1 restored/);
  assert.ok(Date.now() - started < 10_000);
  release();
  await long;
  assert.notEqual(readTags(file).artist, EXPECTED_ARTIST);
});

test("background tagging in this process stops for an admin action", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "busy", "01.flac"));
  const ctx = makeContext(input());
  let yielded = false;
  const background = withTagging(ctx, async (session) => {
    while (!(await session.shouldYield())) await new Promise((r) => setTimeout(r, 5));
    yielded = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  let release;
  const gate = new Promise((r) => (release = r));
  const action = withTagging(ctx, () => gate, { priority: true });
  await background;
  assert.ok(yielded);
  release();
  await action;
  assert.ok(file);
});

test("background tagging in another process pauses for an admin action", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "busy", "01.flac"));
  // Another Aurral process holding the lock, which stops when it sees the
  // admin's request to pause.
  const { tryLock } = await import("../src/store.js");
  const lock = await tryLock(path.join(folders.dataFolder, "tagging.lock"), 120_000);
  assert.ok(lock);
  const other = (async () => {
    for (;;) {
      const stat = await fs.stat(path.join(folders.dataFolder, "tagging.yield")).catch(() => null);
      if (stat) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await lock.release();
  })();
  const started = Date.now();
  const result = await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "Busy", tracks: [{ path: file }] } }));
  await other;
  assert.ok(Date.now() - started < 10_000);
  assert.match(result.message, /1 tagged/);
  assert.equal(readTags(file).artist, EXPECTED_ARTIST);
});

test("a Tag as classical left in the queue doesn't undo a later Remove classical tags", async () => {
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "later", "01.flac"));
  const album = { title: "Later", tracks: [{ path: file }] };
  await act("tag-album", input({ user: { id: 1, role: "admin" }, album }));
  const ctx = makeContext(input());
  // A Tag as classical that was cut off (the plugin restarted) leaves its
  // request queued; then the admin removes the tags.
  await enqueue(ctx, [file], { force: true, source: "action" });
  const queued = (await fs.readdir(path.join(folders.dataFolder, "queue")))[0];
  const job = JSON.parse(await fs.readFile(path.join(folders.dataFolder, "queue", queued), "utf8"));
  job.at -= 10 * 60_000;
  await fs.writeFile(path.join(folders.dataFolder, "queue", queued), JSON.stringify(job));
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album }));
  await plugin.scheduled(input());
  assert.notEqual(readTags(file).artist, EXPECTED_ARTIST);
  assert.deepEqual(await fs.readdir(path.join(folders.dataFolder, "queue")), []);
});

test("Tag as classical on an artist works on a fresh install, before any scan", async () => {
  await copyFixture("sine.flac", path.join(folders.libraryFolder, "Ludwig van Beethoven", "Album", "01.flac"));
  const result = await act("tag-artist", input({ user: { id: 1, role: "admin" }, artist: { id: 1, name: "Ludwig van Beethoven", mbid: null, albums: [] } }));
  assert.match(result.message, /1 tagged/);
});

// v0.3 8.2: classical fields round-trip, one at a time and with several
// values, on every format enabled for release; others are listed as
// unsupported, and the audio never changes.

test("Tag as classical writes at once and Remove classical tags undoes it", async () => {
  const { listRequests } = await import("../src/tag-requests.js");
  const admin = { id: 1, role: "admin" };
  const one = await copyFixture("sine.flac", path.join(folders.libraryFolder, "req", "01.flac"));
  const two = await copyFixture("sine.mp3", path.join(folders.libraryFolder, "req", "02.mp3"));
  const album = {
    id: 7,
    title: "Request",
    tracks: [
      { id: 1, path: one, title: "Symphony No. 5 in C minor, Op. 67: I. Allegro con brio" },
      { id: 2, path: two, title: "Beethoven: Symphony No. 5 in C minor, Op. 67 - I. Allegro con brio (Live)" },
    ],
  };
  // A handler for each action the manifest declares, and nothing more.
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(plugin.actions).sort(), manifest.actions.map((action) => action.id).sort());

  const tagged = await plugin.actions["tag-album"](input({ user: admin, album }));
  assert.match(tagged.message, /^"Request": 2 tagged/);
  assert.ok(tagged.message.includes(`Artist: ${EXPECTED_ARTIST}.`), tagged.message);
  assert.deepEqual([readTags(one).artist, readTags(two).artist], [EXPECTED_ARTIST, EXPECTED_ARTIST]);
  assert.equal(listRequests(input())[0].state, "done");

  // Again: nothing left to change.
  assert.match((await plugin.actions["tag-album"](input({ user: admin, album }))).message, /^"Request": nothing to write \(2 already right\)\.$/);

  // Remove classical tags puts the original tags back at once.
  const restored = await plugin.actions["untag-album"](input({ user: admin, album: { ...album, tracks: [album.tracks[0]] } }));
  assert.match(restored.message, /^"Request": 1 restored\. The plugin won't tag these recordings again/);
  assert.equal(readTags(one).artist, "Berliner Philharmoniker, Herbert von Karajan");
  assert.equal(readTags(two).artist, EXPECTED_ARTIST);
});

test("a read-only folder is never written", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root can write read-only files");
  const admin = { id: 1, role: "admin" };
  const folder = path.join(folders.libraryFolder, "ro");
  const file = await copyFixture("sine.flac", path.join(folder, "01.flac"));
  await fs.chmod(file, 0o444);
  await fs.chmod(folder, 0o555);
  try {
    const album = { id: 9, title: "Read only", tracks: [{ id: 3, path: file }] };
    const result = await plugin.actions["tag-album"](input({ user: admin, album }));
    assert.equal(result.message, '"Read only": nothing to write (1 skipped (read-only)).');
  } finally {
    // The shared cleanup runs before t.after, and can't delete inside a read-only folder.
    await fs.chmod(folder, 0o755);
  }
});

test("an album in one of Aurral's read-only folders is never written", async () => {
  const admin = { id: 1, role: "admin" };
  // Outside the Library folder, where Aurral's read-only folders live.
  const file = await copyFixture("sine.flac", path.join(folders.root, "music", "ro", "01.flac"));
  const before = await fs.readFile(file);
  const album = { id: 11, title: "Elsewhere", tracks: [{ id: 5, path: file }] };
  const result = await plugin.actions["tag-album"](input({ user: admin, album }));
  assert.equal(result.message, '"Elsewhere": nothing to write (1 skipped (read-only)).');
  assert.deepEqual(await fs.readFile(file), before);
});


// A FLAC file whose ALBUMARTIST is right but whose ALBUM ARTIST, earlier in
// the file, names the whole credit, as on files a Picard-like tagger wrote.
// taglib reads ALBUMARTIST; Aurral (music-metadata) reads whichever of the
// two comes first, and filed the album under the credit.
async function withTwoAlbumArtists(file, albumArtist, spaced, extra = {}) {
  const f = File.createFromPath(file);
  const xiph = f.getTag(TagTypes.Xiph, false);
  xiph.removeField("ALBUMARTIST");
  xiph.setFieldAsStrings("ALBUM ARTIST", spaced);
  xiph.setFieldAsStrings("ALBUM_ARTIST", spaced);
  xiph.setFieldAsStrings("ALBUMARTIST", albumArtist);
  for (const [name, value] of Object.entries(extra)) xiph.setFieldAsStrings(name, value);
  xiph.setFieldAsStrings("MUSICBRAINZ_ALBUMARTISTID", "pti");
  f.save();
  f.dispose();
}
const xiphFields = (file, names) => {
  const f = File.createFromPath(file);
  try {
    const xiph = f.getTag(TagTypes.Xiph, false);
    return Object.fromEntries(names.map((name) => [name, xiph.getField(name)]));
  } finally {
    f.dispose();
  }
};

test("a FLAC file whose ALBUM ARTIST disagrees with a right ALBUMARTIST gets both, once, and Remove puts both back", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "two", "01.flac"));
  await withTwoAlbumArtists(file, "Pyotr Tchaikovsky", "Berliner Philharmoniker", { ENSEMBLE: "Berliner Philharmoniker" });
  await plugin.scheduled(input());
  assert.deepEqual(xiphFields(file, ["ALBUMARTIST", "ALBUM ARTIST", "ENSEMBLE", "ALBUM_ARTIST"]), {
    ALBUMARTIST: ["Pyotr Tchaikovsky"],
    "ALBUM ARTIST": ["Pyotr Tchaikovsky"],
    ENSEMBLE: ["Berliner Philharmoniker"],
    ALBUM_ARTIST: ["Berliner Philharmoniker"],
  });
  assert.equal(readTags(file).artist, EXPECTED_ARTIST, "the performers stay credited on the track");
  const stat = await fs.stat(file);
  await plugin.scheduled(input({ settings: { ...baseSettings } }));
  await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  const again = await fs.stat(file);
  assert.equal(again.mtimeMs, stat.mtimeMs, "a second pass changes nothing");
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.deepEqual(xiphFields(file, ["ALBUMARTIST", "ALBUM ARTIST", "ENSEMBLE"]), {
    ALBUMARTIST: ["Pyotr Tchaikovsky"],
    "ALBUM ARTIST": ["Berliner Philharmoniker"],
    ENSEMBLE: ["Berliner Philharmoniker"],
  });
});

test("Tag as classical repairs ALBUM ARTIST on a file the last version marked unchanged", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "repair", "01.flac"));
  await withTwoAlbumArtists(file, "Pyotr Tchaikovsky", "Berliner Philharmoniker");
  const real = await fs.realpath(file);
  // Originals as version 3 kept them: no ALBUM ARTIST.
  const old = readValues(real, ["artist", "albumArtist", "albumArtistIds", "composer", "work", "workId"]);
  await fs.writeFile(path.join(folders.dataFolder, "originals.json"), JSON.stringify({ [real]: old }));
  const message = await act("tag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.match(message.message, /1 tagged/);
  assert.deepEqual(xiphFields(file, ["ALBUM ARTIST"])["ALBUM ARTIST"], ["Pyotr Tchaikovsky"]);
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.deepEqual(xiphFields(file, ["ALBUM ARTIST"])["ALBUM ARTIST"], ["Berliner Philharmoniker"], "kept before the repair, so Remove restores it");
});

test("Remove restores ALBUM ARTIST that an older version overwrote along with ALBUMARTIST", async () => {
  globalThis.fetch = fakeFetch({ entities: tchaikovskyEntities() });
  const file = await copyFixture("sine.flac", path.join(folders.libraryFolder, "older-spaced", "01.flac"));
  await withTwoAlbumArtists(file, "Пётр Ильич Чайковский", "Пётр Ильич Чайковский");
  const real = await fs.realpath(file);
  const old = readValues(real, ["artist", "albumArtist", "albumArtistIds", "composer", "work", "workId"]);
  await fs.writeFile(path.join(folders.dataFolder, "originals.json"), JSON.stringify({ [real]: old }));
  // As the older version wrote it: both fields, one name.
  await writeTags(real, { albumArtist: ["Pyotr Tchaikovsky"], albumArtistSpaced: ["Pyotr Tchaikovsky"] });
  await act("untag-album", input({ user: { id: 1, role: "admin" }, album: { title: "X", tracks: [{ path: file }] } }));
  assert.deepEqual(xiphFields(file, ["ALBUMARTIST", "ALBUM ARTIST"]), { ALBUMARTIST: ["Пётр Ильич Чайковский"], "ALBUM ARTIST": ["Пётр Ильич Чайковский"] });
});

// An M4A file keeps a field's values as one text joined by "; ", and taglib
// splits that text at every ";" when it reads it back. A MusicBrainz credit
// joined by "; " must still write, and not be rewritten on every scan.
for (const ext of ["m4a", "flac", "mp3"]) {
  test(`a credit containing "; " writes to ${ext} and reads back as written`, async () => {
    const { root } = await tempFolders();
    try {
      const file = await copyFixture(`sine.${ext}`, path.join(root, `credit.${ext}`));
      const credit = "Composer; Pianist, Orchestra, Conductor";
      assert.deepEqual(await writeTags(file, { albumArtist: [credit], artist: ["Pianist; Conductor"] }), ["albumArtist", "artist"]);
      assert.deepEqual(await writeTags(file, { albumArtist: [credit], artist: ["Pianist; Conductor"] }), []);
      const read = readValues(file, ["albumArtist"]).albumArtist;
      assert.equal(read.join("; "), credit);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
