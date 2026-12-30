-- §3.9.2: an open thread ("we were halfway through John's proposal") is offered once, at
-- the start of a later session, and closed when it is resumed, finished or declined.
ALTER TABLE journal ADD COLUMN expires_at TEXT;
ALTER TABLE journal ADD COLUMN offered_at TEXT;
ALTER TABLE journal ADD COLUMN closed_reason TEXT;

-- §3.9.3: an outcome points at the recommendation or decision it resolves, and search
-- returns the two together.
CREATE INDEX entries_by_outcome ON entries (ns, outcome_of) WHERE outcome_of IS NOT NULL;

-- §3.9.5: dates that recur every year (birthdays, anniversaries).
CREATE INDEX entries_by_occasion ON entries (ns, subject, recurs_on) WHERE recurs_on IS NOT NULL;
