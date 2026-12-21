// import { pipeline } from '@huggingface/transformers';

/** Vector size of the vec_items / vec_entities tables (see db/schema.ts). */
export const EMBEDDING_DIMENSIONS = 384;
export const DEFAULT_EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';

export interface EmbeddingConfig {
  /** Hugging Face model id loaded by transformers.js. */
  model: string;
  /** Optional transformers.js dtype, e.g. "q8" or "fp32". */
  dtype?: string;
  /** Optional transformers.js model cache directory. */
  cacheDir?: string;
}

const envValue = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

/**
 * EMBEDDING_MODEL selects the feature-extraction model, for example
 * Xenova/paraphrase-multilingual-MiniLM-L12-v2 for non-English memories.
 * It must produce EMBEDDING_DIMENSIONS-sized vectors.
 */
export const getEmbeddingConfig = (): EmbeddingConfig => ({
  model: envValue('EMBEDDING_MODEL') ?? DEFAULT_EMBEDDING_MODEL,
  dtype: envValue('EMBEDDING_DTYPE'),
  cacheDir: envValue('EMBEDDING_CACHE_DIR'),
});

export class EmbeddingDimensionError extends Error {
  constructor(model: string, actual: number) {
    super(
      `Embedding model "${model}" produces ${actual}-dimensional vectors, but the ` +
      `database stores ${EMBEDDING_DIMENSIONS}-dimensional vectors. Choose a ` +
      `${EMBEDDING_DIMENSIONS}-dimensional model (for example ` +
      `Xenova/paraphrase-multilingual-MiniLM-L12-v2) or unset EMBEDDING_MODEL.`,
    );
    this.name = 'EmbeddingDimensionError';
  }
}

export const assertEmbeddingDimensions = (model: string, vector: ArrayLike<number>): void => {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingDimensionError(model, vector.length);
  }
};

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
}

export class NoOpEmbedder implements EmbeddingProvider {
  async embed(text: string): Promise<number[]> {
    console.error("Using NoOpEmbedder. Semantic search will not work effectively.");
    return new Array(EMBEDDING_DIMENSIONS).fill(0);
  }
}

export class LocalEmbedder implements EmbeddingProvider {
  private pipe: any;
  private initPromise: Promise<void> | null = null;

  constructor(readonly config: EmbeddingConfig = getEmbeddingConfig()) {}

  async init() {
    if (this.pipe) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        // Dynamic import to avoid sharp dependency if not used or broken
        const { env, pipeline } = await import('@huggingface/transformers');
        const options: Record<string, unknown> = {};
        if (this.config.dtype) options.dtype = this.config.dtype;
        if (this.config.cacheDir) {
          env.cacheDir = this.config.cacheDir;
          options.cache_dir = this.config.cacheDir;
        }
        this.pipe = await pipeline(
          'feature-extraction',
          this.config.model,
          Object.keys(options).length > 0 ? (options as any) : undefined,
        );
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  async embed(text: string): Promise<number[]> {
    if (!this.pipe) await this.init();

    const result = await this.pipe(text, { pooling: 'mean', normalize: true });
    // result is a Tensor { data: Float32Array(...) }
    assertEmbeddingDimensions(this.config.model, result.data);
    return Array.from(result.data);
  }
}

let globalEmbedder: EmbeddingProvider | null = null;

export const getEmbedder = (): EmbeddingProvider => {
    if (!globalEmbedder) {
        if (process.env.TEST_MODE === 'true') {
            globalEmbedder = new NoOpEmbedder();
        } else {
            globalEmbedder = new LocalEmbedder();
        }
    }
    return globalEmbedder;
};
