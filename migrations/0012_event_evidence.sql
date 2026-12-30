-- An entry the reviewer drew from one app event (§2.2). Null for every other entry.
-- One event is not a signal: a row with this set and no origin message cannot justify one.
ALTER TABLE entries ADD COLUMN evidence_event_id TEXT;
