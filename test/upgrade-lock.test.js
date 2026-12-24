// Every process that opens the catalogue used to copy the whole database
// before upgrading it, with nothing to stop them doing it at once: four
// openers of a 760 MB catalogue started four copies, filled the disk, and
// every copy failed. One opener now backs up and upgrades; the rest wait.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tempFolders } from "./helpers.js";
import { SCHEMA_VERSION, openDatabase } from "../src/model/database.js";
import { migrations } from "../src/model/schema.js";

const database = fileURLToPath(new URL("../src/model/database.js", import.meta.url));
const v4 = { migrations: migrations.filter((m) => m.version <= 4), maxVersion: 4 };

// A schema 4 catalogue big enough that a backup takes a moment.
async function oldCatalogue(t) {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const folder = folders.dataFolder;
  const { db } = await openDatabase(folder, v4);
  db.exec("CREATE TABLE bulk(data BLOB)");
  const insert = db.prepare("INSERT INTO bulk VALUES (randomblob(1048576))");
  for (let i = 0; i < 40; i++) insert.run();
  db.close();
  await fs.rm(path.join(folder, "backups"), { recursive: true, force: true });
  return folder;
}

const backups = async (folder) =>
  (await fs.readdir(path.join(folder, "backups")).catch(() => [])).filter((file) => !file.startsWith("."));

// Each child waits for `go`, so all four open the catalogue at the same moment.
function opener(folder, index) {
  const code = `
    import fs from "node:fs";
    import { openDatabase } from ${JSON.stringify(database)};
    fs.writeFileSync(${JSON.stringify(path.join(folder, `ready-${index}`))}, "");
    while (!fs.existsSync(${JSON.stringify(path.join(folder, "go"))})) await new Promise((r) => setTimeout(r, 2));
    const { db } = await openDatabase(${JSON.stringify(folder)});
    console.log(db.prepare("PRAGMA user_version").get().user_version);
    db.close();
  `;
  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  return new Promise((resolve) => child.on("exit", (status) => resolve({ status, out: out.trim(), err })));
}

test("four processes opening an old catalogue at once make one backup and one upgrade", async (t) => {
  const folder = await oldCatalogue(t);
  const runs = [0, 1, 2, 3].map((index) => opener(folder, index));
  for (;;) {
    const ready = (await fs.readdir(folder)).filter((file) => file.startsWith("ready-")).length;
    if (ready === 4) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await fs.writeFile(path.join(folder, "go"), "");
  const results = await Promise.all(runs);
  for (const result of results) assert.deepEqual([result.status, result.out], [0, String(SCHEMA_VERSION)], result.err);
  const made = await backups(folder);
  assert.equal(made.length, 1, made.join(", "));
  assert.match(made[0], /^before-v5-.*\.sqlite$/);
  assert.equal((await fs.readdir(folder)).includes("upgrade.lock"), false);
});

test("an upgrade that can't fit its backup is refused before copying, and leaves the catalogue as it was", async (t) => {
  const folder = await oldCatalogue(t);
  const statfs = async () => ({ bavail: 10, bsize: 1024 * 1024 });
  await assert.rejects(openDatabase(folder, { statfs }), /Not enough disk space to back up the classical database before upgrading: [\d,]+ MB needed, 10 MB free/);
  assert.deepEqual(await backups(folder), []);
  assert.equal((await fs.readdir(folder)).includes("upgrade.lock"), false);
  const { db } = await openDatabase(folder, v4);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 4);
  db.close();
  // With room, the same catalogue upgrades.
  const { db: upgraded } = await openDatabase(folder);
  assert.equal(upgraded.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  upgraded.close();
});

test("a lock left by a process that died is taken over; a live one is waited for", async (t) => {
  const folder = await oldCatalogue(t);
  const lock = path.join(folder, "upgrade.lock");
  // No process has PID 2^22+1 here.
  await fs.writeFile(lock, JSON.stringify({ pid: 4194305, token: "dead", at: Date.now() }));
  const { db } = await openDatabase(folder);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
  db.close();
  assert.equal((await fs.readdir(folder)).includes("upgrade.lock"), false);
  // A current catalogue opens without the lock, even while one is held.
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: "live", at: Date.now() }));
  const { db: current } = await openDatabase(folder);
  current.close();
  // An old one waits for it, and says so if it runs out of time.
  const older = await oldCatalogue(t);
  await fs.writeFile(path.join(older, "upgrade.lock"), JSON.stringify({ pid: process.pid, token: "live", at: Date.now() }));
  await assert.rejects(openDatabase(older, { lockTimeoutMs: 300 }), /being upgraded by another process/);
  assert.deepEqual(await backups(older), []);
});

test("upgrade: every classical album is read again once, and no other", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const folder = folders.dataFolder;
  const { db } = await openDatabase(folder, { migrations: migrations.filter((m) => m.version <= 8), maxVersion: 8 });
  db.prepare("INSERT INTO core_instance VALUES ('i','e',0)").run();
  const add = (album, path, title) => {
    const id = `${album}:${path}`;
    db.prepare("INSERT INTO track_link VALUES (?,'i',?,?,'active',?,1,1,1)").run(id, id, id, JSON.stringify({ albumId: album, path, hints: { album: title } }));
    db.prepare("INSERT INTO metadata_target VALUES (?,NULL,?,NULL)").run(id, id);
    db.prepare("INSERT INTO classification VALUES (?,'classical',0,0,'{}',1,1)").run(id);
    db.prepare("INSERT OR IGNORE INTO album_source (album_id,signature,scanned_at) VALUES (?,'s',1)").run(album);
  };
  add("1", "/music/box/1.flac", "Box");
  add("2", "/music/box/2.flac", "Box");
  add("3", "/music/box/3.flac", "Another");
  add("4", "/music/other/1.flac", "Box");
  db.prepare("UPDATE classification SET state='not_classical' WHERE target_id LIKE '3:%'").run();
  db.close();
  const { db: upgraded } = await openDatabase(folder);
  assert.deepEqual(upgraded.prepare("SELECT album_id,signature FROM album_source ORDER BY album_id").all().map((row) => [row.album_id, row.signature]), [["1", null], ["2", null], ["3", "s"], ["4", null]]);
  upgraded.close();
});

test("the copies made before the last two upgrades are kept, and older ones go", async (t) => {
  const folder = await oldCatalogue(t);
  const kept = path.join(folder, "backups");
  await fs.mkdir(kept);
  for (const [name, days] of [["before-v2-a.sqlite", 30], ["before-v3-b.sqlite", 20], ["before-v4-c.sqlite", 10], ["mine.sqlite", 50]]) {
    await fs.writeFile(path.join(kept, name), "");
    await fs.utimes(path.join(kept, name), new Date(), new Date(Date.now() - days * 86_400_000));
  }
  (await openDatabase(folder)).db.close();
  const left = await backups(folder);
  assert.equal(left.length, 3, left.join(", "));
  assert.match(left[0], /^before-v4-c/);
  assert.match(left[1], /^before-v5-/);
  assert.equal(left[2], "mine.sqlite", "only the plugin's own copies");
  // A catalogue that needs no upgrade touches none.
  await fs.writeFile(path.join(kept, "before-v3-d.sqlite"), "");
  (await openDatabase(folder)).db.close();
  assert.equal((await backups(folder)).length, 4);
});

// The README's way back to an older version.
test("the newest copy, put in the catalogue's place, is the catalogue the older version left", async (t) => {
  const folder = await oldCatalogue(t);
  (await openDatabase(folder)).db.close();
  await assert.rejects(openDatabase(folder, v4), /newer than supported 4; restore a compatible backup/);
  const [copy] = await backups(folder);
  for (const end of ["", "-wal", "-shm"]) await fs.rm(path.join(folder, `classical.sqlite${end}`), { force: true });
  await fs.copyFile(path.join(folder, "backups", copy), path.join(folder, "classical.sqlite"));
  const { db } = await openDatabase(folder, v4);
  assert.equal(db.prepare("SELECT count(*) AS n FROM bulk").get().n, 40);
  db.close();
  // And the newer version upgrades it once more.
  (await openDatabase(folder)).db.close();
});

test("upgrade: history nothing reads is dropped and the file shrinks; what matching goes by stays", async (t) => {
  const folders = await tempFolders();
  t.after(() => fs.rm(folders.root, { recursive: true, force: true }));
  const folder = folders.dataFolder;
  const file = path.join(folder, "classical.sqlite");
  const { db } = await openDatabase(folder, { migrations: migrations.filter((m) => m.version <= 11), maxVersion: 11 });
  const add = db.prepare("INSERT INTO audit_event(action,target_id,data,created_at) VALUES (?,'x',?,1)");
  const long = JSON.stringify({ previous: "x".repeat(20_000) });
  db.exec("BEGIN");
  for (let i = 0; i < 1500; i++) add.run("track.reconcile", long);
  const decisions = ["work.merge", "person.merge", "work.separate_transcriptions", "reissue.unlink", "editor.unassign-album", "metadata.manual", "classification.pin"];
  for (const action of ["entity.create", "relation.create", "track.create", ...decisions]) add.run(action, "{}");
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const before = (await fs.stat(file)).size;
  const { db: upgraded } = await openDatabase(folder);
  assert.deepEqual(upgraded.prepare("SELECT action FROM audit_event ORDER BY id").all().map((row) => row.action), decisions);
  assert.equal(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name='track_evidence'").get(), undefined);
  upgraded.close();
  assert.ok(before > 30_000_000 && (await fs.stat(file)).size < 2_000_000, `${before} bytes before`);
});
