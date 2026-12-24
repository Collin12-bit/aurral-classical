// All SQL runs against classical.sqlite in the plugin's own dataFolder.
export const migrations = [
  {
    version: 1,
    sql: `
CREATE TABLE entity (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN
 ('person','ensemble','work','movement','collection','performance','recording','release')),
 data TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(data)), revision INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE TABLE relation (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES entity(id),
 target_id TEXT NOT NULL REFERENCES entity(id), position INTEGER NOT NULL DEFAULT 1 CHECK(position>0),
 occurrence INTEGER NOT NULL DEFAULT 1 CHECK(occurrence>0), data TEXT NOT NULL CHECK(json_valid(data)),
 UNIQUE(kind,source_id,target_id,occurrence), UNIQUE(kind,source_id,position)
);
CREATE TABLE credit (
 id TEXT PRIMARY KEY, target_id TEXT NOT NULL REFERENCES entity(id),
 contributor_id TEXT NOT NULL REFERENCES entity(id), role TEXT NOT NULL,
 instrument TEXT, position INTEGER NOT NULL CHECK(position>0), assertion_id TEXT REFERENCES assertion(id),
 UNIQUE(target_id,contributor_id,role,instrument)
);
CREATE TABLE external_identity (
 entity_id TEXT NOT NULL REFERENCES entity(id), provider TEXT NOT NULL, record_kind TEXT NOT NULL,
 record_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','stale','deleted','conflict')),
 evidence TEXT NOT NULL CHECK(json_valid(evidence)), PRIMARY KEY(entity_id,provider,record_kind,record_id)
);
CREATE UNIQUE INDEX external_identity_active ON external_identity(provider,record_kind,record_id) WHERE state='active';
CREATE TABLE alias (
 id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entity(id), text TEXT NOT NULL,
 normalized TEXT NOT NULL, language TEXT, kind TEXT NOT NULL, assertion_id TEXT REFERENCES assertion(id)
);
CREATE TABLE catalogue_number (
 id TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entity(id), system TEXT NOT NULL,
 display TEXT NOT NULL, normalized TEXT NOT NULL, assertion_id TEXT REFERENCES assertion(id)
);
CREATE TABLE core_instance (id TEXT PRIMARY KEY, epoch TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0);
CREATE TABLE track_link (
 id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES core_instance(id), core_id TEXT NOT NULL,
 file_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','missing','review')),
 evidence TEXT NOT NULL CHECK(json_valid(evidence)), revision INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX track_instance ON track_link(instance_id);
CREATE INDEX track_path ON track_link(json_extract(evidence,'$.path'));
CREATE INDEX track_read_path ON track_link(json_extract(evidence,'$.readPath'));
CREATE INDEX track_real_path ON track_link(json_extract(evidence,'$.observedRealPath'));
CREATE UNIQUE INDEX track_active ON track_link(instance_id,core_id,file_id) WHERE state='active';
CREATE TABLE track_evidence (
 id INTEGER PRIMARY KEY, track_link_id TEXT NOT NULL REFERENCES track_link(id), generation INTEGER NOT NULL,
 evidence TEXT NOT NULL CHECK(json_valid(evidence)), observed_at INTEGER NOT NULL
);
CREATE TABLE release_item (
 id TEXT PRIMARY KEY, release_id TEXT NOT NULL REFERENCES entity(id), disc INTEGER NOT NULL CHECK(disc>0),
 position INTEGER NOT NULL CHECK(position>0), UNIQUE(release_id,disc,position)
);
CREATE TABLE release_item_recording (
 item_id TEXT NOT NULL REFERENCES release_item(id), recording_id TEXT NOT NULL REFERENCES entity(id),
 occurrence INTEGER NOT NULL CHECK(occurrence>0), start_ms INTEGER NOT NULL CHECK(start_ms>=0),
 end_ms INTEGER CHECK(end_ms>start_ms), PRIMARY KEY(item_id,recording_id,occurrence)
);
CREATE TABLE track_release_item (
 track_link_id TEXT NOT NULL REFERENCES track_link(id), item_id TEXT NOT NULL REFERENCES release_item(id),
 PRIMARY KEY(track_link_id,item_id)
);
CREATE TABLE recording_content (
 id TEXT PRIMARY KEY, recording_id TEXT NOT NULL REFERENCES entity(id),
 performance_work_id TEXT NOT NULL REFERENCES relation(id), movement_id TEXT REFERENCES entity(id),
 position INTEGER NOT NULL CHECK(position>0), start_ms INTEGER NOT NULL CHECK(start_ms>=0),
 end_ms INTEGER CHECK(end_ms>start_ms), UNIQUE(recording_id,position)
);
CREATE TABLE segment (
 id TEXT PRIMARY KEY, track_link_id TEXT NOT NULL REFERENCES track_link(id), start_ms INTEGER NOT NULL CHECK(start_ms>=0),
 end_ms INTEGER CHECK(end_ms>start_ms), kind TEXT NOT NULL CHECK(kind IN ('whole','range')),
 CHECK(kind='whole' OR end_ms IS NOT NULL)
);
CREATE TABLE segment_content (
 segment_id TEXT NOT NULL REFERENCES segment(id), content_id TEXT NOT NULL REFERENCES recording_content(id),
 occurrence INTEGER NOT NULL CHECK(occurrence>0), PRIMARY KEY(segment_id,content_id,occurrence)
);
CREATE TABLE realization (
 id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES entity(id), performance_work_id TEXT NOT NULL REFERENCES relation(id),
 label TEXT
);
CREATE TABLE realization_item (
 id TEXT PRIMARY KEY, realization_id TEXT NOT NULL REFERENCES realization(id), movement_id TEXT REFERENCES entity(id),
 segment_id TEXT NOT NULL REFERENCES segment(id), sequence INTEGER NOT NULL CHECK(sequence>0),
 occurrence INTEGER NOT NULL CHECK(occurrence>0), UNIQUE(realization_id,sequence)
);
CREATE TABLE metadata_target (
 id TEXT PRIMARY KEY, entity_id TEXT UNIQUE REFERENCES entity(id), track_link_id TEXT UNIQUE REFERENCES track_link(id),
 album_ref TEXT UNIQUE, CHECK((entity_id IS NOT NULL)+(track_link_id IS NOT NULL)+(album_ref IS NOT NULL)=1)
);
CREATE TABLE field_definition (key TEXT PRIMARY KEY, type TEXT NOT NULL CHECK(type IN ('string','number','array','object','boolean')));
INSERT INTO field_definition VALUES
 ('title','string'),('name','string'),('nickname','string'),('description','string'),('date','string'),
 ('period','string'),('form','string'),('key','string'),('catalogue','array'),('instrumentation','array'),
 ('artistDisplay','string'),('movementNumber','string'),('tempo','string'),('aliases','array');
CREATE TABLE assertion (
 id TEXT PRIMARY KEY, target_id TEXT NOT NULL REFERENCES metadata_target(id), field TEXT NOT NULL REFERENCES field_definition(key),
 value TEXT NOT NULL CHECK(json_valid(value)), source TEXT NOT NULL CHECK(source IN ('manual','provider','derived')),
 provider TEXT, record_id TEXT, state TEXT NOT NULL CHECK(state IN ('active','stale','deleted','conflict','superseded')),
 confidence REAL CHECK(confidence BETWEEN 0 AND 1), actor TEXT, updated_at INTEGER NOT NULL,
 prior_id TEXT REFERENCES assertion(id), CHECK(source!='provider' OR (provider IS NOT NULL AND record_id IS NOT NULL))
);
CREATE INDEX assertion_field ON assertion(target_id,field,updated_at);
CREATE TABLE pinned_override (
 target_id TEXT NOT NULL REFERENCES metadata_target(id), field TEXT NOT NULL REFERENCES field_definition(key),
 assertion_id TEXT NOT NULL REFERENCES assertion(id), actor TEXT NOT NULL, updated_at INTEGER NOT NULL,
 PRIMARY KEY(target_id,field)
);
CREATE TABLE field_resolution (
 target_id TEXT NOT NULL REFERENCES metadata_target(id), field TEXT NOT NULL REFERENCES field_definition(key),
 assertion_id TEXT NOT NULL REFERENCES assertion(id), PRIMARY KEY(target_id,field)
);
CREATE TABLE provider_record (
 provider TEXT NOT NULL, record_id TEXT NOT NULL, target_id TEXT NOT NULL REFERENCES metadata_target(id),
 state TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(provider,record_id,target_id)
);
CREATE TABLE classification (
 target_id TEXT PRIMARY KEY REFERENCES metadata_target(id), state TEXT NOT NULL CHECK(state IN ('classical','not_classical','unsure')),
 pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), score INTEGER NOT NULL, evidence TEXT NOT NULL CHECK(json_valid(evidence)),
 rule_version INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE review_item (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_id TEXT NOT NULL, evidence TEXT NOT NULL CHECK(json_valid(evidence)),
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')), created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX review_open ON review_item(kind,target_id) WHERE status='open';
CREATE TABLE audit_event (
 id INTEGER PRIMARY KEY, actor TEXT, action TEXT NOT NULL, target_id TEXT NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data)), created_at INTEGER NOT NULL
);
CREATE TABLE model_job (
 id TEXT PRIMARY KEY, type TEXT NOT NULL, key TEXT NOT NULL, input TEXT NOT NULL CHECK(json_valid(input)),
 state TEXT NOT NULL CHECK(state IN ('queued','running','retry','done','failed','cancelled')),
 progress TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(progress)), owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 generation INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
 next_run_at INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX job_active ON model_job(key) WHERE state IN ('queued','running','retry');
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE user_work_state (
 user_id INTEGER NOT NULL CHECK(user_id>0), work_id TEXT NOT NULL REFERENCES entity(id),
 favourite INTEGER NOT NULL DEFAULT 0 CHECK(favourite IN (0,1)), picked_realization_id TEXT REFERENCES realization(id),
 updated_at INTEGER NOT NULL, PRIMARY KEY(user_id,work_id)
);
CREATE TABLE admin_work_pick (
 work_id TEXT PRIMARY KEY REFERENCES entity(id), realization_id TEXT NOT NULL REFERENCES realization(id),
 actor_id INTEGER NOT NULL CHECK(actor_id>0), updated_at INTEGER NOT NULL
);
`,
  },
  {
    // Album and work pages look up one album's tracks and walk from tracks
    // to realizations; without these each view scans the whole catalogue.
    version: 3,
    sql: `
CREATE INDEX track_album ON track_link(CAST(json_extract(evidence,'$.albumId') AS TEXT));
CREATE INDEX segment_track ON segment(track_link_id);
CREATE INDEX realization_item_segment ON realization_item(segment_id);
CREATE INDEX relation_target ON relation(kind,target_id);
CREATE INDEX realization_work ON realization(work_id);
`,
  },
  {
    // v0.2. The search index is derived from the catalogue and rebuilt when
    // the catalogue changes; dropping its tables loses nothing. change_set
    // keeps what a merge or deletion removed, so it can be undone.
    // match_suppression was for works an admin deleted; nothing uses it now.
    version: 4,
    sql: `
CREATE TABLE search_doc (
 id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, work_id TEXT, title TEXT NOT NULL,
 subtitle TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', owned INTEGER NOT NULL DEFAULT 0,
 boost REAL NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(data)), UNIQUE(kind,ref)
);
CREATE TABLE search_term (
 term TEXT NOT NULL, doc INTEGER NOT NULL, field INTEGER NOT NULL, PRIMARY KEY(term,doc,field)
) WITHOUT ROWID;
CREATE TABLE search_key (key TEXT NOT NULL, doc INTEGER NOT NULL, PRIMARY KEY(key,doc)) WITHOUT ROWID;
CREATE TABLE search_facet (
 facet TEXT NOT NULL, value TEXT NOT NULL, doc INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY(facet,value,doc)
) WITHOUT ROWID;
CREATE INDEX search_facet_doc ON search_facet(doc);
CREATE TABLE search_state (id INTEGER PRIMARY KEY CHECK(id=1), stamp TEXT NOT NULL, built_at INTEGER NOT NULL, docs INTEGER NOT NULL);
CREATE TABLE change_set (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, actor TEXT, summary TEXT NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data)), created_at INTEGER NOT NULL, undone_at INTEGER
);
CREATE TABLE match_suppression (
 key TEXT PRIMARY KEY, title TEXT NOT NULL, reason TEXT NOT NULL, actor TEXT, created_at INTEGER NOT NULL
);
`,
  },
  {
    // v0.3: contributor identity. Additive only; existing credits read as
    // manual and active, and nothing existing is rewritten.
    version: 5,
    sql: `
ALTER TABLE credit ADD COLUMN source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','derived','provider'));
ALTER TABLE credit ADD COLUMN state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','removed'));
CREATE INDEX credit_contributor ON credit(contributor_id);
CREATE INDEX credit_target ON credit(target_id);
INSERT INTO field_definition VALUES ('sortName','string'),('location','string'),('instruments','array'),('recordingDate','string');
CREATE TABLE user_recording_state (
 user_id INTEGER NOT NULL CHECK(user_id>0), performance_id TEXT NOT NULL REFERENCES entity(id),
 favourite INTEGER NOT NULL DEFAULT 0 CHECK(favourite IN (0,1)), updated_at INTEGER NOT NULL,
 PRIMARY KEY(user_id,performance_id)
);
CREATE TABLE saved_queue (
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL CHECK(user_id>0), name TEXT NOT NULL,
 work_id TEXT REFERENCES entity(id), items TEXT NOT NULL CHECK(json_valid(items)), created_at INTEGER NOT NULL
);
CREATE INDEX saved_queue_user ON saved_queue(user_id);
CREATE TABLE tag_backup (
 id TEXT PRIMARY KEY, track_link_id TEXT NOT NULL REFERENCES track_link(id), path TEXT NOT NULL, fingerprint TEXT,
 tags TEXT NOT NULL CHECK(json_valid(tags)), written TEXT NOT NULL CHECK(json_valid(written)), run_id TEXT NOT NULL,
 actor TEXT NOT NULL, created_at INTEGER NOT NULL, restored_at INTEGER
);
CREATE INDEX tag_backup_track ON tag_backup(track_link_id);
ALTER TABLE search_doc ADD COLUMN sort_title TEXT NOT NULL DEFAULT '';
ALTER TABLE search_doc ADD COLUMN sort_key TEXT NOT NULL DEFAULT '';
ALTER TABLE search_doc ADD COLUMN sort_date TEXT NOT NULL DEFAULT '';
CREATE INDEX search_doc_sort_title ON search_doc(kind,sort_title);
`,
  },
  {
    // Albums are scanned one at a time, from what Aurral lists for each:
    // the files last scanned (and a hash of them, so an album page asks for
    // a scan only when Aurral's list changed), and the counts and size the
    // library crawl last saw for each album and artist, so it lists only
    // what changed.
    version: 6,
    sql: `
CREATE TABLE album_source (
 album_id TEXT PRIMARY KEY, files TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(files)), signature TEXT,
 stats TEXT, crawled_at INTEGER, scanned_at INTEGER
);
CREATE TABLE crawl_artist (
 artist_id TEXT PRIMARY KEY, stats TEXT NOT NULL, albums TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(albums)),
 listed_at INTEGER NOT NULL, crawled_at INTEGER NOT NULL
);
`,
  },
  {
    // Plugin 3.0 named files by album and path, where 2.x used Aurral's file
    // id, and set aside every file it had read before. Their albums are
    // scanned again at the next crawl, which now knows the files again. So
    // are albums with tracks left unsure, for the rules that now decide
    // them, albums whose movements didn't map onto their work's, and
    // albums of performers asked about; questions about those are closed,
    // since no page answers them; so are the questions no rule replaced
    // with a rescan (an uncertain or shared composer name, a deleted work,
    // a provider's doubtful match). Identified works with no movements have
    // their English names looked up again, for a piece titled as its set.
    version: 7,
    sql: `
CREATE TEMP TABLE rescan AS SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album_id
 FROM review_item v JOIN track_link t ON t.id=v.target_id
 WHERE v.status='open' AND (v.kind='track_link' OR (v.kind='classification' AND t.state='active'));
INSERT INTO rescan SELECT DISTINCT CAST(json_extract(evidence,'$.albumId') AS TEXT) FROM review_item
 WHERE kind='auto_match' AND status='open' AND json_extract(evidence,'$.reason') IN ('movement-mismatch','ambiguous-work');
INSERT INTO rescan SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) FROM review_item v
 JOIN relation pw ON pw.kind='performance_work' AND (pw.source_id=v.target_id OR pw.source_id IN (SELECT target_id FROM credit WHERE contributor_id=v.target_id))
 JOIN realization r ON r.performance_work_id=pw.id JOIN realization_item i ON i.realization_id=r.id
 JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id
 WHERE v.kind='contributor_identity' AND v.status='open';
UPDATE review_item SET status='resolved' WHERE kind='classification' AND status='open';
UPDATE review_item SET status='resolved' WHERE status='open' AND (kind='auto_match'
 OR kind IN ('credit_conflict','provider_match','provider_state','provider_omission','provider_conflict')
 OR (kind='identity' AND json_extract(evidence,'$.reason') IS NULL));
UPDATE album_source SET signature=NULL,scanned_at=NULL WHERE album_id IN (SELECT album_id FROM rescan);
UPDATE entity SET data=json_remove(data,'$.englishChecked') WHERE kind='work' AND deleted_at IS NULL
 AND EXISTS(SELECT 1 FROM external_identity x WHERE x.entity_id=entity.id AND x.provider='musicbrainz' AND x.record_kind='work' AND x.state='active')
 AND NOT EXISTS(SELECT 1 FROM relation r WHERE r.kind='movement' AND r.source_id=entity.id);
UPDATE crawl_artist SET listed_at=0
 WHERE EXISTS(SELECT 1 FROM json_each(crawl_artist.albums) j WHERE j.value IN (SELECT album_id FROM rescan));
DROP TABLE rescan;
`,
  },
  // When Aurral added each album. The artists with classical albums are
  // listed again by a crawl that is due at once, which fills it in.
  {
    version: 8,
    sql: `
ALTER TABLE album_source ADD COLUMN added_at INTEGER;
UPDATE crawl_artist SET listed_at=0 WHERE EXISTS(SELECT 1 FROM json_each(crawl_artist.albums) j WHERE j.value IN (
 SELECT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) FROM track_link t JOIN classification k ON k.target_id=t.id AND k.state='classical' WHERE t.state='active'));
DELETE FROM model_job WHERE key='library_crawl' AND state='done';
`,
  },
  // Every classical album is scanned again for the rules that now place its
  // tracks, and its artists listed again so that the crawl finds it due.
  // A performance's recordings are looked up for every track matched.
  {
    version: 9,
    sql: `
CREATE INDEX realization_performance ON realization(performance_work_id);
CREATE TEMP TABLE rescan AS SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album_id
 FROM track_link t JOIN classification k ON k.target_id=t.id AND k.state='classical' WHERE t.state='active';
UPDATE album_source SET signature=NULL,scanned_at=NULL WHERE album_id IN (SELECT album_id FROM rescan);
UPDATE crawl_artist SET listed_at=0
 WHERE EXISTS(SELECT 1 FROM json_each(crawl_artist.albums) j WHERE j.value IN (SELECT album_id FROM rescan));
DELETE FROM model_job WHERE key='library_crawl' AND state='done' AND EXISTS(SELECT 1 FROM rescan);
DROP TABLE rescan;
`,
  },
  // Matching asks, for each work and movement, whether anyone edited it: the
  // whole audit log was read every time, 77,000 rows on one Library.
  {
    version: 10,
    sql: `
CREATE INDEX audit_event_target ON audit_event(target_id,action);
`,
  },
  // An album with more than one recording of a work is scanned again: its
  // tracks may be parts of one that other pieces stand between.
  {
    version: 11,
    sql: `
CREATE TEMP TABLE rescan AS SELECT DISTINCT album_id FROM (
 SELECT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album_id FROM realization r
 JOIN entity e ON e.id=r.work_id AND e.deleted_at IS NULL JOIN realization_item i ON i.realization_id=r.id
 JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
 GROUP BY r.work_id,album_id HAVING count(DISTINCT r.id)>1);
UPDATE album_source SET signature=NULL,scanned_at=NULL WHERE album_id IN (SELECT album_id FROM rescan);
UPDATE crawl_artist SET listed_at=0
 WHERE EXISTS(SELECT 1 FROM json_each(crawl_artist.albums) j WHERE j.value IN (SELECT album_id FROM rescan));
DELETE FROM model_job WHERE key='library_crawl' AND state='done' AND EXISTS(SELECT 1 FROM rescan);
DROP TABLE rescan;
`,
  },
  // Reads of every live work or person use an index: each album's match makes
  // several. What the home page shows is worked out once, after the catalogue
  // changes, and kept here. And history nothing reads goes: what each file's
  // tags were at every scan, and a line for each record made. What was merged,
  // joined, split or decided stays, since matching goes by it.
  {
    version: 12,
    sql: `
CREATE INDEX entity_live ON entity(kind,created_at,id) WHERE deleted_at IS NULL;
CREATE TABLE library_summary (
 id INTEGER PRIMARY KEY CHECK(id=1), stamp TEXT NOT NULL, built_at INTEGER NOT NULL, ms INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
);
DROP TABLE track_evidence;
DELETE FROM audit_event WHERE action IN ('entity.create','relation.create','track.create','track.reconcile');
`,
  },
  // Scanned again, for the names and movements now put right: albums with a
  // work a transcription was taken out of, one whose name has no Latin letter,
  // or one with a movement that only files no longer there played.
  {
    version: 13,
    sql: `
CREATE TEMP TABLE wrong AS SELECT target_id AS work FROM audit_event WHERE action='work.separate_transcriptions';
INSERT INTO wrong SELECT m.entity_id FROM field_resolution f JOIN assertion a ON a.id=f.assertion_id JOIN metadata_target m ON m.id=f.target_id
 JOIN entity e ON e.id=m.entity_id AND e.kind='work' AND e.deleted_at IS NULL
 WHERE f.field='title' AND json_extract(a.value,'$') NOT GLOB '*[A-Za-z]*' AND json_extract(a.value,'$') GLOB '*[^ -~]*';
CREATE TEMP TABLE played AS SELECT i.movement_id AS movement,max(t.state='active') AS live FROM realization_item i
 JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id WHERE i.movement_id IS NOT NULL GROUP BY 1;
INSERT INTO wrong SELECT r.source_id FROM played p JOIN relation r ON r.kind='movement' AND r.target_id=p.movement WHERE p.live=0;
CREATE TEMP TABLE rescan AS SELECT DISTINCT CAST(json_extract(t.evidence,'$.albumId') AS TEXT) AS album_id FROM realization r
 JOIN realization_item i ON i.realization_id=r.id JOIN segment s ON s.id=i.segment_id JOIN track_link t ON t.id=s.track_link_id AND t.state='active'
 WHERE r.work_id IN (SELECT work FROM wrong);
UPDATE album_source SET signature=NULL,scanned_at=NULL WHERE album_id IN (SELECT album_id FROM rescan);
UPDATE crawl_artist SET listed_at=0
 WHERE EXISTS(SELECT 1 FROM json_each(crawl_artist.albums) j WHERE j.value IN (SELECT album_id FROM rescan));
DELETE FROM model_job WHERE key='library_crawl' AND state='done' AND EXISTS(SELECT 1 FROM rescan);
DROP TABLE wrong;
DROP TABLE played;
DROP TABLE rescan;
`,
  },
];
