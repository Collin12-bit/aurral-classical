// A composer's pages, laid out as Apple Music Classical lays one out: who
// they are and when they lived, a few of their works, the albums you have
// them on, their biography, and related composers. All their works
// (`composers/<id>/works/<n>`), albums (`…/albums/<n>`) and biography
// (`…/about`) have pages of their own, and their Aurral artist page lists
// some of their works (`sections.artist`). Like the work pages, a call has
// 5 seconds and only reads the catalogue.
import { openForPage } from "./album-groups.js";
import { bareSurname, spellingsAgree } from "./matching/names.js";
import { modelFolder } from "./album-scan.js";
import { readTransaction } from "./database.js";
import { lifeText } from "./composer-dates.js";
import { byForm, composerFinder, composerOfArtist, listedAs, mostRecorded, ownedWorks, readComposer, withRecordings, withoutComposers } from "./composers.js";
import { composerAboutPageKey, composerAlbumsPageKey, composerPageKey, composerWorksPageKey, hostHas, parsePageKey, workPageKey } from "./page-keys.js";
import { formName } from "./forms.js";
import { LIMITS, SIZE, compact, excerpt, fit, libraryArtists, listener, pagePictures } from "./work-pages.js";
import { fold } from "../search/normalize.js";
import { plural } from "../text.js";

const PER_PAGE = LIMITS.items;
const SHORT_LIST = 5;
const SHELF = 12;
const RELATED = 6;
const ON_ARTIST_PAGE = 10;

const toPage = (page) => (page ? { type: "page", page } : undefined);

// A work: its title, its number and nickname beneath, and how many
// recordings of it you have beside the chevron.
function row(work, links = true) {
  const { title, detail } = listedAs(work);
  return compact({
    id: work.id,
    title: fit(title, SIZE.itemTitle),
    detail: fit(detail, SIZE.itemDetail),
    meta: plural(work.recordings, "recording"),
    destination: links ? toPage(workPageKey(work.id)) : undefined,
  });
}

// An album: its cover, title, who plays the composer's music on it, and year.
const isAlbum = (album) => /^[1-9]\d*$/.test(album.id) && Number.isSafeInteger(Number(album.id));
const card = (album, covers) =>
  compact({
    id: `album-${album.id}`,
    title: fit(album.title, SIZE.itemTitle) || "Album",
    detail: fit(album.performers.length > 3 ? "Various performers" : album.performers.join(", "), SIZE.itemDetail),
    meta: album.year ? String(album.year) : undefined,
    artworkUrl: covers.get(album.id) || undefined,
    destination: { type: "album", albumId: Number(album.id) },
  });

// The catalogue as `read` sees it, or null when there is none to read.
export async function reading(input, read) {
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  if (!c) return null;
  try {
    return readTransaction(c.db, () => read(c));
  } finally {
    c.close();
  }
}

// What Aurral's artist page knows of a composer: { bio, similar }. Aurral
// takes up to a few seconds to gather it, so a page waits only so long and
// goes without; the request goes on, and the next page has it.
const ABOUT_WAIT_MS = 2000;
const ABOUT_TTL_MS = 24 * 60 * 60 * 1000;
const ABOUTS_KEPT = 300;
const NOTHING = { bio: "", similar: [] };
const abouts = new Map();
export function aboutArtist(api, mbid, { waitMs = ABOUT_WAIT_MS, fetchImpl = fetch } = {}) {
  if (!api?.url || !api?.key || !mbid) return Promise.resolve(NOTHING);
  const known = abouts.get(mbid);
  if (!known || Date.now() - known.at > ABOUT_TTL_MS) {
    const loading = fetchImpl(`${api.url}/artists/${mbid}`, { headers: { "X-Api-Key": api.key }, signal: AbortSignal.timeout(30_000) })
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((artist) => ({
        bio: typeof artist?.bio === "string" ? artist.bio : "",
        similar: (Array.isArray(artist?.similar) ? artist.similar : []).map((other) => ({ mbid: other?.id, name: other?.name, image: other?.image })),
      }))
      // Asked again by the next page.
      .catch(() => (abouts.delete(mbid), NOTHING));
    abouts.set(mbid, { at: Date.now(), loading });
    if (abouts.size > ABOUTS_KEPT) abouts.delete(abouts.keys().next().value);
  }
  let timer;
  const waited = new Promise((resolve) => (timer = setTimeout(resolve, waitMs, NOTHING)));
  return Promise.race([abouts.get(mbid).loading, waited]).finally(() => clearTimeout(timer));
}

// A biography opens "Edvard Hagerup Grieg ( GREEG; Norwegian: […]; 15 June
// 1843 – 4 September 1907) was…": how the name sounds, often with parts
// missing, and the dates the page's header has. Those brackets are left out.
export function withoutPronunciation(bio) {
  const text = String(bio || "").trim();
  const open = text.indexOf("(");
  if (open < 1 || open > 120) return text;
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth++;
    else if (text[at] === ")" && --depth === 0)
      return /\d{4}/.test(text.slice(open, at)) ? `${text.slice(0, open).trimEnd()}${text.slice(at + 1)}` : text;
  }
  return text;
}

// Everything one of the composer's pages shows; null for a page past the last.
function readPage(c, key, user) {
  const composer = readComposer(c, key.composerId);
  if (!composer) return null;
  if (key.view === "composer-about") return { composer };
  const works = ownedWorks(c, composer.id, user);
  const from = (key.number - 1) * PER_PAGE;
  if (key.view === "composer-works") {
    const groups = byForm(works);
    const listed = groups.length ? groups.flatMap((group) => group.works.map((work) => ({ ...work, group: group.form }))) : works;
    const shown = listed.slice(from, from + PER_PAGE);
    return shown.length ? { composer, total: works.length, from, works: withRecordings(c, shown).works, albums: [] } : null;
  }
  const all = withRecordings(c, works);
  const albums = all.albums.filter(isAlbum);
  if (key.view === "composer-albums") {
    const shown = albums.slice(from, from + PER_PAGE);
    return shown.length ? { composer, total: albums.length, from, albums: withoutComposers(c, shown) } : null;
  }
  const counted = mostRecorded(all.works);
  // Live ones have a shelf of their own once there are too many for one.
  const live = albums.length > SHELF ? albums.filter((album) => album.live) : [];
  return {
    composer,
    total: works.length,
    works: counted.slice(0, SHORT_LIST),
    favourites: counted.filter((work) => work.favourite).slice(0, PER_PAGE),
    albumTotal: albums.length,
    albums: withoutComposers(c, albums.slice(0, SHELF)),
    live: withoutComposers(c, live.slice(0, SHELF)),
  };
}

const seeAll = (total, shown, page) => (total > shown ? { label: `See all ${total}`, destination: toPage(page) } : undefined);

function buildComposerPage({ composer, total, works, favourites, albums, albumTotal, live }, { covers, portrait, artist, bio, related }) {
  const { text, cut } = excerpt(withoutPronunciation(bio));
  const sections = [
    favourites.length && { type: "links", id: "favourites", title: "Your favourites", items: favourites.map((work) => row(work)) },
    { type: "links", id: "works", title: "Works", items: works.map((work) => row(work)), more: seeAll(total, works.length, composerWorksPageKey(composer.id, 1)) },
    albums.length && { type: "cards", id: "albums", title: "Albums", items: albums.map((album) => card(album, covers)), more: seeAll(albumTotal, albums.length, composerAlbumsPageKey(composer.id, 1)) },
    live.length && { type: "cards", id: "live", title: "Live albums", items: live.map((album) => card(album, covers)) },
    text && { type: "text", id: "biography", title: "Biography", body: text, more: cut ? { label: "More", destination: toPage(composerAboutPageKey(composer.id)) } : undefined },
    related.length && {
      type: "cards",
      shape: "round",
      id: "related",
      title: "Related composers",
      items: related.map(({ id, name, image }) => compact({ id, title: fit(name, SIZE.itemTitle), artworkUrl: image, destination: toPage(composerPageKey(id)) })),
    },
  ];
  return {
    header: compact({
      title: fit(composer.name, SIZE.headerTitle),
      label: ["Composer", lifeText(composer.life)].filter(Boolean).join(" · "),
      detail: plural(total, "work"),
      artworkUrl: portrait,
      destination: artist,
    }),
    sections: sections.filter(Boolean).map(compact),
  };
}

// Where page `number` of a long list stands: its last page, "Works 51–100 of
// 120" for its header, and links to the pages beside it, if any.
export function pageOf(number, total, { what, one, pageKey }) {
  const last = Math.ceil(total / PER_PAGE);
  const range = (page) => `${what} ${(page - 1) * PER_PAGE + 1}–${Math.min(page * PER_PAGE, total)}`;
  const turn = (id, title, to) => ({ id, title, meta: range(to), destination: toPage(pageKey(to)) });
  const turns = [...(number < last ? [turn("next", "Next page", number + 1)] : []), ...(number > 1 ? [turn("previous", "Previous page", number - 1)] : [])];
  return {
    detail: last > 1 ? `${range(number)} of ${total}` : plural(total, one),
    turns: turns.length ? [{ type: "links", id: "pages", title: `Page ${number} of ${last}`, items: turns }] : [],
  };
}

// Page `number` of the composer's works or albums, with the pages beside it.
function buildListPage({ composer, total }, number, { portrait, sections, what, pageKey }) {
  const { detail, turns } = pageOf(number, total, { what, one: what.slice(0, -1).toLowerCase(), pageKey: (to) => pageKey(composer.id, to) });
  return {
    header: compact({ title: fit(composer.name, SIZE.headerTitle), detail, artworkUrl: portrait, destination: toPage(composerPageKey(composer.id)) }),
    sections: [...sections, ...turns],
  };
}

// Their works by form, each by catalogue number; a short list is just that.
function worksByForm(works) {
  if (works[0].group === undefined) return [{ type: "links", id: "works", title: "Works by catalogue number", items: works.map((work) => row(work)) }];
  return [...Map.groupBy(works, (work) => work.group)].map(([form, of]) => ({
    type: "links",
    id: `works-${form || "other"}`,
    title: formName(form) || "Other works",
    items: of.map((work) => row(work)),
  }));
}

const buildAboutPage = ({ composer }, { portrait, bio }) => ({
  header: compact({ title: fit(composer.name, SIZE.headerTitle), detail: lifeText(composer.life) || undefined, artworkUrl: portrait, destination: toPage(composerPageKey(composer.id)) }),
  sections: [{ type: "text", id: "biography", title: "Biography", body: fit(withoutPronunciation(bio), SIZE.body) || "Aurral hasn't found a biography yet. Try again in a moment." }],
});

// The Library's artists a composer without a MusicBrainz ID may be, as
// [folded name, artist]: the one of that name, else those spelling it
// another way ("Fryderyk Chopin").
export function artistsNamed(artists, name) {
  const same = artists.get(fold(name));
  return same ? [[fold(name), same]] : [...artists].filter(([other]) => !bareSurname(other) && spellingsAgree(other, name));
}

// The one of them whose artist page the plugin takes for this composer, or
// with `find` for this performer.
export async function libraryArtist(input, composer, find = composerOfArtist) {
  if (!input.api?.url || !input.api?.key) return null;
  const spelled = artistsNamed(await libraryArtists(input.api), composer.name);
  if (!spelled.length) return null;
  const theirs = await reading(input, (c) => spelled.filter(([name, artist]) => find(c, { name, mbid: artist.mbid }) === composer.id));
  return theirs?.length === 1 ? theirs[0][1] : null;
}

// Composers in the Library among the artists Aurral finds similar, most
// similar first.
async function relatedComposers(input, composer, similar) {
  if (!similar.length) return [];
  return (
    (await reading(input, (c) => {
      const find = composerFinder(c);
      const seen = new Set([composer.id]);
      const related = [];
      for (const artist of similar) {
        const id = find(artist);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        related.push({ id, name: readComposer(c, id).name, image: /^https:\/\//.test(artist.image || "") ? artist.image : undefined });
        if (related.length === RELATED) break;
      }
      return related;
    })) || []
  );
}

// page({ page: "composers/…" }): null for a composer with no work in the
// Library, or a page past the last.
const ANSWER_BY_MS = 4000;
export async function composerPage(input) {
  const started = Date.now();
  const key = parsePageKey(input?.page);
  if (!key?.composerId) return null;
  const data = await reading(input, (c) => readPage(c, key, listener(input.user)));
  if (!data) return null;
  const { composer, albums = [], live = [] } = data;
  const named = composer.mbid ? null : await libraryArtist(input, composer);
  const mbid = composer.mbid || named?.mbid || "";
  const artist = mbid ? { type: "artist", mbid } : named ? { type: "artist", artistId: named.id } : undefined;
  const main = key.view === "composer";
  // What is left of the call's 5 seconds, less a margin.
  const waitMs = Math.max(0, Math.min(main ? ABOUT_WAIT_MS : ANSWER_BY_MS, started + ANSWER_BY_MS - Date.now()));
  const [{ covers, portraits }, about] = await Promise.all([
    pagePictures(input.api, { albums: [...albums, ...live].map((album) => album.id), composers: mbid ? [mbid] : [] }),
    main || key.view === "composer-about" ? aboutArtist(input.api, mbid, { waitMs }) : NOTHING,
  ]);
  const portrait = portraits.get(mbid) || undefined;
  if (main) return buildComposerPage(data, { covers, portrait, artist, bio: about.bio, related: Date.now() < started + ANSWER_BY_MS ? await relatedComposers(input, composer, about.similar) : [] });
  if (key.view === "composer-about") return buildAboutPage(data, { portrait, bio: about.bio });
  return buildListPage(
    data,
    key.number,
    key.view === "composer-works"
      ? { portrait, what: "Works", pageKey: composerWorksPageKey, sections: worksByForm(data.works) }
      : { portrait, what: "Albums", pageKey: composerAlbumsPageKey, sections: [{ type: "cards", id: "albums", title: "Albums, newest first", items: albums.map((album) => card(album, covers)) }] },
  );
}

// For sections.artist({ artist }): the works of the composer this artist is,
// or null. Where the host has no plugin pages, the works are listed unlinked.
export async function worksSection(input) {
  const data = await reading(input, (c) => {
    const id = composerOfArtist(c, input?.artist);
    if (!id) return null;
    const works = mostRecorded(withRecordings(c, ownedWorks(c, id, listener(input.user))).works);
    return { id, total: works.length, shown: works.slice(0, ON_ARTIST_PAGE) };
  });
  if (!data) return null;
  const links = hostHas(input, "pages");
  return compact({
    type: "links",
    id: "works",
    title: "Works",
    items: data.shown.map((work) => row(work, links)),
    more: links ? { label: data.total > data.shown.length ? `See all ${data.total}` : "See all", destination: toPage(composerPageKey(data.id)) } : undefined,
  });
}
