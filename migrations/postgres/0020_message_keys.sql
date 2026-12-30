-- Migration 0020 on Postgres: messages.client_key, see migrations/0020_message_keys.sql.
ALTER TABLE xavier.messages ADD COLUMN client_key TEXT COLLATE "C";
CREATE UNIQUE INDEX messages_by_key ON xavier.messages (ns, session_id, client_key);
