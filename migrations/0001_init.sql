-- Xavier schema v1 (DESIGN.md §2.5).
-- Plain SQLite, no interactive transactions (I10). Runs as-is as a D1 migration file.
-- Enumerations are validated in code, not with CHECK constraints, so adding a value
-- never forces a table rebuild. Timestamps are ISO 8601 UTC strings.

-- Narrative: one fact per row (§2.1).
-- `seq` is an explicit INTEGER PRIMARY KEY so the rowid stays stable across VACUUM,
-- which the external-content FTS index depends on. `id` is the public identifier.
CREATE TABLE entries (
  seq               INTEGER PRIMARY KEY,
  id                TEXT NOT NULL UNIQUE,
  ns                TEXT NOT NULL,
  path              TEXT NOT NULL,
  subject           TEXT,
  content           TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  author            TEXT NOT NULL,
  agent_id          TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived')),
  superseded_by     TEXT,
  origin_msg_ids    TEXT NOT NULL DEFAULT '[]',
  kind              TEXT NOT NULL,
  basis             TEXT NOT NULL DEFAULT 'explicit',
  premise_ids       TEXT NOT NULL DEFAULT '[]',
  entities          TEXT NOT NULL DEFAULT '[]',
  mentions          INTEGER NOT NULL DEFAULT 1,
  observed_at       TEXT,
  expires_at        TEXT,
  content_hash      TEXT NOT NULL,
  observer          TEXT,
  quote             TEXT,
  confidence        TEXT,
  due_at            TEXT,
  loop_state        TEXT,
  "trigger"         TEXT,
  cues_json         TEXT,
  salience          REAL,
  owner_party       TEXT,
  outcome_of        TEXT,
  valence           TEXT,
  last_confirmed_at TEXT,
  recurs_on         TEXT,
  occasion_tone     TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  archived_at       TEXT,
  archived_by       TEXT,
  archived_reason   TEXT,
  last_recalled_at  TEXT,
  recall_count      INTEGER NOT NULL DEFAULT 0,
  dirty             INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX entries_by_subject ON entries (ns, subject, status, path);
CREATE INDEX entries_by_superseded ON entries (superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX entries_dirty ON entries (ns, dirty) WHERE dirty = 1;
-- Exact duplicates are rejected among active rows of one subject (§2.1).
CREATE UNIQUE INDEX entries_active_hash ON entries (ns, coalesce(subject, ''), content_hash) WHERE status = 'active';

-- Full-text index over active entries only, so superseded and archived rows never
-- take candidate slots (§4.2). Kept in sync by triggers; a forget's DELETE removes
-- the row from the index in the same batch (I13).
CREATE VIRTUAL TABLE entries_fts USING fts5 (
  content,
  content = 'entries',
  content_rowid = 'seq',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER entries_fts_insert AFTER INSERT ON entries WHEN new.status = 'active' BEGIN
  INSERT INTO entries_fts (rowid, content) VALUES (new.seq, new.content);
END;

CREATE TRIGGER entries_fts_delete AFTER DELETE ON entries WHEN old.status = 'active' BEGIN
  INSERT INTO entries_fts (entries_fts, rowid, content) VALUES ('delete', old.seq, old.content);
END;

-- One trigger, two ordered statements: the old tokens must be removed before the new
-- ones are added, or tokens shared by both versions would be lost.
CREATE TRIGGER entries_fts_update AFTER UPDATE OF content, status ON entries BEGIN
  INSERT INTO entries_fts (entries_fts, rowid, content)
    SELECT 'delete', old.seq, old.content WHERE old.status = 'active';
  INSERT INTO entries_fts (rowid, content)
    SELECT new.seq, new.content WHERE new.status = 'active';
END;

-- Typed values the app queries (§2.2). Every signal points at the entry that justifies it.
CREATE TABLE signals (
  id              TEXT PRIMARY KEY,
  ns              TEXT NOT NULL,
  subject         TEXT NOT NULL,
  key             TEXT NOT NULL,
  value_json      TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'explicit',
  confidence      REAL,
  source_entry_id TEXT NOT NULL,
  author          TEXT NOT NULL,
  agent_id        TEXT,
  version         INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'active',
  superseded_by   TEXT,
  valid_from      TEXT NOT NULL,
  valid_to        TEXT,
  dirty           INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX signals_by_subject ON signals (ns, subject, key, status);
CREATE INDEX signals_by_source ON signals (ns, source_entry_id);

-- One journal of typed rows (§2.3).
CREATE TABLE journal (
  id          TEXT PRIMARY KEY,
  ns          TEXT NOT NULL,
  subject     TEXT,
  type        TEXT NOT NULL,
  content     TEXT NOT NULL,
  session_id  TEXT,
  author      TEXT NOT NULL,
  agent_id    TEXT,
  created_at  TEXT NOT NULL,
  archived_at TEXT
);

CREATE INDEX journal_by_subject ON journal (ns, subject, type, created_at);

-- Review cursor and lease per session (§3.2, I7).
CREATE TABLE sessions (
  ns                      TEXT NOT NULL,
  session_id              TEXT NOT NULL,
  subject                 TEXT NOT NULL,
  last_message_at         TEXT,
  reviewed_through_msg_id TEXT,
  review_lease_until      TEXT,
  review_lease_owner      TEXT,
  review_failures         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ns, session_id)
);

CREATE INDEX sessions_by_subject ON sessions (ns, subject);

-- Transcripts, kept msg_retention_days.
CREATE TABLE messages (
  id         TEXT PRIMARY KEY,
  ns         TEXT NOT NULL,
  session_id TEXT NOT NULL,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX messages_by_session ON messages (ns, session_id, created_at);

-- int8 embeddings (§4.2).
CREATE TABLE vectors (
  ns          TEXT NOT NULL,
  entry_id    TEXT NOT NULL,
  model       TEXT NOT NULL,
  dims        INTEGER NOT NULL,
  data        BLOB,
  embed_state TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY (ns, entry_id, model)
);

-- Named things and their aliases, for query understanding (§4.2).
CREATE TABLE entities (
  ns      TEXT NOT NULL,
  subject TEXT,
  id      TEXT NOT NULL,
  name    TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  kind    TEXT,
  path    TEXT,
  PRIMARY KEY (ns, id)
);

CREATE INDEX entities_by_subject ON entities (ns, subject);

-- Agents sharing one memory (§3.6).
CREATE TABLE agents (
  ns         TEXT NOT NULL,
  id         TEXT NOT NULL,
  name       TEXT,
  role       TEXT,
  scope      TEXT,
  parent_id  TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ns, id)
);

-- Operational state of watches and routines; never rendered as memory (§3.7, I18).
CREATE TABLE watch_state (
  ns            TEXT NOT NULL,
  entry_id      TEXT NOT NULL,
  schedule      TEXT,
  body          TEXT,
  probe         TEXT,
  owner_id      TEXT,
  deliver_to    TEXT,
  next_check_at TEXT,
  checks        INTEGER NOT NULL DEFAULT 0,
  backoff       INTEGER NOT NULL DEFAULT 0,
  watermark     TEXT,
  last_result   TEXT,
  fired_at      TEXT,
  alerts_sent   INTEGER NOT NULL DEFAULT 0,
  max_followups INTEGER,
  engaged_at    TEXT,
  snoozed_until TEXT,
  stop_reason   TEXT,
  PRIMARY KEY (ns, entry_id)
);

CREATE INDEX watch_state_due ON watch_state (ns, next_check_at);

-- App behavior as evidence (§2.2), kept event_retention_days.
CREATE TABLE events (
  id        TEXT PRIMARY KEY,
  ns        TEXT NOT NULL,
  subject   TEXT NOT NULL,
  type      TEXT NOT NULL,
  data_json TEXT,
  at        TEXT NOT NULL
);

CREATE INDEX events_by_subject ON events (ns, subject, at);

CREATE TABLE subjects (
  ns          TEXT NOT NULL,
  subject     TEXT NOT NULL,
  timezone    TEXT,
  locale      TEXT,
  merged_into TEXT,
  PRIMARY KEY (ns, subject)
);

-- Every version of every row (I3). Content stays here until a user forget.
CREATE TABLE history (
  ns           TEXT NOT NULL,
  table_name   TEXT NOT NULL,
  row_id       TEXT NOT NULL,
  version      INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  author       TEXT NOT NULL,
  agent_id     TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (ns, table_name, row_id, version)
);

-- Erasure receipts. No content, ever (§6).
CREATE TABLE erasures (
  id              TEXT PRIMARY KEY,
  ns              TEXT NOT NULL,
  subject_hash    TEXT,
  scope           TEXT NOT NULL,
  target_id       TEXT,
  row_counts_json TEXT NOT NULL,
  requested_via   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

-- A guard row is inserted per compare-and-swap inside a batch; a stale version
-- inserts 0, the CHECK fails and the whole batch rolls back (§3.5).
CREATE TABLE cas_guard (
  ok INTEGER CONSTRAINT xavier_cas_conflict CHECK (ok = 1)
);
