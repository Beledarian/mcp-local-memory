import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  EMBEDDING_DIMENSIONS,
  EmbeddingDimensionError,
  LocalEmbedder,
  assertEmbeddingDimensions,
  getEmbeddingConfig,
} from "../src/lib/embeddings.js";
import {
  checkEmbeddingModel,
  getStoredEmbeddingModel,
  recordEmbeddingModel,
} from "../src/lib/embedding_metadata.js";
import { getDb } from "../src/db/client.js";
import { initSchema } from "../src/db/schema.js";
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
  withEnv({ EMBEDDING_PROVIDER: undefined, EMBEDDING_MODEL: undefined, EMBEDDING_DTYPE: undefined, EMBEDDING_CACHE_DIR: undefined, EMBEDDING_TIMEOUT_MS: undefined }, () => {
    assert.deepEqual(getEmbeddingConfig(), {
      provider: "transformers",
      model: DEFAULT_EMBEDDING_MODEL,
      timeoutMs: DEFAULT_EMBEDDING_TIMEOUT_MS,
      dtype: undefined,
      cacheDir: undefined,
    });
  });
  withEnv({ EMBEDDING_MODEL: ` ${MULTILINGUAL} `, EMBEDDING_DTYPE: "q8", EMBEDDING_CACHE_DIR: "/data/models" }, () => {
    assert.deepEqual(getEmbeddingConfig(), {
      provider: "transformers",
      model: MULTILINGUAL,
      timeoutMs: DEFAULT_EMBEDDING_TIMEOUT_MS,
      dtype: "q8",
      cacheDir: "/data/models",
    });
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
    assert.deepEqual(checkEmbeddingModel(db, MULTILINGUAL), {
      status: "match",
      storedProvider: "transformers",
      storedModel: MULTILINGUAL,
    });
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
      storedProvider: "transformers",
      storedModel: DEFAULT_EMBEDDING_MODEL,
      configuredProvider: "transformers",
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
      storedProvider: "transformers",
      storedModel: DEFAULT_EMBEDDING_MODEL,
      targetProvider: "transformers",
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

test("getStoredEmbeddingModel works on a read-only database without embedding_metadata", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-ro-"));
  const dbPath = path.join(dir, "legacy.db");
  try {
    const rw = new Database(dbPath);
    rw.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT); CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT, type TEXT);");
    rw.close();

    const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(getStoredEmbeddingModel(ro), undefined);
      assert.deepEqual(planReembed(ro, MULTILINGUAL), {
        storedProvider: undefined,
        storedModel: undefined,
        targetProvider: "transformers",
        targetModel: MULTILINGUAL,
        memories: 0,
        entities: 0,
      });
    } finally {
      ro.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkEmbeddingModel falls back to vec0 shadow tables when sqlite-vec is unavailable", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-novec-"));
  const dbPath = path.join(dir, "with-vec.db");
  try {
    // Create a real sqlite-vec database with vectors, then reopen it without loading vec0.
    const withVec = getDb(dbPath);
    initSchema(withVec);
    seed(withVec);
    withVec.close();

    const withoutVec = new Database(dbPath);
    try {
      assert.deepEqual(checkEmbeddingModel(withoutVec, MULTILINGUAL), {
        status: "mismatch",
        storedProvider: "transformers",
        storedModel: DEFAULT_EMBEDDING_MODEL,
        configuredProvider: "transformers",
        configuredModel: MULTILINGUAL,
      });
      assert.equal(getStoredEmbeddingModel(withoutVec), DEFAULT_EMBEDDING_MODEL);
    } finally {
      withoutVec.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reembed validates model dimensions even on an empty database", async () => {
  const db = createTestDb();
  try {
    await assert.rejects(
      reembedDatabase(db, "Xenova/bge-base-en-v1.5", async () => new Array(768).fill(0)),
      EmbeddingDimensionError,
    );
    assert.equal(getStoredEmbeddingModel(db), undefined);
  } finally {
    db.close();
  }
});

test("reembed aborts if another connection modifies the database mid-run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-concurrent-"));
  const dbPath = path.join(dir, "concurrent.db");
  try {
    const db = new Database(dbPath);
    initSchema(db);
    const other = new Database(dbPath);
    try {
      seed(db);
      recordEmbeddingModel(db, DEFAULT_EMBEDDING_MODEL);
      let first = true;
      await assert.rejects(
        reembedDatabase(db, MULTILINGUAL, async () => {
          if (first) {
            first = false;
            // In-place UPDATE preserves count and max(rowid) but bumps PRAGMA data_version.
            other.prepare("UPDATE memories SET content = 'edited concurrently' WHERE id = 'm1'").run();
          }
          return vectorOf(0.25);
        }),
        /database changed/,
      );
      assert.equal(getStoredEmbeddingModel(db), DEFAULT_EMBEDDING_MODEL);
    } finally {
      other.close();
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/reembed.mjs dry-run does not mutate a pre-metadata database", () => {
  const distReembed = path.resolve("dist", "lib", "reembed.js");
  if (!fs.existsSync(distReembed)) return; // unit tests can run before build
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-cli-"));
  const dbPath = path.join(dir, "pre-pr13.db");
  try {
    const rw = new Database(dbPath);
    rw.exec(`
      CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT);
      CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT, type TEXT);
      INSERT INTO memories (id, content) VALUES ('m1', 'hello');
    `);
    rw.close();

    const output = execFileSync(
      process.execPath,
      [path.resolve("scripts", "reembed.mjs"), "--db", dbPath, "--model", MULTILINGUAL],
      { encoding: "utf8" },
    );
    const preview = JSON.parse(output);
    assert.equal(preview.mode, "dry-run");
    assert.equal(preview.storedModel, undefined);
    assert.equal(preview.targetModel, MULTILINGUAL);
    assert.equal(preview.memories, 1);
    assert.equal(preview.entities, 0);

    const check = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const hasMeta = check
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'embedding_metadata'")
        .get();
      assert.equal(hasMeta, undefined);
    } finally {
      check.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalEmbedder.init sets env.cacheDir and reads cached config files without network fetches", async () => {
  const { env } = await import("@huggingface/transformers");
  const savedCacheDir = env.cacheDir;
  const savedFetch = env.fetch;
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-hf-cache-"));
  const uniqueModel = `LocalCacheTestOrg/CachedModel-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const modelDir = path.join(tmpCache, uniqueModel);
  const fetchedUrls: string[] = [];

  try {
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(
      path.join(modelDir, "config.json"),
      JSON.stringify({ model_type: "bert", architectures: ["BertModel"] }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(modelDir, "tokenizer_config.json"),
      JSON.stringify({ tokenizer_class: "BertTokenizer" }),
      "utf8",
    );

    env.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      throw new Error(`Blocked network fetch in test: ${url}`);
    }) as typeof env.fetch;

    const embedder = new LocalEmbedder({ model: uniqueModel, cacheDir: tmpCache });
    await assert.rejects(() => embedder.init());

    assert.equal(env.cacheDir, tmpCache);
    assert.ok(fetchedUrls.length > 0, "expected pipeline() to advance past cached config lookups");
    assert.equal(
      fetchedUrls.some((url) => url.endsWith("/config.json")),
      false,
      `unexpected network fetch for cached config.json: ${fetchedUrls.join(", ")}`,
    );
    assert.equal(
      fetchedUrls.some((url) => url.endsWith("/tokenizer_config.json")),
      false,
      `unexpected network fetch for cached tokenizer_config.json: ${fetchedUrls.join(", ")}`,
    );
  } finally {
    env.cacheDir = savedCacheDir;
    env.fetch = savedFetch;
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});
