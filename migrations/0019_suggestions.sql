-- A fact the reviewer accepted from a helper's suggestion points at that journal row, which
-- keeps the helper and its evidence (§3.6, I17). Null for every other entry.
ALTER TABLE entries ADD COLUMN suggestion_id TEXT;
CREATE INDEX journal_suggestions ON journal (ns, subject, type, archived_at) WHERE type = 'proposal';
