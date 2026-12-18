// The buttons on a work's page: the listener's favourite and recording, and
// the admin's default. Aurral 3.4.x rejects a manifest that declares any
// action with `target: "page"`, so the released manifest leaves them out
// while the plugin supports 3.4.x, and work pages show no buttons. The
// classical-dev build (build.mjs --dev) declares them, to try them out.
//
// To turn them on: add WORK_PAGE_ACTIONS to manifest.json's actions and their
// ids to PAGE_ACTIONS. test/work-pages.test.js checks the two agree.
export const WORK_PAGE_ACTIONS = [
  { id: "work-favourite", label: "Add to favourites", target: "page" },
  { id: "work-unfavourite", label: "Remove from favourites", target: "page" },
  { id: "work-pick", label: "Make this my recording", target: "page" },
  { id: "work-unpick", label: "Clear my recording", target: "page" },
  { id: "work-default", label: "Set as default", target: "page", admin: true },
  { id: "work-undefault", label: "Clear the default", target: "page", admin: true },
];

export const PAGE_ACTIONS = [];
