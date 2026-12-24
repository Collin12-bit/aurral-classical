// A small MusicBrainz client: 1 request a second to musicbrainz.org (shared by
// every process of the plugin), no limit for a mirror, and a cache in dataFolder.
import path from "node:path";
import { FileCache, sleep, Throttle } from "./store.js";
import { VERSION, REPOSITORY } from "./version.js";

export const PUBLIC_MB = "https://musicbrainz.org";
const DAY = 24 * 60 * 60_000;
export const TTL = { recording: DAY, default: 30 * DAY, search: 7 * DAY };
const RETRY_STATUSES = new Set([500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 20_000;
const THROTTLE_WAIT_MS = 120_000;
// No request starts with less time than this left.
const MIN_REQUEST_MS = 1000;

export function mbBaseUrl(settings) {
  const mirror = String(settings.mbMirror || "").trim().replace(/\/+$/, "");
  if (!mirror) return PUBLIC_MB;
  return /^https?:\/\//i.test(mirror) ? mirror.replace(/\/ws\/2$/, "") : `http://${mirror}`;
}

// Runs `work` and says whether MusicBrainz answered every lookup it made
// (`whole`). An answer made of several lookups looks complete when one of them
// failed: a composer or a name in English is simply not there. What isn't
// whole is asked again later, never kept.
export async function answered(mb, work) {
  const before = mb?.unanswered ?? 0;
  const value = await work();
  return { value, whole: (mb?.unanswered ?? 0) === before };
}

export class MusicBrainz {
  constructor({ settings, dataFolder, fetchImpl = fetch, log = () => {}, intervalMs, maxRetries = 4, retryWaitMs = 3000 }) {
    this.base = mbBaseUrl(settings);
    // MusicBrainz asks for a way to reach the app's developer.
    this.userAgent = `AurralClassical/${VERSION} ( ${REPOSITORY} )`;
    this.fetch = fetchImpl;
    this.log = log;
    this.cache = new FileCache(path.join(dataFolder, "mb-cache"));
    const isPublic = this.base === PUBLIC_MB;
    this.throttle = new Throttle(dataFolder, intervalMs ?? (isPublic ? 1000 : 0));
    this.maxRetries = maxRetries;
    this.retryWaitMs = retryWaitMs;
    this.failures = 0;
    this.disabled = false;
    // Lookups MusicBrainz didn't answer, so a caller can tell an answer made
    // of several lookups is whole.
    this.unanswered = 0;
    this.requests = 0;
    // When set (a time in ms), no request, retry or wait goes past it: a
    // search call has one minute in all, and Aurral stops the plugin's whole
    // process when a call runs over.
    this.deadline = null;
  }

  // Milliseconds left before the deadline.
  timeLeft() {
    return this.deadline ? this.deadline - Date.now() : Infinity;
  }

  // An entity lookup: get("recording", id, "artist-rels+work-rels").
  get(entity, id, inc, { ttl } = {}) {
    if (!id) return Promise.resolve(null);
    const query = new URLSearchParams({ fmt: "json", ...(inc && { inc }) });
    const ttlMs = ttl ?? (entity === "recording" ? TTL.recording : TTL.default);
    return this.request(`${entity}/${id}?${query}`, ttlMs);
  }

  // A search or browse: query("release", { query: "..." }).
  query(entity, params, { ttl = TTL.search } = {}) {
    const query = new URLSearchParams({ fmt: "json", ...params });
    return this.request(`${entity}?${query}`, ttl);
  }

  // True when MusicBrainz answers at all.
  async ping() {
    try {
      const response = await this.throttle.run(() => this.fetch(`${this.base}/ws/2/artist/1f9df192-a621-4f54-8850-2c5373b7eac9?fmt=json`, {
        headers: { "User-Agent": this.userAgent, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      }));
      return response.status < 500 ? true : `it answered ${response.status}`;
    } catch (error) {
      return error.cause?.code || error.message;
    }
  }

  async request(pathAndQuery, ttlMs) {
    const key = `${this.base}|${pathAndQuery}`;
    if (ttlMs > 0) {
      const cached = await this.cache.get(key, ttlMs);
      if (cached !== null) {
        this.lastResult = cached.missing ? "missing" : "ok";
        return cached.missing ? null : cached;
      }
    }
    const failed = () => {
      this.lastResult = "failed";
      this.unanswered++;
      return null;
    };
    if (this.disabled) return failed();
    const url = `${this.base}/ws/2/${pathAndQuery}`;
    let lastError = null;
    let outOfTime = false;
    // Waits before a retry, unless it would end past the deadline.
    const pause = async (ms) => {
      if (ms + MIN_REQUEST_MS > this.timeLeft()) return false;
      await sleep(ms);
      return true;
    };
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const left = this.timeLeft();
      if (left < MIN_REQUEST_MS) {
        outOfTime = true;
        break;
      }
      this.requests++;
      let response;
      let data;
      try {
        response = await this.throttle.run(
          () => this.fetch(url, {
            headers: { "User-Agent": this.userAgent, Accept: "application/json" },
            signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, this.timeLeft()))),
          }),
          { waitMs: Math.min(THROTTLE_WAIT_MS, left) },
        );
        // A web page, or an answer cut short, is no answer: a mirror or a
        // proxy sends its error page as a 200.
        if (response.ok) data = await response.json();
      } catch (error) {
        lastError = error;
        if (attempt < this.maxRetries - 1 && !(await pause(this.retryWaitMs * (attempt + 1)))) {
          outOfTime = true;
          break;
        }
        continue;
      }
      if (response.ok) {
        this.failures = 0;
        this.lastResult = "ok";
        if (ttlMs > 0) await this.cache.set(key, data);
        return data;
      }
      // 400: not an ID at all, as a tag can hold. That is an answer too, and
      // asking again wouldn't change it.
      if (response.status === 404 || response.status === 400) {
        this.failures = 0;
        this.lastResult = "missing";
        if (ttlMs > 0) await this.cache.set(key, { missing: true });
        return null;
      }
      lastError = new Error(`MusicBrainz answered ${response.status}`);
      if (!RETRY_STATUSES.has(response.status) || attempt === this.maxRetries - 1) break;
      const retryAfter = Number(response.headers.get("retry-after")) * 1000 || 0;
      if (!(await pause(Math.max(retryAfter, this.retryWaitMs * (attempt + 1))))) {
        outOfTime = true;
        break;
      }
    }
    // Out of time isn't MusicBrainz failing: it doesn't count towards
    // skipping lookups for the rest of the run.
    if (outOfTime) {
      this.log(`MusicBrainz lookup out of time for ${pathAndQuery}${lastError ? ` (${lastError.message})` : ""}`);
      return failed();
    }
    this.log(`MusicBrainz request failed for ${pathAndQuery}: ${lastError?.message}`);
    if (++this.failures >= 5) {
      this.disabled = true;
      this.log("5 MusicBrainz lookups failed in a row; skipping lookups for the rest of this run");
    }
    return failed();
  }
}
