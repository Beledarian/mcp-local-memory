import type { Database } from 'better-sqlite3';
import { DEFAULT_EMBEDDING_MODEL } from './embeddings.js';

// Records which embedding model produced the stored vectors, so switching
// EMBEDDING_MODEL on an existing database is detected instead of silently
// comparing vectors from different models.

const MODEL_KEY = 'model';

export const ensureEmbeddingMetadataTable = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS embedding_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
};

export const getStoredEmbeddingModel = (db: Database): string | undefined => {
  ensureEmbeddingMetadataTable(db);
  const row = db
    .prepare('SELECT value FROM embedding_metadata WHERE key = ?')
    .get(MODEL_KEY) as { value: string } | undefined;
  return row?.value;
};

export const recordEmbeddingModel = (db: Database, model: string): void => {
  ensureEmbeddingMetadataTable(db);
  db.prepare(`
    INSERT INTO embedding_metadata (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(MODEL_KEY, model);
};

const countRows = (db: Database, table: string): number => {
  try {
    return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  } catch {
    return 0; // table missing or vector extension unavailable
  }
};

export const countStoredVectors = (db: Database): number =>
  countRows(db, 'vec_items') + countRows(db, 'vec_entities');

export type EmbeddingModelStatus =
  | { status: 'match'; storedModel: string }
  | { status: 'mismatch'; storedModel: string; configuredModel: string };

/**
 * Compares the configured model with the one recorded for this database.
 * A database without a record adopts the configured model when it holds no
 * vectors yet; otherwise its vectors predate this check and were produced by
 * the former hard-coded default model.
 */
export const checkEmbeddingModel = (db: Database, configuredModel: string): EmbeddingModelStatus => {
  let storedModel = getStoredEmbeddingModel(db);
  if (!storedModel) {
    storedModel = countStoredVectors(db) === 0 ? configuredModel : DEFAULT_EMBEDDING_MODEL;
    recordEmbeddingModel(db, storedModel);
  }
  return storedModel === configuredModel
    ? { status: 'match', storedModel }
    : { status: 'mismatch', storedModel, configuredModel };
};

export const embeddingMismatchWarning = (
  status: Extract<EmbeddingModelStatus, { status: 'mismatch' }>,
  dbPath: string,
): string =>
  `[Embeddings] WARNING: stored vectors were produced by "${status.storedModel}" but ` +
  `EMBEDDING_MODEL is "${status.configuredModel}". Semantic recall compares vectors from ` +
  `different models and will return poor results. Re-embed the database with ` +
  `"npm run reembed -- --db ${dbPath}" (dry run first, then --apply --backup <path>), ` +
  `or restore EMBEDDING_MODEL=${status.storedModel}.`;
