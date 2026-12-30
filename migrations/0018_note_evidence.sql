-- §6.2: the app event a reviewer's note keeps. The note's wording is the reviewer's own, so
-- without this link a forget that erases the event cannot find the note (I13).
ALTER TABLE journal ADD COLUMN evidence_event_id TEXT;
CREATE INDEX journal_by_evidence ON journal (ns, evidence_event_id) WHERE evidence_event_id IS NOT NULL;
