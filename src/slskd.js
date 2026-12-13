// slskd's HTTP API (v0).
import { randomUUID } from "node:crypto";
import { sleep } from "./store.js";

// A call ran out of the time Aurral gives it. Not slskd refusing anything:
// a download isn't moved to the next folder for it.
export class OutOfTime extends Error {
  constructor() {
    super("Out of time for slskd in this call");
  }
}

// slskd couldn't be reached, or answered that it's unavailable (502, 503,
// 504): it may be restarting. Not a refusal of anything.
export class Unreachable extends Error {}

// How often a search and its finish ask slskd how they're going. Tests set
// these low; slskd itself is in no hurry.
export const polling = { searchMs: 1000, finishMs: 500 };

export class Slskd {
  // `deadline`: a time in ms no request or retry goes past.
  constructor({ url, apiKey }, fetchImpl = fetch, { deadline = null } = {}) {
    if (!url || !apiKey) throw new Error("Set the slskd URL and API key on the plugin's page");
    this.url = url.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.deadline = deadline;
  }

  timeLeft() {
    return this.deadline ? this.deadline - Date.now() : Infinity;
  }

  // slskd answers 429 while it's busy with another request; those wait and
  // try again.
  async request(method, route, body, options = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOnce(method, route, body, options);
      } catch (error) {
        if (!/answered 429/.test(error.message) || attempt >= 10) throw error;
        const wait = 250 + attempt * 150;
        if (wait + 500 > this.timeLeft()) throw new OutOfTime();
        await sleep(wait);
      }
    }
  }

  async requestOnce(method, route, body, { timeoutMs = 15_000 } = {}) {
    const left = this.timeLeft();
    if (left < 500) throw new OutOfTime();
    const limit = Math.min(timeoutMs, left);
    let response;
    try {
      response = await this.fetch(`${this.url}/api/v0${route}`, {
        method,
        headers: { "X-API-Key": this.apiKey, ...(body !== undefined && { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(limit),
      });
    } catch (error) {
      if (limit < timeoutMs && this.timeLeft() < 500) throw new OutOfTime();
      throw new Unreachable(`Couldn't reach slskd: ${error.cause?.code || error.message}`);
    }
    if (response.status === 401 || response.status === 403) throw new Error("slskd refused the API key");
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      const message = `slskd answered ${response.status} for ${route}${detail ? `: ${detail}` : ""}`;
      throw [502, 503, 504].includes(response.status) ? new Unreachable(message) : new Error(message);
    }
    const textBody = await response.text();
    return textBody ? JSON.parse(textBody) : null;
  }

  application() {
    return this.request("GET", "/application");
  }

  // Starts a search and returns its id.
  async startSearch(searchText, searchTimeoutMs) {
    const id = randomUUID();
    const body = { id, searchText, searchTimeout: searchTimeoutMs, filterResponses: true, minimumResponseFileCount: 1, responseLimit: 200, fileLimit: 20_000 };
    // Some slskd versions answer only once the search is under way.
    await this.request("POST", "/searches", body, { timeoutMs: searchTimeoutMs + 15_000 });
    return id;
  }

  // Waits for a search to finish, never past `deadline`, and returns its
  // responses.
  // Soulseek answers mostly arrive in the first seconds: once some have and
  // none came for QUIET_MS, or none came in EMPTY_MS, the search is over,
  // leaving Aurral's minute for the next step.
  async searchResults(id, deadline, { quietMs = QUIET_MS, emptyMs = EMPTY_MS } = {}) {
    const started = Date.now();
    let count = -1;
    let changedAt = started;
    try {
      while (Date.now() < deadline) {
        await sleep(polling.searchMs);
        const state = await this.request("GET", `/searches/${id}`);
        if (state?.isComplete || String(state?.state || "").startsWith("Completed")) break;
        const now = Date.now();
        const responses = Number(state?.responseCount) || 0;
        if (responses !== count) [count, changedAt] = [responses, now];
        if ((responses > 0 && now - changedAt >= quietMs && now - started >= 4000) || (responses === 0 && now - started >= emptyMs)) {
          await this.finish(id, deadline);
          break;
        }
      }
      return (await this.request("GET", `/searches/${id}/responses`)) ?? [];
    } finally {
      this.request("DELETE", `/searches/${id}`).catch(() => {});
    }
  }

  async search(searchText, { searchTimeoutMs = 10_000, deadline = Date.now() + 20_000 } = {}) {
    return this.searchResults(await this.startSearch(searchText, searchTimeoutMs), deadline);
  }

  enqueue(username, files) {
    return this.request("POST", `/transfers/downloads/${encodeURIComponent(username)}`, files);
  }

  // Stops a search early. slskd keeps a search's answers only once it has
  // completed, so the answers are read after it says so, not before.
  async finish(id, deadline) {
    await this.request("PUT", `/searches/${id}`).catch(() => {});
    const until = Math.min(deadline, Date.now() + 8000);
    while (Date.now() < until) {
      const state = await this.request("GET", `/searches/${id}`).catch(() => null);
      if (state?.isComplete || String(state?.state || "").startsWith("Completed")) return;
      await sleep(polling.finishMs);
    }
  }

  // Cancels one transfer and removes it from slskd's list.
  cancel(username, transferId) {
    return this.request("DELETE", `/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(transferId)}?remove=true`);
  }

  // Every download from one user, as a flat list of files.
  async downloads(username) {
    let data;
    try {
      data = await this.request("GET", `/transfers/downloads/${encodeURIComponent(username)}`);
    } catch (error) {
      if (/answered 404/.test(error.message)) return [];
      throw error;
    }
    return (data?.directories ?? []).flatMap((dir) => dir.files ?? []);
  }
}

const QUIET_MS = 3000;
// A search nobody has answered yet listens its full time: under load,
// Soulseek's first answers can take longer than a few seconds.
const EMPTY_MS = Infinity;

export const FAILED_STATES = /Errored|Rejected|Cancelled|TimedOut|Aborted|Failed/i;
export const isSucceeded = (state) => /Completed/i.test(state) && /Succeeded/i.test(state);
