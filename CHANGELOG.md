# Changelog

## 4.0.0 (not released yet)

Classical music gets pages of its own in Aurral, for finding a work, comparing your
recordings of it and playing one.

**Needs Aurral 3.5.0 or later.** Aurral 3.4.x can't load this version and keeps the one
you have.

- **Home page**: **Classical** in your Library, with your favourites, what was added last, and works by composer, performer, form, period and instrument.
- **Work pages**: every recording you have of a work, who plays on each, and an introduction from Wikipedia. Add works to your favourites and pick your recording.
- **Composer and performer pages**, also linked from their artist pages in Aurral.
- **Search**: works, composers and performers in Aurral's own search, and **Go to work** in a track's menu.
- **Fill in classical tags**: adds the classical tags your files lack and changes none they have, with a preview and an undo. It can run automatically, which is off by default.
- **Tag settings**: Name order as chips, a Separator dropdown, and names in English or as MusicBrainz lists them.
- **Better matching**: far fewer tracks outside a work, and far fewer recordings split up or works listed twice.
- **Safer tagging**: hard-linked files are left alone unless you say otherwise, and a MusicBrainz outage, an offline disk or a damaged file no longer costs you tags or catalogue entries.
- **Admin page**: what the catalogue holds, what is left to do, and what the rules couldn't decide.

**After updating**, the plugin copies its catalogue, changes it to the new format and reads
your classical albums again in the background. Until that starts, which can take 15
minutes, the home page is empty and **By work** is missing; both fill in as albums are read.
Your music files aren't changed by it. Version 3.0.1 can't open the new catalogue: to go
back, follow [Data folder](https://github.com/Collin12-bit/aurral-classical#data-folder)
in the README.

### Details

- **Name order** is a row of chips in the plugin's settings, with the five roles suggested as you type, instead of plain text. An order already typed is kept, and files aren't tagged again for it.
- **Separator** is a dropdown: dash, semicolon, comma or slash. One already typed is now the **Custom separator**, which is used instead of the dropdown while it's filled in, so files aren't tagged again for it.
- **Fill in classical tags** (album menu, admins) adds the classical tags an album's files lack and changes none they have: composer, conductor, performers with their instruments, work, movement name and number, and the work the movement belongs to (`PARENTWORK`). It opens a page of what it would write, and writes only when you choose to. **Undo filled-in tags** clears those values and nothing else. Files whose own tags disagree with MusicBrainz are left alone, and filled-in values aren't evidence for **By work**. **Tag as classical** works as before.
- **Fill in missing tags automatically** (a setting, off by default) does the same for new downloads and the Library, without a preview, so it also leaves alone music nothing shows to be classical and files whose length doesn't match their recording on MusicBrainz. It is used instead of **Tag new downloads automatically** when both are on. **Undo filled-in tags** keeps automatic runs off that album, and **Undo all** on the admin page clears every album once the setting is off.
- **An album on a composer's page** shows its own year, as its files give it. A box set showed the year of whichever of its recordings came first (Decca Sound, of 2013, as 1962).
- **Names a transcription left behind**: a symphony that once shared a work with its piano transcription is no longer shown with the transcription's movement names ("I. (Partial transcription) Poco sostenuto" on an orchestra's Beethoven 7).
- A work MusicBrainz names only in another alphabet goes by its track's title: "I remember the wonderful moment", not "Я помню чудное мгновенье".
- A movement whose files were replaced is listed once, so a complete recording is no longer "5 of 11 movements". Albums with one of these three faults in their works are read again once after the update.
- **Hard-linked files keep their tags** and take no extra space: automatic runs, **Tag as classical** and **Fill in classical tags** leave them alone and say how many. They still show in **By work** and on work pages. Turn on **Tag hard-linked files** to tag them too, as before; each then becomes a file of its own.
- Writing tags to an MP3 keeps its musician credits (`TMCL`), which were dropped, and an ID3v2.3 file's genres as they were written.
- **Work pages**: each work in the classical catalogue has a page, and the **By work** headings link to it. A work's page has its composer, catalogue number and movement count. Under that come the start of its description (**More** opens the rest, with what the catalogue knows of it), your pick or the household pick with its cover, a few of your other recordings with their covers, year, tracks and length, and **See all**, and related works: the composer's others you own, then the same form by others, each title once, with its composer's portrait. Covers come from the Cover Art Archive by the release group Aurral has for each album, as 500px thumbnails so pages load them quickly. **Play** plays your recording, else the household pick, else the first complete one. Each recording has a page of its own, headed by the composer, the work and its performers, with its movements (each playable alone), its release year, length and label, its albums with their covers, and the composer and performers with their portraits. Each plays in movement order and is marked "3 of 4 movements" when the Library has only part of it, unless some of its tracks aren't matched to a movement: then nothing is called missing. Complete recordings are listed first, then tracks that name no movement, then partial ones by how much of the work they hold. **See all** lists up to 50 recordings in the same rows as the work page, with their covers, and says how many it left out.
- **Introductions on work pages**: a work Wikipedia has an article on shows how the article opens, credited (CC BY-SA 4.0), with **More** for the rest and a link to the article. Wikidata says which article is about a MusicBrainz work, and nothing is searched for by name: an article about another composer's work, a film, or something larger than the work is left out, and an arrangement gets none. The background worker asks once nothing else waits, and again after half a year; a page never waits for it, and a work without an introduction has none of this.
- A recording's performers come from MusicBrainz: once nothing else waits, the background worker asks once per recording for its conductor, orchestra, soloists and instruments and keeps the answer, so the recording page can name each part. A composer who plays or conducts is credited for it (Rachmaninoff at the piano with Stokowski). An admin's edits to the performers are kept. When MusicBrainz doesn't answer, the tags' performers stay and it tries again an hour later.
- One composer under two spellings is one composer with one work per piece: Rachmaninov and Rachmaninoff, Peter Ilich and Pyotr Tchaikovsky, Chopin and Frédéric Chopin. Works already split across the two are joined. Namesakes stay apart (Johann Christian and Johann Christoph Friedrich Bach, Clara and Robert Schumann), and an initial is never taken for a name. A work known only from whole-work tracks joins the same work with movements, where before the two were asked about. A title naming an arrangement ("version for 2 pianos") stays a work of its own.
- Tracks titled with a symphony, concerto or sonata alone, one after another on an album (a box set that names no movements), are one recording of it, where each used to be a recording of its own. They take the work's movements in order when the counts match, and otherwise show as Part 1, Part 2… Albums already split are put back together at their next scan.
- A work numbered in a composer's catalogue is theirs when the track credits them: Liszt's transcriptions (Searle numbers) are Liszt's, no longer filed under Schubert, Beethoven or the composer of each tune, and a set split by composer ("Ungarischer Romanzero, S241a") is one work again. Most of a work's tracks must credit the owner, so one encore credited to the original composer doesn't hold the set back. Works already filed are corrected at the album's next scan, in place, so nothing matched through MusicBrainz is lost. The number decides for the whole album: when most of its tracks of "Hexaméron, S. 392" credit Liszt, the variations tagged only with Thalberg or Chopin are one recording of it too, where each composer used to get a recording of their own. A recording already split that way is joined at the next scan, unless someone edited it. "Ungarischer Romanzero, S241a:No 14" is No 14 of the set: a colon right before a numbered part splits the title like a colon and a space.
- A translation MusicBrainz links to its original (La traviata with English lyrics) is the original work, and works identified that way join it when the background worker next looks at them. Works MusicBrainz tells apart stay apart without a question: unlinked translations, catch-alls for arrangements, revisions and editions. Open questions about such pairs are closed. One performance on an album stays one work all the same: a track of an opera or ballet that MusicBrainz links to a sibling version (La traviata's Act III prelude, Aida's ballet music, a Petrushka dance, Carmen's overture) joins the rest of its run, in place, at the album's next scan.
- Albums read by 2.x keep their works. 3.0.0 didn't recognize their files under its new names (or moved to a new folder), so it set each old track aside, with its work and picks, and grouped a copy of it again, often worse: Rachmaninoff's Corelli and Chopin variations lost their variations, and a whole Carmina Burana was set aside. A file is now the same file when its path, or its size and length, or its Aurral track, length and tags still agree, and the copies 3.0.0 made are folded back into the originals. Where a copy was since edited or placed in a MusicBrainz-identified work, the copy is kept and the original retired. Albums with tracks set aside are reread once after the update. A better copy of a file with the same tags (a FLAC for an MP3) takes its place, and a file that now holds another recording is a new track. None of this waits on a question any more, since no page answers one.
- A track is classical, rather than left unsure, when it is tagged Classical beside Jazz or Pop and names a classical piece credited to a composer who isn't the performer (Kapustin's preludes, Shostakovich's jazz suites), and genre tags in other languages count ("Clásica", "Klassik", "Classique"). "Fantasy", "Fantasia" and "Variations on" read as forms. A track still unsure stays out of the classical views, as before, but no longer waits on a question; albums with such tracks are read again once after the update. An admin can still send an album to Classical.
- A track whose composer tag holds the work as well ("W. A. Mozart: Le nozze di Figaro, K. 492") counts as crediting the composer, so arias from different recordings on one album stay apart.
- An album whose titles don't map onto the movements of a work the catalogue already has joins it anyway, where it used to wait on a question no page answers, its tracks out of any work: two complete Goldberg Variations ("Var. 1" against "II. Variatio 1"), Carnaval, a Paganini Rhapsody and some 450 tracks more. A track for every movement, each sharing a word and a number with it, takes the movements in order; otherwise the album is one recording of the work on no movement, its rows named by their own titles. Such albums are read again once after the update.
- A variation set whose tracks don't all match the work's movements has each variation on the movement of its number, and only the rest on none, where one mismatch used to leave the whole recording unmatched. A track whose WORK tag names another piece than its title and the tracks on both sides (a variation on a theme of Chopin tagged as one of the Paganini Rhapsody's) belongs with them, and is moved back at the album's next scan. Works someone edited stay as they are.
- An album page calls no movement missing while a track of that recording is on none.
- One release Aurral lists as two albums (its artist is in the Library twice) no longer splits a symphony between them into two recordings: tracks in one folder, of one album, that follow one another with the same performers are one recording, and neither album page calls the other's movements missing.
- Files Aurral took in again (a copy replaced, a track found later) rejoin their album's recording of the work, a picked one keeping its pick, where each lot used to become a recording of its own: one symphony on one album listed as two or three recordings, each "incomplete". The file that is here takes the place of the one it replaced. Same-titled tracks of a work that names no movements ("The Bells" four times) are its parts. Every album with classical tracks is read again once after the update.
- An album with different parts of a work here and there among other pieces is listed once on the work's page, where it could be listed once for each stretch of them. It takes the same performers, and no part played twice: an album with two performances is still listed for each. "St. Louis" and "Saint Louis" are one orchestra. Albums listed more than once are read again after the update.
- A numeral with a version after it in small letters ("VIiii. A minor (second edition)") is another version of number six, not number nine. A piece whose title has another work's opus number ("Rhapsody on a Theme of Paganini, Op. 40") is filed by its name when the Library has one work of that name by the composer and the numbered work has nothing in common with it.
- Who plays: a PERFORMER tag that names other people than the artist tag altogether, as in a file tagged from another recording, gives way to the artist tag. The composer of a work, or the arranger whose catalogue numbers it, isn't shown performing it beside those who do, nor is anyone who died before there were records. Someone credited twice (as pianist and as soloist) is named once, and "Orchestra of the Royal Opera House, Covent Garden" is one name. Where the artist tag names only the composer, the PERFORMER and conductor tags say who plays, or else the album's artist. Nor is an arranger or completer shown playing, beside those who do (Busoni on a pianist's Bach, Süßmayr on Mozart's Requiem), when a title says so ("transcr. by Ferruccio Busoni") or MusicBrainz credits them on the work and not on the recording; the recording's page lists arrangers as that. The background worker asks once more for each recording after the update.
- A name some files write in another alphabet ("Дмитрий Дмитриевич Шостакович") is shown in Latin letters, as other files or MusicBrainz's English name have it, unless an admin named them.
- **Tracks on no work**: what the tags name plainly is filed once MusicBrainz has had its say. On one Library, 400 classical tracks outside every work became 92, and across 204 real releases the share of tracks in a work went from 62% to 93%. One movement on a compilation is a recording of its symphony, and the album isn't called short of the rest; a short piece with no number ("Sleigh Ride") is a work; an opera's scenes, or pieces under one title, are one work; an album named for its composer ("Rachmaninoff: Symphonies") says who wrote tracks that don't; and titles said twice ("La mer: Debussy: La mer: I. …") are read once. A tempo, a form with a key, applause, a genre word ("Motets: …") or a range of numbers still names nothing.
- **Movement lists** follow their numbers, whichever album named a movement first ("1, 2, 4, 3" on one, "2, 1" on another), and list a movement once. A track titled "II. Larghetto" gives its symphony the second movement no other album had, and one track the work doesn't know no longer leaves the rest of its album on no movement. "I. Allegro" is never put on "III. Allegro". A catalogue number with a colon ("JB 1:112", "Hob. VIIb:1") isn't cut in two, "24 Caprices, op. 1 no. 3" is No. 3, not No. 24, and "Il segreto" isn't movement 49. An opera whose tracks each name their singers is one recording. A work edited by hand is left alone.
- **Tracks on no work**, again: a piece under a heading that only gathers pieces ("Motets: Nuper rosarum flores", "Music for Recorders: Bandera") is filed as that piece. Tracks with no composer tag take their composer from how the album credits the rest: first in the artist field, or one composer throughout; an opera whose composer only the artist field names is one work. Someone a title says transcribed a piece isn't read as its composer. From 90 tracks on one Library to 4, three of them applause.
- **Corrections** for a few releases whose tags no rule can read (`src/model/corrections.js`), by MusicBrainz recording ID, so everyone with the same release gets them and no other track is touched.
- **Tracks on no movement**: a run of tracks titled with the symphony alone takes its movements by track number, or by their lengths beside other recordings when the first or last is missing; a track that plays two movements is on both; a movement counted another way ("XV. The Great Gate of Kiev") is found by its name. A track holding two arias keeps both names, where the first was taken for a nickname, and "I Will Wait" and "Di Madride" are no longer numbered I and DI.
- **Movement order**: another version of a movement ("VIII. Ihr Bild" twice in Liszt's Schwanengesang) comes right after it, and Années de pèlerinage follows its three volumes.
- **Browse by period and by instrument** on the home page. A period (Medieval, Renaissance, Baroque, Classical, Romantic, Early 20th century, Contemporary) opens its composers. A birth year gives the period only where the composers Open Opus and IMSLP place by hand agree; the ones in between are placed by name, in two periods where the lists differ (Beethoven is Classical and Romantic, Ravel Romantic and Early 20th century), and anyone else in between has none. An instrument or voice opens the works whose title names it or that at least half of your recordings feature it in. A work's **More** page says its composer's period.
- **Works with no form in their title** are grouped by who plays them: orchestral, chamber, piano, organ, vocal, choral and stage works, after the forms on a composer's page and in **Browse by form**. On one Library, 654 works with no form became 62.
- **One performance on several releases**: movements of it on a compilation are found without MusicBrainz too, by the same people and one long timing or two.
- **Large box sets** finish their MusicBrainz lookups: the English names of 649 works took 11 minutes in one go, so every run started over until the job gave up. Each run now goes on where the last stopped. Matching such a box no longer loses its result for taking longer than the job's minute, and takes seconds: each check for an admin's edits read the whole history, which grows with every scan, and now uses an index. Once no album waits, tracks still on no work are matched again, since another album may have brought theirs.
- **Transcriptions** stay the arranger's when MusicBrainz links them to the original: Liszt's piano versions of Beethoven's symphonies (S. 464) were recordings of the symphonies themselves on 71 tracks of one Library. Ones already filed that way are taken out, and the original's title loses the arranger's number. The original keeps no movement only the transcription plays. Two versions with numbers of their own (S. 463a and S. 464) are two works, ones already filed as one recording too, and "S 124" and "L 75" read like "S. 124". The other way round too: a recording of the original filed under the transcription goes back to its composer, and neither keeps the other's number or MusicBrainz work. "S. 1007" is Bach's BWV 1007. An arrangement with no number of its own, which every movement's title names ("… (Arr. Bagge for Piano 4-Hands)" on each movement of Beethoven's Sixth), is a work under the original's name and that note, still the composer's; one already filed with recordings of the original is taken out, and taking MusicBrainz's English name leaves the note on.
- **One work under several titles** is one work: under two catalogues of one composer (Debussy's L. and CD numbers), with a number on one album and none on another ("La Mer"), with the tempo or another name in the title ("Má vlast (My Country)"), or held twice by MusicBrainz. One piece titled with its set ("4 Impromptus, D. 899 no. 3") is that piece of the set. What a bracket or a number tells apart stays apart: "Seasons (Winter)" and "Seasons (Spring)", S. 674a and S. 674a/bis, two versions of "Venezia e Napoli". Works also join when MusicBrainz links every track of one to music the other has, when a number says one is a piece of the other ("Lullaby, Op. 16 No. 1" in the 6 Songs, op. 16), when only someone who completed it is credited beside the composer (Mahler's Tenth), and, for some famous works, under names in two languages (`src/model/work-names.js`: "Le Carnaval des animaux" and "The Carnival of the Animals").
- A recording isn't called complete when the work's list skips numbers, as when the Library has movements I, III and IV of a symphony alone. One track that holds the whole work is, though other recordings divide it.
- **Composers get their MusicBrainz ID** from their works' entries, or else by an exact name one composer has, so they have dates and a portrait however the files were tagged. Two records MusicBrainz shows to be one composer become one.
- **An arrangement named only in the WORK tag** ("Symphonic Dances, Op. 45 (version for 2 pianos)") has its own page, where it shared the original's whenever the original was read first. One already filed there moves the next time its album is read.
- **Titles** leave out what the release adds: "(Live)", "(2004 Remastered)", "(with …)" and the name of the act or part an album holds ("Messiah, HWV 56, part II"). A stray comma, dash or "attacca" at the end, a bracket cut off, braces for brackets and a doubled "The" are put right, and a movement loses the work's name in front of it. Whose arrangement one album plays isn't part of a movement other recordings share.
- **Year** on a recording: when MusicBrainz has it first released, not when a reissue came out. The background worker reads it with who plays, once more for each recording after the update.
- **One performance on several releases** is found more often: when one names only the soloist and the other everyone, by the timings of three movements or more, and when a compilation has one movement of it. The release with most of it is the one listed.
- An ensemble the tags also list as a person, or write another way ("St. Louis", "Saint Louis", with and without "The"), is one ensemble with one page. "[anonymous]" and "[traditional]" lose their brackets.
- **Forms**: character pieces (Klavierstücke, romances, intermezzos, songs without words…) and paraphrases and transcriptions are forms of their own, more sacred works and songs are recognized, and a title that names no form takes MusicBrainz's.
- **Related works** count recordings as the lists do, where one performance on two releases counted twice, and leave out works with no file in the Library.
- A to Z files Rimsky-Korsakov under R and Wolf-Ferrari under W whichever hyphen their names are written with, and a ruler under the first name.
- Matching an album takes less than half the time in a large Library: the names it compares with are read together, where each was a query of its own.
- A work the catalogue holds twice is one work, where it used to wait on a question no page answers. A selection of Swan Lake joins the whole ballet, its "Act I, 8. Danse des coupes" on "No. 8 Goblet Dance", and a single "Etude no. 8 in F major" joins Chopin's Op. 10 on No. 8; a track that matches no movement stays in the work on no movement, under its own title. A title with no number, works MusicBrainz tells apart, and works someone edited or made by hand stay apart without asking. Open questions of this kind are closed at the next scan.
- A file's MusicBrainz artist IDs are paired with its artist names only when it names one artist. The plugin's Name order had put "Beethoven — Argerich — Capuçon" in another order than the IDs, which gave Martha Argerich Renaud Capuçon's ID and made a second Martha Argerich, and 13 of her recordings waited on "which one?" with no pianist credited. IDs paired that way are taken back, the copy joins the record credited most, and she is credited where she was asked about. A name two people share is credited to neither, without a question; MusicBrainz's credits for the recording decide later.
- An album whose titles fit two works lands on one without a question. Copies of one work under a title and the same title with a subtitle in brackets merge (Gershwin's "Catfish Row" and "Catfish Row (Suite from Porgy and Bess)"), where every movement lines up. Otherwise the work titled as the album titles it wins over one that only lists that title as an alias (Liszt's early Dante Sonata, S158c, over the Années book), then the one with its catalogue number, then the one with most recordings.
- A work identified on MusicBrainz as one piece of a set, but titled as the whole set, takes the piece's name: the Liszt box's alternative versions ("Bunte Reihe, S484", "Schwanengesang, S560" twice, "Tanzmomente, S492") no longer appear as second copies of their sets. Identified works without movements are looked up once more in the background.
- The plugin asks no questions at all now, since no page answers one. Identical copies of a recording are paired with the tracks they were, closest first, where all of them used to wait; a file nothing is sure of is a new track. A composer only guessed from the artist field, or a name several composers share, makes no work and is left to MusicBrainz's identification; a deleted work isn't made again; an admin's conductor stands over the tags; a doubtful MusicBrainz match changes nothing. Questions still open are closed after the update.
- **Favourites and picks** on work pages: **Add to favourites**, **Make this my recording**, and for admins **Set as default**, the household pick. A change made while the catalogue is busy scanning is saved by the background worker a moment later, in the order it was made, so a button never holds a scan up.
- **Composer pages**: each composer with music in the Library has a page, headed by their portrait, when they lived and how many of their works you have. Under that come your favourites among them, the five works with the most recordings, each with its catalogue number and nickname beneath, the albums with their music, newest first, the live ones when there are many, the start of Aurral's biography of them, and related composers in your Library. **See all** lists every work and every album, 50 a page, and **More** opens the whole biography. A work's header and the composer under **On this recording** open it, where the latter opened the artist page.
- **Works on a composer's artist page**: up to 10 of their works, and **See all** for their page, matched by MusicBrainz ID, else by name when one composer alone has it. It is a section of its own, which an admin or a listener can turn off.
- **Play** on each recording's row on a work's or performer's page, beside its cover.
- **Performer pages**: each soloist, conductor, orchestra and ensemble on a recording in the Library has a page with those recordings by composer, who else plays on each, and the year. One recording on several releases counts once. A performer under **On this recording** opens it, where it opened the artist page, and their page links to that. A composer the tags only list as an artist isn't taken for a performer.
- **Classical recordings on a performer's artist page**: the composers they play, each opening those recordings, beside **Works** for a composer who also plays.
- **Go to work**, in a track's menu: opens the page of the work the track plays. When it plays several, it opens the first and names the others.
- **Home page**: **Classical** in Aurral's Library, which can be pinned to the sidebar. It has your favourites, the works last added, a play button on each cover, the 24 composers with most works, with **See all** for everyone from A to Z, and each form with how many works you have. For admins it links the admin page.
- **Conductors, orchestras and soloists on the home page**: the 12 of each with most works, with their portraits, and **See all** for everyone from A to Z. Someone who conducts and plays is in both lists.
- A work's form (symphony, concerto, song and some 40 more) is read from its title in the languages titles come in, unless the catalogue has one. **See all** on a composer's page groups ten or more works by form, each group by catalogue number.
- The crawl keeps when Aurral added each album. After the update it lists the artists with classical albums once more to fill that in, without reading any file again.
- **Classical works and composers in Aurral's search**: up to five, each opening its page. Works are found by title, nickname, catalogue number (`op 67`, `K. 466`), composer, performer (`beethoven levit`) or a movement's title (`clair de lune`), whatever the accents, the spelling of the name (Rachmaninov, Tschaikowsky) or a slip in a longer word. A composer comes first when the search is their name. It can be turned off on its own.
- **Performers in Aurral's search**: "Karajan" opens Karajan's page, first when the search is their name or its beginning, after the works when a work's title has it too ("goldberg").
- The search index follows the catalogue again: the background worker rebuilds it once no scan waits, a little at a time, so nothing else waits for it.
- When a composer lived comes from MusicBrainz, asked once for each composer in the background and kept.
- Tracks left from an album Aurral has since given another ID, or dropped, are removed once a crawl has read the whole Library. Albums read before the crawl existed were never cleaned up, so their recordings showed twice.
- An album whose folder was renamed is read where its files are now. The background crawl remembered each file's old place while its size was unchanged, so a renamed album's tracks were taken for gone.
- When Aurral is too busy to answer (it limits how many requests a plugin makes), reading an album's files waits as long as Aurral says and goes on from the track it stopped at. It used to start over from the first track and give up after three refusals seconds apart, so a very large box could never finish a rescan.
- **Admin page**, from **Classical catalogue** in an album's menu (admins): what the catalogue holds and what the background worker has left to do; albums with tracks the rules couldn't decide, with **All classical** and **Not classical**; classical tracks in no work, by album, with **Rescan**; a conductor set by hand that the tags contradict, with **Use the tags**; albums an admin decided, with **Let the rules decide**; and the last 20 things the rules settled on their own (works merged, a person's two records joined, a MusicBrainz ID not taken), each opening its work or album. Nothing on it waits for an answer.
- **MusicBrainz outages** no longer change anything. A lookup is several requests, and when one of them failed the rest was taken for the whole answer: a file was marked as having no composer and never tried again, or tagged with a name in its own alphabet; a work was filed without its parent. Such a file or track now waits and is looked up again. Files an earlier version passed over as "no composer" whose own genre is classical are looked up once more. An album's lookup waits as long as MusicBrainz is away, where it gave up after five tries, and an error page a mirror or proxy sends as an answer isn't taken for one.
- **A Library folder that is offline** (a disk not mounted, a share not connected) no longer takes its albums out of the catalogue when they are read meanwhile: they stay as they were and are read again once the folder is back.
- **Remove classical tags** and **Undo filled-in tags** leave a tag someone changed after the plugin wrote it, and say how many they left.
- A file another app replaces or edits while the plugin tags it is left as that app wrote it, and tagged on a later run.
- The saved original tags are never lost to a damaged file. A record cut short by a full disk or a power cut was read as empty and then written over; now the plugin keeps it as it is, stops what would write over it, and **Test** and the admin page say so. The records are written to disk in full before they replace the old ones, and only what changed is written, where every tagged file rewrote them whole.
- Two files that swap names, or a file that takes another's place, keep their own saved tags, and a copy the plugin was tagging when it was stopped is cleared away.
- A background job that is cut short again and again, as on a server that restarts often, no longer uses up its tries while it gets further each time.
- Trip hop, synthpop, electropop and Britpop count as not classical.
- **Related works** list works of the same form by other composers, as they were meant to: the form was never kept, so most works had none to go by. A work's **More** page gives its catalogue numbers, key and form, and a search for the name a title has in quotes ("Moonlight") puts that work first.
- A key followed by a movement's number ("Symphony No. 104 in D: 2. Andante") isn't taken for one of Schubert's D. numbers.
- **Names** is a setting: tags have names in English, as before, or as MusicBrainz lists them ("Berliner Philharmoniker", "Wiener Philharmoniker"). Names in other alphabets are written in Latin letters either way. Files aren't tagged again unless it is changed, and **By work** and searches go by English names whichever is chosen.
- **Set classical work…** keeps to what was chosen. A name with no form or number in it ("Encores") was passed over for the work the titles name, and a single track of a work went back to the others at the album's next scan. The choice now follows files that are renamed or moved, and an album that is added again under new IDs, and clearing it brings back the works the tracks were in.
- **Picks** follow an album that is taken out of the Library and added again: your recording, and the household's, were lost with the old copy.
- **While MusicBrainz is down**, the lookup of names in English stops after three works without an answer and waits an hour, as the other background lookups do. It started over with every run.
- The README says how to go back to an older version, with the copy of the catalogue the plugin makes before each upgrade.
- The **admin page** opens before there is a catalogue, and says what it waits for. When the background work stops with an error (a full disk, a catalogue that can't be opened), the page and **Test** say so until a run ends well.
- A search, **Set classical work…**'s suggestions and an album someone tags or fills in go ahead of the background lookups at MusicBrainz's one request a second.
- **Tag as classical** on a very large box set tags what it has looked up after 20 minutes and says how many are left, where Aurral used to stop it with nothing written. Choosing it again goes on from there.
- Who plays is read from MP3 files' musician credits (`TMCL`, `IPLS`) and M4A files' `PERFORMER` too, without the producers and engineers beside them. Those files are read once more when their album is next scanned.
- Names in Japanese, Chinese and Korean are told apart in a list ("小澤征爾、サイトウ・キネン・オーケストラ"), and orchestras and choirs named in those scripts or in Cyrillic are ensembles.
- A song isn't taken as classical for its composer being born before 1900 alone (Irving Berlin, Cole Porter), only before 1870. A classical genre, on the song, the composer or who sings it, still counts, and so does an admin's **Tag as classical**.
- A download that waits days for its turn in slskd's queue is no longer forgotten when another starts.
- **Tag as classical** and **Remove classical tags** check for an admin themselves, as the plugin's other admin actions do, and name a kind of file that can't be tagged.
- **Large Libraries**: the home page and its lists open in a fraction of the time, since the background worker now works them out once after the catalogue changes instead of at each visit. In a Library of several hundred classical albums they can be a few minutes behind while albums are being read. The search index is rebuilt about three times as fast there, and an album is matched in half the time.
- **A smaller data folder**: the plugin copies its catalogue before each upgrade and now keeps the latest two copies, where it kept them all. History nothing used, a line for every file at every scan, is dropped, and the room given back.
- **Background work that failed** has a list of its own on the admin page, with the reason, the day and **Rescan**, where it was a count that never went away.

## 3.0.1 (2026-12-13)

- **By work** numbers variations and named sections as their titles do: a theme, an introduction or a coda on a track of its own shows no number, and "Var. 1" or "Variation 1" is I, so a theme on its own track no longer counts as the first variation (Goldberg, Diabelli, Rachmaninoff's Paganini Rhapsody). A track holding a named section with numbered ones ("Introduction / I.", "Theme / II. … / VI.") shows the numbered ones.
- Lettered numbers keep their letter ("No. 12a" is XIIa), and in a work that numbers its pieces, a variation within one of them ("Variation I. Tarantella" in the Nutcracker's Pas de deux) takes no number of its own.

## 3.0.0 (2026-12-13)

- **By work**: on an Aurral that offers plugin album groups (newer than 3.4.0), a classical album in the Library, or in a read-only folder, gets a **By work** tab beside **By track**. Each work is a heading with its composer above it; its movements sit beneath, named by movement, numbered in Roman numerals and credited to who plays them. A work the album has only part of says so ("3 of 4 movements"). A movement's number comes from its track's title ("III. Allegro moderato", "part I no. 6") when the titles number it, otherwise from its place in the work on MusicBrainz; a track whose place isn't known, and a work on a single track, shows no number rather than the album's track number.
- Works come from the files' tags first, then from MusicBrainz for classical tracks the tags didn't place: once per album, at one request a second on musicbrainz.org, albums someone opened first.
- Opening an album the plugin hasn't read starts reading it at once. With Aurral API access, the plugin also reads the Library in the background (every 6 hours, and after downloads) from Aurral's own API, asking only about artists and albums that changed. Each album is read and grouped on its own; there is no whole-library scan, and scans read tags only, never the audio.
- Works are told apart by key when nothing else names them: Pachelbel's "Partie (suite) in G major" and "Partie (suite) in E Minor" are two suites. A part named in a title ("Matthäus‐Passion, BWV 244, part I no. 6", "Messiah, HWV 56, part II") heads as the whole work, numbered as the title numbers it, and a catalogue number given twice shows once.
- Pieces gathered under a genre word ("Motets: Nuper rosarum flores", "Chansons") each head themselves, as does "Music for Recorders" on pieces with no composer.
- A composer named in the plugin's own artist credit is read back at the place the **Name order** and **Separator** settings give it ("Palestrina — Choir of Westminster Abbey — Simon Preston"), so works the composer tag leaves out still show their composer.
- **Rescan classical works**, an admin album menu item, reads the album again now and looks its unplaced classical tracks up on MusicBrainz.
- Works grouped from tags in another language take their English names on MusicBrainz (Prelude for Präludium), and join the book they belong to (The Well-Tempered Clavier, Book I), on their own in the background once nothing else waits: each work is looked up once.
- **Set classical work…**, an admin item in the track menu, puts the chosen tracks in a work you name. While you type it suggests works already in the catalogue as "Title — Composer", the tracks' own composer first. It also takes a MusicBrainz work link, whose title and composer it looks up, or any title, optionally followed by " — Composer". The choice is kept by the plugin and never written to the files, so it works in read-only folders, and it outlasts rescans. Choose **Clear the work set by hand** to go back to what the tags say. This is how an album whose tags and titles don't name its works gets grouped.
- **Works on MusicBrainz**, in every album's menu, opens a list of links: the album's own entry on MusicBrainz (the release Aurral matched it to), and each work on the album, with how many of its movements the album has. A work MusicBrainz doesn't link yet gets a search for it there instead.
- The slskd download source supplies **quality upgrades**. When Aurral searches for a better copy of a file, the plugin offers only folders that are better: FLAC over MP3 or M4A, hi-res FLAC over CD quality, and a higher bitrate over a lower one, judging a folder by its worst file. When Aurral doesn't know the file's quality, only FLAC is offered.
- A Soulseek download Aurral cancels, or a folder the plugin gives up on, is now really stopped in slskd. slskd accepts a cancel at once but stops the transfer a moment later, and its "remove" only takes finished transfers, so cancelled downloads stayed in slskd's list and the plugin never checked they had stopped. The plugin now waits for slskd to show each one stopped, then removes it, and tries again on the schedule when one is still going.

## 2.1.0 (2026-12-12)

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
