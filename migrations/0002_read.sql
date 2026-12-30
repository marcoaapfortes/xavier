-- §4.2 step 2: a trigram index beside BM25, so recall survives typos, partial words
-- and scripts without spaces. Like entries_fts it holds only active rows, and it is
-- an external-content table: the text lives once, in entries, and leaves the index on
-- delete (I13).
CREATE VIRTUAL TABLE entries_trigram USING fts5 (
  content,
  content = 'entries',
  content_rowid = 'seq',
  tokenize = 'trigram'
);

CREATE TRIGGER entries_trigram_insert AFTER INSERT ON entries WHEN new.status = 'active' BEGIN
  INSERT INTO entries_trigram (rowid, content) VALUES (new.seq, new.content);
END;

CREATE TRIGGER entries_trigram_delete AFTER DELETE ON entries WHEN old.status = 'active' BEGIN
  INSERT INTO entries_trigram (entries_trigram, rowid, content) VALUES ('delete', old.seq, old.content);
END;

CREATE TRIGGER entries_trigram_update AFTER UPDATE OF content, status ON entries BEGIN
  INSERT INTO entries_trigram (entries_trigram, rowid, content) SELECT 'delete', old.seq, old.content WHERE old.status = 'active';
  INSERT INTO entries_trigram (rowid, content) SELECT new.seq, new.content WHERE new.status = 'active';
END;

INSERT INTO entries_trigram (rowid, content) SELECT seq, content FROM entries WHERE status = 'active';

-- §2.3: journal notes, summaries and digests are searchable at the journal's lower
-- prior (§4.2). The journal is rebuilt with an explicit INTEGER PRIMARY KEY first:
-- an implicit rowid can be renumbered by VACUUM (which forget runs), and the
-- external-content index below depends on it staying put.
CREATE TABLE journal_v2 (
  seq         INTEGER PRIMARY KEY,
  id          TEXT NOT NULL UNIQUE,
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

INSERT INTO journal_v2 (id, ns, subject, type, content, session_id, author, agent_id, created_at, archived_at)
  SELECT id, ns, subject, type, content, session_id, author, agent_id, created_at, archived_at FROM journal ORDER BY created_at, id;
DROP TABLE journal;
ALTER TABLE journal_v2 RENAME TO journal;
CREATE INDEX journal_by_subject ON journal (ns, subject, type, created_at);

-- Only rows that are not archived, like entries_fts; a forget's DELETE takes the row
-- out of the index in the same batch (I13).
CREATE VIRTUAL TABLE journal_fts USING fts5 (
  content,
  content = 'journal',
  content_rowid = 'seq',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER journal_fts_insert AFTER INSERT ON journal WHEN new.archived_at IS NULL BEGIN
  INSERT INTO journal_fts (rowid, content) VALUES (new.seq, new.content);
END;

CREATE TRIGGER journal_fts_delete AFTER DELETE ON journal WHEN old.archived_at IS NULL BEGIN
  INSERT INTO journal_fts (journal_fts, rowid, content) VALUES ('delete', old.seq, old.content);
END;

CREATE TRIGGER journal_fts_update AFTER UPDATE OF content, archived_at ON journal BEGIN
  INSERT INTO journal_fts (journal_fts, rowid, content) SELECT 'delete', old.seq, old.content WHERE old.archived_at IS NULL;
  INSERT INTO journal_fts (rowid, content) SELECT new.seq, new.content WHERE new.archived_at IS NULL;
END;

INSERT INTO journal_fts (rowid, content) SELECT seq, content FROM journal WHERE archived_at IS NULL;

-- Due reviews are found by idle time (§3.2).
CREATE INDEX sessions_by_last_message ON sessions (ns, last_message_at);

-- §3.2: `sessions.end(id)` makes a session reviewable without waiting for it to go idle.
ALTER TABLE sessions ADD COLUMN ended_at TEXT;

-- Messages get an explicit INTEGER PRIMARY KEY for the same reason as the journal: the
-- review cursor needs an order that two messages in the same millisecond cannot tie on,
-- and that VACUUM cannot renumber.
CREATE TABLE messages_v2 (
  seq        INTEGER PRIMARY KEY,
  id         TEXT NOT NULL UNIQUE,
  ns         TEXT NOT NULL,
  session_id TEXT NOT NULL,
  role       TEXT NOT NULL,
  content    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO messages_v2 (id, ns, session_id, role, content, created_at)
  SELECT id, ns, session_id, role, content, created_at FROM messages ORDER BY created_at, id;
DROP TABLE messages;
ALTER TABLE messages_v2 RENAME TO messages;
CREATE INDEX messages_by_session ON messages (ns, session_id, seq);
