-- §3.7: shadow mode is gone. Its rows were never sent, so they become `suppressed` (kept as the
-- gate's record, never read as delivered), along with the items of a shadow digest, which would
-- otherwise read as delivered inside a digest and block the same event from being raised again.
UPDATE notifications SET status = 'suppressed', delivered_at = NULL, reason = 'shadow mode: never sent'
  WHERE digest_id IN (SELECT id FROM notifications WHERE status = 'shadow');
UPDATE notifications SET status = 'suppressed', delivered_at = NULL, reason = 'shadow mode: never sent'
  WHERE status = 'shadow';
DROP INDEX notifications_delivered;
CREATE INDEX notifications_delivered ON notifications (ns, subject, delivered_at) WHERE status = 'delivered';
