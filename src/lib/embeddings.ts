import { describeEndpoint } from './llm.js';

/** Vector size of the vec_items / vec_entities tables (see db/schema.ts). */
export const EMBEDDING_DIMENSIONS = 384;
export const DEFAULT_EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';
export const DEFAULT_OLLAMA_EMBEDDING_MODEL = 'all-minilm';
export const DEFAULT_OLLAMA_EMBEDDING_URL = 'http://localhost:11434/api/embed';
/** LM Studio's local server. No cloud default: nothing leaves the machine unless configured. */
export const DEFAULT_OPENAI_EMBEDDING_URL = 'http://localhost:1234/v1/embeddings';
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 15_000;
const MAX_EMBEDDING_TIMEOUT_MS = 2_147_483_647;

export type EmbeddingBackend = 'transformers' | 'ollama' | 'openai';

export interface EmbeddingConfig {
  provider: EmbeddingBackend;
  /** Model id for the active embedding provider. */
  model: string;
  /** Full endpoint URL when provider is 'ollama' or 'openai'. */
  url?: string;
  /** Optional Bearer token for remote providers. Never logged. */
  apiKey?: string;
  /** Request timeout for remote providers in milliseconds (1..2147483647). */
  timeoutMs: number;
  /** Optional transformers.js dtype, e.g. "q8" or "fp32". */
  dtype?: string;
  /** Optional transformers.js model cache directory. */
  cacheDir?: string;
}

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value ? value : undefined;
};

const parseHttpUrl = (raw: string, label: string): URL => {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid ${label}. Use a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label} protocol "${parsed.protocol}". Use http:// or https://.`);
  }
  return parsed;
};

/**
 * Normalizes an Ollama base URL or full `/api/embed` endpoint while preserving
 * query strings. Rejects `/v1` and `/v1/embeddings` paths so OpenAI-compatible
 * URLs are not misrouted.
 */
export const normalizeOllamaEmbedUrl = (url: string): string => {
  const parsed = parseHttpUrl(url, 'EMBEDDING_URL');
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (/\/api\/embed$/i.test(cleanPath)) {
    parsed.pathname = cleanPath;
  } else if (/\/v1(?:\/embeddings)?$/i.test(cleanPath)) {
    throw new Error(
      'EMBEDDING_URL for EMBEDDING_PROVIDER=ollama must not end with "/v1" or "/v1/embeddings". ' +
      'Omit "/v1" to target Ollama /api/embed, or set EMBEDDING_PROVIDER=openai.',
    );
  } else {
    parsed.pathname = `${cleanPath}/api/embed`;
  }
  return parsed.toString();
};

/**
 * Normalizes an OpenAI-compatible base URL (e.g. `http://host:1234/v1`) or full
 * `/embeddings` endpoint while preserving query strings.
 */
export const normalizeOpenAiEmbedUrl = (url: string): string => {
  const parsed = parseHttpUrl(url, 'EMBEDDING_URL');
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = /\/embeddings$/i.test(cleanPath)
    ? cleanPath
    : `${cleanPath}/embeddings`;
  return parsed.toString();
};

const parseTimeoutMs = (raw: string | undefined): number => {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return DEFAULT_EMBEDDING_TIMEOUT_MS;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_EMBEDDING_TIMEOUT_MS
    ? parsed
    : DEFAULT_EMBEDDING_TIMEOUT_MS;
};

/**
 * Reads embedding configuration from the environment.
 *
 * `EMBEDDING_URL` and `EMBEDDING_API_KEY` intentionally do NOT inherit
 * `OLLAMA_URL`, `LLM_URL`, or `LLM_API_KEY` so chat endpoints and cloud LLM
 * keys are never misrouted across providers or hosts.
 */
export const getEmbeddingConfig = (
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingConfig => {
  const rawProvider = (envValue(env, 'EMBEDDING_PROVIDER') ?? 'transformers').toLowerCase();
  if (rawProvider !== 'transformers' && rawProvider !== 'ollama' && rawProvider !== 'openai') {
    throw new Error(
      `Unknown EMBEDDING_PROVIDER "${rawProvider}". Use "transformers", "ollama", or "openai".`,
    );
  }
  const provider: EmbeddingBackend = rawProvider;
  const timeoutMs = parseTimeoutMs(envValue(env, 'EMBEDDING_TIMEOUT_MS'));

  if (provider === 'transformers') {
    return {
      provider,
      model: envValue(env, 'EMBEDDING_MODEL') ?? DEFAULT_EMBEDDING_MODEL,
      timeoutMs,
      dtype: envValue(env, 'EMBEDDING_DTYPE'),
      cacheDir: envValue(env, 'EMBEDDING_CACHE_DIR'),
    };
  }

  const rawUrl = envValue(env, 'EMBEDDING_URL');
  const url = provider === 'ollama'
    ? normalizeOllamaEmbedUrl(rawUrl ?? DEFAULT_OLLAMA_EMBEDDING_URL)
    : normalizeOpenAiEmbedUrl(rawUrl ?? DEFAULT_OPENAI_EMBEDDING_URL);

  return {
    provider,
    model: envValue(env, 'EMBEDDING_MODEL') ?? DEFAULT_OLLAMA_EMBEDDING_MODEL,
    url,
    apiKey: envValue(env, 'EMBEDDING_API_KEY'),
    timeoutMs,
  };
};

export class EmbeddingDimensionError extends Error {
  constructor(model: string, actual: number) {
    super(
      `Embedding model "${model}" produces ${actual}-dimensional vectors, but the ` +
      `database stores ${EMBEDDING_DIMENSIONS}-dimensional vectors. Choose a ` +
      `${EMBEDDING_DIMENSIONS}-dimensional model (for example ` +
      `Xenova/paraphrase-multilingual-MiniLM-L12-v2 for transformers or ` +
      `all-minilm for ollama) or check EMBEDDING_MODEL / EMBEDDING_PROVIDER.`,
    );
    this.name = 'EmbeddingDimensionError';
  }
}

export const assertEmbeddingDimensions = (model: string, vector: ArrayLike<number>): void => {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingDimensionError(model, vector.length);
  }
};

const maxAbsValue = (vector: ArrayLike<number>): number => {
  let maxAbs = 0;
  for (let i = 0; i < vector.length; i++) {
    const abs = Math.abs(vector[i]);
    if (abs > maxAbs) maxAbs = abs;
  }
  return maxAbs;
};

/**
 * Overflow-safe L2 normalization using max-abs scaling without multiplying back
 * by maxAbs, so huge finite values (e.g. 1e308) stay finite and unit-length.
 * Leaves zero vectors untouched.
 */
export const l2Normalize = (vector: ArrayLike<number>): number[] => {
  const maxAbs = maxAbsValue(vector);
  if (maxAbs === 0) return Array.from(vector);
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const scaled = vector[i] / maxAbs;
    sumSq += scaled * scaled;
  }
  const invSqrt = 1 / Math.sqrt(sumSq);
  if (!Number.isFinite(invSqrt) || invSqrt === 0) return Array.from(vector);
  return Array.from(vector, (v) => (v / maxAbs) * invSqrt);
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

export type LocalEmbedderOptions = Pick<EmbeddingConfig, 'model' | 'dtype' | 'cacheDir'>;

export class LocalEmbedder implements EmbeddingProvider {
  private pipe: any;
  private initPromise: Promise<void> | null = null;

  constructor(readonly config: LocalEmbedderOptions = getEmbeddingConfig()) {}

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

export class RemoteEmbedder implements EmbeddingProvider {
  readonly url: string;
  readonly provider: 'ollama' | 'openai';

  constructor(readonly config: EmbeddingConfig) {
    if (config.provider !== 'ollama' && config.provider !== 'openai') {
      throw new Error(`RemoteEmbedder requires provider "ollama" or "openai", got "${config.provider}".`);
    }
    if (!config.url) {
      throw new Error(`RemoteEmbedder requires an endpoint URL for provider "${config.provider}".`);
    }
    this.provider = config.provider;
    this.url = config.provider === 'ollama'
      ? normalizeOllamaEmbedUrl(config.url)
      : normalizeOpenAiEmbedUrl(config.url);
  }

  async embed(text: string): Promise<number[]> {
    const endpoint = describeEndpoint(this.url);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;

    let response: Response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(this.config.timeoutMs),
        body: JSON.stringify({ model: this.config.model, input: text }),
      });
    } catch (err: any) {
      const wrapped = new Error(`Embedding request to ${endpoint} failed (${err?.name || 'Error'}).`);
      if (err?.name) wrapped.name = err.name;
      throw wrapped;
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      const status = `${response.status ?? ''} ${response.statusText ?? ''}`.trim();
      throw new Error(`Embedding request to ${endpoint} failed: ${status}`);
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      throw new Error(`Embedding endpoint ${endpoint} returned non-JSON response.`);
    }

    const raw = this.provider === 'ollama'
      ? data?.embeddings?.[0]
      : data?.data?.[0]?.embedding;

    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error(`Embedding endpoint ${endpoint} returned no embedding vector.`);
    }
    for (let i = 0; i < raw.length; i++) {
      if (typeof raw[i] !== 'number' || !Number.isFinite(raw[i])) {
        throw new Error(`Embedding endpoint ${endpoint} returned non-finite vector value at index ${i}.`);
      }
    }

    assertEmbeddingDimensions(this.config.model, raw);

    // Zero vectors cause sqlite-vec vec_distance_cosine() to return NULL, which
    // SQLite sorts FIRST in ORDER BY distance ASC and starves KNN recall.
    if (maxAbsValue(raw) === 0) {
      throw new Error(`Embedding endpoint ${endpoint} returned a zero vector.`);
    }

    return l2Normalize(raw);
  }
}

export const createEmbedder = (
  config: EmbeddingConfig = getEmbeddingConfig(),
): EmbeddingProvider => {
  if (config.provider === 'transformers') return new LocalEmbedder(config);
  return new RemoteEmbedder(config);
};

let globalEmbedder: EmbeddingProvider | null = null;

export const getEmbedder = (): EmbeddingProvider => {
    if (!globalEmbedder) {
        if (process.env.TEST_MODE === 'true') {
            globalEmbedder = new NoOpEmbedder();
        } else {
            globalEmbedder = createEmbedder();
        }
    }
    return globalEmbedder;
};
