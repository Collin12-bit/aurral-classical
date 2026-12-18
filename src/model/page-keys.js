// Keys of the plugin's pages in Aurral (lklynet/aurral#3011), and what a
// call's `hostFeatures` says the host can do. A host older than #3011 sends
// no list: treat it as empty.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Upstream's rule for a page key.
const PAGE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/_.:-]{0,199}$/;

export const isUuid = (value) => UUID.test(String(value ?? ""));
export const hostHas = (input, feature) => Array.isArray(input?.hostFeatures) && input.hostFeatures.includes(feature);

export function workPageKey(workId) {
  const key = `works/${workId}`;
  return isUuid(workId) && PAGE_KEY.test(key) ? key : null;
}
export function workIdOf(page) {
  const match = /^works\/([^/]+)$/.exec(typeof page === "string" ? page.trim() : "");
  return match && isUuid(match[1]) ? match[1] : null;
}
