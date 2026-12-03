import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_EMBEDDING_MODEL,
  EMBEDDING_DIMENSIONS,
  EmbeddingDimensionError,
  assertEmbeddingDimensions,
  getEmbeddingConfig,
} from "../src/lib/embeddings.js";
import {
  checkEmbeddingModel,
  getStoredEmbeddingModel,
  recordEmbeddingModel,
} from "../src/lib/embedding_metadata.js";
import { planReembed, reembedDatabase } from "../src/lib/reembed.js";
import { createTestDb } from "./test-helpers.js";

const MULTILINGUAL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";

const withEnv = (vars: Record<string, string | undefined>, fn: () => void) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

const vectorOf = (value: number) => new Array(EMBEDDING_DIMENSIONS).fill(value);

const readVector = (blob: Buffer) =>
  Array.from(new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4));

const seed = (db: ReturnType<typeof createTestDb>) => {
  db.prepare("INSERT INTO memories (id, content) VALUES ('m1', 'first memory'), ('m2', 'second memory')").run();
  db.prepare("INSERT INTO entities (id, name, type) VALUES ('e1', 'Apollo', 'Project')").run();
  const old = Buffer.from(new Float32Array(vectorOf(0.5)).buffer);
  db.prepare("INSERT INTO vec_items (rowid, embedding) SELECT rowid, ? FROM memories WHERE id = 'm1'").run(old);
  db.prepare("INSERT INTO vec_entities (rowid, embedding) SELECT rowid, ? FROM entities WHERE id = 'e1'").run(old);
};

test("embedding config defaults to the built-in model and reads env overrides", () => {
  withEnv({ EMBEDDING_MODEL: undefined, EMBEDDING_DTYPE: undefined, EMBEDDING_CACHE_DIR: undefined }, () => {
    assert.deepEqual(getEmbeddingConfig(), {
      model: DEFAULT_EMBEDDING_MODEL,
      dtype: undefined,
      cacheDir: undefined,
    });
  });
  withEnv({ EMBEDDING_MODEL: ` ${MULTILINGUAL} `, EMBEDDING_DTYPE: "q8", EMBEDDING_CACHE_DIR: "/data/models" }, () => {
    assert.deepEqual(getEmbeddingConfig(), { model: MULTILINGUAL, dtype: "q8", cacheDir: "/data/models" });
  });
  withEnv({ EMBEDDING_MODEL: "  " }, () => {
    assert.equal(getEmbeddingConfig().model, DEFAULT_EMBEDDING_MODEL);
  });
});

test("a model with the wrong vector size is rejected with an actionable error", () => {
  assert.doesNotThrow(() => assertEmbeddingDimensions("ok", vectorOf(0.1)));
  assert.throws(
    () => assertEmbeddingDimensions("Xenova/bge-base-en-v1.5", new Array(768).fill(0)),
    (error: unknown) =>
      error instanceof EmbeddingDimensionError &&
      /produces 768-dimensional vectors/.test(error.message) &&
      /384-dimensional/.test(error.message),
  );
});

test("a new database records the configured model", () => {
  const db = createTestDb();
  try {
    assert.deepEqual(checkEmbeddingModel(db, MULTILINGUAL), { status: "match", storedModel: MULTILINGUAL });
    assert.equal(getStoredEmbeddingModel(db), MULTILINGUAL);
  } finally {
    db.close();
  }
});

test("existing vectors without a record are attributed to the former default model", () => {
  const db = createTestDb();
  try {
    seed(db);
    assert.deepEqual(checkEmbeddingModel(db, MULTILINGUAL), {
      status: "mismatch",
      storedModel: DEFAULT_EMBEDDING_MODEL,
      configuredModel: MULTILINGUAL,
    });
    // The record is not overwritten by the configured model on mismatch.
    assert.equal(getStoredEmbeddingModel(db), DEFAULT_EMBEDDING_MODEL);
    assert.equal(checkEmbeddingModel(db, DEFAULT_EMBEDDING_MODEL).status, "match");
  } finally {
    db.close();
  }
});

test("reembed replaces every vector, fills missing ones and records the model", async () => {
  const db = createTestDb();
  try {
    seed(db);
    recordEmbeddingModel(db, DEFAULT_EMBEDDING_MODEL);
    assert.deepEqual(planReembed(db, MULTILINGUAL), {
      storedModel: DEFAULT_EMBEDDING_MODEL,
      targetModel: MULTILINGUAL,
      memories: 2,
      entities: 1,
    });

    const embedded: string[] = [];
    const result = await reembedDatabase(db, MULTILINGUAL, async (text) => {
      embedded.push(text);
      return vectorOf(0.25);
    });

    assert.deepEqual(embedded, ["first memory", "second memory", "Apollo Project"]);
    assert.equal(result.memoryVectors, 2);
    assert.equal(result.entityVectors, 1);
    const items = db.prepare("SELECT embedding FROM vec_items").all() as { embedding: Buffer }[];
    assert.equal(items.length, 2);
    for (const row of items) assert.deepEqual(readVector(row.embedding), vectorOf(0.25));
    const entities = db.prepare("SELECT embedding FROM vec_entities").all() as { embedding: Buffer }[];
    assert.equal(entities.length, 1);
    assert.deepEqual(readVector(entities[0].embedding), vectorOf(0.25));
    assert.equal(checkEmbeddingModel(db, MULTILINGUAL).status, "match");
  } finally {
    db.close();
  }
});

test("reembed leaves the database untouched when the model has the wrong size", async () => {
  const db = createTestDb();
  try {
    seed(db);
    recordEmbeddingModel(db, DEFAULT_EMBEDDING_MODEL);
    await assert.rejects(
      reembedDatabase(db, "Xenova/bge-base-en-v1.5", async () => new Array(768).fill(0)),
      EmbeddingDimensionError,
    );
    const item = db.prepare("SELECT embedding FROM vec_items").get() as { embedding: Buffer };
    assert.deepEqual(readVector(item.embedding), vectorOf(0.5));
    assert.equal(getStoredEmbeddingModel(db), DEFAULT_EMBEDDING_MODEL);
  } finally {
    db.close();
  }
});

test("reembed aborts without writing when memories are added during the run", async () => {
  const db = createTestDb();
  try {
    seed(db);
    recordEmbeddingModel(db, DEFAULT_EMBEDDING_MODEL);
    let first = true;
    await assert.rejects(
      reembedDatabase(db, MULTILINGUAL, async () => {
        if (first) {
          first = false;
          db.prepare("INSERT INTO memories (id, content) VALUES ('m3', 'written by the server')").run();
        }
        return vectorOf(0.25);
      }),
      /database changed/,
    );
    const item = db.prepare("SELECT embedding FROM vec_items").get() as { embedding: Buffer };
    assert.deepEqual(readVector(item.embedding), vectorOf(0.5));
    assert.equal(getStoredEmbeddingModel(db), DEFAULT_EMBEDDING_MODEL);
  } finally {
    db.close();
  }
});
