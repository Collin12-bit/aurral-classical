// A small client for the two Wikimedia services introductions come from:
// Wikidata, which says which Wikipedia article is about a MusicBrainz work,
// and Wikipedia, whose article opening is shown. Only the model worker uses
// it (src/model/introductions.js), one request at a time and a second apart.
import { sleep } from "./store.js";
import { VERSION, REPOSITORY } from "./version.js";

export const WIKIDATA = "https://query.wikidata.org/sparql";
export const WIKIPEDIA = "https://en.wikipedia.org";
const REQUEST_TIMEOUT_MS = 30_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class Wikimedia {
  constructor({ fetchImpl = fetch, intervalMs = 1000 } = {}) {
    // Wikimedia, like MusicBrainz, asks for a way to reach the developer.
    this.userAgent = `AurralClassical/${VERSION} (${REPOSITORY})`;
    this.fetch = fetchImpl;
    this.intervalMs = intervalMs;
    this.next = 0;
  }

  // The answer's JSON, or null for a 404. Throws when there is no answer.
  async request(url, init = {}) {
    const wait = this.next - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      const response = await this.fetch(url, {
        ...init,
        headers: { "User-Agent": this.userAgent, Accept: "application/json", ...init.headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`${new URL(url).hostname} answered ${response.status}`);
      return await response.json();
    } finally {
      this.next = Date.now() + this.intervalMs;
    }
  }

  // The Wikidata items that carry these MusicBrainz work IDs and have an
  // English Wikipedia article: Map of work ID to [{ item, article,
  // composers }], `composers` as MusicBrainz artist IDs. Films, broadcasts
  // and albums are left out: some carry the ID of the music in them.
  async articlesFor(workIds) {
    const ids = [...new Set(workIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
    const found = new Map();
    if (!ids.length) return found;
    const query = `SELECT ?work ?item ?article ?composer WHERE {
 VALUES ?work { ${ids.map((id) => `"${id}"`).join(" ")} }
 ?item wdt:P435 ?work. ?article schema:about ?item; schema:isPartOf <${WIKIPEDIA}/>.
 OPTIONAL { ?item wdt:P86/wdt:P434 ?composer. }
 FILTER NOT EXISTS { VALUES ?other { wd:Q2431196 wd:Q482994 } ?item wdt:P31/wdt:P279* ?other. }
}`;
    const answer = await this.request(WIKIDATA, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/sparql-results+json" },
      body: new URLSearchParams({ query }).toString(),
    });
    if (!Array.isArray(answer?.results?.bindings)) throw new Error("Wikidata's answer can't be read");
    for (const row of answer.results.bindings) {
      const work = row.work.value.toLowerCase();
      const item = row.item.value.split("/").pop();
      if (!found.has(work)) found.set(work, []);
      let entry = found.get(work).find((other) => other.item === item);
      if (!entry) found.get(work).push((entry = { item, article: row.article.value, composers: [] }));
      if (row.composer) entry.composers.push(row.composer.value.toLowerCase());
    }
    return found;
  }

  // The opening of an article, by its address: { item, title, url, text,
  // about }, or null when there is none. `item` is the Wikidata item of the
  // article it ended up at, which a redirect may have changed.
  async opening(article) {
    const prefix = `${WIKIPEDIA}/wiki/`;
    if (!String(article).startsWith(prefix)) return null;
    const name = article.slice(prefix.length).replaceAll("/", "%2F");
    const page = await this.request(`${WIKIPEDIA}/api/rest_v1/page/summary/${name}`);
    const url = page?.content_urls?.desktop?.page;
    const text = typeof page?.extract === "string" ? page.extract.trim() : "";
    if (page?.type !== "standard" || !text || !page.title || !String(url).startsWith(prefix)) return null;
    return { item: page.wikibase_item, title: page.title, url, text, about: page.description || "" };
  }
}
