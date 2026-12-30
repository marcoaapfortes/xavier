-- §3.8: the reviewer's session-level tone. While a session is marked sensitive,
-- the association check holds back every aside and note until a later range shows
-- the conversation has moved on.
ALTER TABLE sessions ADD COLUMN tone TEXT;
