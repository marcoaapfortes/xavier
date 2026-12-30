-- §3.2: an app may give a message its own id, so logging it again (a retried request, a
-- hook that runs twice) saves nothing new. Messages without one stay null and never clash.
ALTER TABLE messages ADD COLUMN client_key TEXT;
CREATE UNIQUE INDEX messages_by_key ON messages (ns, session_id, client_key);
