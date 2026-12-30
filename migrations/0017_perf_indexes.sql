-- Composite (ns, id) unique indexes so every namespace-scoped ID lookup uses one index seek.
CREATE UNIQUE INDEX entries_ns_id ON entries (ns, id);
CREATE UNIQUE INDEX journal_ns_id ON journal (ns, id);
CREATE UNIQUE INDEX messages_ns_id ON messages (ns, id);
CREATE UNIQUE INDEX notifications_ns_id ON notifications (ns, id);
CREATE UNIQUE INDEX events_ns_id ON events (ns, id);
CREATE UNIQUE INDEX signals_ns_id ON signals (ns, id);

-- Hot-path and background maintenance indexes.
CREATE INDEX sessions_by_subject_last ON sessions (ns, subject, last_message_at);
CREATE INDEX events_by_ns_at ON events (ns, at);
CREATE INDEX watch_state_active_due ON watch_state (ns, next_check_at) WHERE stop_reason IS NULL;
CREATE INDEX notifications_by_digest ON notifications (ns, digest_id) WHERE digest_id IS NOT NULL;
CREATE INDEX notifications_delivered ON notifications (ns, subject, delivered_at) WHERE status IN ('delivered', 'shadow');
CREATE INDEX entries_habits ON entries (ns, last_seen_at, id)
  WHERE status = 'active' AND kind = 'attribute' AND basis = 'inferred' AND "trigger" = 'cue'
    AND last_seen_at IS NOT NULL AND period_days IS NOT NULL;
CREATE INDEX entries_by_ns_superseded ON entries (ns, superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX entries_inferred ON entries (ns, subject) WHERE basis = 'inferred' AND premise_ids <> '[]';
CREATE INDEX entries_by_chapter ON entries (ns, chapter_id) WHERE status = 'active' AND chapter_id IS NOT NULL;
CREATE INDEX journal_by_session ON journal (ns, session_id, type);
CREATE INDEX journal_by_chapter ON journal (ns, chapter_id) WHERE archived_at IS NULL AND chapter_id IS NOT NULL;
CREATE INDEX signals_dirty ON signals (ns) WHERE dirty = 1;

-- Guard FTS/trigram update triggers so metadata-only updates skip redundant FTS re-indexing.
DROP TRIGGER IF EXISTS entries_fts_update;
CREATE TRIGGER entries_fts_update AFTER UPDATE OF content, status ON entries
WHEN old.content <> new.content OR old.status <> new.status
BEGIN
  INSERT INTO entries_fts (entries_fts, rowid, content)
    SELECT 'delete', old.seq, old.content WHERE old.status = 'active';
  INSERT INTO entries_fts (rowid, content)
    SELECT new.seq, new.content WHERE new.status = 'active';
END;

DROP TRIGGER IF EXISTS entries_trigram_update;
CREATE TRIGGER entries_trigram_update AFTER UPDATE OF content, status ON entries
WHEN old.content <> new.content OR old.status <> new.status
BEGIN
  INSERT INTO entries_trigram (entries_trigram, rowid, content)
    SELECT 'delete', old.seq, old.content WHERE old.status = 'active';
  INSERT INTO entries_trigram (rowid, content)
    SELECT new.seq, new.content WHERE new.status = 'active';
END;

DROP TRIGGER IF EXISTS journal_fts_update;
CREATE TRIGGER journal_fts_update AFTER UPDATE OF content, archived_at ON journal
WHEN old.content <> new.content OR old.archived_at IS NOT new.archived_at
BEGIN
  INSERT INTO journal_fts (journal_fts, rowid, content)
    SELECT 'delete', old.seq, old.content WHERE old.archived_at IS NULL;
  INSERT INTO journal_fts (rowid, content)
    SELECT new.seq, new.content WHERE new.archived_at IS NULL;
END;

-- Keep vectors clean when entries are deleted or leave active status.
CREATE TRIGGER vectors_delete_with_entry AFTER DELETE ON entries
BEGIN
  DELETE FROM vectors WHERE ns = old.ns AND entry_id = old.id;
END;

CREATE TRIGGER vectors_deactivate_with_entry AFTER UPDATE OF status ON entries
WHEN new.status <> 'active'
BEGIN
  DELETE FROM vectors WHERE ns = old.ns AND entry_id = old.id;
END;
