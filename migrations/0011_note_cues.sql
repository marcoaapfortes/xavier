-- A note can name when it should come back (§3.8). Same cue shape as entries.
-- Null means the note is only raw material for the reviewer, never an aside.
ALTER TABLE journal ADD COLUMN cues_json TEXT;
