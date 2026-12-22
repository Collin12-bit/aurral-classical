// A composer's pages (`composers/<id>`, and `composers/<id>/works/<n>` for
// all their works by catalogue number), and the works listed on their Aurral
// artist page (`sections.artist`). Like the work pages, a call has 5 seconds
// and only reads the catalogue.
import { openForPage } from "./album-groups.js";
import { bareSurname, spellingsAgree } from "./auto-match.js";
import { modelFolder } from "./album-scan.js";
import { readTransaction } from "./database.js";
import { lifeText } from "./composer-dates.js";
import { composerOfArtist, mostRecorded, ownedWorks, readComposer, withRecordings } from "./composers.js";
import { composerPageKey, composerWorksPageKey, hostHas, parsePageKey, workPageKey } from "./page-keys.js";
import { LIMITS, SIZE, compact, fit, libraryArtists, listener, pagePictures, plural, words } from "./work-pages.js";
import { fold } from "../search/normalize.js";

const PER_PAGE = LIMITS.items;
const ON_ARTIST_PAGE = 10;

const toPage = (page) => (page ? { type: "page", page } : undefined);

// A work as the work pages list one: a cover, its title, its nickname and a
// catalogue number the title leaves out, and how many recordings you have.
function row(work, covers, links = true) {
  const number = work.catalogue.find((entry) => !` ${words(work.title)} `.includes(` ${words(entry)} `));
  return compact({
    id: work.id,
    title: fit(work.title, SIZE.itemTitle),
    detail: fit([work.nickname && `“${work.nickname}”`, number].filter(Boolean).join(" · "), SIZE.itemDetail),
    meta: plural(work.recordings, "recording"),
    artworkUrl: covers.get(String(work.albumId)) || undefined,
    destination: links ? toPage(workPageKey(work.id)) : undefined,
  });
}

// The catalogue as `read` sees it, or null when there is none to read.
async function reading(input, read) {
  const c = await openForPage(modelFolder({ dataFolder: input.dataFolder }));
  if (!c) return null;
  try {
    return readTransaction(c.db, () => read(c));
  } finally {
    c.close();
  }
}

const albumsOf = (works) => works.map((work) => work.albumId).filter((id) => /^[1-9]\d*$/.test(String(id ?? "")));

// Everything one of the composer's pages shows; null for a page past the last.
function readPage(c, key, user) {
  const composer = readComposer(c, key.composerId);
  if (!composer) return null;
  const works = ownedWorks(c, composer.id, user);
  if (key.view === "composer-works") {
    const from = (key.number - 1) * PER_PAGE;
    const shown = works.slice(from, from + PER_PAGE);
    return shown.length ? { composer, total: works.length, from, shown: withRecordings(c, shown) } : null;
  }
  const counted = mostRecorded(withRecordings(c, works));
  return {
    composer,
    total: works.length,
    shown: counted.slice(0, PER_PAGE),
    favourites: counted.filter((work) => work.favourite).slice(0, PER_PAGE),
  };
}

function buildComposerPage({ composer, total, shown, favourites }, { covers, portrait, artist }) {
  const list = (id, title, works, extra = {}) => ({ type: "links", id, title, ...extra, items: works.map((work) => row(work, covers)) });
  return {
    header: compact({
      title: fit(composer.name, SIZE.headerTitle),
      detail: [lifeText(composer.life), plural(total, "work")].filter(Boolean).join(" · "),
      artworkUrl: portrait,
      destination: artist,
    }),
    sections: [
      ...(favourites.length ? [list("favourites", "Your favourites", favourites)] : []),
      list(
        "works",
        "Works",
        shown,
        total > shown.length
          ? { detail: `The ${shown.length} with the most recordings`, more: { label: `See all ${total}`, destination: toPage(composerWorksPageKey(composer.id, 1)) } }
          : {},
      ),
    ],
  };
}

function buildWorksPage({ composer, total, from, shown }, number, { covers, portrait }) {
  const last = Math.ceil(total / PER_PAGE);
  const turn = (id, title, to) => ({
    id,
    title,
    meta: `Works ${(to - 1) * PER_PAGE + 1}–${Math.min(to * PER_PAGE, total)}`,
    destination: toPage(composerWorksPageKey(composer.id, to)),
  });
  const turns = [...(number < last ? [turn("next", "Next page", number + 1)] : []), ...(number > 1 ? [turn("previous", "Previous page", number - 1)] : [])];
  return {
    header: compact({
      title: fit(composer.name, SIZE.headerTitle),
      detail: last > 1 ? `Works ${from + 1}–${from + shown.length} of ${total}` : plural(total, "work"),
      artworkUrl: portrait,
      destination: toPage(composerPageKey(composer.id)),
    }),
    sections: [
      { type: "links", id: "works", title: "Works by catalogue number", items: shown.map((work) => row(work, covers)) },
      ...(turns.length ? [{ type: "links", id: "pages", title: `Page ${number} of ${last}`, items: turns }] : []),
    ],
  };
}

// The Library's artist a composer without a MusicBrainz ID is: the one of
// that name, else the only one spelling it another way ("Fryderyk Chopin"),
// where that artist's page would show this composer's works.
async function libraryArtist(input, composer) {
  if (!input.api?.url || !input.api?.key) return null;
  const artists = await libraryArtists(input.api);
  const same = artists.get(fold(composer.name));
  const spelled = same ? [[fold(composer.name), same]] : [...artists].filter(([name]) => !bareSurname(name) && spellingsAgree(name, composer.name));
  if (!spelled.length) return null;
  const theirs = await reading(input, (c) => spelled.filter(([name, artist]) => composerOfArtist(c, { name, mbid: artist.mbid }) === composer.id));
  return theirs?.length === 1 ? theirs[0][1] : null;
}

// page({ page: "composers/…" }): null for a composer with no work in the
// Library, or a page past their last.
export async function composerPage(input) {
  const key = parsePageKey(input?.page);
  if (!key?.composerId) return null;
  const data = await reading(input, (c) => readPage(c, key, listener(input.user)));
  if (!data) return null;
  const { composer } = data;
  const named = composer.mbid ? null : await libraryArtist(input, composer);
  const mbid = composer.mbid || named?.mbid || "";
  const artist = mbid ? { type: "artist", mbid } : named ? { type: "artist", artistId: named.id } : undefined;
  const { covers, portraits } = await pagePictures(input.api, { albums: albumsOf([...data.shown, ...(data.favourites || [])]), composers: mbid ? [mbid] : [] });
  const pictures = { covers, portrait: portraits.get(mbid) || undefined, artist };
  return key.view === "composer" ? buildComposerPage(data, pictures) : buildWorksPage(data, key.number, pictures);
}

// sections.artist({ artist }): the works of the composer this artist is, or
// null. Where the host has no plugin pages, the works are listed unlinked.
export async function artistSection(input) {
  const data = await reading(input, (c) => {
    const id = composerOfArtist(c, input?.artist);
    if (!id) return null;
    const works = mostRecorded(withRecordings(c, ownedWorks(c, id, listener(input.user))));
    return { id, total: works.length, shown: works.slice(0, ON_ARTIST_PAGE) };
  });
  if (!data) return null;
  const { covers } = await pagePictures(input.api, { albums: albumsOf(data.shown) });
  const links = hostHas(input, "pages");
  return {
    sections: [
      compact({
        type: "links",
        id: "works",
        title: "Works",
        items: data.shown.map((work) => row(work, covers, links)),
        more: links ? { label: data.total > data.shown.length ? `See all ${data.total}` : "See all", destination: toPage(composerPageKey(data.id)) } : undefined,
      }),
    ],
  };
}
