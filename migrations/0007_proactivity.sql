-- §3.7: the rest of a job's operational state. A job is one `watch_state` row keyed by
-- the entry it serves: a watch, a routine, a reminder of the user's commitment, the
-- agent's own promise, or a celebrated date.
ALTER TABLE watch_state ADD COLUMN subject TEXT;
ALTER TABLE watch_state ADD COLUMN kind TEXT;            -- watch | routine | reminder | promise | occasion
ALTER TABLE watch_state ADD COLUMN origin TEXT;          -- explicit | implicit
ALTER TABLE watch_state ADD COLUMN category TEXT;
ALTER TABLE watch_state ADD COLUMN hint_json TEXT;
ALTER TABLE watch_state ADD COLUMN deadline_at TEXT;     -- set at creation, never by a wake result (I19)
ALTER TABLE watch_state ADD COLUMN on_expire TEXT;       -- ask | silent
ALTER TABLE watch_state ADD COLUMN pushed_at TEXT;       -- an app event woke it; runs before scheduled checks
ALTER TABLE watch_state ADD COLUMN push_json TEXT;       -- that event
ALTER TABLE watch_state ADD COLUMN checked_at TEXT;
ALTER TABLE watch_state ADD COLUMN lease_until TEXT;     -- one wake run at a time (I7)
ALTER TABLE watch_state ADD COLUMN lease_owner TEXT;
ALTER TABLE watch_state ADD COLUMN created_at TEXT;
ALTER TABLE watch_state ADD COLUMN stopped_at TEXT;

CREATE INDEX watch_state_by_subject ON watch_state (ns, subject, stop_reason);
CREATE INDEX watch_state_by_owner ON watch_state (ns, owner_id) WHERE owner_id IS NOT NULL;

-- Every message the notify gate decided about (§3.7, I19): delivered, deferred, merged,
-- held for a digest, suppressed, or, in shadow mode, what would have been sent. This is
-- the shadow log and the record behind "why did you message me?".
CREATE TABLE notifications (
  id            TEXT PRIMARY KEY,
  ns            TEXT NOT NULL,
  subject       TEXT NOT NULL,
  entry_id      TEXT,                 -- the job; NULL for a digest
  kind          TEXT NOT NULL,        -- alert | followup | expiry | digest
  status        TEXT NOT NULL,        -- pending | delivered | shadow | digested | merged | suppressed
  reason        TEXT,
  message       TEXT,
  summary       TEXT,
  actions_json  TEXT,
  event_key     TEXT,
  deliver_to    TEXT,
  critical      INTEGER NOT NULL DEFAULT 0,
  deliver_at    TEXT,
  delivered_at  TEXT,
  digest_id     TEXT,
  merged_into   TEXT,
  message_id    TEXT,                 -- the assistant message it was logged as
  opened_at     TEXT,
  created_at    TEXT NOT NULL
);

CREATE INDEX notifications_due ON notifications (ns, status, deliver_at);
CREATE INDEX notifications_by_subject ON notifications (ns, subject, created_at);
CREATE INDEX notifications_by_event ON notifications (ns, subject, event_key) WHERE event_key IS NOT NULL;
CREATE INDEX notifications_by_entry ON notifications (ns, entry_id);

-- How the user takes each category of job: the acceptance rate in ranking and "learning
-- from silence" (§3.7). Counts only, no content.
CREATE TABLE watch_feedback (
  ns        TEXT NOT NULL,
  subject   TEXT NOT NULL,
  category  TEXT NOT NULL,
  sent      INTEGER NOT NULL DEFAULT 0,
  opened    INTEGER NOT NULL DEFAULT 0,
  useful    INTEGER NOT NULL DEFAULT 0,
  dismissed INTEGER NOT NULL DEFAULT 0,
  ignored   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ns, subject, category)
);

-- Owners with cascade (§3.7): when an entry stops being open, the jobs it owns end, and
-- its own job ends, in the same statement as the change. Nothing keeps running after its
-- purpose is gone.
CREATE TRIGGER jobs_end_with_entry AFTER UPDATE OF status, loop_state, occasion_tone ON entries
WHEN new.status <> 'active' OR new.loop_state IN ('done', 'dropped') OR coalesce(new.occasion_tone, '') <> coalesce(old.occasion_tone, '')
BEGIN
  UPDATE watch_state SET stop_reason = 'owner_ended', stopped_at = new.updated_at, next_check_at = NULL
    WHERE ns = new.ns AND owner_id = new.id AND stop_reason IS NULL
      AND (new.status <> 'active' OR new.loop_state IN ('done', 'dropped'));
  UPDATE watch_state SET
      stop_reason = CASE WHEN new.status = 'active' AND new.loop_state = 'done' THEN 'handled' ELSE 'superseded' END,
      stopped_at = new.updated_at, next_check_at = NULL
    WHERE ns = new.ns AND entry_id = new.id AND stop_reason IS NULL
      AND (new.status <> 'active' OR new.loop_state IN ('done', 'dropped')
        OR (kind = 'occasion' AND coalesce(new.occasion_tone, '') <> 'celebrate'));
END;

-- A forgotten owner ends its jobs too (§6.2).
CREATE TRIGGER jobs_end_with_forgotten_owner AFTER DELETE ON entries
BEGIN
  UPDATE watch_state SET stop_reason = 'owner_ended', stopped_at = old.updated_at, next_check_at = NULL, owner_id = NULL
    WHERE ns = old.ns AND owner_id = old.id AND stop_reason IS NULL;
END;

-- An agent's promise is never just words (I22): a commitment the agent owns, with a due
-- date, wakes it when due. A celebrated date gets a gentle message a few days before
-- (§3.9.5). Both are scheduled on the next wakeups pass, in the subject's timezone; an
-- edit that changes the date reschedules, and one that makes an entry qualify starts it.
CREATE TRIGGER jobs_from_entry AFTER INSERT ON entries
WHEN new.status = 'active' AND new.subject IS NOT NULL AND (
  (new.kind = 'commitment' AND new.owner_party = 'agent' AND new.due_at IS NOT NULL AND coalesce(new.loop_state, 'open') = 'open')
  OR (new.recurs_on IS NOT NULL AND new.occasion_tone = 'celebrate'))
BEGIN
  INSERT OR IGNORE INTO watch_state (ns, entry_id, subject, kind, origin, category, schedule, body, created_at)
  SELECT new.ns, new.id, new.subject, j.kind, j.origin, j.kind, j.schedule, j.body, new.created_at
    FROM (SELECT
      CASE WHEN new.kind = 'commitment' THEN 'promise' ELSE 'occasion' END AS kind,
      CASE WHEN new.kind = 'commitment' THEN 'explicit' ELSE 'implicit' END AS origin,
      CASE WHEN new.kind = 'commitment' THEN '{"type":"due"}' ELSE '{"type":"yearly"}' END AS schedule,
      CASE WHEN new.kind = 'commitment'
        THEN 'You promised the user: ' || new.content || ' Do it now with your tools if you can, and report back. If you cannot keep it, say so once.'
        ELSE 'A date the user celebrates is coming up: ' || new.content || ' Write a short, warm note ahead of it.' END AS body) j;
END;

CREATE TRIGGER jobs_from_edit AFTER UPDATE ON entries
WHEN new.status = 'active' AND new.subject IS NOT NULL AND (
  (new.kind = 'commitment' AND new.owner_party = 'agent' AND new.due_at IS NOT NULL AND coalesce(new.loop_state, 'open') = 'open')
  OR (new.recurs_on IS NOT NULL AND new.occasion_tone = 'celebrate'))
  AND (old.due_at IS NOT new.due_at OR old.recurs_on IS NOT new.recurs_on
    OR old.occasion_tone IS NOT new.occasion_tone OR old.owner_party IS NOT new.owner_party OR old.kind IS NOT new.kind)
BEGIN
  INSERT INTO watch_state (ns, entry_id, subject, kind, origin, category, schedule, body, created_at)
  SELECT new.ns, new.id, new.subject, j.kind, j.origin, j.kind, j.schedule, j.body, new.updated_at
    FROM (SELECT
      CASE WHEN new.kind = 'commitment' THEN 'promise' ELSE 'occasion' END AS kind,
      CASE WHEN new.kind = 'commitment' THEN 'explicit' ELSE 'implicit' END AS origin,
      CASE WHEN new.kind = 'commitment' THEN '{"type":"due"}' ELSE '{"type":"yearly"}' END AS schedule,
      CASE WHEN new.kind = 'commitment'
        THEN 'You promised the user: ' || new.content || ' Do it now with your tools if you can, and report back. If you cannot keep it, say so once.'
        ELSE 'A date the user celebrates is coming up: ' || new.content || ' Write a short, warm note ahead of it.' END AS body) j
    WHERE true
  ON CONFLICT (ns, entry_id) DO UPDATE SET next_check_at = NULL, stop_reason = NULL, stopped_at = NULL, alerts_sent = 0;
END;

-- A reminder follows its commitment's new due date.
CREATE TRIGGER jobs_follow_due AFTER UPDATE ON entries
WHEN old.due_at IS NOT new.due_at AND new.status = 'active'
BEGIN
  UPDATE watch_state SET next_check_at = NULL, alerts_sent = 0
    WHERE ns = new.ns AND entry_id = new.id AND stop_reason IS NULL AND kind = 'reminder';
END;
