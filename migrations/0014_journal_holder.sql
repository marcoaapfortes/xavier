-- §3.9.2: whose open thread it is. 'user' (the default; null on older rows) is their
-- unfinished business, offered once under "Last time". 'agent' is a question the
-- assistant still has, written by the lead or the reviewer, offered once as an aside.
ALTER TABLE journal ADD COLUMN holder TEXT;
