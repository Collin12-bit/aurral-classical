# Aurral Classical

An [Aurral](https://github.com/lklynet/aurral) plugin for classical music. It tags
classical tracks with who wrote and who plays them, and downloads classical albums
from Soulseek through your slskd.

- **Tagging**: artist tags like `Ludwig van Beethoven — Berlin Philharmonic — Herbert von Karajan`, plus composer and work, from MusicBrainz.
- **Tag as classical / Remove classical tags**: menu items to tag an album or artist, and to undo it.
- **slskd download source**: finds the exact recording, never just the composer's name.

## Install

In Aurral, open **Settings > Plugins**, paste
`https://github.com/Collin12-bit/aurral-classical`, install **Aurral Classical**,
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
| `ALBUMARTIST`, `MUSICBRAINZ_ALBUMARTISTID` | The album's credit on MusicBrainz. An album credited to one artist gets that artist's name in English (Pyotr Tchaikovsky, not Пётр Ильич Чайковский). A FLAC file's `ALBUM ARTIST`, if it has one, gets the same name |

An album credited to several artists ("Chopin, Liszt; Argerich, Abbado") keeps the
whole credit, so Aurral shows it on the page of each credited artist in your Library:
the composers, soloists, orchestra and conductor. Aurral's own downloads name only the
artist you requested the album from; the plugin gives them the whole credit too.

**Only classical music is tagged.** A track needs a Work with a composer, nothing
saying it isn't classical (a soundtrack, musical, Christmas, pop, jazz or crossover
genre, or a listed non-classical artist), and something saying it is (a classical
genre or Work type, a composer born before 1900, or a classical performer). When in
doubt, nothing changes.

**Nothing else is touched.** Only those tags change; every other tag, cover art and
the audio stay as they are. The plugin edits a copy and swaps it in, so a crash never
leaves half a file. FLAC, MP3, M4A, Ogg and Opus are supported.

**Only Aurral's Library folder is tagged.** Files in Aurral's read-only folders are
never written, by automatic tagging or by the menu items; they're skipped as
read-only. Music another app manages (Lidarr, say) is tagged only if it's in Aurral's
Library folder.

**Automatic tagging** (when turned on) tags new downloads, and every 15 minutes scans
Aurral's Library folder for files it hasn't checked yet. Read-only folders aren't
scanned. Each file is looked up once, and again only if it changes. The first pass
takes a while, because musicbrainz.org limits how fast the plugin can look files up.

## Menu items

- **Tag as classical** (album and artist menus, admins): tags those files now, even
  ones seen before. You've said it's classical, so missing evidence doesn't stop it;
  signs that it isn't still do.
- **Remove classical tags** (album menu, admins): puts back the tags the plugin
  saved before it first changed each file, and leaves those recordings alone until
  they're tagged as classical again. It can also recover the MusicBrainz track
  credit for files whose tags match the plugin's output when the original is missing.

Both write at once, without a preview. Reload Aurral's web page after turning the
plugin on to see the menu items.

## Undoing tags after uninstalling and reinstalling

Turning the plugin off keeps its saved originals. Uninstalling it deletes those
backups and leaves the edited tags in your music files. To recover MusicBrainz
credits after reinstalling, run **Remove classical tags** before tagging those
files again. If the plugin tags them first, it saves the already-edited tags as
the originals and uses that backup when you undo. If you customized **Name
order** or **Separator**, restore those settings so the plugin can recognize the
credit it previously wrote.

When the file still matches the plugin's tagging format and MusicBrainz has a
matching credit, Remove can rebuild the track artist credit and clear the
plugin's composer and work tags. It can also recover the catalog name for a
single album artist ID when the file's tag matches the plugin's English name.
Any custom values the plugin overwrote before uninstalling are lost unless you
have a separate backup. Exact recovery, including any original album-artist
tags, requires the saved originals or a backup of the files.

## slskd download source

The source answers only classical requests, so Aurral moves on to its other sources
for everything else. Every automatic search names who plays (performer, conductor or
orchestra), never just the composer.

A folder qualifies only if its files line up with the album: the same tracks, each
within 3 seconds of MusicBrainz's length (on albums of 4+ tracks, one may be up to 10
seconds off). Other editions of the album, reordered or with bonus tracks, qualify too.

If a transfer fails, the user goes offline, or nothing arrives for 15 minutes, the
plugin cancels it in slskd and tries the next qualifying folder, up to four.
Cancelling in Aurral cancels in slskd. Finished files are tagged with MusicBrainz's
title, artist and recording ID when their length matches; the rest go to Aurral's
review.

**Manual Search** shows a **Soulseek search** field for this source. Type your own
search, like `Karajan Beethoven 5`, and the plugin searches Soulseek for exactly that
instead of its usual searches. Folders must still name who plays and line up with the
album, and folders too close to call are listed for you to choose. Left empty, Manual
Search shows the same results as an automatic search. The field needs an Aurral version
that includes lklynet/aurral#2757 (after 3.3.1).

Searches are cached for 15 minutes and a track runs at most two new searches, because
Soulseek stops answering accounts that search too often. Each search is logged in the
data folder (`slskd-searches.json`) with what was found and why folders were turned
down.

Downloads are hard-linked into Aurral's data folder when slskd's folder is on the same
disk, and copied otherwise. A copy or a tag write needs at least 1 GB free there;
without it the download stops, or the file goes to Aurral untagged.

## Data folder

The plugin keeps its queue, the files it has processed, the original tags of files it
changed, recent searches and a MusicBrainz cache in its Aurral data folder.

## Problems and ideas

Open an [issue](https://github.com/Collin12-bit/aurral-classical/issues/new/choose)
with the bug report or feature request form. Problems with Aurral itself belong in
[Aurral's issues](https://github.com/lklynet/aurral/issues).

## Development

See [AGENTS.md](AGENTS.md) for the layout, commands, rules and release steps.
