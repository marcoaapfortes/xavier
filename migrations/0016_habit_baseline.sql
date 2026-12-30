-- §3.8: a habit keeps its baseline — when it last happened and how often — on its own
-- row, so a gap ("this usually happens and it has not") is visible to code without
-- walking premises every check. The gardener sets them; nothing else does.
ALTER TABLE entries ADD COLUMN last_seen_at TEXT;
ALTER TABLE entries ADD COLUMN period_days INTEGER;
