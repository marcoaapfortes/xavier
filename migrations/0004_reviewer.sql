-- §3.2, I14: a reviewer that sees a confirmed rule change cannot unbind it. It proposes
-- the new text as a candidate rule that `replaces` the old one; the old rule keeps
-- binding until the user confirms the candidate, which supersedes it in the same batch.
ALTER TABLE entries ADD COLUMN replaces TEXT;

-- §3.2, §6.2: a session summary covers one range of messages (by `messages.seq`), so a
-- "forget that" can delete the summaries written from the messages it redacts.
ALTER TABLE journal ADD COLUMN from_seq INTEGER;
ALTER TABLE journal ADD COLUMN to_seq INTEGER;
