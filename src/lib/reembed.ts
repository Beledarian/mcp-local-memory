import type { Database } from 'better-sqlite3';
import { assertEmbeddingDimensions } from './embeddings.js';
import {
  getStoredEmbeddingModel,
  getStoredEmbeddingProvider,
  recordEmbeddingInfo,
} from './embedding_metadata.js';

// Recomputes every memory and entity vector with a new embedding model.
// All vectors are computed before the database is touched, then swapped in a
// single transaction, so an interrupted run never leaves mixed-model vectors.

export type EmbedFn = (text: string) => Promise<ArrayLike<number>>;

interface Snapshot {
  memories: { count: number; maxRowid: number };
  entities: { count: number; maxRowid: number };
}

export interface ReembedPlan {
  storedProvider: string | undefined;
  storedModel: string | undefined;
  targetProvider: string;
  targetModel: string;
  memories: number;
  entities: number;
}

export interface ReembedResult extends ReembedPlan {
  memoryVectors: number;
  entityVectors: number;
}

const snapshotOf = (db: Database, table: 'memories' | 'entities') =>
  db.prepare(`SELECT count(*) AS count, coalesce(max(rowid), 0) AS maxRowid FROM ${table}`)
    .get() as { count: number; maxRowid: number };

const takeSnapshot = (db: Database): Snapshot => ({
  memories: snapshotOf(db, 'memories'),
  entities: snapshotOf(db, 'entities'),
});

export const planReembed = (
  db: Database,
  targetModel: string,
  targetProvider = 'transformers',
): ReembedPlan => {
  const snapshot = takeSnapshot(db);
  const storedModel = getStoredEmbeddingModel(db);
  const storedProvider = getStoredEmbeddingProvider(db) ?? (storedModel ? 'transformers' : undefined);
  return {
    storedProvider,
    storedModel,
    targetProvider,
    targetModel,
    memories: snapshot.memories.count,
    entities: snapshot.entities.count,
  };
};

const toBlob = (vector: ArrayLike<number>) => Buffer.from(new Float32Array(vector).buffer);

const assertFiniteVector = (model: string, vector: ArrayLike<number>) => {
  for (let i = 0; i < vector.length; i++) {
    if (typeof vector[i] !== 'number' || !Number.isFinite(vector[i])) {
      throw new Error(`Embedding model "${model}" produced a non-finite value at index ${i}.`);
    }
  }
};

export const reembedDatabase = async (
  db: Database,
  targetModel: string,
  embed: EmbedFn,
  onProgress?: (done: number, total: number) => void,
  targetProvider = 'transformers',
): Promise<ReembedResult> => {
  const plan = planReembed(db, targetModel, targetProvider);
  const before = takeSnapshot(db);
  const beforeDataVersion = db.pragma('data_version', { simple: true });

  const memories = db.prepare('SELECT rowid, content FROM memories ORDER BY rowid')
    .all() as { rowid: number; content: string }[];
  // Same text the server embeds for entities (graph_ops / archivist).
  const entities = db.prepare('SELECT rowid, name, type FROM entities ORDER BY rowid')
    .all() as { rowid: number; name: string; type: string }[];

  const total = memories.length + entities.length;
  let done = 0;
  const embedChecked = async (text: string) => {
    const vector = await embed(text);
    assertEmbeddingDimensions(targetModel, vector);
    assertFiniteVector(targetModel, vector);
    onProgress?.(++done, total);
    return toBlob(vector);
  };

  if (total === 0) {
    // Validate the target model's output size even when no rows need re-embedding.
    const probe = await embed('dimension check');
    assertEmbeddingDimensions(targetModel, probe);
    assertFiniteVector(targetModel, probe);
  }

  const memoryVectors: [number, Buffer][] = [];
  for (const m of memories) memoryVectors.push([m.rowid, await embedChecked(m.content)]);
  const entityVectors: [number, Buffer][] = [];
  for (const e of entities) entityVectors.push([e.rowid, await embedChecked(`${e.name} ${e.type}`)]);

  const swap = db.transaction(() => {
    const after = takeSnapshot(db);
    const afterDataVersion = db.pragma('data_version', { simple: true });
    if (
      afterDataVersion !== beforeDataVersion ||
      JSON.stringify(after) !== JSON.stringify(before)
    ) {
      throw new Error(
        'The database changed while vectors were being computed. ' +
        'Stop the MCP server and run the re-embedding again.',
      );
    }
    db.prepare('DELETE FROM vec_items').run();
    const insertItem = db.prepare('INSERT INTO vec_items (rowid, embedding) VALUES (?, ?)');
    for (const [rowid, blob] of memoryVectors) insertItem.run(BigInt(rowid), blob);

    db.prepare('DELETE FROM vec_entities').run();
    const insertEntity = db.prepare('INSERT INTO vec_entities (rowid, embedding) VALUES (?, ?)');
    for (const [rowid, blob] of entityVectors) insertEntity.run(BigInt(rowid), blob);

    recordEmbeddingInfo(db, targetModel, targetProvider);
  });
  swap.immediate();

  return { ...plan, memoryVectors: memoryVectors.length, entityVectors: entityVectors.length };
};
