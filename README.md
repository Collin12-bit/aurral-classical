# Aurral Classical

An [Aurral](https://github.com/lklynet/aurral) plugin for classical music. It tags
classical tracks with who wrote and who plays them, and downloads classical albums
from Soulseek through your slskd.

- **Tagging**: artist tags like `Ludwig van Beethoven — Berlin Philharmonic — Herbert von Karajan`, plus composer and work, from MusicBrainz.
- **Tag as classical / Remove classical tags**: menu items to tag an album or artist, and to undo it.
- **slskd download source**: finds the exact recording, never just the composer's name.

## Install

In Aurral, open **Settings > Plugins**, paste
`https://github.com/Collinlong1/aurral-classical`, install **Aurral Classical**,
fill in the settings, press **Test**, and turn it on. Allow **Aurral API access** so
Aurral re-reads files after they're tagged.

Tested on Aurral 3.2.0.

## Settings

| Setting | |
| --- | --- |
| Tag new downloads automatically | Off by default. Tags new downloads and works through the Library in the background. |
| MusicBrainz mirror | Optional, e.g. `http://musicbrainz.lan:5000`. musicbrainz.org allows 1 request a second; a mirror has no limit. |
| slskd URL, API key | Your slskd, e.g. `http://slskd:5030`. Needed only for downloads. |
| slskd download folder | slskd's completed-downloads folder, as Aurral's container sees it. |
| Name order | Roles in the artist tag, in order; roles you leave out aren't included. Default `composers, arrangers, soloists, ensembles, conductors`. |
| Separator | Between names. Default ` — `. |

Changing Name order or Separator re-tags the Library in the new format over time (with
automatic tagging on), or right away for an album with **Tag as classical**. A mistyped
Name order stops tagging until it's fixed (Test says why); downloads keep working.

## Tagging

The plugin looks up each recording on MusicBrainz, follows it to its Work and
composer, and writes:

| Tag | Value |
| --- | --- |
| `ARTIST` | Composer — Arranger — Soloist — Ensemble — Conductor |
| `COMPOSER` | The composers |
| `WORK`, `MUSICBRAINZ_WORKID` | The Work performed (usually a movement) |
| `ALBUMARTIST` | The album artist Aurral files the album under, in English (Pyotr Tchaikovsky, not Пётр Ильич Чайковский) |
| `MUSICBRAINZ_ALBUMARTISTID` | That artist's ID alone, when the file listed several |

Files credited to several album artists ("Beethoven; Berliner Philharmoniker, Karajan")
otherwise show up in Aurral as one combined artist; the plugin gives them the release
group's first credited artist, the one Aurral uses. Performers stay in `ARTIST`.

**Only classical music is tagged.** A track needs a Work with a composer, nothing
saying it isn't classical (a soundtrack, musical, Christmas, pop, jazz or crossover
genre, or a listed non-classical artist), and something saying it is (a classical
genre or Work type, a composer born before 1900, or a classical performer). When in
doubt, nothing changes.

**Nothing else is touched.** Only those tags change; every other tag, cover art and
the audio stay as they are. The plugin edits a copy and swaps it in, so a crash never
leaves half a file. FLAC, MP3, M4A, Ogg and Opus are supported. Files in read-only
folders are never written.

**Automatic tagging** (when turned on) tags new downloads, and every 15 minutes works
through Library files it hasn't seen, including Lidarr imports and files added by
hand, for about 14 minutes at a time. Each file is looked up once, and again only if
it changes. A first pass manages roughly 10–20 files a minute on musicbrainz.org.

## Menu items

- **Tag as classical** (album and artist menus, admins): tags those files now, even
  ones seen before. You've said it's classical, so missing evidence doesn't stop it;
  signs that it isn't still do.
- **Remove classical tags** (album menu, admins): puts back the tags the plugin
  saved before it first changed each file. The plugin then leaves those recordings
  alone until they're tagged as classical again. A file the plugin has no saved tags
  for (one it never tagged, or one a Remove already put back) is left exactly as it is.

Both write at once, without a preview.

Reload Aurral's web page after turning the plugin on to see the menu items.

## slskd download source

The source answers only classical requests, so Aurral moves on to its other sources
for everything else. Searches always name who plays (performer and album, performer
and work, conductor or orchestra, then a broad work search whose results must still
name a performer).

A folder qualifies only if its files line up with the album: the same tracks per
disc, each within 3 seconds of MusicBrainz's length (Aurral's own limit). On albums of
4+ tracks, one track may be up to 10 seconds off; that file isn't tagged and Aurral
checks it. Folders holding another edition of the album (reordered, split differently,
or with bonus tracks) qualify too, matched by recording. When a release's tracks have
no Work on MusicBrainz, the album is searched from its credit ("Mahler; Concertgebouw
Orchestra, Bernstein"), but only if the first credit is a classical composer.

If a transfer fails, the user is offline, or nothing arrives for 15 minutes, the
plugin cancels it in slskd and tries the next qualifying folder (up to four, other
users first); if slskd won't confirm that cancel, it is kept and retried on its own while
the next folder downloads. A download carries on while slskd restarts: it fails only if
slskd can't be reached for 10 minutes. Cancelling in Aurral cancels in slskd. Finished files are tagged with
MusicBrainz's title, artist and recording ID when their length matches; the rest go to
Aurral's review.

A finished file is taken only from the folder slskd saves that download in
(`<download folder>/<remote folder>/`), only with the size slskd reported, and only if
it is new since the download started: a file of that name elsewhere, or already there,
is never used, and when several new files fit, none is. A file also needs this download's
own transfer to have been seen finished (once it owns one, no other request for that file
counts, and a request slskd listed as finished before the enqueue never does): one slskd no longer lists isn't counted done just
because a same-named file (perhaps another user's) turned up. If slskd reports a file done
but no such file turns up within a couple of minutes, the next folder is tried. Two requests for the
same folder at once, a track and its one-track album included, share one slskd download.
A cancel that finds slskd down or busy is kept and tried again every 15 minutes until
slskd confirms it; it stops only that download's own transfers, never one another
download (an album sharing a track's file, say) still needs. It is kept until every
file's own transfer is known and stopped, and the same files aren't asked for again
until it's confirmed.

Searches end within Aurral's one-minute limit, however slowly MusicBrainz or slskd
answer, so a slow service never gets the plugin stopped mid-tagging.

**Manual Search** shows the same results as an automatic search: folders the plugin
can't tell apart from another recording are left out of both, because Aurral doesn't
tell the plugin a search is manual.

Searches are cached for 15 minutes and a single track runs at most two new searches,
because Soulseek stops answering accounts that search too often. Each search is
logged in the data folder (`slskd-searches.json`) with what was found and why folders
were turned down.

### Storage

Downloads are hard-linked into Aurral's data folder when slskd's folder is on the same
disk, and copied otherwise, until Aurral imports them. Each copy, including the files
left to copy when a link fails partway, must leave at least 1 GB free there, or the
download stops with a message. Tagging a downloaded file writes a copy of it (a linked
file then takes space of its own), so a file is tagged only if that copy leaves 1 GB
free; otherwise it goes to Aurral untagged, which identifies it itself.

## Data folder

The plugin keeps its queue, the files it has processed, the original tags of files it
changed, recent searches and a MusicBrainz cache in its Aurral data folder.

## Problems and ideas

Open an [issue](https://github.com/Collinlong1/aurral-classical/issues/new/choose)
with the bug report or feature request form. Problems with Aurral itself belong in
[Aurral's issues](https://github.com/lklynet/aurral/issues).

## Development

```bash
npm ci
npm test
npm run build
```

`index.js` is built from `src/` with its dependencies bundled, because Aurral installs
no packages; commit it with the source (CI checks it's current). `npm run build:dev`
builds a `classical-dev` copy that only tags copies of files, and `scripts/mcp.mjs`
installs it through Aurral's plugin developer tools.

See [the release checklist in AGENTS.md](AGENTS.md#releasing) for versioning,
building, and publishing `aurral-classical.zip`.
