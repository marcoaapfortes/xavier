-- §4.2: embeddings. A vector belongs to the subject of its entry, so search loads one
-- subject's vectors (and the shared ones) without a join, and remembers the content it was
-- made from, so an edited entry is embedded again.
ALTER TABLE vectors ADD COLUMN subject TEXT;
ALTER TABLE vectors ADD COLUMN content_hash TEXT;
CREATE INDEX vectors_by_subject ON vectors (ns, model, subject);
