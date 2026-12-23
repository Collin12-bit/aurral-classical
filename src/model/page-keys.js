// Keys of the plugin's pages in Aurral (lklynet/aurral#3011), and what a
// call's `hostFeatures` says the host can do. A host older than #3011 sends
// no list: treat it as empty.
//
//   works/<workId>                          the work
//   works/<workId>/recordings               every recording of it you own
//   works/<workId>/recordings/<recordingId> one recording: its tracks, albums and picks
//   works/<workId>/about                    its description and facts
//   composers/<composerId>                  a composer: your favourites and their works
//   composers/<composerId>/works/<n>        page n of all their works, by catalogue number
//   composers/<composerId>/albums/<n>       page n of the albums with their music
//   composers/<composerId>/about            their biography
//   people/<personId>                       a performer: their recordings, by composer
//   people/<personId>/composers/<n>         page n of the composers they play
//   people/<personId>/composers/<id>/<n>    page n of their recordings of one composer
//   home                                    favourites, recently added, composers, performers, periods, instruments and forms
//   browse/composers/<n>                    page n of every composer, A to Z
//   browse/conductors/<n>                   page n of every conductor; `orchestras` and `soloists` alike
//   browse/form/<form>[/<n>]                page n of the works of one form
//   browse/period/<period>[/<n>]            page n of the composers of one period
//   browse/instrument/<instrument>[/<n>]    page n of the works for one instrument
//   fill/<request>                          blank tags to fill in on an album (src/fill-page.js)
import { isForm } from "./forms.js";
import { isInstrument } from "./instruments.js";
import { isPeriod } from "./periods.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMBER = /^[1-9]\d{0,3}$/;
// Upstream's rule for a page key.
const PAGE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/_.:-]{0,199}$/;

export const isUuid = (value) => UUID.test(String(value ?? ""));
export const hostHas = (input, feature) => Array.isArray(input?.hostFeatures) && input.hostFeatures.includes(feature);

const valid = (key) => (PAGE_KEY.test(key) ? key : null);
export const workPageKey = (workId) => (isUuid(workId) ? valid(`works/${workId}`) : null);
export const recordingsPageKey = (workId) => (isUuid(workId) ? valid(`works/${workId}/recordings`) : null);
export const recordingPageKey = (workId, recordingId) => (isUuid(workId) && isUuid(recordingId) ? valid(`works/${workId}/recordings/${recordingId}`) : null);
export const aboutPageKey = (workId) => (isUuid(workId) ? valid(`works/${workId}/about`) : null);
export const composerPageKey = (composerId) => (isUuid(composerId) ? valid(`composers/${composerId}`) : null);
const listKey = (list) => (composerId, number) =>
  isUuid(composerId) && Number.isSafeInteger(number) && number > 0 ? valid(`composers/${composerId}/${list}/${number}`) : null;
export const composerWorksPageKey = listKey("works");
export const composerAlbumsPageKey = listKey("albums");
export const composerAboutPageKey = (composerId) => (isUuid(composerId) ? valid(`composers/${composerId}/about`) : null);

export const personPageKey = (personId) => (isUuid(personId) ? valid(`people/${personId}`) : null);
export const personComposersPageKey = (personId, number) => (isUuid(personId) && isPageNumber(number) ? valid(`people/${personId}/composers/${number}`) : null);
export const personComposerPageKey = (personId, composerId, number) =>
  isUuid(personId) && isUuid(composerId) && isPageNumber(number) ? valid(`people/${personId}/composers/${composerId}/${number}`) : null;

const isPageNumber = (number) => Number.isSafeInteger(number) && number > 0;
export const browseComposersPageKey = (number) => (isPageNumber(number) ? valid(`browse/composers/${number}`) : null);
export const PERFORMER_LISTS = ["conductors", "orchestras", "soloists"];
export const browsePerformersPageKey = (list, number) => (PERFORMER_LISTS.includes(list) && isPageNumber(number) ? valid(`browse/${list}/${number}`) : null);
// The lists that take one of a fixed set of keys.
const LISTS = { form: isForm, period: isPeriod, instrument: isInstrument };
const browseKey = (list) => (key, number = 1) => (LISTS[list](key) && isPageNumber(number) ? valid(`browse/${list}/${key}${number > 1 ? `/${number}` : ""}`) : null);
export const browseFormPageKey = browseKey("form");
export const browsePeriodPageKey = browseKey("period");
export const browseInstrumentPageKey = browseKey("instrument");

// { view, workId, recordingId? }, { view, composerId, number? },
// { view, personId, of?, number? } (`of` a composer), or for the home page
// and its lists { view, list?, form?, period?, instrument?, number? }; null for any other key.
export function parsePageKey(page) {
  const parts = typeof page === "string" ? page.trim().split("/") : [];
  if (parts[0] === "composers" && isUuid(parts[1])) {
    const composerId = parts[1];
    if (parts.length === 2) return { view: "composer", composerId };
    if (parts.length === 3 && parts[2] === "about") return { view: "composer-about", composerId };
    if (parts.length === 4 && ["works", "albums"].includes(parts[2]) && NUMBER.test(parts[3])) return { view: `composer-${parts[2]}`, composerId, number: Number(parts[3]) };
    return null;
  }
  if (parts[0] === "people" && isUuid(parts[1])) {
    const personId = parts[1];
    if (parts.length === 2) return { view: "person", personId };
    const number = Number(parts.at(-1));
    if (parts[2] !== "composers" || !NUMBER.test(parts.at(-1))) return null;
    if (parts.length === 4) return { view: "person-composers", personId, number };
    if (parts.length === 5 && isUuid(parts[3])) return { view: "person-composer", personId, of: parts[3], number };
    return null;
  }
  if (parts.length === 1 && parts[0] === "home") return { view: "home" };
  if (parts[0] === "browse") {
    const number = parts.at(-1);
    const numbered = NUMBER.test(number);
    if (parts[1] === "composers" && parts.length === 3 && numbered) return { view: "browse-composers", number: Number(number) };
    if (PERFORMER_LISTS.includes(parts[1]) && parts.length === 3 && numbered) return { view: "browse-performers", list: parts[1], number: Number(number) };
    if (Object.hasOwn(LISTS, parts[1]) && LISTS[parts[1]](parts[2]) && (parts.length === 3 || (parts.length === 4 && numbered)))
      return { view: `browse-${parts[1]}`, [parts[1]]: parts[2], number: parts.length === 4 ? Number(number) : 1 };
    return null;
  }
  if (parts[0] !== "works" || !isUuid(parts[1])) return null;
  const workId = parts[1];
  if (parts.length === 2) return { view: "work", workId };
  if (parts.length === 3 && parts[2] === "recordings") return { view: "recordings", workId };
  if (parts.length === 3 && parts[2] === "about") return { view: "about", workId };
  if (parts.length === 4 && parts[2] === "recordings" && isUuid(parts[3])) return { view: "recording", workId, recordingId: parts[3] };
  return null;
}
// The work a page belongs to, whichever of its pages it is; null for any other page.
export const workIdOf = (page) => parsePageKey(page)?.workId ?? null;
