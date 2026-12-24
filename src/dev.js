// The "classical-dev" build: the plugin plus helpers for testing on a real
// Aurral without writing to the Library. Not part of the released plugin.
import fs from "node:fs/promises";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import plugin, { makeContext, modelJobs } from "./index.js";
import { modelStatus } from "./model/runtime.js";
import { albumFiles, albumSignature } from "./model/album-scan.js";
import { openCatalogue } from "./model/catalogue.js";
import { DisplayValues, renderAlbumPresentation, workMovements } from "./model/presentation.js";
import { File, TagTypes } from "node-taglib-sharp";
import { readTags } from "./tags.js";
import { withTagging } from "./tagger.js";
import { Slskd } from "./slskd.js";
import { slskdSettings } from "./settings.js";
import { requestTags } from "./tag-requests.js";
import { backupDatabase, transaction } from "./model/database.js";
import { mergeDuplicateAutoWorks } from "./model/matching/merges.js";
import { autoMatchTaggedWorks } from "./model/auto-match.js";
import { reconcileAlbum, classify } from "./model/reconcile.js";
import { DATES, undatedComposers } from "./model/composer-dates.js";
import { ensureSearchIndex } from "./search/engine.js";
import { CRAWL } from "./model/crawl.js";
import { ModelJobs } from "./model/jobs.js";
import { retireVersion } from "./model/runtime.js";

const samples = (ctx) => path.join(ctx.dataFolder, "samples");

function inside(root, file) {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export default {
  ...plugin,
  dev: {
    // Replaces this dev copy's catalogue with a snapshot of the released
    // plugin's (SQLite's online backup; the source is opened read-only), to
    // try pages on a real Library without crawling it again.
    async copyCatalogue(input) {
      if (input.confirm !== "replace") throw new Error('Pass { confirm: "replace" }');
      if (path.basename(input.dataFolder) !== "classical-dev") throw new Error("Only the classical-dev copy's catalogue can be replaced");
      const from = path.join(path.dirname(input.dataFolder), String(input.from || "aurral-classical"), "model", "classical.sqlite");
      const { DatabaseSync } = await import("node:sqlite");
      const source = new DatabaseSync(from, { readOnly: true });
      const folder = path.join(input.dataFolder, "model");
      await fs.mkdir(folder, { recursive: true });
      const target = path.join(folder, "classical.sqlite");
      for (const file of [target, `${target}-wal`, `${target}-shm`]) await fs.rm(file, { force: true });
      try {
        await backupDatabase(source, target);
      } finally {
        source.close();
      }
      return { from, to: target, bytes: (await fs.stat(target)).size };
    },

    // A read-only query of a catalogue: this copy's, or with `from` another
    // plugin's (the released one's, "aurral-classical"), opened read-only.
    async sql(input) {
      const from = input.from ? path.join(path.dirname(input.dataFolder), String(input.from)) : input.dataFolder;
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(from, "model", "classical.sqlite"), { readOnly: true });
      try {
        const rows = db.prepare(String(input.query)).all(...(input.params || []));
        return { count: rows.length, rows: rows.slice(0, Number(input.limit) || 200).map((row) => ({ ...row })) };
      } finally {
        db.close();
      }
    },

    // What the duplicate repair would merge in this copy's catalogue, done
    // inside a transaction that is then rolled back: nothing changes.
    async mergeDryRun(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      const name = (id, field) =>
        c.db
          .prepare("SELECT json_extract(a.value,'$') AS v FROM metadata_target m JOIN field_resolution f ON f.target_id=m.id AND f.field=? JOIN assertion a ON a.id=f.assertion_id WHERE m.entity_id=?")
          .get(field, id)?.v;
      const ROLLBACK = new Error("dry run");
      let report = null;
      try {
        const since = c.db.prepare("SELECT coalesce(max(rowid),0) AS n FROM audit_event").get().n;
        const reviews = c.db.prepare("SELECT coalesce(max(rowid),0) AS n FROM review_item").get().n;
        const entities = c.db.prepare("SELECT coalesce(max(rowid),0) AS n FROM entity").get().n;
        transaction(c.db, () => {
          // `full`: the whole library pass (repairs, merges, matching), not
          // the merges alone.
          // `retire`: [work, entry, original] triples, as the English-names
          // job would retire them, before the merges.
          for (const [work, entry, original, kind] of input.retire || []) retireVersion(c, work, entry, original, kind);
          // `rescan`: those albums scanned again from the files last read,
          // before their passes.
          for (const albumId of input.rescan || []) {
            const instance = c.db.prepare("SELECT id,epoch FROM core_instance LIMIT 1").get();
            const files = c.db
              .prepare("SELECT evidence FROM track_link WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
              .all(String(albumId))
              .map((row) => JSON.parse(row.evidence));
            const rows = reconcileAlbum(c, { instanceId: instance.id, epoch: instance.epoch, albumId: String(albumId), tracks: files });
            for (const row of rows) classify(c, row.id, row.hints);
          }
          // `albums`: those albums' passes, one by one, as a scan runs them.
          const result = input.albums
            ? input.albums.map((albumId) => {
                try {
                  return autoMatchTaggedWorks(c, { albumId, actor: null });
                } catch (error) {
                  return { albumId, error: String(error.stack).split("\n").slice(0, 12).join(" | ") };
                }
              })
            : input.full
              ? classicalAlbums(c).map((albumId) => autoMatchTaggedWorks(c, { albumId }))
              : mergeDuplicateAutoWorks(c, { actor: null });
          const events = c.db.prepare("SELECT action,target_id,data FROM audit_event WHERE rowid>? AND action IN ('person.merge','work.merge')").all(since);
          const untitled = c.db.prepare("SELECT target_id,data FROM audit_event WHERE rowid>? AND action='work.repair_untitled_movements'").all(since);
          report = {
            result,
            people: events.filter((e) => e.action === "person.merge").map((e) => `${name(e.target_id, "name")} → ${name(JSON.parse(e.data).into, "name")}`),
            works: events.filter((e) => e.action === "work.merge").map((e) => `${name(e.target_id, "title")} → ${name(JSON.parse(e.data).into, "title")} (${JSON.parse(e.data).into.slice(0, 8)})`),
            // Works taken apart for their catalogue's owner, and works made.
            owners: c.db
              .prepare("SELECT target_id,data FROM audit_event WHERE rowid>? AND action='work.repair_catalogue_owner'")
              .all(since)
              .map((e) => `${JSON.parse(e.data).title} (${JSON.parse(e.data).composers.join(", ")} → ${JSON.parse(e.data).owner})`),
            joined: c.db
              .prepare("SELECT target_id,data FROM audit_event WHERE rowid>? AND action='work.join_split_recordings'")
              .all(since)
              .map((e) => `${name(e.target_id, "title")}: ${JSON.parse(e.data).joined.length + 1} recordings → 1`),
            siblings: c.db
              .prepare("SELECT target_id,data FROM audit_event WHERE rowid>? AND action='work.join_sibling_runs'")
              .all(since)
              .map((e) => `${name(e.target_id, "title")} ← ${JSON.parse(e.data).tracks} track(s) of ${JSON.parse(e.data).joined.map((id) => name(id, "title")).join(", ")} (album ${JSON.parse(e.data).albumId})`),
            rejoined: c.db.prepare("SELECT count(*) AS n FROM audit_event WHERE rowid>? AND action='work.rejoin_owned_pieces'").get(since).n,
            made: c.db
              .prepare(
                `SELECT e.id,(SELECT group_concat(k.contributor_id) FROM credit k WHERE k.target_id=e.id AND k.role='composer' AND k.state='active') AS people,
                  (SELECT count(*) FROM realization_item i JOIN realization r ON r.id=i.realization_id WHERE r.work_id=e.id) AS tracks
                 FROM entity e WHERE e.rowid>? AND e.kind='work' AND e.deleted_at IS NULL`,
              )
              .all(entities)
              .map((w) => `${name(w.id, "title")} — ${(w.people || "").split(",").map((id) => name(id, "name")).join(", ")}: ${w.tracks} tracks`),
            // `show`: [albumId, title LIKE pattern] pairs; where each such
            // track is now: its work, its recording (and its size), its movement.
            shown: (input.show || []).map(([album, pattern]) =>
              c.db
                .prepare(
                  `SELECT json_extract(t.evidence,'$.hints.discNumber')*1000+json_extract(t.evidence,'$.hints.trackNumber') AS pos,t.state,
                     r.work_id,r.id AS rid,i.movement_id,(SELECT count(*) FROM realization_item x WHERE x.realization_id=r.id) AS n
                   FROM track_link t LEFT JOIN segment s ON s.track_link_id=t.id LEFT JOIN realization_item i ON i.segment_id=s.id LEFT JOIN realization r ON r.id=i.realization_id
                   WHERE CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? AND json_extract(t.evidence,'$.hints.title') LIKE ? ORDER BY pos`,
                )
                .all(String(album), pattern)
                .map((row) => `${row.pos} ${row.state} → ${row.work_id ? `${String(name(row.work_id, "title")).slice(0, 40)} [${row.rid.slice(0, 6)}×${row.n}] ${name(row.movement_id, "title") ?? "whole"}` : "UNMATCHED"}`),
            ),
            untitled: untitled.map((e) => {
              const runs = JSON.parse(e.data).tracks;
              // Where each run's tracks are now: the work and how many tracks its recording has.
              const now = runs.map((run) =>
                run.map((track) => {
                  const row = c.db
                    .prepare(
                      `SELECT r.work_id,(SELECT count(*) FROM realization_item x WHERE x.realization_id=r.id) AS n,i.movement_id IS NOT NULL AS placed FROM segment s
                       JOIN realization_item i ON i.segment_id=s.id JOIN realization r ON r.id=i.realization_id WHERE s.track_link_id=?`,
                    )
                    .get(track);
                  return row ? `${String(name(row.work_id, "title")).slice(0, 30)}[${row.n}${row.placed ? "" : ",whole"}]` : "UNMATCHED";
                }).join(" + "),
              );
              return `${name(e.target_id, "title")}: album ${JSON.parse(e.data).albumId} → ${now.join(" ; ")}`;
            }),
            settled: c.db.prepare("SELECT target_id FROM audit_event WHERE rowid>? AND action='review.auto_resolve'").all(since).map((e) => name(e.target_id, "title")),
            open: c.db.prepare("SELECT count(*) AS n FROM review_item WHERE status='open' AND kind='identity'").get().n,
            reviews: c.db.prepare("SELECT kind,target_id,evidence FROM review_item WHERE rowid>?").all(reviews).map((r) => `${r.kind} ${name(r.target_id, "title") || name(r.target_id, "name")}: ${r.evidence}`),
            // `after`: a read-only query on the result, before it is rolled back.
            ...(input.after && { after: c.db.prepare(String(input.after)).all().map((row) => ({ ...row })) }),
          };
          throw ROLLBACK;
        });
      } catch (error) {
        if (error !== ROLLBACK) throw error;
      } finally {
        c.close();
      }
      return report;
    },

    // A few works from the catalogue with their recording counts (read
    // only), to pick pages to open.
    async works(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      try {
        return c.db
          .prepare(
            `SELECT r.work_id AS id,json_extract(a.value,'$') AS title,count(DISTINCT r.id) AS realizations
             FROM realization r JOIN field_resolution f ON f.target_id=r.work_id AND f.field='title' JOIN assertion a ON a.id=f.assertion_id
             GROUP BY r.work_id ORDER BY realizations DESC LIMIT ?`,
          )
          .all(Number(input.limit) || 20)
          .map((row) => ({ ...row }));
      } finally {
        c.close();
      }
    },

    // Copies Library files into dataFolder/samples. Reads the Library only.
    async copySamples(input) {
      const ctx = makeContext(input);
      await fs.mkdir(samples(ctx), { recursive: true });
      const copied = [];
      for (const [i, file] of (input.paths || []).slice(0, 20).entries()) {
        if (!inside(ctx.libraryFolder, file)) throw new Error(`${file} isn't in the Library folder`);
        const target = path.join(samples(ctx), `${String(i).padStart(2, "0")}-${path.basename(file)}`);
        await fs.copyFile(file, target);
        copied.push(target);
      }
      return { copied };
    },

    // A FLAC file's Vorbis comments in file order, names and values (read
    // only). Library files or copies in dataFolder/samples.
    async fields(input) {
      const ctx = makeContext(input);
      const wanted = input.names ? new Set(input.names.map((n) => n.toUpperCase())) : null;
      return (input.paths || []).slice(0, 20).map((file) => {
        if (!inside(ctx.libraryFolder, file) && !inside(samples(ctx), file)) return { file, error: "not in the Library or samples" };
        const f = File.createFromPath(file);
        try {
          const xiph = f.getTag(TagTypes.Xiph, false);
          const names = xiph ? xiph.fieldNames : [];
          return { file, fields: names.filter((n) => !wanted || wanted.has(n)).map((n) => [n, xiph.getField(n)]) };
        } finally {
          f.dispose();
        }
      });
    },

    // Deletes the copies in dataFolder/samples (the dev plugin's own files).
    async clearSamples(input) {
      const ctx = makeContext(input);
      await fs.rm(samples(ctx), { recursive: true, force: true });
      return { cleared: samples(ctx) };
    },

    async listSamples(input) {
      const ctx = makeContext(input);
      const names = await fs.readdir(samples(ctx)).catch(() => []);
      return names.map((name) => {
        const file = path.join(samples(ctx), name);
        try {
          const t = readTags(file);
          return { file, artist: t.artist, composer: t.composer, work: t.work, workId: t.workId, recording: t.recordingMbid };
        } catch (error) {
          return { file, error: error.message };
        }
      });
    },

    // Tags copies in dataFolder/samples, through the same code as the queue.
    async tagSamples(input) {
      const ctx = makeContext(input);
      const files = (input.paths || []).filter((file) => inside(samples(ctx), file));
      const stats = await withTagging(ctx, async (session) => {
        for (const file of files) await session.processFile(file, { force: true });
      });
      return { stats, files: await this.listSamples(input) };
    },

    // What Tag as classical would write to these Library files, without
    // writing them: the plan, with each file's current values.
    async plan(input) {
      const ctx = makeContext(input);
      const planned = await requestTags(ctx, (input.paths || []).slice(0, 50), { mode: "tag", what: "plan", actor: { id: "dev" }, target: "dev" });
      const file = planned.id && path.join(ctx.dataFolder, "tag-requests", `${planned.id}.json`);
      const saved = file ? JSON.parse(await fs.readFile(file, "utf8").catch(() => "null")) : null;
      return { ...planned, files: saved?.files?.map(({ file: f, status, reason, values, current }) => ({ file: path.basename(f), status, reason, values, current })) };
    },

    // What the plugin would write for a recording, without writing anything.
    async resolve(input) {
      const ctx = makeContext(input);
      const fields = await ctx.resolver.resolve(input.recordingId, input.options || {});
      if (!fields) return { skipped: ctx.resolver.skipReason };
      const { recording, people, ...rest } = fields;
      return { ...rest, mbRequests: ctx.mb.requests };
    },

    // Reads the Library's tags into the index. Writes nothing to the Library.
    async indexLibrary(input) {
      const ctx = makeContext(input);
      let count = 0;
      const stats = await withTagging(ctx, async (session) => {
        await session.scan(Date.now() + (input.budgetMs || 90_000));
        count = Object.keys(session.index).length;
      });
      return { indexed: count, busy: !stats };
    },

    // Starts a slow call (a search) in the background and saves its answer,
    // for clients whose connection drops before the call ends. Only calls
    // that read: searches and resolving.
    async start(input) {
      const allowed = new Set(["downloadSource.search", "downloadSource.searchAlbum"]);
      if (!allowed.has(input.call)) throw new Error(`dev.start runs only ${[...allowed].join(", ")}`);
      const id = `${Date.now()}`;
      const file = path.join(input.dataFolder, "dev-results", `${id}.json`);
      await fs.mkdir(path.dirname(file), { recursive: true });
      const [group, name] = input.call.split(".");
      const started = Date.now();
      plugin[group][name]({ ...input, ...input.args })
        .then((answer) => ({ ok: true, answer }), (error) => ({ ok: false, error: error.message }))
        .then((result) => fs.writeFile(file, JSON.stringify({ ...result, ms: Date.now() - started })));
      return { id };
    },

    async result(input) {
      const file = path.join(input.dataFolder, "dev-results", `${input.id}.json`);
      const text = await fs.readFile(file, "utf8").catch(() => null);
      return text ? JSON.parse(text) : { pending: true };
    },

    // What the plugin recorded for each file it processed.
    async processed(input) {
      const records = JSON.parse(await fs.readFile(path.join(input.dataFolder, "processed.json"), "utf8").catch(() => "{}"));
      const index = JSON.parse(await fs.readFile(path.join(input.dataFolder, "library-index.json"), "utf8").catch(() => "{}"));
      const rows = Object.entries(records).filter(([, r]) => !input.status || r.status === input.status);
      return rows
        .slice(input.offset || 0, (input.offset || 0) + (input.limit || 500))
        .map(([file, r]) => ({ file, ...r, releaseGroupMbid: index[file]?.releaseGroupMbid, albumArtistMbids: index[file]?.albumArtistMbids, album: index[file]?.album, title: index[file]?.title }));
    },

    // Reads from Aurral's API with the plugin's key. GET only.
    async aurralGet(input) {
      const route = String(input.route || "");
      if (!route.startsWith("/")) throw new Error("route must start with /");
      const response = await fetch(`${input.api.url}${route}`, { headers: { "X-Api-Key": input.api.key } });
      const text = await response.text();
      return { status: response.status, body: text.slice(0, input.maxChars || 200_000) };
    },

    // Posts JSON to Aurral's API with the plugin's key, timed.
    async aurralPost(input) {
      const route = String(input.route || "");
      if (!route.startsWith("/")) throw new Error("route must start with /");
      const started = Date.now();
      const response = await fetch(`${input.api.url}${route}`, { method: "POST", headers: { "X-Api-Key": input.api.key, "Content-Type": "application/json" }, body: JSON.stringify(input.body ?? {}) });
      const text = await response.text();
      return { status: response.status, ms: Date.now() - started, body: text.slice(0, input.maxChars || 2000) };
    },

    // Updates an installed plugin from its link, as Settings > Plugins >
    // Update does. The only call here that changes anything.
    async updatePlugin(input) {
      const id = String(input.pluginId || "");
      if (!/^[a-z0-9-]+$/.test(id)) throw new Error("pluginId is a plugin id like aurral-classical");
      const response = await fetch(`${input.api.url}/plugins/${id}/update`, { method: "POST", headers: { "X-Api-Key": input.api.key } });
      return { status: response.status, body: (await response.text()).slice(0, 2000) };
    },

    // Sizes of the plugin data folders (read only): every plugin's folder
    // beside this one, and the biggest entries inside each.
    async du(input) {
      const root = path.dirname(input.dataFolder);
      const size = async (p) => {
        const st = await fs.lstat(p).catch(() => null);
        if (!st) return { bytes: 0, files: 0 };
        if (!st.isDirectory()) return { bytes: st.size, files: 1 };
        let bytes = 0, files = 0;
        for (const name of await fs.readdir(p).catch(() => [])) {
          const r = await size(path.join(p, name));
          bytes += r.bytes; files += r.files;
        }
        return { bytes, files };
      };
      const out = {};
      for (const name of await fs.readdir(root)) {
        const dir = path.join(root, name);
        const inner = {};
        for (const child of await fs.readdir(dir).catch(() => [])) inner[child] = await size(path.join(dir, child));
        out[name] = inner;
      }
      return { root, out };
    },

    // Reads a file under the plugin data folders (read only).
    async peek(input) {
      const root = path.dirname(input.dataFolder);
      const file = path.resolve(root, String(input.file || ""));
      if (!inside(root, file)) throw new Error("only files under the plugin data folders");
      const st = await fs.stat(file);
      if (st.isDirectory()) return { dir: await fs.readdir(file) };
      return { text: (await fs.readFile(file, "utf8")).slice(0, input.maxChars || 100_000) };
    },

    // A user's transfers in slskd, summarized by state (read only).
    async slskdTransfers(input) {
      const transfers = await new Slskd(slskdSettings(input.settings)).downloads(input.username);
      const states = {};
      for (const t of transfers) states[t.state] = (states[t.state] || 0) + 1;
      const bytes = transfers.reduce((a, t) => a + (t.bytesTransferred || 0), 0);
      const size = transfers.reduce((a, t) => a + (t.size || 0), 0);
      return { count: transfers.length, states, bytes, size, sample: transfers.slice(0, 2).map((t) => ({ state: t.state, requestedAt: t.requestedAt, endedAt: t.endedAt, percent: t.percentComplete })) };
    },

    // The classical catalogue's counts and its crawl's progress (read only).
    async modelStatus(input) {
      return modelStatus(makeContext(input));
    },

    // The catalogue's jobs other than finished ones, most urgent first (read only).
    async modelJobs(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      try {
        return c.db
          .prepare(
            `SELECT type,key,state,attempt,error,lease_until AS leaseUntil,json_extract(input,'$.priority') AS priority,
             json_extract(input,'$.albumId') AS albumId,json_array_length(input,'$.files') AS files,
             json_extract(progress,'$.cursor') AS cursor,json_extract(progress,'$.errorCount') AS errors
             FROM model_job WHERE type!='scan_chunk' AND key NOT LIKE 'scan-chunk:%' AND (state!='done' OR ?)
             ORDER BY priority DESC,created_at LIMIT ?`,
          )
          .all(input.done ? 1 : 0, Number(input.limit) || 30)
          .map((row) => ({ ...row }));
      } finally {
        c.close();
      }
    },

    // Works the catalogue's queue on the model worker for up to budgetMs
    // (album scans, the crawl when due, lookups), then reports.
    async runModel(input) {
      const ctx = makeContext(input);
      const started = Date.now();
      await modelJobs(ctx, {
        budgetMs: Math.min(Number(input.budgetMs) || 30_000, 100_000),
        crawl: input.crawl !== false,
        english: input.english === true,
        minPriority: Number.isInteger(input.minPriority) ? input.minPriority : null,
      });
      return { ms: Date.now() - started, status: await modelStatus(ctx) };
    },

    // Matches an album again on a copy of the catalogue, on a worker thread,
    // and says where the time went: started here, then read with dev.peek
    // from match-profile.json. The catalogue itself isn't changed.
    async profileMatch(input) {
      const folder = path.join(input.dataFolder, "match-profile");
      await fs.rm(folder, { recursive: true, force: true });
      await fs.mkdir(folder, { recursive: true });
      const report = path.join(input.dataFolder, "match-profile.json");
      const say = (value) => fs.writeFile(report, JSON.stringify(value));
      await say({ state: "running" });
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      await backupDatabase(c.db, path.join(folder, "classical.sqlite")).finally(() => c.close());
      const worker = new Worker(new URL(import.meta.url), { workerData: { devMatchProfile: { folder, albumId: String(input.albumId) } } });
      const done = (value) => say(value).finally(() => fs.rm(folder, { recursive: true, force: true }));
      worker.once("message", done);
      worker.once("error", (error) => done({ error: error.message }));
      return { started: true };
    },

    // Puts an album's last failed scan back in the queue.
    async retryScan(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      try {
        return c.db
          .prepare(
            `UPDATE model_job SET state='queued',attempt=0,error=NULL,next_run_at=0 WHERE id=
             (SELECT id FROM model_job WHERE type='album_scan' AND state='failed' AND json_extract(input,'$.albumId')=? ORDER BY created_at DESC LIMIT 1)`,
          )
          .run(String(input.albumId)).changes;
      } finally {
        c.close();
      }
    },

    // Crawls the Library now, ahead of other jobs, in the background worker's
    // next runs.
    async crawl(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      try {
        c.db.prepare("DELETE FROM model_job WHERE key=? AND state!='running'").run(CRAWL);
        return { id: new ModelJobs(c).enqueue(CRAWL, CRAWL, { startedAt: Date.now(), priority: 5 }, { maxAttempts: 5 }) };
      } finally {
        c.close();
      }
    },

    // Builds the search index now, timed.
    async searchIndex(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      try {
        return ensureSearchIndex(c, { force: input.force === true });
      } finally {
        c.close();
      }
    },

    // Searches as Aurral would, several at once, each timed.
    async searches(input) {
      const answers = [];
      for (const query of input.queries || []) {
        const started = performance.now();
        const results = await plugin.search({ ...input, hostFeatures: ["pages"], query });
        answers.push({ query, ms: Math.round(performance.now() - started), results: results.map((r) => `${r.title} | ${r.detail}`) });
      }
      return answers;
    },

    // Looks composers' dates up now, ahead of every other job, for up to
    // budgetMs; a later call goes on from there.
    async composerDates(input) {
      const ctx = makeContext(input);
      const left = async (work) => {
        const c = await openCatalogue(path.join(input.dataFolder, "model"));
        try {
          return work(c);
        } finally {
          c.close();
        }
      };
      await left((c) => new ModelJobs(c).enqueue(DATES, `${DATES}:dev`, { priority: 1000 }, { maxAttempts: 5 }));
      await modelJobs(ctx, { budgetMs: Math.min(Number(input.budgetMs) || 45_000, 100_000), minPriority: 1000, crawl: false });
      return { left: await left((c) => undatedComposers(c).length) };
    },

    // Aurral's answer to one of the plugin's own GET requests, cut to size.
    async aurral(input) {
      const response = await fetch(`${input.api.url}${input.route}`, { headers: { "X-Api-Key": input.api.key } });
      return { status: response.status, body: (await response.text()).slice(0, 4000) };
    },

    // An album as Aurral's albumTarget() gives it to albumGroups, built from
    // the API: each track's first file, ids as numbers. With `groups`, also
    // calls albumGroups with it and times the call.
    async albumTarget(input) {
      const get = async (route) => {
        const response = await fetch(`${input.api.url}${route}`, { headers: { "X-Api-Key": input.api.key } });
        if (!response.ok) throw new Error(`${route}: ${response.status}`);
        return response.json();
      };
      const albumId = String(input.albumId || "");
      const listed = await get(`/library/tracks?albumId=${encodeURIComponent(albumId)}`);
      const tracks = [];
      for (const track of listed) {
        const { paths } = track.hasFile ? await get(`/library/tracks/${encodeURIComponent(track.id)}/files`) : { paths: [] };
        tracks.push({
          id: Number(track.id),
          path: paths?.[0] ?? null,
          title: track.title ?? track.trackName,
          artist: null,
          album: input.title ?? null,
          durationMs: track.length ?? null,
          mbid: track.mbid ?? null,
          trackNumber: track.trackNumber ?? null,
          discNumber: track.discNumber ?? null,
        });
      }
      tracks.sort((a, b) => (a.discNumber ?? 0) - (b.discNumber ?? 0) || (a.trackNumber ?? 0) - (b.trackNumber ?? 0));
      const album = { id: Number(albumId), title: input.title ?? null, artist: null, mbid: null, releaseGroupMbid: null, year: null, tracks };
      // The listing as the page would send it, and as the catalogue holds it.
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      let stored;
      try {
        stored = c.db.prepare("SELECT signature,stats,crawled_at,scanned_at FROM album_source WHERE album_id=?").get(albumId) ?? null;
      } finally {
        c.close();
      }
      const listing = { signature: albumSignature(albumFiles(album)), stored };
      if (!input.groups) return { album, listing };
      const started = Date.now();
      const groups = await plugin.albumGroups({ ...input, album });
      return { ms: Date.now() - started, tracks: tracks.length, listing, groups };
    },

    // The catalogue's own view of an album, with each work's movements and
    // each track's tag hints (read only), to see why works group as they do.
    async presentation(input) {
      const c = await openCatalogue(path.join(input.dataFolder, "model"));
      try {
        const album = String(input.albumId || "");
        const presentation = renderAlbumPresentation(c, album);
        const rows = c.db
          .prepare("SELECT id,evidence FROM track_link WHERE state='active' AND CAST(json_extract(evidence,'$.albumId') AS TEXT)=?")
          .all(album)
          .map((row) => ({ id: row.id, hints: JSON.parse(row.evidence).hints }));
        const works = {};
        for (const group of presentation?.groups || []) {
          if (!group.workId || works[group.workId]) continue;
          works[group.workId] = workMovements(c, new DisplayValues(c), group.workId).map((m) => `${m.position}. ${m.title}`);
        }
        return { presentation, works, rows: input.rows ? rows : rows.length };
      } finally {
        c.close();
      }
    },

    // Starts this dev copy's catalogue over: removes its model folder (the
    // MusicBrainz cache beside it stays), so the crawl rebuilds it with the
    // current rules. Only the dev build has it; it never touches files.
    async resetModel(input) {
      if (input.confirm !== "reset") throw new Error('Pass { confirm: "reset" }');
      const folder = path.join(input.dataFolder, "model");
      if (path.basename(input.dataFolder) !== "classical-dev") throw new Error("Only the classical-dev copy's catalogue can be reset");
      await fs.rm(folder, { recursive: true, force: true });
      return { removed: folder };
    },

    // Library files from the index (paths and tags only).
    async libraryFiles(input) {
      const ctx = makeContext(input);
      const index = JSON.parse(await fs.readFile(path.join(ctx.dataFolder, "library-index.json"), "utf8").catch(() => "{}"));
      const rows = Object.entries(index).filter(([, e]) => !input.query || JSON.stringify(e).toLowerCase().includes(String(input.query).toLowerCase()));
      return rows.slice(0, input.limit || 20).map(([file, e]) => ({ file, ...e }));
    },
  },
};

const classicalAlbums = (c) =>
  c.db
    .prepare(
      `SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS id FROM track_link t
       JOIN classification k ON k.target_id=t.id AND k.state='classical' WHERE t.state='active'`,
    )
    .all()
    .map((row) => row.id);

async function profileMatch({ folder, albumId }) {
  const c = await openCatalogue(folder);
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.start");
  const [started, cpu] = [Date.now(), process.cpuUsage()];
  autoMatchTaggedWorks(c, { albumId, actor: "dev", settled: true });
  const ms = Date.now() - started;
  const used = process.cpuUsage(cpu);
  const { profile } = await session.post("Profiler.stop");
  c.close();
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parents = new Map(profile.nodes.flatMap((node) => (node.children || []).map((child) => [child, node.id])));
  const name = (id) => `${nodes.get(id).callFrame.functionName || "?"}:${nodes.get(id).callFrame.lineNumber}`;
  const self = {};
  const total = {};
  profile.samples.forEach((id, i) => {
    const took = profile.timeDeltas[i] / 1000;
    self[name(id)] = (self[name(id)] || 0) + took;
    const seen = new Set();
    for (let at = id; at; at = parents.get(at)) if (!seen.has(name(at))) seen.add(name(at)), (total[name(at)] = (total[name(at)] || 0) + took);
  });
  const top = (times) => Object.entries(times).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([key, took]) => [key, Math.round(took)]);
  return { ms, cpuMs: Math.round((used.user + used.system) / 1000), self: top(self), total: top(total) };
}
if (!isMainThread && workerData?.devMatchProfile)
  profileMatch(workerData.devMatchProfile).then(
    (result) => parentPort.postMessage(result),
    (error) => parentPort.postMessage({ error: error?.stack || String(error) }),
  );
