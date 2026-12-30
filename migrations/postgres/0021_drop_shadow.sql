-- Migration 0021 on Postgres: shadow rows become suppressed, see migrations/0021_drop_shadow.sql.
UPDATE xavier.notifications SET status = 'suppressed', delivered_at = NULL, reason = 'shadow mode: never sent'
  WHERE digest_id IN (SELECT id FROM xavier.notifications WHERE status = 'shadow');
UPDATE xavier.notifications SET status = 'suppressed', delivered_at = NULL, reason = 'shadow mode: never sent'
  WHERE status = 'shadow';
DROP INDEX xavier.notifications_delivered;
CREATE INDEX notifications_delivered ON xavier.notifications (ns, subject, delivered_at) WHERE status = 'delivered';
