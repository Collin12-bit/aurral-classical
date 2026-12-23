// Buttons on the plugin's pages. Aurral 3.4.x rejects a manifest that
// declares any action with `target: "page"`; the plugin needs the Aurral
// after it, whose plugin pages take them.
//
// manifest.json declares each of these; test/work-pages.test.js checks the
// two agree.

// A work's page: playing one of its recordings (on a performer's page too), the listener's favourite and
// recording, and the admin's default.
export const WORK_PAGE_ACTIONS = [
  { id: "work-play", label: "Play", target: "page" },
  { id: "work-favourite", label: "Add to favourites", target: "page" },
  { id: "work-unfavourite", label: "Remove from favourites", target: "page" },
  { id: "work-pick", label: "Make this my recording", target: "page" },
  { id: "work-unpick", label: "Clear my recording", target: "page" },
  { id: "work-default", label: "Set as default", target: "page", admin: true },
  { id: "work-undefault", label: "Clear the default", target: "page", admin: true },
];

// The admin page (src/model/admin-page.js). Each row names its album or
// recording, and what to set, in its payload.
export const ADMIN_PAGE_ACTIONS = [
  { id: "classical-album-state", label: "Decide this album", target: "page", admin: true },
  { id: "classical-album-rescan", label: "Rescan", target: "page", admin: true },
  { id: "classical-conductor-tags", label: "Use the tags", target: "page", admin: true },
];

// The page of blanks to fill in (src/fill-page.js), named by its page key.
export const FILL_PAGE_ACTIONS = [
  { id: "classical-fill-write", label: "Write these tags", target: "page", admin: true, background: true },
  { id: "classical-fill-continue", label: "Keep looking", target: "page", admin: true, background: true },
  { id: "classical-fill-discard", label: "Discard", target: "page", admin: true },
];

export const PAGE_ACTIONS = [...WORK_PAGE_ACTIONS, ...ADMIN_PAGE_ACTIONS, ...FILL_PAGE_ACTIONS].map((action) => action.id);
