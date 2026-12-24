// Finds or makes the work a group of tracks is of, with its performance.
import { Metadata } from "../metadata.js";
import { transaction } from "../database.js";
import { catalogueSubject, identity, movementParts, movementTitle, namesNothing, opusOf, provablyDifferent, stripWorkPrefix, words, workKey } from "./titles.js";
import { artistIdOf, composerEntity, resolvedName } from "./names.js";
import { albumOrder, asVariation, combined, loneMovement, mapToMovements, mapVariations, numberedPart, sectionTitles, sharesWord, workMovements } from "./movements.js";
import { sameArrangement } from "./arrangements.js";
import {
  creditMovementComposers,
  expandIncompleteWork,
  foldRepeatedMovements,
  fullerTitle,
  hasManualEdits,
  joinCollection,
  placeExcerpt,
  placeTrack,
  recordLeaf,
  shiftUp,
  splitCombinedMovements,
} from "./filing.js";
import { compatibleAutoWorks, mergeMapping, mergeWork } from "./merges.js";

function existingIdentity(catalogue, recordKind, recordId) {
  return catalogue.db
    .prepare(
      `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
       WHERE x.provider='embedded-tags' AND x.record_kind=? AND x.record_id=?
       AND x.state='active' AND e.deleted_at IS NULL`,
    )
    .get(recordKind, recordId)?.entity_id;
}

// A work this album already has gains the album's other tracks of it, such
// as a theme or intermezzo an earlier pass left out. Each new movement goes
// right after the movement of the track before it on the album.
function extendRealization(catalogue, group, actor, people) {
  const attached = group.tracks.filter((track) => track.attached);
  const found = catalogue.db
    .prepare(
      `SELECT DISTINCT i.realization_id AS id,r.work_id,r.performance_work_id FROM realization_item i
       JOIN segment s ON s.id=i.segment_id JOIN realization r ON r.id=i.realization_id
       WHERE s.track_link_id IN (${attached.map(() => "?").join(",")})`,
    )
    .all(...attached.map((track) => track.id));
  // The album has several recordings of it (scenes of the Ring by several
  // casts): what is left is one of its own, once nothing more will be learned.
  const rest = group.tracks.filter((track) => !track.attached);
  if (found.length > 1 && rest.length && rest.every((track) => track.settled))
    return createGroup(catalogue, { ...group, key: JSON.stringify([...JSON.parse(group.key), "rest"]), spellingKeys: [], tracks: rest, lone: rest.length === 1 }, actor, people);
  if (found.length !== 1) return false;
  const [realization] = found;
  const metadata = new Metadata(catalogue);
  return transaction(catalogue.db, () => {
    const workTitle = resolvedName(catalogue, realization.work_id, "title") || group.work;
    const performance = catalogue.db
      .prepare("SELECT source_id FROM relation WHERE id=?")
      .get(realization.performance_work_id).source_id;
    const itemOf = catalogue.db.prepare(
      `SELECT i.movement_id,i.sequence FROM realization_item i JOIN segment s ON s.id=i.segment_id
       WHERE i.realization_id=? AND s.track_link_id=? ORDER BY i.sequence DESC`,
    );
    const ordered = [...group.tracks].sort(albumOrder);
    let added = 0;
    const held = new Set(
      catalogue.db.prepare("SELECT movement_id FROM realization_item WHERE realization_id=?").all(realization.id).map((row) => row.movement_id),
    );
    const pending = ordered.filter((track) => !track.attached);
    if (!pending.length) return false;
    const eligible = new Set(pending.map((track) => track.id));
    const existingMovement = (section, used) => {
      const { variation, number } = asVariation(section);
      const parts = movementParts(section);
      const free = workMovements(catalogue, realization.work_id).filter((m) => !used.has(m.id));
      // A variation is its number, whatever tempo follows.
      if (variation) return free.find((m) => (asVariation(m.title || "").number ?? m.index) === number);
      const sameName = free.filter((m) => parts.text && m.text === parts.text);
      return sameName.length === 1 ? sameName[0] : sameName.find((m) => parts.index && (m.index ?? m.position) === parts.index);
    };
    const workIds = [realization.work_id, ...workMovements(catalogue, realization.work_id).map((m) => m.id)];
    if (pending.length && hasManualEdits(catalogue, workIds)) {
      // Check the whole extension before writing: a later unmatched section
      // must not leave earlier tracks attached or movement positions shifted.
      const reserved = new Set(held);
      for (const track of pending) {
        const named = movementTitle({ title: track.parsedTitle, work: track.evidence.hints?.work }, workTitle);
        for (const section of sectionTitles(named || "")) {
          const existing = existingMovement(section, reserved);
          // A work someone edited takes no movement it lacks: the tracks
          // stay as they are, on the album.
          if (!existing) return false;
          reserved.add(existing.id);
        }
      }
    }
    for (const [index, track] of ordered.entries()) {
      if (!eligible.has(track.id)) continue;
      const before = ordered
        .slice(0, index)
        .reverse()
        .map((other) => itemOf.get(realization.id, other.id))
        .find(Boolean);
      const named = movementTitle({ title: track.parsedTitle, work: track.evidence.hints?.work }, workTitle);
      // A track naming several sections ("XVI. Allegro vivace / XVII. Meno
      // mosso") takes a movement for each, in turn.
      let after = before?.movement_id || null;
      const movements = sectionTitles(named || "").map((section) => {
        // A movement the work has and this recording lacks ("Missing I.
        // Allegro vivace") takes the track when their names agree; the number
        // alone only settles which of two same-named movements it is.
        const existing = existingMovement(section, held);
        let movement = existing?.id;
        if (!movement) {
          const position = after
            ? catalogue.db
                .prepare("SELECT position FROM relation WHERE kind='movement' AND source_id=? AND target_id=?")
                .get(realization.work_id, after).position + 1
            : 1;
          shiftUp(catalogue, "relation", "position", "kind='movement' AND source_id=?", [realization.work_id], position);
          movement = catalogue.createEntity("movement");
          metadata.derived(movement, "title", section || `Movement ${position}`);
          catalogue.relate("movement", realization.work_id, movement, { position });
        }
        held.add(movement);
        after = movement;
        return movement;
      });
      const recording = catalogue.createEntity("recording", { durationMs: track.evidence.durationMs });
      metadata.derived(recording, "title", track.title);
      creditMovementComposers(catalogue, metadata, people, recording, track, group);
      catalogue.relate("recording_performance", recording, performance);
      const segment = catalogue.segment(track.id, { kind: "whole" });
      let sequence = before?.sequence || 0;
      shiftUp(catalogue, "realization_item", "sequence", "realization_id=?", [realization.id], sequence + 1, movements.length);
      movements.forEach((movement, j) => {
        const content = catalogue.recordingContent(recording, realization.performance_work_id, { movement, position: j + 1 });
        catalogue.segmentContent(segment, content);
        catalogue.realizationItem(realization.id, segment, { movement, sequence: ++sequence, intentionalOverlap: j > 0 });
      });
      track.attached = 1;
      added++;
    }
    catalogue.audit(
      "work.auto_match_extend",
      realization.work_id,
      { albumId: group.albumId, added, tracks: ordered.map((track) => track.id) },
      actor,
    );
    return added > 0;
  });
}
// The one work of the group's composer with a movement of its title.
function listingMovement(catalogue, group, index) {
  const people = [...new Set(group.composers.flatMap((name) => index.people.get(words(name)) || []))];
  if (people.length !== 1 || namesNothing(group.work)) return null;
  const wanted = words(group.work);
  const works = catalogue.db
    .prepare(
      `SELECT DISTINCT r.source_id AS work,a.value FROM credit k JOIN entity e ON e.id=k.target_id AND e.kind='work' AND e.deleted_at IS NULL
       JOIN relation r ON r.kind='movement' AND r.source_id=k.target_id JOIN field_resolution f ON f.target_id=r.target_id AND f.field='title'
       JOIN assertion a ON a.id=f.assertion_id WHERE k.contributor_id=? AND k.role='composer' AND k.state='active'`,
    )
    .all(people[0])
    .filter((row) => movementParts(String(JSON.parse(row.value))).text === wanted);
  const found = [...new Set(works.map((row) => row.work))];
  return found.length === 1 ? found[0] : null;
}

export function createGroup(catalogue, group, actor, index) {
  // A composer read from the artist field with nothing to back it up makes
  // no work: the tracks wait for MusicBrainz's identification instead.
  if (group.composerSource?.confidence === "medium") return false;
  if (group.tracks.some((track) => track.attached))
    return extendRealization(catalogue, group, actor, index);
  const metadata = new Metadata(catalogue);
  const recordId = identity("album-work", group.key);
  // This album made this piece before and its tracks were taken out: they
  // stay out. Unless the work that record is on has a number provably
  // another piece than this one (under the 1.0.22 stem key S121 and S121a
  // were one group, so S121's record sits on the S121a work the repair just
  // took it out of): that record was the false join, and is retired.
  const madeHere = existingIdentity(catalogue, "album-work", recordId);
  const wanted = catalogueSubject(group.catalogue ? `${group.work}, ${group.catalogue}` : group.work);
  const falseJoin = (work) => Boolean(wanted) && provablyDifferent(wanted, catalogueSubject(String(resolvedName(catalogue, work, "title") || "")));
  // Files replaced since (another copy, or another recording under the
  // same Aurral track) weren't taken out by anyone: the album makes the
  // piece again from its new files.
  const replacedHere = (work) =>
    !catalogue.db
      .prepare(
        `SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
         JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state='active'
         AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? LIMIT 1`,
      )
      .get(work, group.albumId) &&
    Boolean(
      catalogue.db
        .prepare(
          `SELECT 1 FROM realization r JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id
           JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state!='active'
           AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=? LIMIT 1`,
        )
        .get(work, group.albumId),
    );
  if (madeHere && !falseJoin(madeHere) && !replacedHere(madeHere)) return false;
  if ((group.spellingKeys || []).some((key) => {
    const made = existingIdentity(catalogue, "album-work", identity("album-work", key));
    return made && !falseJoin(made);
  })) return false;
  return transaction(catalogue.db, () => {
    if (madeHere)
      catalogue.db
        .prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND provider='embedded-tags' AND record_kind='album-work' AND record_id=?")
        .run(madeHere, recordId);
    const ordered = group.tracks
      .sort(
        (a, b) =>
          a.discNumber - b.discNumber ||
          a.trackNumber - b.trackNumber ||
          a.id.localeCompare(b.id),
      )
      .map((track) => ({
        ...track,
        movementTitle: group.untitled ? null : fullerTitle(
          movementTitle({ title: track.parsedTitle, work: track.evidence.hints?.work }, group.work),
          track.providerMovement ? stripWorkPrefix(track.providerMovement, group.work) : null,
        ),
      }));
    const key = group.providerWorkId
      ? JSON.stringify(["musicbrainz", group.providerWorkId])
      : workKey(group.work, group.composers);
    let providerWork =
      group.providerWorkId &&
      catalogue.db
        .prepare(
          `SELECT x.entity_id FROM external_identity x JOIN entity e ON e.id=x.entity_id
           WHERE x.provider='musicbrainz' AND x.record_kind='work' AND x.record_id=?
           AND x.state='active' AND e.deleted_at IS NULL`,
        )
        .get(group.providerWorkId)?.entity_id;
    // An old merge across sibling numbers left this MusicBrainz work on
    // another piece's work: the tags' number says which piece this is, and
    // the identity conflict goes to review.
    const heldElsewhere = (id) => {
      const wanted = group.ownSubject || (group.localTitle ? catalogueSubject(group.localTitle) : "");
      return Boolean(wanted) && provablyDifferent(wanted, catalogueSubject(String(resolvedName(catalogue, id, "title") || "")));
    };
    if (providerWork && (heldElsewhere(providerWork) || !sameArrangement(group, String(resolvedName(catalogue, providerWork, "title") || "")))) providerWork = null;
    // A same-titled work by a same-named but differently verified composer
    // is someone else's work.
    const otherComposer = (id) =>
      catalogue.db
        .prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'")
        .all(id)
        .some(({ contributor_id: person }) => {
          const mbid = group.composerIds?.[resolvedName(catalogue, person, "name")] ||
            Object.entries(group.composerIds || {}).find(([name]) => index.people.get(words(name))?.includes(person))?.[1];
          const held = artistIdOf(catalogue, person);
          return mbid && held && held !== mbid;
        });
    // An unrecorded MusicBrainz work can still be one the tags already made:
    // look it up under the tags' title and MusicBrainz's aliases too.
    // A set named by WORK is found by its catalogue number alone, so another
    // book under the same name ("Années de pèlerinage") stays apart.
    const catalogued = group.catalogue && `${group.work}, ${group.catalogue}`;
    const titles = catalogued
      ? [catalogued]
      : [
          group.work,
          ...(group.providerWorkId ? [group.localTitle, ...(group.providerAliases || [])] : []),
        ].filter(Boolean);
    let known = providerWork
      ? [providerWork]
      : [
          ...new Set(
            titles.flatMap((title) => {
              const key = workKey(title, group.composers);
              return [...(index.works.get(key) || []), ...(index.aliases?.get(key) || [])];
            }),
          ),
        ].filter(
          (id) =>
            !otherComposer(id) &&
            !heldElsewhere(id) &&
            sameArrangement(group, String(resolvedName(catalogue, id, "title") || "")) &&
            // A work already tied to a different MusicBrainz work is another piece.
            !(group.providerWorkId &&
              catalogue.db
                .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider='musicbrainz' AND record_kind='work' AND state='active' AND record_id!=?")
                .get(id, group.providerWorkId)),
        );
    // Several works fit. Creating another would only add a copy for the
    // next album to land on: one is chosen.
    if (known.length > 1) known = [chooseWork(catalogue, known, group, actor, index)];
    let work = known.length === 1 ? known[0] : null;
    let movements = null;
    // A piece on its own that a work of this composer lists as a movement is
    // that movement: "Venus, the Bringer of Peace" of The Planets.
    // And a piece numbered within an opus the Library has whole is of it:
    // "Prelude in E-flat major, Op. 23, No. 6" of the Preludes, Op. 23.
    if (!work && group.evidence === "last-word" && group.standalone) {
      const opus = group.onlyOfOpus ? opusOf(group.work) : null;
      const wholes = opus ? (index.works.get(JSON.stringify([[...new Set(group.composers.map(words))].filter(Boolean).sort(), opus])) || []).filter((id) => workMovements(catalogue, id).length > 1) : [];
      const listed = wholes.length === 1 ? wholes[0] : listingMovement(catalogue, group, index);
      if (listed) {
        work = listed;
        group.lone = true;
      }
    }
    if (work) {
      let existing = workMovements(catalogue, work);
      // A work an album made with several variations a movement gets one
      // movement each before another album joins it.
      if (existing.some(combined) && splitCombinedMovements(catalogue, work, actor)) existing = workMovements(catalogue, work);
      const setSubject = catalogueSubject(String(resolvedName(catalogue, work, "title") || "")) || catalogueSubject(catalogued || group.work);
      // Excerpts MusicBrainz identifies, each on its own movement: all of
      // them or none, so no movement is added for half a group.
      const place = () => {
        try {
          return transaction(catalogue.db, () => {
            const used = new Set();
            return ordered.map((track) => {
              const movement = placeExcerpt(catalogue, metadata, work, workMovements(catalogue, work), track, setSubject, used);
              if (!movement) throw new Error("unplaced");
              used.add(movement);
              return movement;
            });
          });
        } catch (error) {
          if (error.message !== "unplaced") throw error;
          return null;
        }
      };
      // An excerpt is never placed by its position on the album.
      const excerpts = group.excerpt && existing.length && ordered.length <= existing.length;
      // Untitled movements line up only by count: all of them, in order.
      // Otherwise (part of the work, on an incomplete album) they are one
      // recording of the work whose tracks no movement is named for.
      if (group.lone) movements = [loneMovement(existing, ordered[0], setSubject, String(resolvedName(catalogue, work, "title") || ""))];
      else if (group.untitled) movements = existing.length === ordered.length ? existing.map((movement) => movement.id) : ordered.map(() => null);
      else
      movements = excerpts ? place() : existing.length ? mapToMovements(existing, ordered, { setSubject, sections: true }) : null;
      // An old match listed a second recording's movements again after the
      // first's (six movements for a three-movement concerto): one set.
      if (!movements && !excerpts && existing.length > 1 && foldRepeatedMovements(catalogue, work, existing, setSubject, actor)) {
        existing = workMovements(catalogue, work);
        movements = mapToMovements(existing, ordered, { setSubject, sections: true });
      }
      // A work an earlier album made from part of a piece takes the rest
      // from this fuller album, in its order.
      if (!movements && existing.length) movements = expandIncompleteWork(catalogue, metadata, work, existing, ordered, setSubject, group, actor);
      // Excerpts the work lacks, after the ones it has.
      if (!movements && existing.length && group.excerpt && !excerpts) movements = place();
      // Same work, but its titles don't map onto the movements ("Var. 1" on
      // the work's "II. Variatio 1"): a track for every movement is the
      // whole work, in the album's order; fewer or more are one recording of
      // it whose tracks no movement is named for. Either way the music is
      // filed under its work, not left waiting on a question.
      if (!movements && existing.length) {
        const ids = [work, ...existing.map((movement) => movement.id)];
        // A work someone edited takes nothing it doesn't already name.
        if (hasManualEdits(catalogue, ids)) return false;
        movements =
          existing.length === ordered.length && ordered.every((track, i) => sharesWord(track.movementTitle || track.parsedTitle, existing[i].title))
            ? existing.map((movement) => movement.id)
            : mapVariations(existing, ordered) || ordered.map(() => null);
      }
      ordered.forEach((track, i) => typeof movements?.[i] === "string" && recordLeaf(catalogue, movements[i], track.providerLeaf));
      // Record the identity on the work the tags made, so tag and MusicBrainz
      // matches of this piece keep landing on one work.
      if (group.providerWorkId) catalogue.externalIdentity(work, "musicbrainz", "work", group.providerWorkId, { evidence: { source: "parent-work" } });
    } else {
      // Same for a composer name several people share.
      const ambiguous = group.composers.filter((name) => {
        const sameName = index.people.get(words(name)) || [];
        const mbid = group.composerIds?.[name];
        if (!mbid) return sameName.length > 1;
        // A verified ID settles it when someone holds it, or when at most one
        // same-named person could still be them (no other ID).
        if (sameName.some((id) => artistIdOf(catalogue, id) === mbid)) return false;
        return sameName.filter((id) => !artistIdOf(catalogue, id)).length > 1;
      });
      // Which of several same-named composers wrote it is not guessed (two
      // Johann Strausses): no work is made, and MusicBrainz's
      // identification, which names the composer by ID, places the tracks.
      if (ambiguous.length) return false;
      work = catalogue.createEntity("work");
      metadata.derived(work, "title", group.work);
      // An ambiguous composer stops the group before this (ambiguous-composer).
      group.composers.forEach((name, i) => {
        const person = composerEntity(catalogue, metadata, index, name, group.composerIds?.[name]);
        if (person) catalogue.credit(work, person, "composer", { position: i + 1 });
      });
      if (group.providerAliases?.length)
        metadata.derived(work, "aliases", group.providerAliases);
      else if (catalogued) {
        metadata.derived(work, "aliases", [catalogued]);
        index.aliases.set(workKey(catalogued, group.composers), [work]);
      }
      if (group.providerWorkId)
        catalogue.externalIdentity(
          work,
          "musicbrainz",
          "work",
          group.providerWorkId,
          { evidence: { source: "parent-work" } },
        );
      // Beside the original, whose number an arrangement shares.
      if (!catalogued) index.works.set(key, [...(index.works.get(key) || []), work]);
    }
    // A whole piece has no movements; its one track realizes the work. Nor
    // are movements made up for untitled ones.
    if (group.standalone && !workMovements(catalogue, work).length) movements = [null];
    if ((group.untitled || (group.lone && !numberedPart(ordered[0].parsedTitle, group.work))) && !movements) movements = ordered.map(() => null);
    if (!movements) {
      // A track naming several sections gives each its own movement.
      let position = 0;
      movements = ordered.map((track) => {
        const sections = sectionTitles(track.movementTitle || `Movement ${position + 1}`);
        const made = sections.map((title) => {
          const movement = catalogue.createEntity("movement");
          position++;
          metadata.derived(movement, "title", title);
          metadata.derived(movement, "movementNumber", String(position));
          catalogue.relate("movement", work, movement, { position });
          if (sections.length === 1) recordLeaf(catalogue, movement, track.providerLeaf);
          return movement;
        });
        return made.length === 1 ? made[0] : made;
      });
    }
    catalogue.externalIdentity(work, "embedded-tags", "album-work", recordId, {
      evidence: {
        albumId: group.albumId,
        work: group.work,
        composers: group.composers,
        providerWorkId: group.providerWorkId,
        ...(group.excerpt && { excerpt: true }),
      },
    });
    const performance = catalogue.createEntity("performance");
    const performanceWork = catalogue.relate(
      "performance_work",
      performance,
      work,
    );
    const realization = catalogue.realization(
      work,
      performanceWork,
      group.album || null,
    );
    ordered.forEach((track, i) => {
      const recording = catalogue.createEntity("recording", {
        durationMs: track.evidence.durationMs,
      });
      metadata.derived(recording, "title", track.title || track.movementTitle);
      creditMovementComposers(catalogue, metadata, index, recording, track, group);
      catalogue.relate("recording_performance", recording, performance);
      const segment = catalogue.segment(track.id, { kind: "whole" });
      placeTrack(catalogue, realization, performanceWork, recording, segment, movements[i]);
    });
    if (group.collection) joinCollection(catalogue, metadata, work, group.collection, actor);
    catalogue.audit(
      "work.auto_match",
      work,
      {
        rule: "classical-grouping-v2",
        evidence: group.evidence,
        albumId: group.albumId,
        reused: known.length === 1,
        tracks: ordered.map((track) => track.id),
      },
      actor,
    );
    return true;
  });
}

// The work an album lands on when several fit its titles. Copies of one
// work two albums made under different titles ("Catfish Row" and "Catfish
// Row (Suite from Porgy and Bess)", the same five movements) merge first,
// when matching made both, nobody edited either and every movement lines
// up, by name or by number and the start of its name. Of what is left:
// the one titled as the album titles it, over one found by an alias ("Après une lecture du Dante, S158c", the early version,
// over the Années book that holds the later one); then the one with the
// album's catalogue number; then the one with most recordings.
function chooseWork(catalogue, known, group, actor, index) {
  const db = catalogue.db;
  const movementCount = (id) => workMovements(catalogue, id).length;
  const recordings = (id) => db.prepare("SELECT count(*) AS n FROM realization WHERE work_id=?").get(id).n;
  const auto = (id) =>
    Boolean(db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id)) &&
    !hasManualEdits(catalogue, [id, ...workMovements(catalogue, id).map((m) => m.id)]);
  let left = [...known].sort((a, b) => movementCount(b) - movementCount(a) || recordings(b) - recordings(a));
  const keep = left[0];
  for (const other of left.slice(1))
    if (
      movementCount(other) &&
      auto(keep) &&
      auto(other) &&
      compatibleAutoWorks(catalogue, keep, other) &&
      mergeMapping(catalogue, keep, other, false, true)?.mapped.every(Boolean) &&
      mergeWork(catalogue, keep, other, actor, { loose: true })
    ) {
      left = left.filter((id) => id !== other);
      for (const [key, ids] of index.works) if (ids.includes(other)) index.works.set(key, ids.filter((id) => id !== other));
    }
  if (left.length === 1) return left[0];
  const titled = new Set(index.works.get(workKey(group.work || group.localTitle || "", group.composers)) || []);
  const subject = group.ownSubject || catalogueSubject(group.work || group.localTitle || "");
  const numbered = (id) => Boolean(subject) && catalogueSubject(String(resolvedName(catalogue, id, "title") || "")) === subject;
  const rank = (id) => [titled.has(id) ? 1 : 0, numbered(id) ? 1 : 0, recordings(id)];
  return left
    .map((id, order) => ({ id, order, rank: rank(id) }))
    .sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || b.rank[2] - a.rank[2] || a.order - b.order)[0].id;
}
