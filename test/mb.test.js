import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { MusicBrainz, mbBaseUrl, PUBLIC_MB } from "../src/mb.js";
import { tempFolders } from "./helpers.js";

let folders;
beforeEach(async () => (folders = await tempFolders()));
afterEach(() => fs.rm(folders.root, { recursive: true, force: true }));

const ok = (data) => new Response(JSON.stringify(data), { status: 200 });

test("the public server is used without a mirror, with a contact in the User-Agent", async () => {
  assert.equal(mbBaseUrl({}), PUBLIC_MB);
  assert.equal(mbBaseUrl({ mbMirror: "musicbrainz.lan:5000/" }), "http://musicbrainz.lan:5000");
  assert.equal(mbBaseUrl({ mbMirror: "https://mb.example/ws/2" }), "https://mb.example");
  const seen = [];
  const mb = new MusicBrainz({ settings: {}, dataFolder: folders.dataFolder, intervalMs: 0, fetchImpl: async (url, init) => (seen.push([url, init.headers["User-Agent"]]), ok({ id: "x" })) });
  await mb.get("work", "x", "artist-rels");
  assert.match(seen[0][0], /^https:\/\/musicbrainz\.org\/ws\/2\/work\/x\?fmt=json&inc=artist-rels$/);
  const manifest = JSON.parse(await fs.readFile(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(seen[0][1], `AurralClassical/${manifest.version} ( ${manifest.repository} )`);
});

test("retries 503s, caches answers and 404s", async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    if (url.includes("missing")) return new Response("", { status: 404 });
    return calls === 1 ? new Response("", { status: 503, headers: { "retry-after": "0" } }) : ok({ id: "w" });
  };
  const mb = new MusicBrainz({ settings: { mbMirror: "http://mb.test" }, dataFolder: folders.dataFolder, fetchImpl, retryWaitMs: 1 });
  assert.deepEqual(await mb.get("work", "w"), { id: "w" });
  assert.equal(calls, 2);
  assert.deepEqual(await mb.get("work", "w"), { id: "w" });
  assert.equal(await mb.get("work", "missing"), null);
  assert.equal(await mb.get("work", "missing"), null);
  assert.equal(calls, 3);
});

test("stops asking after 5 failed lookups in a row", async () => {
  let calls = 0;
  const mb = new MusicBrainz({ settings: { mbMirror: "http://mb.test" }, dataFolder: folders.dataFolder, retryWaitMs: 1, maxRetries: 1, fetchImpl: async () => (calls++, new Response("", { status: 500 })) });
  for (let i = 0; i < 7; i++) await mb.get("work", `w${i}`);
  assert.equal(calls, 5);
  assert.equal(mb.disabled, true);
});

test("one request a second across clients sharing a data folder", async () => {
  const times = [];
  const fetchImpl = async () => (times.push(Date.now()), ok({}));
  const make = () => new MusicBrainz({ settings: {}, dataFolder: folders.dataFolder, fetchImpl, intervalMs: 300 });
  const [a, b] = [make(), make()];
  await Promise.all([a.get("work", "1"), b.get("work", "2"), a.get("work", "3"), b.get("work", "4")]);
  times.sort((x, y) => x - y);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 280, `requests ${times[i] - times[i - 1]}ms apart`);
});

test("provider dispatch stays serialized through delayed responses", async () => {
  let active = 0, maximum = 0;
  const times = [], completions = [];
  const fetchImpl = async () => {
    times.push(Date.now()); maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setTimeout(resolve, 80));
    active--; completions.push(Date.now());
    return ok({});
  };
  const make = () => new MusicBrainz({ settings:{},dataFolder:folders.dataFolder,fetchImpl,intervalMs:40 });
  await Promise.all([make().get('work','slow-one'),make().get('work','slow-two'),make().get('work','slow-three')]);
  assert.equal(maximum,1);
  for (let i=1;i<times.length;i++) assert.ok(times[i]-completions[i-1]>=35);
});

// A server that never answers: each request ends only when its signal aborts.
// AbortSignal.timeout doesn't keep Node running, as Aurral's host does.
let keepAlive;
beforeEach(() => (keepAlive = setInterval(() => {}, 100)));
afterEach(() => clearInterval(keepAlive));
const hanging = (calls) => (url, init) => {
  calls.push(Date.now());
  return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
};

test("no request, retry or throttle wait goes past the deadline, and running out of time isn't a failure", async () => {
  const calls = [];
  const make = () => new MusicBrainz({ settings: {}, dataFolder: folders.dataFolder, fetchImpl: hanging(calls), intervalMs: 200, retryWaitMs: 3000 });
  const clients = [make(), make(), make()];
  const started = Date.now();
  for (const mb of clients) mb.deadline = started + 1500;
  const answers = await Promise.all(clients.map((mb, i) => mb.get("work", `slow-${i}`)));
  const took = Date.now() - started;
  assert.deepEqual(answers, [null, null, null]);
  assert.ok(took < 1900, `all three ended by the deadline (${took} ms)`);
  assert.ok(clients.every((mb) => !mb.disabled && mb.failures === 0 && mb.lastResult === "failed"));
  // With no time left, nothing is asked.
  const before = calls.length;
  assert.equal(await clients[0].get("work", "later"), null);
  assert.equal(calls.length, before);
});

test("retries stop before a wait that would end past the deadline", async () => {
  let calls = 0;
  const mb = new MusicBrainz({ settings: { mbMirror: "http://mb.test" }, dataFolder: folders.dataFolder, retryWaitMs: 2000, fetchImpl: async () => (calls++, new Response("", { status: 503 })) });
  mb.deadline = Date.now() + 1500;
  const started = Date.now();
  assert.equal(await mb.get("work", "w"), null);
  assert.equal(calls, 1, "the 2-second retry wait would pass the deadline");
  assert.ok(Date.now() - started < 500);
});

test("the lookups of someone waiting go ahead of background ones, which still go on", async () => {
  const order = [];
  const make = (name, ahead) => {
    const mb = new MusicBrainz({ settings: {}, dataFolder: folders.dataFolder, fetchImpl: async () => (order.push(name), ok({})), intervalMs: 50 });
    mb.throttle.ahead = ahead;
    return mb;
  };
  const [background, person] = [make("background", false), make("person", true)];
  const run = async (mb, n) => {
    for (let i = 0; i < n; i++) await mb.get("work", `${mb.throttle.ahead}-${i}`);
  };
  const going = run(background, 8);
  while (order.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  const before = order.length;
  await run(person, 6);
  // At most the one that had begun gets in between.
  assert.ok(order.slice(before).filter((name) => name === "background").length <= 1, order.join(" "));
  await going;
  assert.equal(order.filter((name) => name === "background").length, 8);
});
