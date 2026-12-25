import type { Database } from 'better-sqlite3';
import { DEFAULT_EMBEDDING_MODEL } from './embeddings.js';

// Records which embedding provider and model produced the stored vectors, so
// switching EMBEDDING_PROVIDER or EMBEDDING_MODEL on an existing database is
// detected instead of silently comparing vectors from different spaces.

const MODEL_KEY = 'model';
const PROVIDER_KEY = 'provider';
const DEFAULT_STORED_PROVIDER = 'transformers';

const hasTable = (db: Database, name: string): boolean =>
  Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name),
  );

export const ensureEmbeddingMetadataTable = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS embedding_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
};

const getMetadataValue = (db: Database, key: string): string | undefined => {
  if (!hasTable(db, 'embedding_metadata')) return undefined;
  const row = db
    .prepare('SELECT value FROM embedding_metadata WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
};

export const getStoredEmbeddingModel = (db: Database): string | undefined =>
  getMetadataValue(db, MODEL_KEY);

export const getStoredEmbeddingProvider = (db: Database): string | undefined =>
  getMetadataValue(db, PROVIDER_KEY);

export const recordEmbeddingInfo = (
  db: Database,
  model: string,
  provider: string = DEFAULT_STORED_PROVIDER,
): void => {
  ensureEmbeddingMetadataTable(db);
  const upsert = db.prepare(`
    INSERT INTO embedding_metadata (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const tx = db.transaction(() => {
    upsert.run(MODEL_KEY, model);
    upsert.run(PROVIDER_KEY, provider);
  });
  tx();
};

export const recordEmbeddingModel = (db: Database, model: string): void => {
  recordEmbeddingInfo(db, model, DEFAULT_STORED_PROVIDER);
};

type VectorCount = { status: 'ok'; count: number } | { status: 'unreadable' };

const countVectorTable = (db: Database, table: 'vec_items' | 'vec_entities'): VectorCount => {
  if (!hasTable(db, table)) return { status: 'ok', count: 0 };
  try {
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
    return { status: 'ok', count: row.n };
  } catch {
    // vec0 virtual tables cannot be queried when sqlite-vec is unavailable;
    // fall back to the plain SQLite shadow table (<table_name>_rowids).
    const shadowTable = `${table}_rowids`;
    if (hasTable(db, shadowTable)) {
      try {
        const row = db.prepare(`SELECT count(*) AS n FROM ${shadowTable}`).get() as { n: number };
        return { status: 'ok', count: row.n };
      } catch {
        return { status: 'unreadable' };
      }
    }
    return { status: 'unreadable' };
  }
};

export const countStoredVectors = (db: Database): number => {
  const items = countVectorTable(db, 'vec_items');
  const entities = countVectorTable(db, 'vec_entities');
  return (items.status === 'ok' ? items.count : 0) + (entities.status === 'ok' ? entities.count : 0);
};

export type EmbeddingModelStatus =
  | { status: 'match'; storedProvider: string; storedModel: string }
  | {
      status: 'mismatch';
      storedProvider: string;
      storedModel: string;
      configuredProvider: string;
      configuredModel: string;
    };

/**
 * Compares the configured provider and model with the metadata recorded for
 * this database. A database without a model record adopts the configured pair
 * when it holds no vectors yet; otherwise its vectors predate this check and
 * were produced by the former hard-coded default (`transformers` / default model).
 * Legacy records with `model` set and no `provider` row are treated as
 * `transformers`.
 */
export const checkEmbeddingModel = (
  db: Database,
  configuredModel: string,
  configuredProvider: string = DEFAULT_STORED_PROVIDER,
): EmbeddingModelStatus => {
  let storedModel = getStoredEmbeddingModel(db);
  let storedProvider = getStoredEmbeddingProvider(db);

  if (!storedModel) {
    const items = countVectorTable(db, 'vec_items');
    const entities = countVectorTable(db, 'vec_entities');
    if (items.status === 'unreadable' || entities.status === 'unreadable') {
      // Do not permanently stamp configured values if existing vec0 tables could not be counted.
      storedModel = DEFAULT_EMBEDDING_MODEL;
      storedProvider = DEFAULT_STORED_PROVIDER;
    } else if (items.count + entities.count === 0) {
      storedModel = configuredModel;
      storedProvider = configuredProvider;
      recordEmbeddingInfo(db, storedModel, storedProvider);
    } else {
      storedModel = DEFAULT_EMBEDDING_MODEL;
      storedProvider = DEFAULT_STORED_PROVIDER;
      recordEmbeddingInfo(db, storedModel, storedProvider);
    }
  } else if (!storedProvider) {
    storedProvider = DEFAULT_STORED_PROVIDER;
  }

  return storedModel === configuredModel && storedProvider === configuredProvider
    ? { status: 'match', storedProvider, storedModel }
    : {
        status: 'mismatch',
        storedProvider,
        storedModel,
        configuredProvider,
        configuredModel,
      };
};

export const embeddingMismatchWarning = (
  status: Extract<EmbeddingModelStatus, { status: 'mismatch' }>,
  dbPath: string,
): string =>
  `[Embeddings] WARNING: stored vectors were produced by "${status.storedProvider}:${status.storedModel}" ` +
  `but active config is "${status.configuredProvider}:${status.configuredModel}". Semantic recall compares ` +
  `vectors from different models and will return poor results. Re-embed the database with ` +
  `"npm run reembed -- --db ${dbPath} --provider ${status.configuredProvider} --model ${status.configuredModel}" ` +
  `(dry run first, then --apply --backup <path>), or restore ` +
  `EMBEDDING_PROVIDER=${status.storedProvider} EMBEDDING_MODEL=${status.storedModel}.`;
