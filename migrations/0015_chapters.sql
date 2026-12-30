-- §3.10: a chapter of the subject's life — "the Berlin month", "the new job". One is
-- current (the partial index in front of it); the rest are history. Entries and journal
-- rows written while one is open record it, and recall can filter to it. A chapter never
-- makes a fact stale: closing one archives nothing (I12).
CREATE TABLE chapters (
  id         TEXT PRIMARY KEY,
  ns         TEXT NOT NULL,
  subject    TEXT NOT NULL,
  label      TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  author     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX chapters_one_current ON chapters (ns, subject) WHERE ended_at IS NULL;
CREATE INDEX chapters_by_subject ON chapters (ns, subject, started_at);

-- The chapter each row was learned in. Null when none was open, or for rows that predate
-- chapters. Updates keep it: editing a fact does not move it in time.
ALTER TABLE entries ADD COLUMN chapter_id TEXT;
ALTER TABLE journal ADD COLUMN chapter_id TEXT;
