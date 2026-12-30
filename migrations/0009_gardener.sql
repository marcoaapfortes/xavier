-- §3.3: the gardener. A digest replaces the journal rows it compacts; they stay archived
-- (I3) and point at it, so a forget that deletes one of them deletes the digest too (I13).
ALTER TABLE journal ADD COLUMN replaced_by TEXT;
CREATE INDEX journal_compactable ON journal (ns, created_at) WHERE archived_at IS NULL AND type IN ('note', 'session_summary');
CREATE INDEX journal_by_replaced ON journal (ns, replaced_by) WHERE replaced_by IS NOT NULL;

-- Temporary facts past their expiry are archived by the gardener.
CREATE INDEX entries_expiring ON entries (ns, expires_at) WHERE status = 'active' AND expires_at IS NOT NULL;

-- §2.7: when a premise stops being active, the inferences built on it are checked again.
CREATE TRIGGER inferences_recheck AFTER UPDATE OF status ON entries
WHEN new.status <> 'active' AND old.status = 'active'
BEGIN
  UPDATE entries SET dirty = 1
    WHERE ns = new.ns AND subject IS new.subject AND status = 'active' AND basis = 'inferred' AND premise_ids <> '[]'
      AND EXISTS (SELECT 1 FROM json_each(entries.premise_ids) p WHERE p.value = new.id);
END;
