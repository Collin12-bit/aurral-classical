// Works told apart by their key when nothing else names them.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { tempFolders } from "./helpers.js";
import { tagAlbum } from "./library-album.js";
import { albumGroups } from "../src/model/album-groups.js";
import { runModelJobs } from "../src/model/runtime.js";

async function groupsOf(t, tracks) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const ctx = { ...folders, settings: {}, log: () => {}, resolver: { resolve: async () => null }, mb: { get: async () => null } };
  const album = await tagAlbum(path.join(folders.libraryFolder, "a"), { id: 900, title: "Baroque", artist: "Musica Antiqua Köln", tracks });
  const call = () => albumGroups({ settings: {}, libraryFolder: folders.libraryFolder, dataFolder: folders.dataFolder, user: { id: 2, role: "user" }, album });
  await call();
  await runModelJobs(ctx, { budgetMs: 60_000, crawl: false });
  return (await call()).groups;
}

test("work keys: two suites named alike but in different keys are two works", async (t) => {
  const pachelbel = ["Johann Pachelbel"];
  const groups = await groupsOf(t, [
    ...["Sonatina", "Allemande", "Gigue"].map((m) => ({ title: `Partie (suite) in G major: ${m}`, composer: pachelbel })),
    ...["Courante", "Aria", "Ciaccona"].map((m) => ({ title: `Partie (suite) in E Minor: ${m}`, composer: pachelbel })),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.tracks.length]),
    [
      ["Partie (suite) in G major", 3],
      ["Partie (suite) in E Minor", 3],
    ],
  );
});

test("work keys: a numbered work is the same with or without its key", async (t) => {
  const groups = await groupsOf(t, [
    { title: "Symphony No. 5 in C minor: I. Allegro con brio", composer: ["Ludwig van Beethoven"] },
    { title: "Symphony No. 5: II. Andante con moto", composer: ["Ludwig van Beethoven"] },
  ]);
  assert.equal(groups.length, 1);
});

test("work keys: a work named with its part and number on each track heads as the whole work", async (t) => {
  const bach = ["Johann Sebastian Bach"];
  const groups = await groupsOf(t, [
    { title: "Matthäus‐Passion, BWV 244, part I no. 1: Chorus I–II: “Kommt, ihr Töchter, helft mir klagen”", composer: bach },
    { title: "Matthäus‐Passion, BWV 244, part I no. 6: Aria (alto): “Buss und Reu”", composer: bach },
    { title: "Matthäus‐Passion, BWV 244, part II no. 39: Aria (alto): “Erbarme dich”", composer: bach },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Matthäus‐Passion, BWV 244");
  assert.deepEqual(groups[0].tracks.map((track) => [track.number, track.title]), [
    ["I", "Chorus I–II: “Kommt, ihr Töchter, helft mir klagen”"],
    ["VI", "Aria (alto): “Buss und Reu”"],
    ["XXXIX", "Aria (alto): “Erbarme dich”"],
  ]);
});

test("work keys: Messiah's parts head as Messiah", async (t) => {
  const handel = ["George Frideric Handel"];
  const groups = await groupsOf(t, [
    { title: "Messiah, HWV 56, part I: Symphony", composer: handel },
    { title: "Messiah, HWV 56, part I: 2. Air: “Ev’ry Valley shall be exalted”", composer: handel },
    { title: "Messiah, HWV 56, part II: 22. Chorus: “Surely He hath borne our griefs”", composer: handel },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "Messiah, HWV 56");
  assert.deepEqual(groups[0].tracks.map((track) => track.number), ["", "II", "XXII"]);
});

test("work keys: a repeated catalogue number shows once", async (t) => {
  const groups = await groupsOf(t, ["I. Allegro", "II. Affettuoso"].map((m) => ({ title: `Brandenburg Concerto no. 5 in D major, BWV 1050, BWV 1050: ${m}`, composer: ["Johann Sebastian Bach"] })));
  assert.equal(groups[0].title, "Brandenburg Concerto no. 5 in D major, BWV 1050");
});

test("work keys: a genre or collection word is no heading; each piece heads itself", async (t) => {
  const groups = await groupsOf(t, [
    { title: "Motets: Nuper rosarum flores", composer: ["Guillaume Dufay"] },
    { title: "Motets: Ecclesie militantis", composer: ["Guillaume Dufay"] },
    { title: "Dreams in the Pleasure Garden: Chansons: Tant doucement", composer: ["Guillaume de Machaut"] },
    { title: "Dreams in the Pleasure Garden: Chansons: Je puis trop bien", composer: ["Guillaume de Machaut"] },
    { title: "Music for Recorders: Moschetta", artist: "Francesco Bendusi" },
    { title: "Music for Recorders: Bandera", artist: "Francesco Bendusi" },
    { title: "Missa Papae Marcelli: Kyrie", artist: "Giovanni Pierluigi da Palestrina — Choir of Westminster Abbey — Simon Preston" },
    { title: "Missa Papae Marcelli: Gloria", artist: "Giovanni Pierluigi da Palestrina — Choir of Westminster Abbey — Simon Preston" },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.label, g.title, g.tracks.length]),
    [
      ["Guillaume Dufay", "Nuper rosarum flores", 1],
      ["Guillaume Dufay", "Ecclesie militantis", 1],
      ["Guillaume de Machaut", "Tant doucement", 1],
      ["Guillaume de Machaut", "Je puis trop bien", 1],
      [undefined, "Moschetta", 1],
      [undefined, "Bandera", 1],
      ["Giovanni Pierluigi da Palestrina", "Missa Papae Marcelli", 2],
    ],
  );
});

test("work keys: a work named Music for … with its composer stays a work", async (t) => {
  const groups = await groupsOf(t, ["Pulses", "Section I", "Section II"].map((m) => ({ title: `Music for 18 Musicians: ${m}`, composer: ["Steve Reich"] })));
  assert.deepEqual(groups.map((g) => [g.title, g.tracks.length]), [["Music for 18 Musicians", 3]]);
});
