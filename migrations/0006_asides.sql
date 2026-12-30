-- §3.8: each aside shown. Lets the association check keep its budget (one per 5 turns),
-- never repeat an item in a session, and stop surfacing an item ignored twice (shown at
-- the same version). Ids only, no content; forget removes the rows with their entries.
CREATE TABLE asides (
  id            TEXT PRIMARY KEY,
  ns            TEXT NOT NULL,
  subject       TEXT NOT NULL,
  session_id    TEXT,
  entry_id      TEXT NOT NULL,
  entry_version INTEGER NOT NULL,
  -- The subject's last message when it was shown: the turn budget counts from here.
  message_seq   INTEGER NOT NULL DEFAULT 0,
  shown_at      TEXT NOT NULL
);

CREATE INDEX asides_by_subject ON asides (ns, subject, shown_at);
CREATE INDEX asides_by_entry ON asides (ns, entry_id);
