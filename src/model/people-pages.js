// A performer's pages: who they are, and the recordings they are on by
// composer (`people/<id>`), with the rest of one composer's
// (`…/composers/<composerId>/<n>`) and of the composers (`…/composers/<n>`)
// on pages of their own; and the sections on an Aurral artist page. Like the
// other pages, a call has 5 seconds and only reads the catalogue.
import { listedAs } from "./composers.js";
import { libraryArtist, pageOf, reading, worksSection } from "./composer-pages.js";
import { performerOfArtist, readPerformer, recordingsOf } from "./performers.js";
import { hostHas, parsePageKey, personComposerPageKey, personComposersPageKey, personPageKey, recordingPageKey } from "./page-keys.js";
import { LIMITS, SIZE, compact, fit, pageActions, pagePictures, part } from "./work-pages.js";
import { plural } from "../text.js";

const PER_PAGE = LIMITS.items;
// Leaves room for "More composers", within Aurral's 12 sections.
const GROUPS = 10;
const OF_EACH = 5;
const ON_ARTIST_PAGE = 10;

const toPage = (page) => (page ? { type: "page", page } : undefined);

// A recording: the work, its number and who else plays, the year, and Play.
function row(recording, { covers, actions }) {
  const { title, detail } = listedAs(recording);
  const others = recording.others.length > 4 ? [...recording.others.slice(0, 3), `${recording.others.length - 3} more`] : recording.others;
  return compact({
    id: recording.id,
    title: fit(title, SIZE.itemTitle),
    detail: fit([detail, others.join(", ")].filter(Boolean).join(" · "), SIZE.itemDetail),
    meta: recording.year ? String(recording.year) : undefined,
    artworkUrl: covers.get(recording.album) || undefined,
    destination: toPage(recordingPageKey(recording.workId, recording.id)),
    actions:
      actions.has("work-play") && recording.tracks > 0 && recording.tracks <= LIMITS.itemTrackIds
        ? [{ id: "work-play", label: "Play", payload: { work: recording.workId, recording: recording.id } }]
        : undefined,
  });
}

const composerRow = (performer, composer, links = true) =>
  compact({
    id: composer.id || "unknown",
    title: fit(composer.name, SIZE.itemTitle),
    meta: plural(composer.recordings, "recording"),
    destination: links ? toPage(personComposerPageKey(performer.id, composer.id, 1)) : undefined,
  });

// "Conductor · Piano": the two parts they take most. "Performer" only when
// the tags say no more.
export function partsOf(performer) {
  const names = [...new Set(performer.credits.map(part).filter(Boolean))];
  const known = names.filter((name) => name !== "Performer");
  return (known.length ? known.slice(0, 2) : names.slice(0, 1)).join(" · ");
}

// Everything the page shows, or null for one past the last.
function readPage(c, key) {
  const performer = readPerformer(c, key.personId);
  if (!performer) return null;
  const from = ((key.number ?? 1) - 1) * PER_PAGE;
  if (key.view === "person-composers") {
    const shown = performer.composers.slice(from, from + PER_PAGE);
    return shown.length ? { performer, shown, groups: [] } : null;
  }
  const composers = key.view === "person" ? performer.composers.slice(0, GROUPS) : performer.composers.filter((composer) => composer.id === key.of);
  const groups = composers.map((composer) => ({ composer, shown: recordingsOf(c, performer, composer, from, from + (key.view === "person" ? OF_EACH : PER_PAGE)) }));
  return groups.some((group) => group.shown.length) ? { performer, groups } : null;
}

function buildPersonPage({ performer, groups }, { covers, actions, portrait, artist }) {
  const more = performer.composers.slice(GROUPS);
  return {
    header: compact({
      title: fit(performer.name, SIZE.headerTitle),
      label: fit(partsOf(performer), SIZE.headerLabel),
      detail: `${plural(performer.recordings, "recording")} of ${plural(performer.works, "work")}`,
      artworkUrl: portrait,
      destination: artist,
    }),
    sections: [
      ...groups.map(({ composer, shown }) =>
        compact({
          type: "links",
          id: `composer-${composer.id || "unknown"}`,
          title: fit(composer.name, SIZE.sectionTitle),
          items: shown.map((recording) => row(recording, { covers, actions })),
          more: composer.id && composer.recordings > shown.length ? { label: `See all ${composer.recordings}`, destination: toPage(personComposerPageKey(performer.id, composer.id, 1)) } : undefined,
        }),
      ),
      ...(more.length
        ? [
            compact({
              type: "links",
              id: "composers",
              title: "More composers",
              items: more.slice(0, PER_PAGE).map((composer) => composerRow(performer, composer)),
              more: more.length > PER_PAGE ? { label: `See all ${performer.composers.length}`, destination: toPage(personComposersPageKey(performer.id, 1)) } : undefined,
            }),
          ]
        : []),
    ],
  };
}

function buildListPage({ performer, shown, groups }, key, { covers, actions, portrait }) {
  const [group] = groups;
  const { detail, turns } = group
    ? pageOf(key.number, group.composer.recordings, { what: "Recordings", one: "recording", pageKey: (to) => personComposerPageKey(performer.id, group.composer.id, to) })
    : pageOf(key.number, performer.composers.length, { what: "Composers", one: "composer", pageKey: (to) => personComposersPageKey(performer.id, to) });
  const section = group
    ? { type: "links", id: "recordings", title: fit(group.composer.name, SIZE.sectionTitle), items: group.shown.map((recording) => row(recording, { covers, actions })) }
    : { type: "links", id: "composers", title: "Composers, most recordings first", items: shown.map((composer) => composerRow(performer, composer)) };
  return {
    header: compact({ title: fit(performer.name, SIZE.headerTitle), detail, artworkUrl: portrait, destination: toPage(personPageKey(performer.id)) }),
    sections: [section, ...turns],
  };
}

// page({ page: "people/…" }): null for someone on no recording in the
// Library, or a page past the last.
export async function personPage(input, { declared = [] } = {}) {
  const key = parsePageKey(input?.page);
  if (!key?.personId) return null;
  const data = await reading(input, (c) => readPage(c, key));
  if (!data) return null;
  const { performer, groups } = data;
  const named = performer.mbid ? null : await libraryArtist(input, performer, performerOfArtist);
  const mbid = performer.mbid || named?.mbid || "";
  const { covers, portraits } = await pagePictures(input.api, {
    albums: [...new Set(groups.flatMap((group) => group.shown.map((recording) => recording.album)))].filter((id) => /^[1-9]\d*$/.test(id)),
    composers: mbid ? [mbid] : [],
  });
  const pictures = { covers, actions: pageActions(input, declared), portrait: portraits.get(mbid) || undefined };
  if (key.view !== "person") return buildListPage(data, key, pictures);
  return buildPersonPage(data, { ...pictures, artist: mbid ? { type: "artist", mbid } : named ? { type: "artist", artistId: named.id } : undefined });
}

// The composers this artist plays, each opening those recordings, or null.
async function recordingsSection(input) {
  const performer = await reading(input, (c) => {
    const id = performerOfArtist(c, input?.artist);
    return id && readPerformer(c, id);
  });
  if (!performer) return null;
  const links = hostHas(input, "pages");
  return compact({
    type: "links",
    id: "recordings",
    title: "Classical recordings",
    items: performer.composers.slice(0, ON_ARTIST_PAGE).map((composer) => composerRow(performer, composer, links)),
    more: links ? { label: `See all ${performer.recordings}`, destination: toPage(personPageKey(performer.id)) } : undefined,
  });
}

// sections.artist({ artist }): the works of a composer, the recordings of a
// performer, or both; null for anyone else. Where the host has no plugin
// pages, they are listed unlinked.
export async function artistSection(input) {
  const sections = [await worksSection(input), await recordingsSection(input)].filter(Boolean);
  return sections.length ? { sections } : null;
}
