import type { Database } from 'better-sqlite3';
import { DEFAULT_EMBEDDING_MODEL } from './embeddings.js';

// Records which embedding model produced the stored vectors, so switching
// EMBEDDING_MODEL on an existing database is detected instead of silently
// comparing vectors from different models.

const MODEL_KEY = 'model';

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

export const getStoredEmbeddingModel = (db: Database): string | undefined => {
  if (!hasTable(db, 'embedding_metadata')) return undefined;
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
    const items = countVectorTable(db, 'vec_items');
    const entities = countVectorTable(db, 'vec_entities');
    if (items.status === 'unreadable' || entities.status === 'unreadable') {
      // Do not permanently stamp configuredModel if existing vec0 tables could not be counted.
      storedModel = DEFAULT_EMBEDDING_MODEL;
    } else {
      storedModel = items.count + entities.count === 0 ? configuredModel : DEFAULT_EMBEDDING_MODEL;
      recordEmbeddingModel(db, storedModel);
    }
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
