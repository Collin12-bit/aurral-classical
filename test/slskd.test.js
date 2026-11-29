import assert from "node:assert/strict";
import { test } from "node:test";
import { Slskd } from "../src/slskd.js";
import { json } from "./helpers.js";

// A search slskd never reports complete: answers come in as `counts` says,
// one entry a poll, then stay.
// Like slskd, it keeps the answers only once the search has completed,
// which a PUT (stop) does.
function never(counts) {
  let polls = 0;
  let stopped = false;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const route = new URL(url).pathname.replace("/api/v0", "");
    const method = init.method || "GET";
    calls.push(`${method} ${route}`);
    if (route.endsWith("/responses")) return json(stopped ? [{ username: "a", files: [] }] : []);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "PUT") {
      stopped = true;
      return new Response(null, { status: 204 });
    }
    if (stopped) return json({ isComplete: true, state: "Completed, Cancelled", responseCount: counts.at(-1) });
    const responseCount = counts[Math.min(polls++, counts.length - 1)];
    return json({ isComplete: false, state: "InProgress", responseCount });
  };
  return { slskd: new Slskd({ url: "http://slskd.test", apiKey: "k" }, fetchImpl), calls };
}

test("a search stops listening once answers stop coming, well before its deadline", async () => {
  const { slskd, calls } = never([1, 3, 3]);
  const started = Date.now();
  const responses = await slskd.searchResults("s1", started + 30_000);
  const took = Date.now() - started;
  assert.equal(responses.length, 1, "the answers slskd kept once the search was stopped");
  assert.ok(calls.indexOf("PUT /searches/s1") < calls.indexOf("GET /searches/s1/responses"), "stopped before reading");
  assert.ok(took >= 4000 && took < 8000, `stopped after ${took} ms`);
});

test("a search nobody answers stops after the empty wait", async () => {
  const { slskd, calls } = never([0]);
  const started = Date.now();
  await slskd.searchResults("s2", started + 30_000, { emptyMs: 2000 });
  assert.ok(Date.now() - started < 4000);
  assert.ok(calls.includes("DELETE /searches/s2"), "the search is removed from slskd");
});
