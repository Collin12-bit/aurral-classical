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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

// { view, workId, recordingId? } or { view, composerId, number? } for one of the keys above, else null.
export function parsePageKey(page) {
  const parts = typeof page === "string" ? page.trim().split("/") : [];
  if (parts[0] === "composers" && isUuid(parts[1])) {
    const composerId = parts[1];
    if (parts.length === 2) return { view: "composer", composerId };
    if (parts.length === 3 && parts[2] === "about") return { view: "composer-about", composerId };
    if (parts.length === 4 && ["works", "albums"].includes(parts[2]) && /^[1-9]\d{0,3}$/.test(parts[3])) return { view: `composer-${parts[2]}`, composerId, number: Number(parts[3]) };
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
