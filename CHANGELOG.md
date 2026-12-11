# Changelog

## 2.1.0 (2026-12-11)

- Manual Search shows a **Soulseek search** field for the download source. Words typed there are searched on Soulseek in place of the plugin's own searches, so you can find a folder named in a way the plugin doesn't try. Folders must still name who plays and line up with the album. A typed search also lists folders too close to call, as a manual search should. Needs an Aurral version that includes lklynet/aurral#2757 (after 3.3.1); older versions ignore the field.

## 2.0.6 (2026-12-03)

- Tags M4A files whose album artist or artist credit contains "; ", such as a MusicBrainz credit like "Chopin; Martha Argerich, National Symphony Orchestra". taglib splits an M4A field at ";" when it reads it back, so the write was reported as failed and those files were skipped with "couldn't write tags". The value is written as before and now checked in the form M4A stores it.

## 2.0.5 (2026-12-01)

- Points the plugin's repository, bug-report and MusicBrainz User-Agent links at the new GitHub account, `Collin12-bit`.

## 2.0.4 (2026-11-30)

- Keeps backed-up tags linked to their tracks after running a library cleanup.

## 2.0.3 (2026-11-29)

- **Remove classical tags** can recover MusicBrainz credits for previously tagged files when saved originals are missing.
- Document what happens to custom tags after uninstalling and reinstalling.

## 2.0.2 (2026-11-30)

### Tagging

- Albums credited to several artists keep the whole credit, so Aurral shows them on
  the page of each credited artist, under an artist named after the credit. 2.0.0
  cut them down to the first, so an album like "Chopin, Liszt; Argerich, Abbado"
  showed only on Chopin's page. Files 2.0.0 or 2.0.1 changed get their album artist
  IDs and credit back.
- Albums Aurral downloaded, which name only the artist they were requested from, get
  the release group's whole credit when it has several artists.
- Files tagged before get these on the next Library pass when automatic tagging is
  on, or right away with **Tag as classical**.

## 2.0.1 (2026-11-29)

### Tagging

- A FLAC file that also has an `ALBUM ARTIST` field gets the album artist there too.
  A file with the right `ALBUMARTIST` but another name in `ALBUM ARTIST` was left
  alone, so Aurral could file the album under a performer. Files tagged before are
  checked again by the next Library pass, and **Remove classical tags** restores each
  field's own value.
- Writing the album artist no longer changes a FLAC file's `ENSEMBLE`.

## 2.0.0 (2026-11-29)

The first public release. Aurral Classical does two things: classical tagging and an
slskd download source.

### Tagging

- Classical tracks get an artist like `Composer — Soloist — Ensemble — Conductor` in
  the order you set, plus `COMPOSER`, `WORK` and `MUSICBRAINZ_WORKID`, from
  MusicBrainz. Only music the plugin is confident is classical is tagged.
- `ALBUMARTIST` is the artist Aurral files the album under, in English. Files credited
  to several album artists get the release group's first credited artist and its ID
  alone, so they no longer show up as a combined artist.
- **Tag as classical** writes straight away; **Remove classical tags** restores the
  original tags, album artist IDs included. It writes only the tags the plugin saved:
  a file it never tagged, or one a Remove already put back, is left exactly as it is.
- Automatic tagging (off by default) tags new downloads and works through the Library
  about 14 minutes in every 15. Changing Name order or Separator re-tags files in the
  new format; a mistyped Name order pauses tagging (Test says why) without stopping
  downloads.

### slskd download source

- Searches always name who plays and stop early once answers stop coming.
- Folders match within 3 seconds per track (Aurral's own limit), with one outlier
  track allowed on albums of 4+ tracks, and folders holding another edition of the
  album are mapped by recording.
- When a download fails, stalls for 15 minutes or its user is offline, the next
  qualifying folder is tried before giving up (a cancel of the old folder that slskd
  won't confirm is kept and retried on its own); cancelling in Aurral cancels in slskd.
- Albums whose tracks have no Work on MusicBrainz are searched from the release's
  credit.
- Searches are cached and capped to avoid Soulseek's limits, and each search's
  outcome, including why folders didn't match, is logged in the data folder.
- A finished file is used only from the folder slskd saves that download in, with the
  size slskd reported and new since the download started, only once that download's
  own transfer was seen finished (never another request for the same file), and never
  when several files could be it, so a same-name file from another recording or
  another user isn't imported or stamped with the requested recording.
- Two requests for the same folder at once share one slskd download, a track and its
  one-track album included; moving to the next folder, progress and cancelling go
  through that one download. A cancel slskd can't confirm is retried until it can,
  stops only that download's own transfers (never one another download still needs,
  such as an album sharing a cancelled track's file), is kept until every file's own
  transfer is stopped, and holds back a new request for the same files until it's
  confirmed.
- A download carries on while slskd restarts: it fails only if slskd can't be
  reached for 10 minutes, and a move to the next folder waits for slskd too.
- Every MusicBrainz and slskd request, retry and wait keeps to Aurral's one-minute
  search limit, so a slow service no longer gets the plugin's process stopped.
- The 1 GB free-space reserve in Aurral's data folder covers every copy, including
  files copied after a failed hard link, and the copy tagging makes.

### Removed since 1.2

- Album headings (the By work view), the classical catalogue and editor, and
  catalogue scans.
- **Write planned tags**: Tag as classical and Remove classical tags now write at once.
