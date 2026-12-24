# Working on Aurral Classical

Guidance for anyone changing this plugin, with or without an AI assistant. The
README says what the plugin does; this file says how the code is laid out and the
rules a change must keep.

## Layout

| Path | What it is |
| --- | --- |
| `manifest.json` | The plugin's manifest for Aurral's plugin API (`api: 1`): settings, menu actions, events, schedule, download source |
| `src/index.js` | Entry point: the functions Aurral calls (`test`, `albumGroups`, `actions`, `events`, `scheduled`, `downloadSource`), and the model worker thread |
| `src/resolver.js` | MusicBrainz lookups and the "is this classical?" check; builds the artist credit |
| `src/tagger.js` | Background and menu tagging, the queue, originals kept for Remove, file locks |
| `src/tag-requests.js` | Plans what a menu action writes, then writes it |
| `src/fill-tags.js`, `src/fill-page.js` | **Fill in classical tags**: finds an album's blank tags, writes them once confirmed, undoes them from its own record (`fills.json`); and the page (`fill/…`, admins only) that shows them first |
| `src/auto-fill.js` | **Fill in missing tags automatically**: the same for new downloads and the Library, with no preview and so stricter checks |
| `src/text.js` | Small text helpers everything shares: names without accents, Roman numerals, plurals |
| `src/store.js` | JSON files, locks, the request throttle and the disk cache. `readState` and `Ledger` are for records nothing else could make again: damaged, they stop what would write over them (`src/state-check.js` tells an admin) |
| `src/tags.js` | Reading and writing tags (node-taglib-sharp) |
| `src/source.js` | The slskd download source: search ladder, folder matching, downloads, fallback |
| `src/slskd-ranking.js` | Search steps and folder scoring |
| `src/slskd.js`, `src/mb.js`, `src/aurral.js` | Clients for slskd, MusicBrainz and Aurral's API |
| `src/model/album-groups.js` | The **By work** tab: reads the catalogue (never writes it) and answers Aurral's `albumGroups` call |
| `src/model/work-pages.js`, `src/model/page-keys.js` | Work pages (`page`: a work, all its recordings, one recording, its About), their favourite and pick buttons, and the page keys |
| `src/model/composer-pages.js`, `src/model/composers.js` | Composer pages (`page: "composers/…"`), and the works on a composer's artist page; which composers and works are in the Library, and which composer an artist is |
| `src/model/people-pages.js`, `src/model/performers.js` | Performer pages (`people/…`), and the sections on an Aurral artist page (`sections.artist`); who performs on the recordings in the Library |
| `src/model/go-to-work.js` | **Go to work** in a track's menu |
| `src/model/home-pages.js`, `src/model/forms.js` | The home page (`home`) and its lists of composers and forms (`browse/…`); a work's form, from its title unless the catalogue has one |
| `src/model/manual-work-store.js`, `src/model/picks.js` | What people chose, kept through changes to the Library: works set by hand (`model/manual-works.json`, by file path) and picks, each followed to the files or recording they are now |
| `src/model/library-summary.js` | What the home page and its lists show, worked out by the background worker after the catalogue changes and kept in `library_summary`, since a page has 5 seconds. Raise its `VERSION` when a rule or the shape changes |
| `src/model/work-facts.js` | A work's catalogue numbers, key, nickname and form, read from its title when shown unless the catalogue has its own |
| `src/model/search.js`, `src/search/engine.js`, `src/search/normalize.js` | Aurral's search (`search`): works and composers from an index the model worker rebuilds; a search only reads it, and reads what a result says from the catalogue |
| `src/model/background-lookup.js` | What the background's own lookups share: when one starts, pauses, stops and is tried again. The worker's list of them is in `src/model/runtime.js` |
| `src/model/composer-dates.js` | The background lookup of when each composer lived |
| `src/model/introductions.js`, `src/wikimedia.js` | The background lookup of each work's introduction, and its client for Wikidata and Wikipedia |
| `src/model/admin-page.js`, `src/model/admin-changes.js` | The admin page (`page: "admin"`, admins only) and the changes its buttons make |
| `src/page-actions.js` | The pages' buttons, as the manifest declares them |
| `src/model/album-scan.js` | Album scans: an album page's request, reading its files' tags, and reconciling, classifying and matching that one album |
| `src/model/crawl.js` | The background crawl of Aurral's Library API (never MusicBrainz), queueing scans of albums that changed |
| `src/model/runtime.js` | The model worker's job loop, MusicBrainz identification and English work names |
| `src/model/auto-match.js`, `src/model/matching/` | Matching one album's tracks to works, from their tags and MusicBrainz: the pass, and its parts. Each file uses only those before it: `titles.js` (reads titles, text only), `names.js`, `movements.js`, `arrangements.js`, `groups.js` (which tracks are one work), `filing.js`, `merges.js`, `works.js` (finds or makes the work), `repairs.js`, `recordings.js`, `tidy.js` |
| `src/model/` (the rest) | The classical catalogue: SQLite schema and migrations, jobs, reconcile, classification, and the album presentation |
| `index.js` | **Built** from `src/` with dependencies bundled; Aurral loads this file |
| `test/` | `node:test` suites with fake MusicBrainz, slskd and Aurral (`test/helpers.js`) |
| `scripts/mcp.mjs`, `src/dev.js` | Optional: install a `classical-dev` build through Aurral's plugin developer tools |

The plugin API reference is Aurral's `backend/services/plugins/plugin-api.md`.

## Commands

```bash
npm ci          # install
npm test        # all tests; no network, everything is faked
npm run test:quick  # all but the corpus checks (a few seconds against minutes)
npm run build   # rebuild index.js; commit it with the source
```

CI runs the tests on Node 22 and 24 and fails if `index.js` doesn't match `src/`.

## Rules

- **Aurral installs no packages.** Everything is bundled into `index.js` by `build.mjs`. Rebuild and commit it after any change in `src/`.
- **Only classical music.** Tagging and the download source act only on recordings the resolver accepts as classical. When in doubt, change nothing and return nothing.
- **Never search by composer alone.** Every search the plugin builds names who plays (words a person types into Manual Search are searched as typed), and a folder that names none of the performers is rejected. Folders must line up with the album (`LENGTH_TOLERANCE_MS`, one outlier per `OUTLIER_MS`).
- **Files are safe.** Write only the tags in `TAG_FIELDS`, the identifying tags on downloads, and the blank tags in `FILL_LABELS` that an admin confirmed or turned on in the settings (never over a value); never re-encode; edit a copy and rename it into place. Never write to read-only folders. Keep each file's original values before the first change, so Remove can restore them.
- **No answer is not an answer.** A lookup made of several requests looks complete when one of them failed. Wrap it in `answered()` (`src/mb.js`) and keep, write or mark as checked only what came back `whole`. The same goes for a file that can't be opened: its disk may be offline.
- **Respect the services.** musicbrainz.org allows 1 request a second (`src/mb.js` throttles and caches; keep its User-Agent). Wikidata and Wikipedia get one request a second, from the model worker only (`src/wikimedia.js`), and Wikipedia's text is always shown with its credit and licence. Keep Soulseek searches few: cache them and cap them per track.
- **Stay inside Aurral's limits.** A search call has 1 minute, an album groups call, a page and a section 5 seconds, an action 2 (30 in the background), a scheduled run 10, and Aurral stops the plugin's process 5 idle minutes after its last call. `albumGroups`, `page` and `sections` only read the catalogue and never create or migrate it; scans, the crawl and MusicBrainz lookups run on the model worker thread. A call that runs over gets the whole process stopped, so search, status and discard calls give their MusicBrainz and slskd clients a deadline (`mb.deadline`, `new Slskd(..., { deadline })`) that every request, retry and wait keeps to.
- **Aurral takes 20 actions**, menu items and page buttons together, and all are in use. A button that undoes another shares its action (`payload: { clear: true }`).
- **Keep `"api": 1`.** The plugin needs the Aurral after 3.4.x (3.4.x rejects the page buttons it declares). Optional capabilities still go behind `hostFeatures` (an absent list is empty), each on its own.
- **Keep the plugin's own data in its data folder** (`ctx.dataFolder`). Never write to Aurral's database.
- **Tests come with changes.** Add or update a test for each behavior change; the fakes in `test/helpers.js` stand in for every network call.
- **Run the corpus checks before committing** a change to matching, grouping, classification or presentation: `npm test`, not `test:quick`. They compare real releases with Apple Music Classical and with non-classical music, and must pass; `test:quick` skips them.
- **Keep the README in step** with settings and behavior, briefly.
- **No personal data in the repo**: no real server addresses, paths, usernames, emails or keys in code, tests, docs or commit messages. Use placeholders like `http://slskd:5030`.

## Issues and pull requests

Bug reports and feature requests use the forms in `.github/ISSUE_TEMPLATE/`; pull
requests use `.github/pull_request_template.md`. Security reports go through
`SECURITY.md`.

## Releasing

1. Bump the version in `manifest.json`, `src/version.js`, `package.json`, and
   `package-lock.json`. Update the lockfile with `npm install --package-lock-only`
   after editing `package.json`, then run `npm run build`.
2. In `CHANGELOG.md`, give the version's section its date (`## 2.0.0 (2026-12-01)`); that section becomes the release notes.
3. Push to `main`. The release workflow tests, builds, tags `v<version>` and publishes `aurral-classical.zip`, which Aurral installs and updates from.

A push to `main` that doesn't change `manifest.json` publishes nothing.
