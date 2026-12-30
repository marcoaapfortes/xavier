import type { StoreContext } from "../storage/entries.js";
import { ValidationError } from "../core/errors.js";

/** What a text is embedded for. Some models (bge, nomic, Voyage) embed queries and documents differently. */
export type EmbedPurpose = "query" | "document";

/**
 * The embedding model: `{ id, dims, embed(texts) }`. `id` names the model and its settings;
 * changing it re-embeds everything in the background, and search only uses vectors made
 * by the current `id`.
 */
export interface Embedder {
  id: string;
  dims: number;
  embed(texts: string[], purpose: EmbedPurpose): Promise<ArrayLike<number>[]>;
  /**
   * Vector matches at or below this cosine similarity are not candidates. Model-specific:
   * unrelated texts score 0.3 to 0.5 on many models. Default 0.
   */
  minSimilarity?: number;
  /** Releases the model, for embedders that hold one in-process. Call before the process exits. */
  close?(): Promise<void>;
}

/** Texts per `embed` call. */
export const EMBED_BATCH = 32;
const REPLACE_VECTOR = ` ON CONFLICT (ns, entry_id, model) DO UPDATE SET rowid = DEFAULT, dims = excluded.dims, data = excluded.data,
  embed_state = excluded.embed_state, subject = excluded.subject, content_hash = excluded.content_hash`;

const MAX_CACHED_VECTORS = 50_000;

/**
 * Scales a vector to unit length and stores each component as a signed byte. The dot product
 * of two stored vectors, over 127², is then their cosine similarity to within about 1%.
 */
export function quantize(v: ArrayLike<number>): Int8Array {
  const n = v.length;
  let norm = 0;
  for (let i = 0; i < n; i++) {
    const x = v[i] ?? 0;
    norm += x * x;
  }
  norm = Math.sqrt(norm) || 1;
  const out = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    const x = v[i] ?? 0;
    out[i] = Math.max(-127, Math.min(127, Math.round((x / norm) * 127)));
  }
  return out;
}

/** A BLOB as each driver returns it: Uint8Array or Buffer, ArrayBuffer, or an array of numbers. */
export function blobBytes(value: unknown): Int8Array | null {
  if (value instanceof Uint8Array) return new Int8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Int8Array(value);
  if (Array.isArray(value)) return Int8Array.from(value as number[], (b) => (b << 24) >> 24);
  return null;
}

interface SubjectVectors {
  version: string;
  ids: string[];
  data: Int8Array;
}

/**
 * The vectors of one namespace for the current model: background embedding, and search
 * with an in-memory cache per subject, keyed by the subject's latest vector write.
 */
export class Vectors {
  private readonly cache = new Map<string, SubjectVectors>();
  private cachedVectors = 0;

  constructor(
    private readonly ctx: StoreContext,
    readonly embedder: Embedder,
    private readonly onError: (err: unknown) => void,
    private readonly maxCachedVectors = MAX_CACHED_VECTORS,
  ) {
    if (!embedder.id || !(Number.isInteger(embedder.dims) && embedder.dims > 0)) {
      throw new ValidationError(["embed needs an id and a whole number of dims"]);
    }
  }

  /**
   * The ids of the subject's (and shared) entries closest to the query, best first. An
   * embedding failure is reported and returns nothing, so search carries on without vectors.
   */
  async search(query: string, subject: string | null, limit: number): Promise<string[]> {
    const queryVec = this.embedder
      .embed([query], "query")
      .then(([v]) => quantize(this.checked(v)))
      .catch((err: unknown) => {
        this.onError(err);
        return null;
      });
    const [q, { ids, data }] = await Promise.all([queryVec, this.load(subject)]);
    if (!q) return [];
    const dims = this.embedder.dims;
    const min = (this.embedder.minSimilarity ?? 0) * 127 * 127;
    const top: { i: number; s: number }[] = [];
    for (let i = 0; i < ids.length; i++) {
      let s = 0;
      const o = i * dims;
      for (let d = 0; d < dims; d++) s += (q[d] ?? 0) * (data[o + d] ?? 0);
      if (s <= min) continue;
      if (top.length < limit) {
        top.push({ i, s });
        if (top.length === limit) top.sort((a, b) => b.s - a.s);
      } else {
        const last = top[limit - 1];
        if (last && s > last.s) {
          top[limit - 1] = { i, s };
          for (let j = limit - 1; j > 0; j--) {
            const cur = top[j];
            const prev = top[j - 1];
            if (!cur || !prev || cur.s <= prev.s) break;
            top[j] = prev;
            top[j - 1] = cur;
          }
        }
      }
    }
    if (top.length < limit) top.sort((a, b) => b.s - a.s);
    return top.flatMap((t) => {
      const id = ids[t.i];
      return id === undefined ? [] : [id];
    });
  }

  /**
   * One bounded pass: drops vectors of entries that are no longer active or of another
   * model, then embeds up to `limit` active entries that have no vector for their current
   * text. Returns how many were embedded.
   */
  async embedPending(limit = EMBED_BATCH): Promise<number> {
    const { ns } = this.ctx;
    const model = this.embedder.id;
    await this.ctx.db.execute(
      `DELETE FROM vectors WHERE rowid IN (
         SELECT v.rowid FROM vectors v LEFT JOIN entries e ON e.ns = v.ns AND e.id = v.entry_id
          WHERE v.ns = ? AND (v.model <> ? OR e.id IS NULL OR e.status <> 'active') LIMIT 1000)`,
      [ns, model],
    );
    const { rows } = await this.ctx.db.execute(
      `SELECT e.id, e.content, e.content_hash FROM entries e
         LEFT JOIN vectors v ON v.ns = e.ns AND v.entry_id = e.id AND v.model = ?
        WHERE e.ns = ? AND e.status = 'active' AND (v.entry_id IS NULL OR v.content_hash IS DISTINCT FROM e.content_hash)
        ORDER BY e.seq DESC LIMIT ?`,
      [model, ns, limit],
    );
    if (!rows.length) return 0;
    const embedded: Int8Array[] = [];
    for (let i = 0; i < rows.length; i += EMBED_BATCH) {
      const texts = rows.slice(i, i + EMBED_BATCH).map((r) => String(r.content));
      const out = await this.embedder.embed(texts, "document");
      if (out.length !== texts.length)
        throw new ValidationError([`embed returned ${out.length} vectors for ${texts.length} texts`]);
      for (const v of out) embedded.push(quantize(this.checked(v)));
    }
    const pg = this.ctx.db.dialect === "postgres";
    await this.ctx.db.batch(
      rows.flatMap((r, i) => {
        const vec = embedded[i];
        if (!vec) return [];
        return [
          {
            sql: `INSERT ${pg ? "" : "OR REPLACE "}INTO vectors (ns, entry_id, model, dims, data, embed_state, subject, content_hash)
              SELECT ns, id, ?, ?, ?, 'ready', subject, content_hash FROM entries
              WHERE ns = ? AND id = ? AND status = 'active' AND content_hash IS NOT DISTINCT FROM ?${pg ? REPLACE_VECTOR : ""}`,
            params: [model, this.embedder.dims, new Uint8Array(vec.buffer), ns, r.id, r.content_hash],
          },
        ];
      }),
    );
    return rows.length;
  }

  /** Whether any active entry is waiting for a vector. */
  async pending(): Promise<boolean> {
    const { rows } = await this.ctx.db.execute(
      `SELECT 1 FROM entries e
         LEFT JOIN vectors v ON v.ns = e.ns AND v.entry_id = e.id AND v.model = ?
        WHERE e.ns = ? AND e.status = 'active' AND (v.entry_id IS NULL OR v.content_hash IS DISTINCT FROM e.content_hash) LIMIT 1`,
      [this.embedder.id, this.ctx.ns],
    );
    return rows.length > 0;
  }

  /** Drops every cached vector (I13: after a forget, nothing of it stays in memory either). */
  evict(): void {
    this.cache.clear();
    this.cachedVectors = 0;
  }

  private checked(v: ArrayLike<number> | undefined): ArrayLike<number> {
    if (v?.length === this.embedder.dims) return v;
    throw new ValidationError([`embed returned ${v?.length ?? 0} dimensions, expected ${this.embedder.dims}`]);
  }

  private async load(subject: string | null): Promise<SubjectVectors> {
    const { ns } = this.ctx;
    const model = this.embedder.id;
    const { rows: stamp } =
      subject !== null
        ? await this.ctx.db.execute(
            `SELECT sum(n) AS n, max(r) AS r FROM (
               SELECT count(*) AS n, max(rowid) AS r FROM vectors WHERE ns = ? AND model = ? AND subject = ?
               UNION ALL
               SELECT count(*) AS n, max(rowid) AS r FROM vectors WHERE ns = ? AND model = ? AND subject IS NULL
             ) stamps`,
            [ns, model, subject, ns, model],
          )
        : await this.ctx.db.execute(
            "SELECT count(*) AS n, max(rowid) AS r FROM vectors WHERE ns = ? AND model = ? AND subject IS NULL",
            [ns, model],
          );
    const version = `${Number(stamp[0]?.n ?? 0)}:${Number(stamp[0]?.r ?? 0)}`;
    const key = subject ?? "";
    const hit = this.cache.get(key);
    if (hit?.version === version) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }

    const dims = this.embedder.dims;
    const { rows } =
      subject !== null
        ? await this.ctx.db.execute(
            `SELECT entry_id, data FROM vectors WHERE ns = ? AND model = ? AND subject = ? AND dims = ?
             UNION ALL
             SELECT entry_id, data FROM vectors WHERE ns = ? AND model = ? AND subject IS NULL AND dims = ?`,
            [ns, model, subject, dims, ns, model, dims],
          )
        : await this.ctx.db.execute(
            "SELECT entry_id, data FROM vectors WHERE ns = ? AND model = ? AND subject IS NULL AND dims = ?",
            [ns, model, dims],
          );
    const ids: string[] = [];
    const data = new Int8Array(rows.length * dims);
    for (const row of rows) {
      const bytes = blobBytes(row.data);
      if (bytes?.length !== dims) continue;
      data.set(bytes, ids.length * dims);
      ids.push(String(row.entry_id));
    }
    const loaded = { version, ids, data: data.subarray(0, ids.length * dims) };
    const prev = this.cache.get(key);
    if (prev) {
      this.cachedVectors -= prev.ids.length;
      this.cache.delete(key);
    }
    if (loaded.ids.length <= this.maxCachedVectors) {
      while (
        this.cachedVectors + loaded.ids.length > this.maxCachedVectors ||
        this.cache.size >= this.maxCachedVectors
      ) {
        const oldest = this.cache.entries().next().value;
        if (!oldest) break;
        this.cache.delete(oldest[0]);
        this.cachedVectors -= oldest[1].ids.length;
      }
      this.cache.set(key, loaded);
      this.cachedVectors += loaded.ids.length;
    }
    return loaded;
  }
}
