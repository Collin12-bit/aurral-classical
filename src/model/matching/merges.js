// Makes two works, or two people, one.
import { Metadata } from "../metadata.js";
import { prepared as prepareOnce, transaction } from "../database.js";
import { ENSEMBLE } from "../credits.js";
import { familiarName } from "../work-names.js";
import { clean } from "../../text.js";
import { ARRANGEMENT, FORM_WORD, catalogueSubject, movementParts, provablyDifferent, sameCatalogue, splitTitle, titleKey, twinName, withoutComposer, words, workKey } from "./titles.js";
import { artistIdOf, bareSurname, catalogueIndex, composerNames, isComposer, nameParts, namesOfAll, resolvedName, spellingsAgree } from "./names.js";
import { BARE_TEMPO, listHasGaps, mapToMovements, movementPiece, sharesWord, workMovements } from "./movements.js";
import { arrangement, sameArranger } from "./arrangements.js";
import { numberedByAnother } from "./groups.js";
import { hasManualEdits, transferIdentities } from "./filing.js";

// Fold one person or ensemble into another: credits move, duplicates drop.
export function mergeContributor(catalogue, keep, drop, actor) {
  const name = resolvedName(catalogue, drop, "name");
  if (typeof name === "string" && name.trim()) catalogue.alias(keep, name);
  const aliases = resolvedName(catalogue, drop, "aliases");
  for (const alias of Array.isArray(aliases) ? aliases : []) catalogue.alias(keep, alias);
  catalogue.db.prepare("UPDATE alias SET entity_id=? WHERE entity_id=?").run(keep, drop);
  for (const credit of catalogue.db
    .prepare("SELECT * FROM credit WHERE contributor_id=?")
    .all(drop)) {
    const duplicate = catalogue.db
      .prepare(
        "SELECT id,state FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ?",
      )
      .get(credit.target_id, keep, credit.role, credit.instrument);
    if (duplicate) {
      keepActiveCredit(catalogue.db, duplicate, credit);
      catalogue.db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
    }
    else
      catalogue.db
        .prepare("UPDATE credit SET contributor_id=? WHERE id=?")
        .run(keep, credit.id);
  }
  transferIdentities(catalogue.db, keep, drop);
  // Ensemble memberships move too; one the kept record already has is dropped.
  for (const relation of catalogue.db.prepare("SELECT * FROM relation WHERE kind='member_of' AND (source_id=? OR target_id=?)").all(drop, drop)) {
    const [source, target] = [relation.source_id === drop ? keep : relation.source_id, relation.target_id === drop ? keep : relation.target_id];
    const exists = source === target || catalogue.db.prepare("SELECT 1 FROM relation WHERE kind='member_of' AND source_id=? AND target_id=?").get(source, target);
    if (exists) catalogue.db.prepare("DELETE FROM relation WHERE id=?").run(relation.id);
    else {
      const position = catalogue.db.prepare("SELECT coalesce(max(position),0)+1 AS n FROM relation WHERE kind='member_of' AND source_id=?").get(source).n;
      catalogue.db.prepare("UPDATE relation SET source_id=?,target_id=?,position=? WHERE id=?").run(source, target, position, relation.id);
    }
  }
  catalogue.db
    .prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?")
    .run(Date.now(), Date.now(), drop);
  catalogue.audit("person.merge", drop, { into: keep }, actor);
  // The kept record changed too: a page opened on it before the merge is stale.
  catalogue.audit("person.merge-into", keep, { from: drop }, actor);
}
function mergeDuplicateComposers(catalogue, index, actor) {
  let merged = 0;
  for (const [name, candidates] of index.people) {
    if (candidates.length < 2) continue;
    // Shared aliases are ambiguous, never evidence for an automatic merge.
    const ids = candidates.filter((id) => words(resolvedName(catalogue, id, "name") || "") === name && isComposer(catalogue, id));
    if (ids.length < 2) continue;
    const auto = ids.filter(
      (id) =>
        !hasManualEdits(catalogue, [id]) &&
        !catalogue.db
          .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider!='embedded-tags'")
          .get(id),
    );
    // Keep the oldest (or the one with manual/provider identity) and fold auto copies in.
    const keep = ids.find((id) => !auto.includes(id)) || auto[0];
    const drop = auto.filter((id) => id !== keep);
    if (ids.filter((id) => !auto.includes(id)).length > 1) continue;
    for (const id of drop) {
      mergeContributor(catalogue, keep, id, actor);
      merged++;
    }
    index.people.set(name, [keep]);
  }
  return merged + mergeComposerSpellings(catalogue, actor);
}

// Composers the catalogue holds under two spellings ("Sergei Rachmaninov"
// from tags, "Sergei Rachmaninoff" from MusicBrainz) become one: the one with
// a MusicBrainz ID, else the one with more works, keeps the other spelling
// as an alias. Only records matching made and nobody edited are folded in;
// two MusicBrainz IDs are two people. A bare surname joins only where every
// other spelling of it is one composer.
function mergeComposerSpellings(catalogue, actor) {
  const composers = catalogue.db
    .prepare(
      `SELECT e.id,count(DISTINCT k.target_id) AS works FROM entity e JOIN credit k ON k.contributor_id=e.id AND k.role='composer' AND k.state='active'
       WHERE e.kind='person' AND e.deleted_at IS NULL GROUP BY e.id ORDER BY e.created_at,e.id`,
    )
    .all()
    .map((row) => ({ id: row.id, works: row.works, name: resolvedName(catalogue, row.id, "name"), mbid: artistIdOf(catalogue, row.id) }))
    .filter((person) => typeof person.name === "string" && words(person.name));
  const bySurname = new Map();
  for (const person of composers) {
    const { surname, generation } = nameParts(person.name);
    bySurname.set(`${surname}|${generation}`, [...(bySurname.get(`${surname}|${generation}`) || []), person]);
  }
  const auto = (person) =>
    !hasManualEdits(catalogue, [person.id]) && !catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND provider!='embedded-tags'").get(person.id);
  let merged = 0;
  for (const group of bySurname.values()) {
    if (group.length < 2) continue;
    const named = group.filter((person) => !bareSurname(person.name));
    const bare = group.filter((person) => bareSurname(person.name));
    // Spellings that all agree with one another.
    const clusters = [];
    for (const person of named) {
      const cluster = clusters.find((members) => members.every((member) => spellingsAgree(member.name, person.name)));
      if (cluster) cluster.push(person);
      else clusters.push([person]);
    }
    // A spelling that fits more than one cluster (Johann Bach, beside Johann
    // Sebastian and Johann Christian) could be either: it stays apart.
    for (const cluster of clusters)
      for (const person of [...cluster])
        if (clusters.some((other) => other !== cluster && other.every((member) => spellingsAgree(member.name, person.name))))
          cluster.splice(cluster.indexOf(person), 1);
    if (clusters.length === 1) clusters[0].push(...bare);
    else if (!clusters.length && bare.length > 1) clusters.push(bare);
    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      const ids = new Set(cluster.map((person) => person.mbid).filter(Boolean));
      if (ids.size > 1) continue;
      const keep = [...cluster].sort((a, b) => Boolean(b.mbid) - Boolean(a.mbid) || b.works - a.works)[0];
      for (const person of cluster) {
        if (person === keep || !auto(person)) continue;
        mergeContributor(catalogue, keep.id, person.id, actor);
        merged++;
      }
    }
  }
  return merged;
}

// How the dropped work's movements land on the kept work's: each drop
// movement's kept movement, or null. Without `addMissing` every movement
// must line up (null when they don't). With it (an admin's merge), the
// movements that line up by title (or by number, where one is untitled) are
// mapped and the rest are null: they move to the kept work as they are.
// Two credits a merge makes the same: the kept row stays. When it was
// removed and the moving one is active, the kept row takes the moving one's
// source and state, so a merge never hides a live credit behind a removed one.
function keepActiveCredit(db, kept, moving) {
  if (kept.state === "removed" && moving.state === "active")
    db.prepare("UPDATE credit SET state='active',source=? WHERE id=?").run(moving.source, kept.id);
}

// A piece's "No. 8" wherever its title gives it ("Etude no. 8 in F major"),
// or a stage work's number after its act ("Act I, 8. Danse des coupes").
function pieceNo(title) {
  const parts = movementParts(title);
  if (parts.piece) return parts.index;
  const match =
    clean(title).match(/(?:^|[\s,(])(?:no|nr|n°)\.?\s*(\d+)(?!\d)/i) || clean(title).match(/^(?:act|akt|acte|atto)\s+[ivx\d]+[,.:]?\s+(\d+)[.)]\s/i);
  return match ? Number(match[1]) : null;
}
// The one movement whose name starts with this whole name and adds only its
// tempo: "Introduction" in "Introduction (Moderato assai; Allegro non troppo)".
function namedWithTempo(movements, title) {
  const name = words(title);
  if (!name || /\d/.test(name)) return null;
  const found = movements.filter((movement) => {
    const rest = clean(movement.title).slice(clean(title).length);
    return words(movement.title).startsWith(name) && /^\s*\(/.test(rest) && words(clean(movement.title).slice(0, clean(title).length)) === name;
  });
  return found.length === 1 ? found[0] : null;
}
// `loose`: the dropped work's movements that don't line up become
// recordings of the kept work on no movement (null), as an album titled
// another way does; only the same title, or the one movement with the
// same "No." number, is taken for a match.
export function mergeMapping(catalogue, keep, drop, addMissing, loose = false) {
  const keepMovements = workMovements(catalogue, keep),
    dropMovements = workMovements(catalogue, drop);
  if (!dropMovements.length) return { dropMovements, mapped: [] };
  const full = mapToMovements(
    keepMovements,
    dropMovements.map((m) => ({ movementTitle: resolvedName(catalogue, m.id, "title") || "" })),
  );
  if (full && (!addMissing || full.every((id) => typeof id === "string"))) return { dropMovements, mapped: full };
  if (!addMissing && !loose) return null;
  const used = new Set();
  const mapped = dropMovements.map((d) => {
    const number = loose ? pieceNo(d.title) : null;
    const numbered = number == null ? [] : keepMovements.filter((k) => !used.has(k.id) && pieceNo(k.title) === number);
    const found =
      keepMovements.find((k) => !used.has(k.id) && k.text && k.text === d.text && (k.index == null || d.index == null || k.index === d.index)) ||
      keepMovements.find((k) => !used.has(k.id) && k.index != null && k.index === d.index && (!k.text || !d.text)) ||
      (numbered.length === 1 ? numbered[0] : null) ||
      (loose ? namedWithTempo(keepMovements.filter((k) => !used.has(k.id)), d.title) : null) ||
      // The same number, one name the other with more after it ("I.
      // Introduction" and "I. Introduction - Act 1, Scene 1").
      (loose && d.index != null && d.text
        ? keepMovements.find((k) => !used.has(k.id) && k.index === d.index && k.text && (k.text.startsWith(`${d.text} `) || d.text.startsWith(`${k.text} `)))
        : null);
    if (!found) return null;
    used.add(found.id);
    return found.id;
  });
  return { dropMovements, mapped };
}

// Fold a duplicate work into another. Matching passes require every
// movement to line up; an admin's merge (`addMissing`) moves the movements
// the kept work lacks onto it, at the end, and reports them in `added`.
// A work MusicBrainz shows to be another entry for `keep`'s piece (its
// translation) folds into it, when matching
// made both and no one edited either, and the movements line up. A
// translation's movements the original lacks (an excerpt the Library's
// highlights left out) are added to it, as an admin's merge adds them.
// False otherwise: the duplicate review stays for an admin.
export function mergeIntoOriginal(catalogue, keep, drop, actor, { addMissing = false } = {}) {
  const auto = (id) => {
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    return (
      Boolean(catalogue.db.prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id)) &&
      !hasManualEdits(catalogue, ids)
    );
  };
  if (keep === drop || !auto(keep) || !auto(drop)) return false;
  return Boolean(mergeWork(catalogue, keep, drop, actor, { addMissing }));
}

// Tracks put in a work by hand (Set classical work…) stay in a work of that
// name, whatever their titles or their album's other tracks say.
export const byHand = (evidence) => Boolean((typeof evidence === "string" ? JSON.parse(evidence) : evidence)?.hints?.manualWork);
export function apartByHand(catalogue, a, b) {
  const held = catalogue.db.prepare(
    `SELECT 1 FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id
     WHERE r.work_id IN (?,?) AND json_extract(t.evidence,'$.hints.manualWork') LIMIT 1`,
  );
  if (!held.get(a, b)) return false;
  const [one, two] = [a, b].map((id) => String(resolvedName(catalogue, id, "title") || ""));
  return words(one) !== words(two) && !sameCatalogue(one, two);
}

export function mergeWork(catalogue, keep, drop, actor, { addMissing = false, loose = false, mapping = mergeMapping(catalogue, keep, drop, addMissing, loose) } = {}) {
  if (!mapping || apartByHand(catalogue, keep, drop)) return false;
  const map = new Map(mapping.dropMovements.map((m, i) => [m.id, mapping.mapped[i]]));
  const added = [];
  const db = catalogue.db;
  db.prepare("UPDATE relation SET target_id=? WHERE kind='performance_work' AND target_id=?").run(keep, drop);
  db.prepare("UPDATE OR IGNORE relation SET target_id=? WHERE kind='collection_member' AND target_id=?").run(keep, drop);
  db.prepare("DELETE FROM relation WHERE kind='collection_member' AND target_id=?").run(drop);
  db.prepare("UPDATE realization SET work_id=? WHERE work_id=?").run(keep, drop);
  for (const [from, to] of map) {
    if (!to && !addMissing) {
      // Recorded on no movement of the kept work: the tracks keep their
      // own titles.
      db.prepare("UPDATE realization_item SET movement_id=NULL WHERE movement_id=?").run(from);
      db.prepare("UPDATE recording_content SET movement_id=NULL WHERE movement_id=?").run(from);
      db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), from);
      continue;
    }
    if (!to) {
      // The kept work has no such movement: this one joins it, last.
      const position = db.prepare("SELECT coalesce(max(position),0)+1 AS n FROM relation WHERE kind='movement' AND source_id=?").get(keep).n;
      db.prepare("UPDATE relation SET source_id=?,position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(keep, position, drop, from);
      added.push(from);
      continue;
    }
    db.prepare("UPDATE realization_item SET movement_id=? WHERE movement_id=?").run(to, from);
    db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id=?").run(to, from);
    transferIdentities(db, to, from);
    db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), from);
  }
  db.prepare("DELETE FROM relation WHERE kind='movement' AND source_id=?").run(drop);
  // A merge keeps the chosen work's composer identity. Other roles
  // still move; a work without a composer inherits all dropped composers.
  const keepComposers = addMissing && db.prepare("SELECT 1 FROM credit WHERE target_id=? AND role='composer' AND state='active' LIMIT 1").get(keep);
  for (const credit of db.prepare("SELECT * FROM credit WHERE target_id=?").all(drop)) {
    if (keepComposers && credit.role === "composer") {
      db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
      continue;
    }
    const duplicate = db
      .prepare("SELECT id,state FROM credit WHERE target_id=? AND contributor_id=? AND role=? AND instrument IS ?")
      .get(keep, credit.contributor_id, credit.role, credit.instrument);
    if (duplicate) {
      keepActiveCredit(db, duplicate, credit);
      db.prepare("DELETE FROM credit WHERE id=?").run(credit.id);
    } else db.prepare("UPDATE credit SET target_id=? WHERE id=?").run(keep, credit.id);
  }
  // A user who liked or picked either work keeps that on the merged work. The
  // kept work's own pick wins; the dropped work's pick is now one of its realizations.
  for (const state of db.prepare("SELECT * FROM user_work_state WHERE work_id=?").all(drop)) {
    const kept = db.prepare("SELECT * FROM user_work_state WHERE user_id=? AND work_id=?").get(state.user_id, keep);
    if (!kept) db.prepare("UPDATE user_work_state SET work_id=? WHERE user_id=? AND work_id=?").run(keep, state.user_id, drop);
    else {
      db.prepare("UPDATE user_work_state SET favourite=?,picked_realization_id=?,updated_at=? WHERE user_id=? AND work_id=?").run(
        kept.favourite || state.favourite ? 1 : 0,
        kept.picked_realization_id || state.picked_realization_id,
        Math.max(kept.updated_at, state.updated_at),
        state.user_id,
        keep,
      );
      db.prepare("DELETE FROM user_work_state WHERE user_id=? AND work_id=?").run(state.user_id, drop);
    }
  }
  db.prepare("UPDATE OR IGNORE admin_work_pick SET work_id=? WHERE work_id=?").run(keep, drop);
  db.prepare("DELETE FROM admin_work_pick WHERE work_id=?").run(drop);
  transferIdentities(db, keep, drop);
  db.prepare("UPDATE entity SET deleted_at=?,updated_at=? WHERE id=?").run(Date.now(), Date.now(), drop);
  catalogue.audit("work.merge", drop, { into: keep, ...(added.length && { addedMovements: added }) }, actor);
  // The kept work changed too: a page opened on it before the merge is stale.
  catalogue.audit("work.merge-into", keep, { from: drop }, actor);
  return addMissing ? { added } : true;
}

function verifiedIdentities(catalogue, entity, kind) {
  return new Set(
    catalogue.db
      .prepare("SELECT provider,record_id FROM external_identity WHERE entity_id=? AND record_kind=? AND provider!='embedded-tags' AND state='active'")
      .all(entity, kind)
      .map((row) => JSON.stringify([row.provider, row.record_id])),
  );
}
const distinctIdentities = (a, b) => a.size > 0 && b.size > 0 && ![...a].some((id) => b.has(id));
export function compatibleAutoWorks(catalogue, a, b) {
  // Matching names cannot override distinct verified work or composer identities.
  if (distinctIdentities(verifiedIdentities(catalogue, a, "work"), verifiedIdentities(catalogue, b, "work"))) return false;
  const composers = (work) => {
    const identities = new Map();
    for (const { contributor_id: person } of catalogue.db.prepare("SELECT contributor_id FROM credit WHERE target_id=? AND role='composer' AND state='active'").all(work)) {
      const name = words(resolvedName(catalogue, person, "name"));
      identities.set(name, new Set([...(identities.get(name) || []), ...verifiedIdentities(catalogue, person, "artist")]));
    }
    return identities;
  };
  const other = composers(b);
  return ![...composers(a)].some(([name, ids]) => distinctIdentities(ids, other.get(name) || new Set()));
}
// Duplicate-work questions earlier versions asked: no page answers them, and
// the rules below now decide each pair (different MusicBrainz works, "Aida"
// and its English-lyrics edition, stay apart; the same work merges).
function settleDistinctWorkReviews(catalogue, actor) {
  const db = catalogue.db;
  for (const review of db
    .prepare("SELECT id,target_id FROM review_item WHERE kind='identity' AND status='open' AND json_extract(evidence,'$.reason')='duplicate-work'")
    .all()) {
    db.prepare("UPDATE review_item SET status='resolved' WHERE id=?").run(review.id);
    catalogue.audit("review.auto_resolve", review.target_id, { review: review.id, reason: "decided-by-rule" }, actor);
  }
}

// One work under its title and under that title with a subtitle in
// brackets ("Catfish Row" and "Catfish Row (Suite from "Porgy and Bess")"),
// two albums' copies: merged when matching made both, nobody edited either,
// and every movement of the one lines up with the other's. Brackets naming
// a version, arrangement, edition or year name another piece, and stay.
const OTHER_PIECE = /\d|version|fassung|rev|arr|transcr|orch|edition|ed\.|for\s|pour\s|f[üu]r\s/i;
function mergeSubtitledWorks(catalogue, actor) {
  const db = catalogue.db;
  const groups = new Map();
  const titles = namesOfAll(catalogue, "work", "title");
  const BRACKET = /^(.*\S)\s*\(([^()]*)\)\s*$/;
  // Only a title some other work has with a bracket after it can have a twin.
  const bracketed = new Set();
  for (const title of titles.values()) {
    const bracket = typeof title === "string" && !/\d/.test(title) && title.match(BRACKET);
    if (bracket) bracketed.add(words(bracket[1]));
  }
  if (!bracketed.size) return 0;
  for (const { id } of db
    .prepare("SELECT DISTINCT e.id FROM entity e JOIN external_identity x ON x.entity_id=e.id AND x.record_kind='album-work' WHERE e.kind='work' AND e.deleted_at IS NULL")
    .all()) {
    const title = titles.get(id);
    if (typeof title !== "string" || /\d/.test(title)) continue;
    const bracket = title.match(BRACKET);
    if (!bracketed.has(words(bracket ? bracket[1] : title))) continue;
    const composers = composerNames(catalogue, id);
    if (!composers.length) continue;
    if (bracket && OTHER_PIECE.test(bracket[2])) continue;
    const key = workKey(bracket ? bracket[1] : title, composers);
    groups.set(key, [...(groups.get(key) || []), { id, subtitled: Boolean(bracket) }]);
  }
  const movementCount = (id) => workMovements(catalogue, id).length;
  const recordings = (id) => db.prepare("SELECT count(*) AS n FROM realization WHERE work_id=?").get(id).n;
  const auto = (id) => {
    const ids = [id, ...workMovements(catalogue, id).map((m) => m.id)];
    return !hasManualEdits(catalogue, ids);
  };
  let merged = 0;
  for (const entries of groups.values()) {
    if (entries.length < 2 || !entries.some((entry) => entry.subtitled) || !entries.some((entry) => !entry.subtitled)) continue;
    const ids = entries.map((entry) => entry.id).sort((a, b) => movementCount(b) - movementCount(a) || recordings(b) - recordings(a));
    const keep = ids[0];
    if (!movementCount(keep) || !auto(keep)) continue;
    for (const id of ids.slice(1))
      if (
        movementCount(id) &&
        auto(id) &&
        compatibleAutoWorks(catalogue, keep, id) &&
        mergeMapping(catalogue, keep, id, false, true)?.mapped.every(Boolean) &&
        mergeWork(catalogue, keep, id, actor, { loose: true })
      )
        merged++;
  }
  return merged;
}
function mergeTwinWorks(catalogue, albumId, actor) {
  const db = catalogue.db;
  const people = new Map();
  // After one album's match, the works of the composers it holds.
  const here = `AND c.contributor_id IN (SELECT o.contributor_id FROM track_link t CROSS JOIN segment s ON s.track_link_id=t.id CROSS JOIN realization_item i ON i.segment_id=s.id
    CROSS JOIN realization r ON r.id=i.realization_id CROSS JOIN credit o ON o.target_id=r.work_id AND o.role='composer' AND o.state='active'
    WHERE t.state='active' AND CAST(json_extract(t.evidence,'$.albumId') AS TEXT)=?)`;
  for (const { id, person } of prepareOnce(
    db,
    `SELECT e.id,c.contributor_id AS person FROM entity e JOIN credit c ON c.target_id=e.id AND c.role='composer' AND c.state='active'
     WHERE e.kind='work' AND e.deleted_at IS NULL AND EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=e.id AND x.record_kind='album-work') ${albumId == null ? "" : here} ORDER BY e.created_at,e.id,person`,
  ).all(...(albumId == null ? [] : [String(albumId)])))
    people.set(id, [...(people.get(id) || []), person]);
  const works = [...people].flatMap(([id, by]) => {
    const title = resolvedName(catalogue, id, "title");
    if (typeof title !== "string") return [];
    const composers = composerNames(catalogue, id);
    const twin = twinName(title);
    const familiar = familiarName(twin.name, composers);
    return [{ id, by: by.join(), title, arranged: numberedByAnother(title, composers), ...twin, spelled: twin.name, ...(familiar && { familiar, name: familiar, distinctive: true, parts: "" }) }];
  });
  const movementsOf = new Map();
  const movements = (id) => movementsOf.get(id) || movementsOf.set(id, workMovements(catalogue, id)).get(id);
  const named = (movement) => movement.text.split(" ").filter((word) => !/^(?:in|the|\d+)$/.test(word));
  // Every movement of the shorter list by its name in the longer, in number.
  const aligned = (a, b) => {
    const [few, many] = [movements(a.id), movements(b.id)].sort((x, y) => x.length - y.length);
    const fits = [
      (m, other) => m.text === other.text,
      (m, other) => ` ${other.text} `.startsWith(` ${m.text} `) || ` ${m.text} `.startsWith(` ${other.text} `),
      (m, other) => sharesWord(m.title, other.title),
    ];
    const matches = few.map((m) => {
      const near = many.filter((other) => m.text && other.text && (m.index == null || other.index == null || m.index === other.index));
      return fits.map((fit) => near.find((other) => fit(m, other))).find(Boolean);
    });
    const exact = few.reduce((sum, m, i) => sum + (matches[i] && matches[i].text.startsWith(m.text.split(" ").slice(0, 3).join(" ")) ? named(m).length : 0), 0);
    // Movements with names of their own ("Nuages"), not tempos.
    const own = few.filter((m, i) => matches[i] && m.text.split(" ").some((word) => word.length > 3 && !FORM_WORD.test(word) && !BARE_TEMPO.test(word) && !/^(?:molto|assai|troppo|moto|brio|agitato|espressivo|poco|quasi|tempo)$/.test(word) && ` ${matches[i].text} `.includes(` ${word} `))).length;
    return { all: matches.every(Boolean) && new Set(matches).size === few.length, count: few.length, same: few.length === many.length, exact, own };
  };
  const twins = (a, b) => {
    if (a.bracket && b.bracket && a.bracket !== b.bracket) return false;
    // A transcription still under the original's composer is not the original.
    if (a.arranged !== b.arranged) return false;
    // "Pictures at an Exhibition (Orch. M. Ravel)" is the "Pictures at an
    // Exhibition" of a Library where only orchestras play it.
    if (orchestrated(a, b) || orchestrated(b, a)) return true;
    // Read from the titles, before their movements are compared: most pairs
    // end here.
    if (a.key && b.key && a.key.replace(/ major$/, "") !== b.key.replace(/ major$/, "")) return false;
    const shared = [...a.numbers].filter(([system]) => b.numbers.has(system));
    if (shared.some(([system, number]) => b.numbers.get(system) !== number)) return false;
    if (ARRANGEMENT.test(a.title) !== ARRANGEMENT.test(b.title) || !sameArranger(a.title, b.title)) return false;
    const lines = aligned(a, b);
    // "Préludes" with Book 1's twelve, by name, is Book 1.
    const book = lines.all && lines.same && lines.own > 2;
    const parts = (work) => (book ? work.parts.replace(/\b(?:book|livre|heft|volume|vol)\b/g, "").trim() : work.parts);
    if (parts(a) !== parts(b)) return false;
    // "The Carnival of the Animals" and "Le Carnaval des animaux".
    if (a.familiar && a.familiar === b.familiar && a.spelled !== b.spelled) return true;
    // "Lincoln Portrait" and "Lincoln Portraits".
    if (a.name !== b.name && a.distinctive && b.distinctive && a.name.includes(" ") && a.name.replace(/s$/, "") === b.name.replace(/s$/, "")) return lines.count === 0;
    // The same number, and a name in common.
    if (shared.length) return a.name === b.name || (sharesWord(a.name, b.name) && (lines.count === 0 || lines.all || lines.count > 2));
    // Lesure numbered Debussy's works twice, L. and later CD: one catalogue.
    const renumbered = (x, y) => x.numbers.has("l") && !x.numbers.has("cd") && y.numbers.has("cd");
    if (a.name === b.name && (a.distinctive ? a.numbers.size + b.numbers.size + lines.count > 0 || a.name.includes(" ") : lines.own > 0 || renumbered(a, b) || renumbered(b, a))) return lines.all;
    const [short, long] = [a.name, b.name].sort((x, y) => x.length - y.length);
    return Boolean(short) && ` ${long} `.includes(` ${short} `) && lines.all && lines.count > 1 && (lines.exact > 5 || book);
  };
  const auto = (id) => {
    const ids = [id, ...movements(id).map((m) => m.id)];
    return !hasManualEdits(catalogue, ids);
  };
  const artistsOf = prepareOnce(
    db,
    `SELECT DISTINCT json_extract(t.evidence,'$.hints.artist') AS name FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state='active' AND (SELECT count(*) FROM realization_item o WHERE o.realization_id=r.id)>1`,
  );
  const ORCHESTRATED = /\s*\((?:orch\.|orchestrated)[^()]*\)\s*$/i;
  const orchestrated = (version, plain) => {
    if (!ORCHESTRATED.test(version.title) || ARRANGEMENT.test(plain.title) || words(version.title.replace(ORCHESTRATED, "")) !== words(plain.title)) return false;
    // Whole recordings: an excerpt's tag may name the conductor alone.
    const artists = artistsOf.all(plain.id);
    return artists.length > 0 && artists.every((row) => ENSEMBLE.test(row.name || ""));
  };
  // MusicBrainz can hold a work twice (Rachmaninoff's Second beside a "catch-all
  // for arrangements" of it), its movements parts of both: two verified works
  // with the same numbers and name, and a movement in common, are one.
  const parts = prepareOnce(
    db,
    `SELECT DISTINCT json_extract(t.evidence,'$.hints.workId') AS id FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND i.movement_id IS NOT NULL`,
  );
  const sameWork = (a, b) => {
    if (!a.numbers.size || a.name !== b.name || JSON.stringify([...a.numbers]) !== JSON.stringify([...b.numbers])) return false;
    // Vocalise, op. 34 no. 14, and its composer's orchestration, one title: a
    // listener has two copies of one work.
    if (words(a.title) === words(b.title) && [...a.numbers.values()].some((number) => number.includes(":"))) return true;
    const held = new Set(parts.all(a.id).map((row) => row.id).filter(Boolean));
    return parts.all(b.id).some((row) => held.has(row.id));
  };
  // A list that numbers each movement once is better than one that divides them.
  const plainList = (id) => {
    const numbers = movements(id).map((m) => m.index);
    return numbers.length > 1 && numbers.every(Boolean) && new Set(numbers).size === numbers.length;
  };
  const live = prepareOnce(db, "SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL");
  let merged = 0;
  for (const all of Map.groupBy(works, (work) => work.by).values()) {
    if (all.length < 2) continue;
    // Only works sharing a number or a word of their names are compared.
    const near = new Map();
    for (const work of all)
      for (const token of new Set([...[...work.numbers].map((pair) => pair.join(":")), work.name, ...work.name.split(" ").filter((word) => word.length > 3)]))
        near.set(token, [...(near.get(token) || []), work]);
    const pairs = new Map();
    for (const group of near.values())
      if (group.length > 1 && group.length < 60)
        group.forEach((a, i) => group.slice(i + 1).forEach((b) => {
          const key = `${a.id}|${b.id}`;
          if (!pairs.has(key)) pairs.set(key, twins(a, b) ? [a, b] : null);
        }));
    const found = [...pairs.values()].filter(Boolean);
    if (!found.length) continue;
    const like = new Map();
    for (const [a, b] of found) for (const [x, y] of [[a, b], [b, a]]) like.set(x, new Set([...(like.get(x) || []), y]));
    const done = new Set();
    for (const start of like.keys()) {
      if (done.has(start)) continue;
      const family = new Set([start]);
      for (const work of family) for (const other of like.get(work)) family.add(other);
      for (const work of family) done.add(work);
      // Two of them numbered apart: which of the two the rest are isn't known.
      const numbers = new Map();
      for (const work of family) for (const [system, number] of work.numbers) numbers.set(system, new Set([...(numbers.get(system) || []), number]));
      if ([...numbers.values()].some((held) => held.size > 1) || new Set([...family].map((work) => work.bracket).filter(Boolean)).size > 1) continue;
      const verified = (id) => verifiedIdentities(catalogue, id, "work").size;
      const divided = [...family].some((work) => plainList(work.id) && !listHasGaps(movements(work.id)));
      const [keep, ...rest] = [...family].sort((a, b) => (divided ? plainList(b.id) - plainList(a.id) : 0) || movements(b.id).length - movements(a.id).length || verified(b.id) - verified(a.id) || b.numbers.size - a.numbers.size || all.indexOf(a) - all.indexOf(b));
      if (!auto(keep.id)) continue;
      const before = merged;
      for (const other of rest) {
        const { id } = other;
        if (auto(id) && (compatibleAutoWorks(catalogue, keep.id, id) || sameWork(keep, other)) && ((keep.familiar && keep.spelled !== other.spelled) || orchestrated(keep, other) || orchestrated(other, keep) ? joinWhole(catalogue, keep.id, id, actor) : mergeWork(catalogue, keep.id, id, actor, { loose: true }))) merged++;
      }
      // Named by the title that says which work it is.
      const [numbered] = rest
        .filter((work) => work.numbers.size && !live.get(work.id) && (!keep.numbers.size || (!keep.key && work.key) || (keep.numbers.has("cd") && work.numbers.has("l"))))
        .sort((a, b) => b.numbers.size - a.numbers.size);
      if (merged > before && numbered) new Metadata(catalogue).derived(keep.id, "title", numbered.title);
    }
  }
  const joined = joinSetPieces(catalogue, works, { movements, auto }, actor);
  return merged + joined + joinSameMusic(catalogue, works, { auto }, actor);
}

// Two entries of one work whose movements are named in two languages, or of
// which each has some the other lacks: paired by MusicBrainz work, name or
// number, and the rest added in the order of their numbers.
function joinWhole(catalogue, keep, drop, actor, leaves = new Map()) {
  const db = catalogue.db;
  const [kept, dropMovements] = [workMovements(catalogue, keep), workMovements(catalogue, drop)];
  const squashed = (movement) => movement.text.replace(/ /g, "");
  const number = (movement) => movement.index ?? pieceNo(movement.title);
  const found = new Map();
  // The surest way first, over all of them, so a number two movements share
  // ("VIII. Catacombae", "VIII. Con mortuis") goes to the one it names.
  for (const fits of [
    (m, other) => leaves.has(m.id) && leaves.get(m.id) === leaves.get(other.id),
    (m, other) => m.text && squashed(m) === squashed(other) && (number(m) == null || number(other) == null || number(m) === number(other)),
    (m, other) => number(m) === number(other) && sharesWord(m.text, other.text),
    (m, other) => number(m) != null && number(m) === number(other),
    (m, other) => sharesWord(m.text.replace(/ [ivx]+$/, ""), other.text),
  ])
    for (const m of dropMovements) {
      const other = !found.has(m.id) && kept.find((one) => ![...found.values()].includes(one.id) && fits(m, one));
      if (other) found.set(m.id, other.id);
    }
  const mapped = dropMovements.map((m) => found.get(m.id) ?? null);
  // Its other name still finds it, in a search and for the next album.
  const [title, other] = [keep, drop].map((id) => String(resolvedName(catalogue, id, "title") || ""));
  const names = [keep, drop].flatMap((id) => resolvedName(catalogue, id, "aliases") || []);
  if (!mergeWork(catalogue, keep, drop, actor, { addMissing: true, mapping: { dropMovements, mapped } })) return false;
  if (words(other) !== words(title)) new Metadata(catalogue).derived(keep, "aliases", [...new Set([...names, other])].filter((name) => name !== title));
  const all = workMovements(catalogue, keep);
  if (mapped.includes(null) && all.every((movement) => number(movement) != null)) {
    db.prepare("UPDATE relation SET position=position+4000000 WHERE kind='movement' AND source_id=?").run(keep);
    all.sort((a, b) => number(a) - number(b)).forEach((movement, i) => db.prepare("UPDATE relation SET position=? WHERE kind='movement' AND source_id=? AND target_id=?").run(i + 1, keep, movement.id));
  }
  return true;
}

// One work under two titles that nothing in the titles joins, though the
// files say it is one:
// - every track of the one is, by MusicBrainz's work IDs, music the other has
//   too: "Cinq Morceaux de fantaisie, op. 3 no. 1" and the set's first piece;
// - one album heads both alike, with a number, and tags the WORK of only some:
//   the last variations of "Ah, vous dirai-je, maman", Wf 12/2;
// - a symphony or requiem someone completed, credited to the two of them on one
//   album and to its composer on another (Mahler's Tenth).
function joinSameMusic(catalogue, works, { auto }, actor) {
  const db = catalogue.db;
  const tracksOf = prepareOnce(
    db,
    `SELECT i.id AS item,i.segment_id AS segment,i.movement_id AS movement,json_extract(t.evidence,'$.albumId') AS album,json_extract(t.evidence,'$.hints.title') AS title,
       json_extract(t.evidence,'$.hints.composer') AS composer,json_extract(t.evidence,'$.hints.workId') AS leaf
     FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id
     WHERE r.work_id=? AND t.state='active'`,
  );
  const live = prepareOnce(db, "SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL");
  const composersIn = prepareOnce(db, "SELECT contributor_id AS id FROM credit WHERE target_id=? AND role='composer' AND state='active' ORDER BY position");
  const left = works.filter((work) => live.get(work.id));
  const tracks = new Map(left.map((work) => [work.id, tracksOf.all(work.id)]));
  const authors = new Map(left.map((work) => [work.id, composersIn.all(work.id).map((row) => row.id)]));
  const headOf = ({ title, composer }) => {
    const head = splitTitle(withoutComposer(title || "", composer ? JSON.parse(composer) : [])).head || "";
    return /\d/.test(head) ? words(head) : "";
  };
  const holding = new Map();
  for (const work of left)
    for (const token of new Set(tracks.get(work.id).flatMap((track) => [track.leaf, headOf(track) && `${track.album}|${headOf(track)}`]).filter(Boolean)))
      holding.set(token, [...(holding.get(token) || []), work]);
  // A piece and its set share the set's number ("op. 3 no. 1", "op. 3").
  const base = (number) => number.split(":")[0];
  const alike = (a, b) =>
    a.arranged === b.arranged &&
    a.parts === b.parts &&
    ARRANGEMENT.test(a.title) === ARRANGEMENT.test(b.title) &&
    sameArranger(a.title, b.title) &&
    !(a.bracket && b.bracket && a.bracket !== b.bracket) &&
    [...a.numbers].every(([system, number]) => {
      const other = b.numbers.get(system);
      return !other || other === number || (base(other) === base(number) && (!other.includes(":") || !number.includes(":")));
    });
  const sameLeaves = (a, b) => {
    const has = new Set(tracks.get(b.id).map((track) => track.leaf));
    const own = tracks.get(a.id);
    return own.length > 0 && own.every((track) => track.leaf && has.has(track.leaf));
  };
  const sameHeads = (a, b) => {
    const [own, others] = [tracks.get(a.id), tracks.get(b.id)];
    const heads = new Set([...own, ...others].map((track) => `${track.album}|${headOf(track)}`));
    const names = new Set(others.map((track) => words(track.title)));
    return own.length > 0 && others.length > 0 && heads.size === 1 && Boolean(headOf(own[0])) && own.every((track) => !names.has(words(track.title)));
  };
  const completed = (a, b) =>
    authors.get(a.id).length > 1 && authors.get(b.id).length === 1 && authors.get(a.id)[0] === authors.get(b.id)[0] && /^(?:symphon|sinfoni|requiem)/.test(a.name) && titleKey(a.title) === titleKey(b.title) && /\d|requiem/.test(titleKey(a.title));
  let joined = 0;
  const join = (keep, drop) => {
    if (!live.get(keep.id) || !live.get(drop.id) || !auto(keep.id) || !auto(drop.id) || !compatibleAutoWorks(catalogue, keep.id, drop.id)) return false;
    const leaves = new Map([keep, drop].flatMap((work) => tracks.get(work.id).filter((track) => track.movement && track.leaf).map((track) => [track.movement, track.leaf])));
    const byLeaf = new Map(tracks.get(keep.id).filter((track) => track.movement && track.leaf).map((track) => [track.leaf, track.movement]));
    if (!joinWhole(catalogue, keep.id, drop.id, actor, leaves)) return false;
    // A piece on its own takes its place among the set's.
    for (const track of tracks.get(drop.id)) {
      const movement = !track.movement && byLeaf.get(track.leaf);
      if (!movement) continue;
      db.prepare("UPDATE realization_item SET movement_id=? WHERE id=?").run(movement, track.item);
      db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(movement, track.segment);
    }
    tracks.set(keep.id, tracksOf.all(keep.id));
    return Boolean(++joined);
  };
  for (const work of left) {
    if (!live.get(work.id)) continue;
    const near = [...new Set(tracks.get(work.id).flatMap((track) => [track.leaf, `${track.album}|${headOf(track)}`]).flatMap((token) => holding.get(token) || []))];
    const found = near.filter((other) => other !== work && other.by === work.by && live.get(other.id) && alike(work, other) && (sameLeaves(work, other) || sameHeads(work, other)));
    if (found.length === 1) {
      const [other] = found;
      // Kept: the one with more movements, more recordings, a fuller title.
      const size = (one) => [workMovements(catalogue, one.id).length, tracks.get(one.id).length, one.numbers.size, one.title.length];
      const [a, b] = [size(other), size(work)];
      const at = a.findIndex((n, i) => n !== b[i]);
      if (at >= 0 && b[at] > a[at] && (sameLeaves(other, work) || sameHeads(other, work))) join(work, other);
      else join(other, work);
    }
  }
  for (const work of left.filter((one) => authors.get(one.id).length > 1 && live.get(one.id))) {
    const found = left.filter((other) => live.get(other.id) && completed(work, other) && alike(work, other));
    if (found.length === 1) join(found[0], work);
  }
  return joined;
}

// One piece an album titles with its set's name and number, "4 Impromptus,
// D. 899 no. 3 in G-flat major: Andante", is that piece of the set the Library
// has, not a work of its own.
function joinSetPieces(catalogue, works, { movements, auto }, actor) {
  const db = catalogue.db;
  const live = prepareOnce(db, "SELECT 1 FROM entity WHERE id=? AND deleted_at IS NULL");
  const tagged = prepareOnce(
    db,
    `SELECT json_extract(t.evidence,'$.hints.work') AS work FROM realization r CROSS JOIN realization_item i ON i.realization_id=r.id
     CROSS JOIN segment s ON s.id=i.segment_id CROSS JOIN track_link t ON t.id=s.track_link_id WHERE r.work_id=? AND t.state='active' AND work!=''`,
  );
  let joined = 0;
  for (const piece of works) {
    if (movements(piece.id).length > 1 || !live.get(piece.id) || ARRANGEMENT.test(piece.title)) continue;
    const [system, number] = [...piece.numbers].find(([, value]) => /^\d+[a-z]*:\d+$/.test(value)) || [];
    const [base, place] = number?.split(":") || [];
    const others = works.filter((work) => work.by === piece.by && work !== piece && work.arranged === piece.arranged && live.get(work.id));
    const listed = system && /^\d+\s+\p{L}/u.test(piece.title);
    // "Candide (Overture)" is Candide's overture.
    const [, name, part] = piece.title.match(/^(.*\S)\s*\(([^()]*)\)\s*$/) || [];
    const placed = (set) => {
      if (listed && set.name === piece.name && set.numbers.get(system) === base && movements(set.id).length > 1)
        return movements(set.id).filter((m) => movementPiece(m, catalogueSubject(set.title)) === Number(place));
      // "Lullaby, Op. 16 No. 1" is No. 1 of the 6 Songs, op. 16, whatever
      // either calls it: a piece numbered so, not a sonata's first movement,
      // nor one whose WORK tag has another number (an orchestral version). One
      // named by its form alone, nickname or not ("Nocturne, Op. 9 No. 2", the
      // "Revolutionary" Étude), is a work of its own.
      if (system && twinName(piece.title.replace(/["“][^"”]*["”]/g, " ")).distinctive && !tagged.all(piece.id).some((row) => provablyDifferent(catalogueSubject(row.work), catalogueSubject(set.title))) && set.numbers.get(system) === base && !ARRANGEMENT.test(set.title)) return movements(set.id).filter((m) => pieceNo(m.title) === Number(place));
      if (part && words(name) === words(set.title)) return movements(set.id).filter((m) => m.text && m.text === words(part));
      return [];
    };
    const sets = others.map((set) => ({ set, own: placed(set) })).filter(({ own }) => own.length);
    if (sets.length !== 1) continue;
    const [{ set, own }] = sets;
    if (own.length !== 1 || !auto(set.id) || !auto(piece.id)) continue;
    // The piece's MusicBrainz work isn't the set's.
    db.prepare("UPDATE external_identity SET state='stale' WHERE entity_id=? AND record_kind='work'").run(piece.id);
    const whole = db.prepare("SELECT i.id,s.id AS segment FROM realization_item i JOIN realization r ON r.id=i.realization_id JOIN segment s ON s.id=i.segment_id WHERE r.work_id=? AND i.movement_id IS NULL").all(piece.id);
    const dropMovements = movements(piece.id);
    if (!mergeWork(catalogue, set.id, piece.id, actor, { mapping: { dropMovements, mapped: dropMovements.map(() => own[0].id) } })) continue;
    for (const item of whole) {
      db.prepare("UPDATE realization_item SET movement_id=? WHERE id=?").run(own[0].id, item.id);
      db.prepare("UPDATE recording_content SET movement_id=? WHERE movement_id IS NULL AND id IN (SELECT content_id FROM segment_content WHERE segment_id=?)").run(own[0].id, item.segment);
    }
    joined++;
  }
  return joined;
}

// Repairs catalogues built by the per-album grouping rule: same-named composers
// and same works that were created once per album. Only auto-created entities
// without manual edits are merged; anything else is kept apart.
export function mergeDuplicateAutoWorks(catalogue, { actor = null, albumId = null } = {}) {
  return transaction(catalogue.db, () => {
    settleDistinctWorkReviews(catalogue, actor);
    let index = catalogueIndex(catalogue);
    const people = mergeDuplicateComposers(catalogue, index, actor);
    if (people) index = catalogueIndex(catalogue);
    let works = 0;
    for (const [key, ids] of index.works) {
      if (ids.length < 2) continue;
      // Same composers and a title with no number ("Prelude", "Ave Maria")
      // can be two pieces: kept apart. A catalogue number, or a title with a
      // number of its own ("Symphony No. 5", "Z. 629"), is identity.
      if (!/\d/.test(JSON.parse(key)[1])) continue;
      const hasAlbumWork = (id) => catalogue.db
        .prepare("SELECT 1 FROM external_identity WHERE entity_id=? AND record_kind='album-work'").get(id);
      const auto = (id) =>
        hasAlbumWork(id) &&
        !hasManualEdits(catalogue, [id, ...workMovements(catalogue, id).map((m) => m.id)]);
      // An edited work is kept; else the one with most movements, so a work
      // known only from whole-work tracks folds into the one with movements
      // (its tracks stay whole-work recordings) and not the reverse, which
      // the movements could never follow.
      const movementCount = (id) => workMovements(catalogue, id).length;
      const keep = ids.find((id) => !auto(id)) || [...ids].sort((a, b) => movementCount(b) - movementCount(a))[0];
      const severalEdited = ids.filter((id) => !auto(id)).length > 1;
      for (const id of ids.filter((id) => id !== keep))
        // A work made outside automatic album matching is never folded into
        // another work, nor used to absorb an auto-created one.
        if (!hasAlbumWork(keep) || !hasAlbumWork(id) || severalEdited) continue;
        // An arrangement ("version for 2 pianos", "transcr. Pletnev") shares
        // the original's key but is not the original: kept apart.
        else if (arrangement(catalogue, keep) !== arrangement(catalogue, id) || !sameArranger(...[keep, id].map((work) => String(resolvedName(catalogue, work, "title") || "")))) continue;
        // Same title and number, different verified MusicBrainz works or
        // composers: different works, kept apart without asking.
        else if (!compatibleAutoWorks(catalogue, keep, id)) continue;
        // Movements that don't line up ("Act I, 8. Danse des coupes" in a
        // selection, "No. 8 Goblet Dance" in the whole ballet) are recordings
        // of the work on no movement, under their own titles.
        else if (mergeWork(catalogue, keep, id, actor, { loose: true })) works++;
    }
    works += mergeSubtitledWorks(catalogue, actor);
    works += mergeTwinWorks(catalogue, albumId, actor);
    return { people, works };
  });
}
