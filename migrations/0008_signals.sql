-- §2.2: at most one current value per key and subject. `provisional` is a value the lead
-- set during the conversation; the reviewer confirms it (`active`) or replaces it.
CREATE UNIQUE INDEX signals_current ON signals (ns, subject, key) WHERE status IN ('provisional', 'active');
-- `signals.query`: subjects with a given value.
CREATE INDEX signals_by_value ON signals (ns, key, value_json) WHERE status IN ('provisional', 'active');

-- Signals follow their source entry (§2.2, I2). When the entry stops being active
-- (superseded, archived), the values it justified close with it, in the same statement.
-- A forget deletes them outright (§6.2).
CREATE TRIGGER signals_end_with_entry AFTER UPDATE OF status ON entries
WHEN new.status <> 'active' AND old.status = 'active'
BEGIN
  UPDATE signals SET status = 'superseded', valid_to = new.updated_at
    WHERE ns = new.ns AND source_entry_id = new.id AND status IN ('provisional', 'active');
END;

-- An edit means the fact was wrong (§2.6), so what was derived from it is checked again.
CREATE TRIGGER signals_recheck_on_edit AFTER UPDATE OF content ON entries
WHEN new.status = 'active' AND old.content <> new.content
BEGIN
  UPDATE signals SET dirty = 1
    WHERE ns = new.ns AND source_entry_id = new.id AND status IN ('provisional', 'active');
END;

-- `subjects.merge` (§8): a merged subject's later writes land on the subject it joined.
CREATE INDEX subjects_merged ON subjects (ns, merged_into) WHERE merged_into IS NOT NULL;
