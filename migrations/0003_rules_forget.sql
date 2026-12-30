-- I14: an instruction binds the agent only once the user has confirmed it. `user`: the
-- user wrote, edited or confirmed it. `user_words`: the lead saved it with a quote that
-- appears in one of the user's own messages it came from. NULL: a candidate rule,
-- shown as a fact, never as a rule.
ALTER TABLE entries ADD COLUMN rule_confirmed TEXT CHECK (rule_confirmed IN ('user', 'user_words'));

UPDATE entries SET rule_confirmed = 'user' WHERE kind = 'instruction' AND author = 'user';

-- §6.2: keyed hashes of messages a forget redacted, so integrations can drop them from
-- the context they resend. Only an HMAC with the namespace secret is kept, never text;
-- forget({ subject }) deletes these rows too.
CREATE TABLE forgotten_messages (
  ns         TEXT NOT NULL,
  subject    TEXT NOT NULL,
  hash       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ns, subject, hash)
);
