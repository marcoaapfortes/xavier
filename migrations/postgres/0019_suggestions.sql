-- Migration 0019 on Postgres: entries.suggestion_id, see migrations/0019_suggestions.sql.
ALTER TABLE xavier.entries ADD COLUMN suggestion_id TEXT COLLATE "C";
CREATE INDEX journal_suggestions ON xavier.journal (ns, subject, type, archived_at) WHERE type = 'proposal';
