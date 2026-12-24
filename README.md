# Aurral Classical

An [Aurral](https://github.com/lklynet/aurral) plugin for classical music. It tags
classical tracks with who wrote and who plays them, shows classical albums by work,
and downloads classical albums from Soulseek through your slskd.

- **Tagging**: artist tags like `Ludwig van Beethoven — Berlin Philharmonic — Herbert von Karajan`, plus composer and work, from MusicBrainz.
- **Tag as classical / Remove classical tags**: menu items to tag an album or artist, and to undo it.
- **Fill in classical tags**: adds the classical tags your files lack and changes none they have, an album at a time or automatically.
- **By work**: a tab on classical albums that heads each work with its composer and lists its movements.
- **Work pages**: a page for each work, with every recording of it in your Library, your favourites and your recording of each.
- **Home page**: **Classical** in your Library, with your favourites, what was added last, every composer, conductor, orchestra and soloist, and every form.
- **Composer pages**: a page for each composer with music in your Library, and their works on their Aurral artist page.
- **Performer pages**: a page for each soloist, conductor, orchestra and ensemble, with your recordings of them by composer.
- **Go to work**: a track menu item that opens the page of the work it plays.
- **Search**: your classical works, their composers and who plays them in Aurral's own search.
- **Admin page**: what the classical catalogue holds, and what its rules decided or left out, with an admin's overrides.
- **slskd download source**: finds the exact recording, never just the composer's name.

## Install

In Aurral, open **Settings > Plugins**, paste
`https://github.com/Collin12-bit/aurral-classical`, install **Aurral Classical**,
fill in the settings, press **Test**, and turn it on. Allow **Aurral API access** so
Aurral re-reads files after they're tagged, and so **By work** covers the whole
Library and its read-only folders.

Needs **Aurral 3.5.0 or later**. Aurral 3.4.x can't load this version and keeps the one
you have; to install the last version for it, paste
`https://github.com/Collin12-bit/aurral-classical/releases/download/v3.0.1/aurral-classical.zip`
instead.

After an update from 3.x, the plugin copies its catalogue, changes it to the new format
and reads your classical albums again in the background. Until that starts, which can
take 15 minutes, the home page is empty and **By work** is missing; both fill in as albums
are read. Your music files aren't changed by it. To go back to an older version, see
[Data folder](#data-folder).

## Settings

| Setting | |
| --- | --- |
| Tag new downloads automatically | Off by default. Tags new downloads and works through the Library in the background, writing over what's there. |
| Fill in missing tags automatically | Off by default. Does the same runs, but fills in blank classical tags only and changes none that have a value. Used instead of the setting above when both are on. See [Filling in tags](#filling-in-tags). |
| Tag hard-linked files | Off by default: files hard-linked elsewhere, as for seeding, keep their tags and take no extra space. When on, tagging one makes it a file of its own. |
| MusicBrainz mirror | Optional, e.g. `http://musicbrainz.lan:5000`. musicbrainz.org allows 1 request a second; a mirror has no limit. |
| slskd URL, API key | Your slskd, e.g. `http://slskd:5030`. Needed only for downloads. |
| slskd download folder | slskd's completed-downloads folder, as Aurral's container sees it. |
| Name order | Roles in the artist tag, as chips in order: type two letters to pick a role. Click the field to edit the order as text. Roles you leave out aren't included; empty means the default, `composers, arrangers, soloists, ensembles, conductors`. |
| Separator | Between names: dash (the default, ` — `), semicolon, comma or slash. |
| Custom separator | Optional. When filled in, it's used instead of the Separator. |
| Names | How names are written in tags: in English (the default, Berlin Philharmonic) or as MusicBrainz lists them (Berliner Philharmoniker). Names in other alphabets are always written in Latin letters. By work and searches keep English names. |

Changing Name order, Names or either separator re-tags the Library in the new format over time (with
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
| `ALBUMARTIST`, `MUSICBRAINZ_ALBUMARTISTID` | The album's credit on MusicBrainz. An album credited to one artist gets that artist's name in English (Pyotr Tchaikovsky, not Пётр Ильич Чайковский), or as the Names setting says. A FLAC file's `ALBUM ARTIST`, if it has one, gets the same name |

An album credited to several artists ("Chopin, Liszt; Argerich, Abbado") keeps the
whole credit, so Aurral shows it on the page of each credited artist in your Library:
the composers, soloists, orchestra and conductor. Aurral's own downloads name only the
artist you requested the album from; the plugin gives them the whole credit too.

**Only classical music is tagged.** A track needs a Work with a composer, nothing
saying it isn't classical (a soundtrack, musical, Christmas, pop, jazz or crossover
genre, or a listed non-classical artist), and something saying it is (a classical
genre or Work type, a composer born before 1900 (1870 for a song), or a classical performer). When in
doubt, nothing changes.

**Nothing else is touched.** Only those tags change; every other tag, cover art and
the audio stay as they are. The plugin edits a copy and swaps it in, so a crash never
leaves half a file. FLAC, MP3, M4A, Ogg and Opus are supported; other files (WAV, AIFF,
APE, WavPack, DSF, WMA) are never tagged, but still show in **By work**.

**Hard-linked files are left alone** unless you turn on **Tag hard-linked files**. A
file can't hold two sets of tags, so tagging one that is also linked elsewhere, as for
seeding, makes it a file of its own that takes its own space; the other keeps its old
tags. Left alone, it still shows in **By work** and on work pages. That goes for
automatic runs, **Tag as classical** and **Fill in classical tags**, which count such
files as skipped. A file whose other links are gone is tagged on the next run. Removing
classical tags and undoing filled-in ones work on any file, with the same effect.

**Only Aurral's Library folder is tagged.** Files in Aurral's read-only folders are
never written, by automatic tagging or by the menu items; they're skipped as
read-only. Music another app manages (Lidarr, say) is tagged only if it's in Aurral's
Library folder.

**Automatic tagging** (when turned on) tags new downloads, and every 15 minutes scans
Aurral's Library folder for files it hasn't checked yet. Read-only folders aren't
scanned. Each file is looked up once, and again only if it changes. The first pass
takes a while, because musicbrainz.org limits how fast the plugin can look files up.

A file MusicBrainz didn't answer for in full is left as it was and looked up again on a
later run. So is a file another app changed while the plugin was tagging it.

## Menu items

- **Tag as classical** (album and artist menus, admins): tags those files now, even
  ones seen before. You've said it's classical, so missing evidence doesn't stop it;
  signs that it isn't still do.
- **Remove classical tags** (album menu, admins): puts back the tags the plugin
  saved before it first changed each file, and leaves those recordings alone until
  they're tagged as classical again. A tag you changed since the plugin wrote it is
  yours and stays. It can also recover the MusicBrainz track
  credit for files whose tags match the plugin's output when the original is missing.
- **Fill in classical tags** (album menu, admins): adds what's missing and changes
  nothing you've tagged. See [Filling in tags](#filling-in-tags).
- **Undo filled-in tags** (album menu, admins): clears what that wrote, and only that.
- **Go to work** (track menu): opens the [page](#work-pages) of the work the track plays.
  When it plays several, it opens the first and names the others.
- **Classical catalogue** (album menu, admins): opens the [admin page](#admin-page).

Both tag items write at once, without a preview. Reload Aurral's web page after turning the
plugin on to see the menu items. [By work](#by-work) adds four more.

## Filling in tags

**Tag as classical** writes the plugin's answer over what's there. **Fill in classical
tags** is for files you've tagged your own way: it looks the album up on MusicBrainz and
opens a page of the blank tags it could fill in, track by track. Nothing is written until
you choose **Write these tags** there, and a tag that has a value stays as it is, the
artist and album artist included.

| Tag | FLAC, Ogg and Opus | MP3 | M4A |
| --- | --- | --- | --- |
| Composer, conductor | `COMPOSER`, `CONDUCTOR` | `TCOM`, `TPE3` | `©wrt`, `©con` |
| Performers, with instrument | `PERFORMER` | `TMCL` (`IPLS` in ID3v2.3) | `PERFORMER` |
| Work, MusicBrainz work ID | `WORK`, `MUSICBRAINZ_WORKID` | the same, as `TXXX` | `©wrk`, freeform |
| Movement name, number, total | `MOVEMENTNAME`, `MOVEMENT`, `MOVEMENTTOTAL` | `MVNM`, `MVIN` | `©mvn`, `©mvi`, `©mvc` |
| Parent work | `PARENTWORK` | the same, as `TXXX` | freeform |

There is no standard tag for the parent work, the symphony a movement belongs to, so
`PARENTWORK` is the plugin's own. Soloists are performers with their instrument.

It writes only what MusicBrainz says of the exact recording, so a file needs a
MusicBrainz recording ID. Left alone are files in read-only folders, music that isn't
classical, and files whose composer tag or opus number disagrees with MusicBrainz, where
the recording ID may be the wrong one. A track that plays several movements gets no work
or movement tags. Movement tags are filled in together, and only when all are blank.

A large album takes a while at one request a second: the page says how far it is, and
**Keep looking** goes on from there. Results are kept for a week.

**Undo filled-in tags** keeps any you've changed since. It needs the plugin's own record
of what it wrote, which uninstalling deletes. **By work** doesn't count filled-in
values as evidence, so a wrong match can't confirm itself.

**Fill in missing tags automatically**, in the settings, does this for new downloads and,
every 15 minutes, for files in Aurral's Library folder it hasn't checked yet. With no
preview to look at, it leaves more alone than the menu item does:

- music that nothing on MusicBrainz shows to be classical, or whose own genres say it isn't;
- files whose length is more than 10 seconds off the recording's on MusicBrainz, or whose
  recording has no length there;
- files MusicBrainz didn't fully answer for, until a later run;
- a filled-in tag you've since cleared, and recordings you've used **Undo filled-in tags**
  or **Remove classical tags** on.

**Undo filled-in tags** on an album clears automatic ones too, and automatic runs leave that
album alone from then on, unless you use **Fill in classical tags** on it. To clear every
album at once, turn the setting off and choose **Undo all** on the [admin page](#admin-page).
With only **Tag new downloads automatically** on, the Library pass writes its own tags over
new and changed files, filled in or not.

## By work

A classical album in the Library shows a **By work** tab beside **By track**. Each work is a heading
with its composer above it. Its movements sit beneath, named by movement, numbered
in Roman numerals and credited to who plays them. A work the album has only part of
says so, like "3 of 4 movements". Albums in Aurral's read-only folders show it too;
albums that aren't classical keep the track list only.

Works come from:

1. **The files' tags**: WORK and composer tags, and titles like
   `Symphony No. 5 in C minor, Op. 67: I. Allegro con brio`. Only tags are read:
   never the audio, and nothing is written.
2. **MusicBrainz**, for classical tracks the tags didn't place: once per album, at
   one request a second on musicbrainz.org. Albums someone opened go first.

When:

- Opening an album the plugin hasn't read starts reading it at once; reload the
  page a moment later to see it By work.
- With **Aurral API access** allowed, the plugin also reads the whole Library in
  the background, every 6 hours and after downloads, asking Aurral only about the
  artists and albums that changed. Most albums are ready before anyone opens them.
  This talks only to Aurral, never to MusicBrainz. The first pass over a large
  Library takes a few hours of scheduled runs.
- Without API access, only albums someone opens are read, and never those in
  read-only folders: the plugin can't learn where those are.

When the tags don't say which work a track belongs to, an admin can say it:
**Set classical work…** in the track menu (select all of a work's movements first)
asks for the work and suggests the catalogue's works as you type, as
`Title — Composer`. It also takes a MusicBrainz work link, or any title, optionally
followed by ` — Composer`. The plugin keeps the choice and reads it as the files'
WORK tag; it writes nothing to them, so read-only folders work too. The choice follows a
file that is renamed or moved. **Clear the work set by hand** goes back to the tags.

**Works on MusicBrainz**, in every album's menu, lists links to the album's own
entry on musicbrainz.org (the release Aurral matched it to) and to each of its works,
or a search there for a work MusicBrainz doesn't link yet.

Once nothing else is waiting, the plugin also gives works it grouped from tags in
another language their English names on MusicBrainz (Prelude for Präludium), and
files works under their book (The Well-Tempered Clavier, Book I). Each work is
looked up once, at one request a second, in the background; works MusicBrainz
matched get their English names with the album's own lookup. A single piece titled
as its whole set (an alternative version, "Bunte Reihe, S484", whose MusicBrainz entry
is No. 19bis) takes the piece's own name. After three in a row without an answer it
leaves MusicBrainz alone for an hour.

Admins also get **Rescan classical works** in the album menu: it reads the album's files
again now and looks its unplaced classical tracks up on MusicBrainz.

An album stays as last read while the disk or share it's on is away, and is read again
once it's back. Lookups wait while MusicBrainz doesn't answer; a track it answered only
in part is asked about again some hours later.

**By work** takes a track as classical from its own tags: a classical genre (in any
language: Clásica, Klassik, Classique), a catalogue number, a numbered movement, a form
or a credited composer. A soundtrack, pop or jazz genre counts against it, unless the
track is also tagged Classical and names a classical piece by a credited composer
(Kapustin's preludes, Shostakovich's jazz suites). Most of an album being classical
makes the rest of it classical too. A track left unsure stays out, with no question
waiting on anyone; the [admin page](#admin-page) lists its album, to send it to Classical.

## Work pages

Each work the catalogue knows has a page (lklynet/aurral#3011). The **By work** tab's headings link to it.

- **The work**: its composer, title, catalogue number and number of movements, a
  link to its [composer's page](#composer-pages), and **Play** for your recording of
  it. Under that, the start of its [introduction](#introductions), with **More** for
  the rest and the work's catalogue numbers, key, form and period.
- **Your pick**, when there is one, with its cover: the recording you chose, or
  the **Household pick** an admin chose for everyone.
- **In your Library**: a few of your other recordings of it, each with its
  cover, who plays it, and its year, tracks and length ("2007 · 4 tracks · 26
  min"), "3 of 4 movements" when you have only part of one, and **See all** for
  the rest, up to 50, in the same rows, with your recording and the household
  pick first and named. Complete recordings come first, then tracks
  that name no movement, then partial ones by how much of the work they hold. Each opens its own page; **Play** on its row plays only this
  work, in movement order.
- **Related works**: the composer's other works you own, then works of the same
  form by others, each with its composer's portrait and how many
  recordings of it you have. A work the catalogue holds twice under one title
  (under two spellings of its composer, say) is listed once.

The year is when MusicBrainz has the recording first released, else the album's own. One
performance on several releases is listed once, with the release that has most of it:
the same MusicBrainz recordings, or the same performers and timings, some movements on a
compilation included.

A work's and a movement's names leave out what a release adds to them, such as "(Live)",
"(2004 Remastered)" or the part an album holds ("Messiah, part II").

Covers are each album's front cover from the Cover Art Archive, found by the
MusicBrainz release group Aurral has for the album, and portraits are the ones
Aurral's artist pages show. Aurral is asked once an hour for each; one it doesn't
know, or a page that would wait more than a second and a half, shows no picture. Covers
are the archive's 500px thumbnails, not the full-size scans, so a page loads them
quickly. An album Aurral has no MusicBrainz release for has no cover here yet.

### Introductions

A work's introduction is the opening of its article on English Wikipedia, credited under
its licence (CC BY-SA 4.0) and linked from **More**. A work with no article, or none
that is surely its own, shows no introduction.

The article is the one Wikidata links to the work's MusicBrainz ID, never one found by
name. It is left out when Wikidata gives it another composer, when it is a film or an
album, or when it is about something larger, such as an aria's opera or a song's set. An
arrangement gets none, because the article would be about the original.

Once nothing else waits, the background worker sends the works' MusicBrainz IDs to
Wikidata, 50 at a time, and asks Wikipedia for each article, one request a second. It
keeps the answers for half a year. When they don't answer, it tries again an hour later.

### Recordings

Choosing a recording opens its own page, headed by its cover, the composer, the
work and who plays it. Under that are its movements, each playable on its own;
when it was released, how long it is and its label; **From the album**, with each
album's cover; and **On this recording**: the composer and performers with their
portraits and parts, the composer and each performer opening their page
([composers](#composer-pages), [performers](#performer-pages)). A performer the catalogue has
no MusicBrainz artist for is found by name among the Library's artists. Who plays
comes from the tags at first. Once nothing else waits, the background worker asks
MusicBrainz once per recording for its conductor, orchestra, soloists and their
instruments, and keeps the answer: a recording is never asked about again, and one
whose performers an admin edited keeps the admin's. When MusicBrainz doesn't answer,
the tags stay and it tries again an hour later. A file's MusicBrainz artist ID is
taken for a performer only when the artist tag names one artist: with several, the
IDs' order needn't match the names' (the plugin's own **Name order** reorders the
names), so the names are matched by name until MusicBrainz's credits arrive. Someone
who only arranged or completed the music, by the title or by MusicBrainz's credits for
the work, isn't shown playing it beside those who do; the page lists arrangers as that. A name
two people share, with nothing to tell them apart, is credited to neither. It has the buttons to make
it your recording or (for admins) the household pick. **Play** at the top of a work plays your recording, else the
household pick, else the first complete one. A list holds up to 50 recordings and
1,000 tracks, and says how many it left out.

One composer under two spellings (Rachmaninov and Rachmaninoff, Peter Ilich and
Pyotr Tchaikovsky, Chopin and Frédéric Chopin) is one composer, and each of their
works one work. Spellings agree when the surnames sound alike and every given name
both spell is alike too, so Johann Christian and Johann Christoph Friedrich Bach stay
two people, and an initial alone (J. S. Bach) is never taken for a name. A work known
only from whole-work tracks joins the same work with movements. A title that names
an arrangement ("version for 2 pianos", "transcr. Pletnev") is a different piece and
stays a work of its own. So does a whole work arranged, when every movement's title says so
("Symphony No. 6, Op. 68: I. … (Arr. Bagge for Piano 4-Hands)"): it is listed under
the composer as "Symphony No. 6, Op. 68 (Arr. Bagge for Piano 4-Hands)". A short piece
on one track stays with the original.

Some box sets title every movement with the work alone: four tracks called
"Symphony No. 1 in D Minor, Op. 13". Tracks like that, one after another on an album,
are one recording, not four. When the catalogue already has that work with as many
movements, each track takes its movement in order; otherwise the tracks stay one
recording, listed as Part 1, Part 2 and so on, and no movement names are made up.
Albums read before this are put back together the next time they are scanned, unless
someone picked one of the split recordings.

An album of a work the catalogue already has, whose titles name the movements another
way ("Var. 1" where the work has "II. Variatio 1"), still joins that work. With a track
for every movement, each sharing a word and a number with its movement, the tracks take
the movements in order. Otherwise the album is one recording of the work on no
movement, each row named by its own title ("II. Allemande"), so no track ever plays as
another movement. A work someone edited takes nothing it doesn't already name.

The same rule settles a work the catalogue holds twice, from two albums read before it
applied. Same composer and the same title with a number of its own ("Swan Lake, Op.
20", "Études, op. 10") make one work: the copy with more movements is kept, and each
track of the other takes the kept work's movement with the same number ("Act I, 8.
Danse des coupes" is "No. 8 Goblet Dance") or the same name before its tempo
("Introduction"), else stays in the work on no movement under its own title. A title
with no number ("Prelude"), a work MusicBrainz tells apart, or one someone edited or
made by hand stays a work of its own. None of this waits on a question.

Titles that share nothing join too where the files say they are one work: every track of
the one is, by MusicBrainz's work IDs, music the other has; its number says it is a piece
of the other ("Lullaby, Op. 16 No. 1" of the 6 Songs, op. 16); or only someone who
completed it is credited beside the composer (Mahler's Tenth). A few famous works are
known under names in two languages (`src/model/work-names.js`).

The same holds when an album's titles fit two works. Copies of one work under a
title and the same title with a subtitle in brackets ("Catfish Row" and "Catfish Row
(Suite from Porgy and Bess)") merge when every movement lines up; brackets naming a
version, arrangement or year ("Petrushka (1947 version)") name another piece. Else
the album joins the work titled as it titles it, over one that only lists that title
as another name ("Après une lecture du Dante, S158c", the early version, over the
Années book), then the one with its catalogue number, then the one with most
recordings.

A work numbered in one composer's catalogue is that composer's when the track credits
them: Liszt's Searle-numbered transcriptions ("Sechs Melodien von Franz Schubert,
S563", the Beethoven symphonies, S464) are Liszt's, though MusicBrainz credits each to
the composer of the original with Liszt as arranger. The owner must appear in the
artist credits of most of the work's tracks, so Scarlatti's K. numbers stay
Scarlatti's, and one encore credited only to Schubert doesn't hold back the rest. Works already
filed under the original composers are credited to the owner at the album's next scan,
and a set that was split by composer ("Ungarischer Romanzero, S241a") is made again as
one.

The catalogue number decides this for the whole album: when most of an album's tracks of
"Hexaméron, S. 392" credit Liszt, all of them are one recording of his work, including
the variations tagged only with Thalberg, Pixis or Chopin. A track tagged with the owner
and someone else (Bellini's theme) keeps the other composer on its own movement. Opus
numbers never count, as every composer has them, and neither does a work whose every
track already names its composer (Mozart's Requiem with Süßmayr on some movements),
which is already one work. A colon straight before a numbered part ("S241a:No 14")
separates the work from the part, as a colon and a space do. One work that an album
already splits into several recordings, its tracks following one another with no
movement twice, is joined into one recording at the next scan, keeping the work and
its MusicBrainz link, unless someone picked, favourited or edited any of it.

Once MusicBrainz has been asked about an album, or for a track it has no ID to ask
with, the last word is what the title plainly says. One movement alone ("Symphony
No. 5: I. Allegro con brio" on a compilation) is a recording of its work, and the album
isn't called short of the rest. A title that names a piece ("Sleigh Ride") is a work;
one made only of a tempo, a form and a key ("Prelude in E minor") isn't. Tracks under one
heading are one work when an act, a number, the album's title, a third track or a work
the catalogue has says so; a genre word ("Motets: …") or a range of numbers is no work,
and neither is a title whose WORK tag says it is part of something else. A piece under a
heading that only gathers pieces ("Motets: Nuper rosarum flores") is that piece.

A track with no composer tag takes its composer from how the rest of its album credits
them: first in the artist field, or one composer throughout.

A track on no movement is placed by its name, by its position when several are titled with
the symphony alone (by their lengths beside other recordings when the first or last is
missing), or on each of several movements it plays ("Adagio – Allegro moderato – Poco
adagio" where another recording has two tracks). Another version of a movement is listed
right after it.

A few releases have tags no rule can read right, such as a publisher where the composer
goes. `src/model/corrections.js` corrects those by MusicBrainz recording ID, for matching
only: your files and tags stay as they are, and no other track is touched.

A translation that MusicBrainz links to its original (La traviata with English lyrics)
counts as the original, and a work already identified that way joins it once the
background worker has looked at it. Anything MusicBrainz keeps as a different work
stays a different work, with no question asked: a translation it doesn't link (Aida in
English), a catch-all for arrangements, a revision (Petrushka, 1946) or a named
edition (Britten's Fairy Queen). Questions already raised about such pairs are closed.

One performance on an album stays one work, though. When MusicBrainz links one track of
an opera or ballet to a sibling version (La traviata's Act III prelude to the English
translation, a dance of Petrushka to the 1946 revision, Carmen's overture to another
entry), that track joins the work the rest of the album's run belongs to, in its place
between the movements around it. This needs the tracks to follow one another under the
same title by the same composer, with more of them in the main work; a different
catalogue number or volume ("Etudes for Piano, Volume 1" and "Volume 2") keeps two works
apart, and tracks someone picked, favourited or edited are left alone.

A file is the same file when Aurral moves or renames it, or when a better copy replaces
it with the same tags and length (a FLAC for an MP3): its work, recording and picks
stay with it. Plugin 3.0.0 failed to recognize files read by 2.x and made a second copy
of each; those copies are folded back into the originals at the album's next scan, and
the catalogue rereads the albums concerned once after the update. Where the copy has
since been edited or placed in a better work, the copy is kept and the original
retired. A file that now holds another recording is treated as a new track. Identical
copies of one recording are paired with the tracks they were, closest first (the same
path, then Aurral's track and file, then the track number), and a file nothing is sure
of is read as a new track. None of this asks a question: each case has a rule that
keeps the music where you can play it.

The plugin asks nothing anywhere else either. A composer guessed only from the artist
field, or a name several composers share, makes no work: MusicBrainz's identification,
which names the composer by ID, places those tracks. A work an admin deleted isn't made
again. A conductor an admin credited stays credited whatever the tags say later (the
[admin page](#admin-page) lists any the tags contradict), and a MusicBrainz match the
plugin isn't sure of changes nothing.

**Favourites and picks**: a work's page has **Add to favourites**, and each
recording **Make this my recording**; admins also get **Set as default**, the
household pick everyone sees until they choose their own. A change made while the
catalogue is busy scanning is saved by the background worker a moment later.

## Home page

**Classical** in Aurral's Library opens the home page. You can pin it to the sidebar.

- **Your favourites**: the last 12 works you marked.
- **Recently added**: 12 works, by when Aurral added the newest album each is on. A large
  box set shows three works until the other albums have had their turn.
- **Composers**: the 24 with most works; **See all** lists everyone from A to Z.
- **Conductors**, **Orchestras and ensembles** and **Soloists**: the 12 of each with most
  works, and **See all**. Someone who conducts and plays is in both, with the works they do
  each in. One your files only call a performer is with the soloists until MusicBrainz says
  what they do.
- **Browse by period**: Medieval to Contemporary, each opening its composers. A composer's
  birth year decides where it is clear, and a list of names where it isn't; one between two
  periods (Beethoven, Ravel) is in both. A composer nothing places is left out.
- **Browse by instrument**: works for piano, cello, soprano and so on, by what the title
  names and whom your recordings feature. Orchestra members and accompanists don't count.
- **Browse by form**: symphonies, concertos, songs and so on, each opening its works by
  composer.
- Admins also get a link to the admin page.

The button on a work's cover plays it, as **Play** on its page does: your recording, else
the household pick, else the first complete one. A work with no complete recording has no
button unless it has a pick. The title opens its page.

A work's form comes from an edit, else from its title, in the languages titles usually
come in ("Klavierkonzert", "Études"), else from MusicBrainz. A work with none of these
(*La Mer*) goes by who plays it in your Library, under orchestral, chamber, piano, organ,
vocal, choral or stage works (an opera or ballet, by its acts or its overture). One whose
recordings name no player is listed under its composer only. Dates need Aurral API access; an album Aurral has no date
for isn't listed as recent.

## Composer pages

Each composer with music in your Library has a page, opened from a work's page. It has
their portrait, when they lived and how many of their works you have, and links to their
Aurral artist page.

- **Your favourites**: their works you marked.
- **Works**: the five with the most recordings, each with its catalogue number and
  nickname beneath and how many recordings you have. **See all** lists every one, 50 a
  page: ten or more are grouped by form, each group by catalogue number.
- **Albums**: the albums in your Library with their music, newest first, each with its own
  year and who plays it. **See all** lists the rest past 12.
- **Live albums**: the live ones, when there are more than 12 albums in all.
- **Biography**: the start of Aurral's biography of them; **More** opens the whole of it.
- **Related composers**: up to six composers in your Library that Aurral finds similar.

The biography and related composers need Aurral API access. The first time, Aurral can take
longer to find them than the page waits; open the page again and they're there.

A work counts when a recording of it is on a classical track in the Library now.

On a composer's own artist page in Aurral, **Works** lists up to 10 of them, and
**See all** opens the composer's page. The plugin knows the composer by MusicBrainz ID,
or by name (in any spelling it would join, like Fryderyk and Frédéric Chopin) when only
one composer has it.

When a composer lived comes from MusicBrainz: once nothing else waits, the background
worker asks once for each composer whose MusicBrainz ID it knows. Until then, and for
the others, the page leaves the dates out.

## Performer pages

Everyone credited with playing or conducting a recording in your Library has a page: a
soloist, conductor, orchestra, choir or ensemble. Open it from **On this recording** on a
recording's page, the home page or a search. It has their portrait, what they mostly do, how many recordings you have,
and a link to their Aurral artist page.

- Their recordings are grouped by composer, most recordings first, five of each. Each row
  has the work, who else plays, the year and **Play**, and opens the recording. **See all** lists the
  rest by catalogue number, 50 a page.
- **More composers** lists the composers past the tenth.

On their own artist page in Aurral, **Classical recordings** lists up to 10 of those
composers. A composer who also plays (Rachmaninoff) has **Works** and **Classical
recordings** there.

Many files list a work's composer as one of its artists. So nobody who died before 1890
counts as a performer, and a composer counts as playing their own work only when MusicBrainz
or an admin credits them for it, or when the tags name nobody else and they aren't known to
have died.

## Search

Aurral's search lists up to five classical results, each opening its page:

- **Works** by title, nickname, catalogue number, composer or performer: `beethoven 5`,
  `op 67`, `K. 466`, `moonlight`, `beethoven levit`. A movement's title finds its work
  (`clair de lune`).
- **Composers**, first when the search is their name.
- **Performers** by name or its beginning: `karajan` opens Karajan's page, with works he
  conducts below. When a work's title has the words too (`goldberg`), the works come first.

Accents, other spellings (Rachmaninov, Tschaikowsky) and a slip in a longer word don't
matter. Only works in your Library are listed. The background worker keeps the index, so
a new album is found a little after it is read. An admin or a listener can turn it off.

## Admin page

Admins open it from any album's menu, **Classical catalogue**. Nothing on it waits
for an answer: the rules decide everything on their own, and each list is there to
look at, and override, only if you want to.

- **Catalogue**: albums read, classical albums (and those only partly classical),
  works, recordings, performers, when an album was last read, and what the
  background worker still has to do.
- **Records that can't be read**: shown only when one of the plugin's own files is
  damaged ([Data folder](#data-folder)).
- **Filled-in tags**: how many the plugin [filled in](#filling-in-tags), with **Undo all**.
- **Tracks the rules couldn't decide**: albums with tracks left out of the classical
  views, with **All classical** and **Not classical** for the whole album.
- **Classical tracks in no work**, by album, most first: **Rescan** reads the album
  again and looks it up on MusicBrainz; **Set classical work…** on a track names its
  work by hand.
- **Conductor differs from the tags**: a conductor set by hand where every track's
  tags name someone else, with **Use the tags**.
- **Background work that failed**, with the reason and the day. **Rescan** tries an
  album again. Each goes from the list once it works, or after a month.
- **Albums an admin decided**, with **Let the rules decide**.
- **Decided lately**: the last 20 things the rules settled on their own (works merged
  as one, records of one person joined, a MusicBrainz ID not taken) and the admins'
  choices here, each opening its work or album.

Each list shows up to 50 and says how many more there are. The buttons change the
catalogue at once, or through the background worker when it's busy, and the album
is read again in the background.

## Undoing tags after uninstalling and reinstalling

Turning the plugin off keeps its saved originals. Uninstalling it deletes those
backups and leaves the edited tags in your music files. To recover MusicBrainz
credits after reinstalling, run **Remove classical tags** before tagging those
files again. If the plugin tags them first, it saves the already-edited tags as
the originals and uses that backup when you undo. If you customized **Name
order**, **Separator** or **Names**, restore those settings so the plugin can recognize the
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
Cancelling in Aurral cancels in slskd, and the plugin checks slskd really stopped each
transfer before removing it from slskd's list. Finished files are tagged with MusicBrainz's
title, artist and recording ID when their length matches; the rest go to Aurral's
review.

**Manual Search** shows a **Soulseek search** field for this source. Type your own
search, like `Karajan Beethoven 5`, and the plugin searches Soulseek for exactly that
instead of its usual searches. Folders must still name who plays and line up with the
album, and folders too close to call are listed for you to choose. Left empty, Manual
Search shows the same results as an automatic search. The field needs an Aurral version
that includes lklynet/aurral#2757 (after 3.3.1).

When Aurral looks for a better copy of something you have (a quality upgrade), the
plugin offers only folders better than your file: FLAC over MP3 or M4A, hi-res FLAC
(over 16 bits or 48 kHz) over CD quality, and a higher bitrate over a lower one. A
folder counts as good as its worst file. When Aurral doesn't know your file's quality,
only FLAC is offered.

Searches are cached for 15 minutes and a track runs at most two new searches, because
Soulseek stops answering accounts that search too often. Each search is logged in the
data folder (`slskd-searches.json`) with what was found and why folders were turned
down.

Downloads are hard-linked into Aurral's data folder when slskd's folder is on the same
disk, and copied otherwise. A copy or a tag write needs at least 1 GB free there;
without it the download stops, or the file goes to Aurral untagged.

## Data folder

The plugin keeps its queue, the files it has processed, the original tags of files it
changed, the tags it filled in, recent searches and a MusicBrainz cache in its Aurral
data folder. The By work catalogue is `model/classical.sqlite` there; deleting the
`model` folder makes the plugin read the Library again from the start. Before an update
changes the catalogue's format, the plugin copies it to `model/backups`, where it keeps
the latest two copies.

An older version can't read a catalogue a newer one has changed. To go back to one:

1. Turn the plugin off in Aurral, and wait 15 minutes or restart Aurral, so nothing is
   still using the catalogue.
2. In the `model` folder, move `classical.sqlite`, `classical.sqlite-wal` and
   `classical.sqlite-shm` somewhere else.
3. Copy the newest file in `model/backups` to `model/classical.sqlite`. It is the
   catalogue as the version before the last update left it.
4. Install the older version and turn it on.

Favourites, recordings picked and changes made on the admin page since the copy are lost.
Without a copy, leave step 3 out: the older version reads the Library again from the
start.

If a file nothing else could make again is damaged (`originals.json`, `fills.json`,
`excluded.json`, `fill-excluded.json`, `model/manual-works.json`), the plugin leaves it
as it is, keeps a copy ending in `.damaged`, and stops whatever would write over it.
**Test** in the plugin's settings and the admin page say which one: put back a copy
from a backup, or delete it to start it again. The first two have a `.log` file beside
them with the latest changes, which belongs with them in a backup.

## Problems and ideas

Open an [issue](https://github.com/Collin12-bit/aurral-classical/issues/new/choose)
with the bug report or feature request form. Problems with Aurral itself belong in
[Aurral's issues](https://github.com/lklynet/aurral/issues).

## Development

See [AGENTS.md](AGENTS.md) for the layout, commands, rules and release steps.
