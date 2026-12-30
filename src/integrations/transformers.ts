import type { Embedder } from "../recall/embed.js";
import type { Prefixes } from "./embeddings.js";

type Extractor = ((
  texts: string[],
  opts: { pooling: "cls" | "mean"; normalize: boolean },
) => Promise<{ tolist(): number[][] }>) & {
  dispose?(): Promise<void>;
};

export interface TransformersEmbedderOptions {
  /** Default `Xenova/bge-small-en-v1.5` (384 dimensions, English). */
  model?: string;
  /** Default 384. */
  dims?: number;
  /** `cls` for bge (the default), `mean` for e5, MiniLM and most others. */
  pooling?: "cls" | "mean";
  /** Default `q8`, the quantized weights: smaller and faster on a CPU. */
  dtype?: string;
  prefixes?: Prefixes;
  minSimilarity?: number;
  /** Builds the feature-extraction pipeline; defaults to importing `@huggingface/transformers`. For tests. */
  load?: (model: string, opts: { dtype: string }) => Promise<Extractor>;
}

export function transformersEmbedder(opts: TransformersEmbedderOptions = {}): Embedder {
  const model = opts.model ?? "Xenova/bge-small-en-v1.5";
  const dims = opts.dims ?? 384;
  const pooling = opts.pooling ?? (/bge/i.test(model) ? "cls" : "mean");
  const dtype = opts.dtype ?? "q8";
  let extractor: Promise<Extractor> | null = null;
  const load =
    opts.load ??
    (async (name: string, o: { dtype: string }) => {
      const pkg = ["@huggingface", "transformers"].join("/");
      const mod = (await import(pkg)) as {
        pipeline: (task: "feature-extraction", model: string, opts: { dtype: string }) => Promise<Extractor>;
      };
      return mod.pipeline("feature-extraction", name, o);
    });
  return {
    id: `transformers:${model}:${pooling}:${dims}`,
    dims,
    minSimilarity: opts.minSimilarity,
    async embed(texts, purpose) {
      extractor ??= load(model, { dtype }).catch((err: unknown) => {
        extractor = null;
        throw err;
      });
      const p = opts.prefixes?.[purpose] ?? "";
      const out = await (await extractor)(p ? texts.map((t) => p + t) : texts, { pooling, normalize: true });
      return out.tolist();
    },
    async close() {
      const loaded = extractor;
      extractor = null;
      if (loaded) await (await loaded.catch(() => null))?.dispose?.();
    },
  };
}
