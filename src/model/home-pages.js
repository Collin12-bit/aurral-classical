// The plugin's home page in Aurral's Library, and the lists it opens: every
// composer A to Z (`browse/composers/<n>`), every conductor, orchestra or
// soloist (`browse/conductors/<n>`), the composers of one period
// (`browse/period/<period>/<n>`) and the works of one form or for one
// instrument (`browse/form/<form>/<n>`, `browse/instrument/…`). Like the
// other pages, a call has 5 seconds and only reads the catalogue.
import { openForPage } from "./album-groups.js";
import { modelFolder } from "./album-scan.js";
import { ADMIN_PAGE } from "./admin-page.js";
import { lifeText } from "./composer-dates.js";
import { byCatalogue, listedAs, withRecordings } from "./composers.js";
import { artistsNamed, pageOf } from "./composer-pages.js";
import { readTransaction } from "./database.js";
import { formName } from "./forms.js";
import { instrumentName } from "./instruments.js";
import { librarySummary } from "./library-summary.js";
import { periodKeys, periodName, periodYears, periodsOf } from "./periods.js";
import { browseComposersPageKey, browseFormPageKey, browseInstrumentPageKey, browsePerformersPageKey, browsePeriodPageKey, composerPageKey, parsePageKey, personPageKey, workPageKey } from "./page-keys.js";
import { LIMITS, SIZE, compact, fit, leadTrackIds, libraryArtists, listener, pagePictures } from "./work-pages.js";
import { reissueState } from "../search/engine.js";
import { plural } from "../text.js";

const PER_PAGE = LIMITS.items;
const SHELF = 12;
const PORTRAITS = 24;
const PERFORMERS = {
  conductors: { title: "Conductors", one: "conductor" },
  orchestras: { title: "Orchestras and ensembles", one: "ensemble" },
  soloists: { title: "Soloists", one: "soloist" },
};
// Upstream's longest `meta`.
const META = 120;
// One box set would fill the whole shelf otherwise.
const SHOWN_OF_ALBUM = 3;

const toPage = (page) => ({ type: "page", page });
const byName = (a, b) => a.sort.localeCompare(b.sort, "en") || (a.id < b.id ? -1 : 1);
const byWorks = (a, b) => b.works - a.works || byName(a, b);

// What a page shows of each of them: { mbid, life }.
function withDetails(c, composers) {
  const data = c.db.prepare(
    `SELECT e.data,(SELECT x.record_id FROM external_identity x WHERE x.entity_id=e.id AND x.provider='musicbrainz' AND x.record_kind='artist' AND x.state='active' LIMIT 1) AS mbid
     FROM entity e WHERE e.id=?`,
  );
  return composers.map((composer) => {
    const row = data.get(composer.id);
    return { ...composer, mbid: row.mbid?.toLowerCase() || "", life: JSON.parse(row.data).life || null };
  });
}

// The composers of each period that has any, earliest period first:
// [period, composers].
const byPeriod = (c, composers) => {
  const placed = withDetails(c, composers).map((composer) => ({ ...composer, periods: periodsOf(composer) }));
  return periodKeys.map((period) => [period, placed.filter((composer) => composer.periods.includes(period))]).filter(([, of]) => of.length);
};

// The works for each instrument that has any: [instrument, works].
function byInstrument(works) {
  const listed = new Map();
  for (const work of works.values()) for (const instrument of work.instruments) listed.set(instrument, [...(listed.get(instrument) || []), work]);
  return listed;
}

// The works last added, a work by its newest album. Works of one album
// past the first few wait until the other albums have had their turn.
function recentWorks(works) {
  const dated = [...works.values()].filter((work) => work.added);
  dated.sort((a, b) => b.added - a.added || Number(b.album) - Number(a.album) || a.title.localeCompare(b.title, "en", { numeric: true }));
  const shown = new Map();
  const first = [];
  const later = [];
  for (const work of dated) {
    shown.set(work.album, (shown.get(work.album) || 0) + 1);
    (shown.get(work.album) > SHOWN_OF_ALBUM ? later : first).push(work);
    if (first.length === SHELF) break;
  }
  return [...first, ...later].slice(0, SHELF);
}

// Each work with the tracks its cover's play button plays, as Play on its own
// page does. A work past the page's limit of tracks has no button.
function withTracks(c, shelves, user) {
  const reads = { reissues: reissueState(c) };
  const used = new Set();
  const tracks = new Map();
  for (const { id } of shelves.flat()) {
    if (tracks.has(id)) continue;
    const ids = leadTrackIds(c, id, user, reads);
    const fits = ids.length && new Set([...used, ...ids]).size <= LIMITS.pageTrackIds;
    if (fits) ids.forEach((track) => used.add(track));
    tracks.set(id, fits ? ids : undefined);
  }
  return shelves.map((works) => works.map((work) => ({ ...work, trackIds: tracks.get(work.id) })));
}

function readHome(c, user) {
  const { works, composers, performers } = librarySummary(c);
  const favourites = c.db
    .prepare("SELECT work_id AS id FROM user_work_state WHERE user_id=? AND favourite=1 ORDER BY updated_at DESC,work_id")
    .all(user.id)
    .filter(({ id }) => works.has(id))
    .slice(0, SHELF)
    .map(({ id }) => works.get(id));
  const forms = [...Map.groupBy(works.values(), (work) => work.form)]
    .filter(([form]) => form)
    .map(([form, of]) => ({ form, name: formName(form), works: of.length }))
    .sort((a, b) => b.works - a.works || a.name.localeCompare(b.name, "en"));
  const [favouriteWorks, recent] = withTracks(c, [favourites, recentWorks(works)], user);
  return {
    works: works.size,
    composerTotal: composers.length,
    favourites: favouriteWorks,
    recent,
    composers: withDetails(c, composers.sort(byWorks).slice(0, PORTRAITS)),
    performers: Object.entries(performers).map(([list, people]) => ({ list, total: people.length, people: withDetails(c, people.sort(byWorks).slice(0, SHELF)) })),
    periods: byPeriod(c, composers).map(([period, of]) => ({ period, composers: of.length })),
    instruments: [...byInstrument(works)]
      .map(([instrument, of]) => ({ instrument, name: instrumentName(instrument), works: of.length }))
      .sort((a, b) => b.works - a.works || a.name.localeCompare(b.name, "en")),
    forms,
  };
}

// A page of composers or performers, or of the works of one form or for one
// instrument, by composer, then catalogue number; null past the last.
function readList(c, key) {
  const from = (key.number - 1) * PER_PAGE;
  const { works, composers, performers } = librarySummary(c);
  if (key.view === "browse-performers") {
    const people = performers[key.list];
    const shown = people.sort(byName).slice(from, from + PER_PAGE);
    return shown.length ? { total: people.length, people: withDetails(c, shown) } : null;
  }
  if (key.view === "browse-composers" || key.period) {
    const everyone = key.period ? byPeriod(c, composers).find(([period]) => period === key.period)?.[1] || [] : composers;
    const shown = everyone.sort(byName).slice(from, from + PER_PAGE);
    return shown.length ? { total: everyone.length, composers: withDetails(c, shown) } : null;
  }
  const chosen = key.instrument ? byInstrument(works).get(key.instrument) || [] : [...works.values()].filter((work) => work.form === key.form);
  const theirs = Map.groupBy(chosen, (work) => work.composers[0]);
  const listed = [...theirs].sort(([a], [b]) => byName(a, b)).flatMap(([, of]) => byCatalogue(of));
  const shown = listed.slice(from, from + PER_PAGE);
  return shown.length ? { total: listed.length, works: withRecordings(c, shown).works } : null;
}

const composersOf = (work) => work.composers.map((composer) => composer.name).join(", ");

// A work on a shelf: the cover of its album with a play button, its title,
// composer and number.
const workCard = (work, covers) => {
  const { title, detail } = listedAs(work);
  return compact({
    id: work.id,
    title: fit(title, SIZE.itemTitle),
    detail: fit(composersOf(work), SIZE.itemDetail),
    meta: fit(detail, META),
    artworkUrl: covers.get(work.album) || undefined,
    trackIds: work.trackIds,
    destination: toPage(workPageKey(work.id)),
  });
};
const personItem = (person, portrait, detail, pageKey = composerPageKey) =>
  compact({
    id: person.id,
    title: fit(person.name, SIZE.itemTitle),
    detail: detail || undefined,
    meta: plural(person.works, "work"),
    artworkUrl: portrait(person),
    destination: toPage(pageKey(person.id)),
  });

function buildHome({ works, composerTotal, favourites, recent, composers, performers, periods, instruments, forms }, { covers, portrait, admin }) {
  const sections = [
    favourites.length && { type: "cards", id: "favourites", title: "Your favourites", items: favourites.map((work) => workCard(work, covers)) },
    recent.length && { type: "cards", id: "recent", title: "Recently added", items: recent.map((work) => workCard(work, covers)) },
    composers.length && {
      type: "cards",
      shape: "round",
      id: "composers",
      title: "Composers",
      items: composers.map((composer) => personItem(composer, portrait)),
      more: { label: composerTotal > composers.length ? `See all ${composerTotal}` : "See all", destination: toPage(browseComposersPageKey(1)) },
    },
    ...performers.map(
      ({ list, total, people }) =>
        people.length && {
          type: "cards",
          shape: "round",
          id: list,
          title: PERFORMERS[list].title,
          items: people.map((person) => personItem(person, portrait, "", personPageKey)),
          more: { label: total > people.length ? `See all ${total}` : "See all", destination: toPage(browsePerformersPageKey(list, 1)) },
        },
    ),
    periods.length && {
      type: "links",
      id: "periods",
      title: "Browse by period",
      items: periods.map(({ period, composers: count }) => ({ id: period, title: periodName(period), detail: periodYears(period), meta: plural(count, "composer"), destination: toPage(browsePeriodPageKey(period)) })),
    },
    instruments.length && {
      type: "links",
      id: "instruments",
      title: "Browse by instrument",
      items: instruments.map(({ instrument, name, works: count }) => ({ id: instrument, title: name, meta: plural(count, "work"), destination: toPage(browseInstrumentPageKey(instrument)) })),
    },
    forms.length && {
      type: "links",
      id: "forms",
      title: "Browse by form",
      items: forms.slice(0, PER_PAGE).map(({ form, name, works: count }) => ({ id: form, title: name, meta: plural(count, "work"), destination: toPage(browseFormPageKey(form)) })),
    },
    !works && { type: "text", id: "empty", body: "No classical works yet. The plugin reads your Library in the background; albums show up here as it goes." },
    admin && { type: "links", id: "admin", title: "Admin", items: [{ id: "admin", title: "Classical catalogue", detail: "What the plugin holds, and what its rules decided", destination: toPage(ADMIN_PAGE) }] },
  ];
  return {
    header: compact({ title: "Classical", detail: works ? `${plural(works, "work")} by ${plural(composerTotal, "composer")}` : undefined }),
    sections: sections.filter(Boolean).map(compact),
  };
}

// Portraits of people the catalogue has no MusicBrainz ID for, by the
// Library's artist of that name. Like the other pictures, a page waits only
// so long; the next one has the rest.
async function portraitsByName(api, people, waitMs) {
  if (!people.length || !api?.url || !api?.key) return new Map();
  const artists = await libraryArtists(api, { waitMs: Math.min(600, waitMs()) });
  const known = people.flatMap(({ id, name }) => {
    const named = artistsNamed(artists, name);
    return named.length === 1 && named[0][1].mbid ? [[id, named[0][1].mbid.toLowerCase()]] : [];
  });
  const { portraits } = await pagePictures(api, { composers: known.map(([, mbid]) => mbid) }, { waitMs: Math.min(900, waitMs()) });
  return new Map(known.map(([id, mbid]) => [id, portraits.get(mbid)]));
}

const ANSWER_BY_MS = 3500;
const EMPTY = { works: 0, composerTotal: 0, favourites: [], recent: [], composers: [], performers: [], periods: [], instruments: [], forms: [] };

// page({ page: "home" | "browse/…" }): null past a list's last page, or for
// a form, period or instrument with nothing in it.
export async function homePage(input) {
  const started = Date.now();
  const key = parsePageKey(input?.page);
  if (key?.view !== "home" && !key?.view.startsWith("browse-")) return null;
  const user = listener(input.user);
  const home = key.view === "home";
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  let data = home ? EMPTY : null;
  if (c) {
    try {
      data = readTransaction(c.db, () => (home ? readHome(c, user) : readList(c, key)));
    } finally {
      c.close();
    }
  }
  if (!data) return null;
  // Composers first: a page waits only so long for its pictures.
  const people = [...(data.composers || []), ...(data.people || []), ...(data.performers || []).flatMap((shelf) => shelf.people)];
  // What is left of the call's 5 seconds, less a margin for a plugin that
  // had to start first.
  const waitMs = () => Math.max(1, Math.min(1500, started + ANSWER_BY_MS - Date.now()));
  const [{ covers, portraits }, named] = await Promise.all([
    pagePictures(
      input.api,
      {
        albums: home ? [...data.favourites, ...data.recent].map((work) => work.album).filter(Boolean) : [],
        composers: people.map((person) => person.mbid).filter(Boolean),
      },
      { waitMs: waitMs() },
    ),
    portraitsByName(input.api, people.filter((person) => !person.mbid), waitMs),
  ]);
  const portrait = (person) => portraits.get(person.mbid) || named.get(person.id) || undefined;
  if (home) return buildHome(data, { covers, portrait, admin: user.role === "admin" });
  if (key.view === "browse-performers") {
    const { title, one } = PERFORMERS[key.list];
    const { detail, turns } = pageOf(key.number, data.total, { what: title, one, pageKey: (to) => browsePerformersPageKey(key.list, to) });
    const items = people.map((person) => personItem(person, portrait, lifeText(person.life), personPageKey));
    return { header: { title, detail, destination: toPage("home") }, sections: [{ type: "links", id: key.list, title: "A to Z", items }, ...turns] };
  }
  const ofComposers = Boolean(data.composers);
  const [title, pageKey] = key.period
    ? [periodName(key.period), (to) => browsePeriodPageKey(key.period, to)]
    : key.instrument
      ? [instrumentName(key.instrument), (to) => browseInstrumentPageKey(key.instrument, to)]
      : key.form
        ? [formName(key.form), (to) => browseFormPageKey(key.form, to)]
        : ["Composers", browseComposersPageKey];
  const { detail, turns } = pageOf(key.number, data.total, { ...(ofComposers ? { what: "Composers", one: "composer" } : { what: "Works", one: "work" }), pageKey });
  const list = ofComposers
    ? { type: "links", id: "composers", title: "A to Z", items: people.map((composer) => personItem(composer, portrait, lifeText(composer.life))) }
    : {
        type: "links",
        id: "works",
        title: "By composer",
        items: data.works.map((work) => {
          const { title, detail: number } = listedAs(work);
          return compact({ id: work.id, title: fit(title, SIZE.itemTitle), detail: fit([composersOf(work), number].filter(Boolean).join(" · "), SIZE.itemDetail), meta: plural(work.recordings, "recording"), destination: toPage(workPageKey(work.id)) });
        }),
      };
  return { header: { title, detail, destination: toPage("home") }, sections: [list, ...turns] };
}
