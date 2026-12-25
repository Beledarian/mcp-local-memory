import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import Database from "better-sqlite3";
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  DEFAULT_OLLAMA_EMBEDDING_URL,
  DEFAULT_OPENAI_EMBEDDING_URL,
  EMBEDDING_DIMENSIONS,
  EmbeddingDimensionError,
  RemoteEmbedder,
  createEmbedder,
  getEmbeddingConfig,
  l2Normalize,
  normalizeOllamaEmbedUrl,
  normalizeOpenAiEmbedUrl,
} from "../src/lib/embeddings.js";
import {
  checkEmbeddingModel,
  embeddingMismatchWarning,
  getStoredEmbeddingModel,
  getStoredEmbeddingProvider,
  recordEmbeddingInfo,
  recordEmbeddingModel,
} from "../src/lib/embedding_metadata.js";
import { planReembed, reembedDatabase } from "../src/lib/reembed.js";
import { createTestDb } from "./test-helpers.js";

const EMBED_ENV = [
  "EMBEDDING_PROVIDER",
  "EMBEDDING_URL",
  "EMBEDDING_MODEL",
  "EMBEDDING_API_KEY",
  "EMBEDDING_TIMEOUT_MS",
  "EMBEDDING_DTYPE",
  "EMBEDDING_CACHE_DIR",
  "OLLAMA_URL",
  "LLM_URL",
  "LLM_API_KEY",
] as const;

async function withEnv(
  overrides: Partial<Record<(typeof EMBED_ENV)[number], string>>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const saved = new Map(EMBED_ENV.map((k) => [k, process.env[k]]));
  for (const k of EMBED_ENV) delete process.env[k];
  Object.assign(process.env, overrides);
  try {
    await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

type Captured = { url: string; init: any; body: any };

function mockFetch(
  reply: (call: Captured, index: number) => { status?: number; statusText?: string; json?: unknown; text?: string },
) {
  const calls: Captured[] = [];
  let cancelledBodies = 0;
  const fetchMock = mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const call = { url: String(url), init, body: JSON.parse(init?.body ?? "{}") };
    calls.push(call);
    const { status = 200, statusText, json = {}, text } = reply(call, calls.length - 1);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: statusText ?? (status === 200 ? "OK" : "Error"),
      body: {
        cancel: async () => {
          cancelledBodies++;
        },
      },
      json: async () => {
        if (text !== undefined) {
          return JSON.parse(text);
        }
        return json;
      },
    } as any;
  });
  return { calls, getCancelledBodies: () => cancelledBodies, restore: () => fetchMock.mock.restore() };
}

const makeVec = (first = 3, second = 4, len = EMBEDDING_DIMENSIONS) => {
  const v = new Array(len).fill(0);
  if (len > 0) v[0] = first;
  if (len > 1) v[1] = second;
  return v;
};

test("embedding config isolates URLs and API keys from LLM_* / OLLAMA_* and validates provider/timeout", async () => {
  await withEnv(
    {
      OLLAMA_URL: "http://ollama.test:11434/api/generate",
      LLM_URL: "https://api.openai.com/v1/chat/completions",
      LLM_API_KEY: "secret-llm-key",
    },
    () => {
      const tf = getEmbeddingConfig();
      assert.equal(tf.provider, "transformers");
      assert.equal(tf.model, DEFAULT_EMBEDDING_MODEL);
      assert.equal(tf.url, undefined);
      assert.equal(tf.apiKey, undefined);

      process.env.EMBEDDING_PROVIDER = "OLLAMA";
      const ol = getEmbeddingConfig();
      assert.equal(ol.provider, "ollama");
      assert.equal(ol.url, DEFAULT_OLLAMA_EMBEDDING_URL);
      assert.equal(ol.model, DEFAULT_OLLAMA_EMBEDDING_MODEL);
      assert.equal(ol.apiKey, undefined);

      process.env.EMBEDDING_PROVIDER = "openai";
      const oa = getEmbeddingConfig();
      assert.equal(oa.provider, "openai");
      assert.equal(oa.url, DEFAULT_OPENAI_EMBEDDING_URL);
      assert.equal(oa.model, DEFAULT_OLLAMA_EMBEDDING_MODEL);
      assert.equal(oa.apiKey, undefined);
    },
  );

  assert.throws(
    () => getEmbeddingConfig({ EMBEDDING_PROVIDER: "hf" }),
    /Unknown EMBEDDING_PROVIDER "hf"/,
  );

  assert.equal(getEmbeddingConfig({ EMBEDDING_TIMEOUT_MS: "5000" }).timeoutMs, 5000);
  for (const bad of ["0", "-1", "1.5", "abc", "Infinity", "2147483648", "1e15"]) {
    assert.equal(
      getEmbeddingConfig({ EMBEDDING_TIMEOUT_MS: bad }).timeoutMs,
      DEFAULT_EMBEDDING_TIMEOUT_MS,
      `expected fallback for EMBEDDING_TIMEOUT_MS=${bad}`,
    );
  }
});

test("URL normalizers handle trailing slashes/query strings and reject invalid schemes or Ollama /v1", () => {
  assert.equal(normalizeOllamaEmbedUrl("http://localhost:11434"), "http://localhost:11434/api/embed");
  assert.equal(normalizeOllamaEmbedUrl("http://localhost:11434/"), "http://localhost:11434/api/embed");
  assert.equal(normalizeOllamaEmbedUrl("http://localhost:11434/api/embed/"), "http://localhost:11434/api/embed");
  assert.equal(
    normalizeOllamaEmbedUrl("https://embed.test:11434/proxy/?token=abc"),
    "https://embed.test:11434/proxy/api/embed?token=abc",
  );
  assert.throws(() => normalizeOllamaEmbedUrl("http://localhost:11434/v1"), /must not end with "\/v1"/);
  assert.throws(() => normalizeOllamaEmbedUrl("http://localhost:11434/v1/embeddings"), /must not end with "\/v1"/);
  assert.throws(() => normalizeOllamaEmbedUrl("file:///tmp/embed"), /protocol/);
  assert.throws(() => normalizeOllamaEmbedUrl("not-a-url"), /Invalid EMBEDDING_URL/);

  assert.equal(normalizeOpenAiEmbedUrl("http://localhost:1234/v1"), "http://localhost:1234/v1/embeddings");
  assert.equal(normalizeOpenAiEmbedUrl("http://localhost:1234/v1/"), "http://localhost:1234/v1/embeddings");
  assert.equal(
    normalizeOpenAiEmbedUrl("https://h/openai/deployments/m/embeddings/?api-version=2024-06-01"),
    "https://h/openai/deployments/m/embeddings?api-version=2024-06-01",
  );
  assert.throws(() => normalizeOpenAiEmbedUrl("file:///etc/passwd"), /protocol/);
  assert.throws(() => normalizeOpenAiEmbedUrl("://bad"), /Invalid EMBEDDING_URL/);
});

test("RemoteEmbedder handles ollama and openai requests, Bearer auth, and overflow-safe L2 normalization", async () => {
  const fetchMock = mockFetch((call) => {
    if (call.url.includes("/api/embed")) {
      return { json: { embeddings: [makeVec(3, 4)] } };
    }
    return { json: { data: [{ embedding: makeVec(3e200, 4e200) }] } };
  });

  try {
    const ollama = createEmbedder(
      getEmbeddingConfig({ EMBEDDING_PROVIDER: "ollama", EMBEDDING_MODEL: "all-minilm" }),
    );
    assert.ok(ollama instanceof RemoteEmbedder);
    const olVec = await ollama.embed("hello world");
    assert.equal(olVec.length, EMBEDDING_DIMENSIONS);
    assert.ok(Math.abs(olVec[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(olVec[1] - 0.8) < 1e-6);
    assert.equal(fetchMock.calls[0].url, DEFAULT_OLLAMA_EMBEDDING_URL);
    assert.deepEqual(fetchMock.calls[0].body, { model: "all-minilm", input: "hello world" });
    assert.equal(fetchMock.calls[0].init.headers.Authorization, undefined);

    const openai = createEmbedder(
      getEmbeddingConfig({
        EMBEDDING_PROVIDER: "openai",
        EMBEDDING_URL: "https://llm.test/v1",
        EMBEDDING_MODEL: "local-384",
        EMBEDDING_API_KEY: "emb-secret-key",
      }),
    );
    const oaVec = await openai.embed("corporate query");
    assert.equal(oaVec.length, EMBEDDING_DIMENSIONS);
    assert.ok(Math.abs(oaVec[0] - 0.6) < 1e-6);
    assert.ok(Math.abs(oaVec[1] - 0.8) < 1e-6);
    assert.equal(fetchMock.calls[1].url, "https://llm.test/v1/embeddings");
    assert.deepEqual(fetchMock.calls[1].body, { model: "local-384", input: "corporate query" });
    assert.equal(fetchMock.calls[1].init.headers.Authorization, "Bearer emb-secret-key");
  } finally {
    fetchMock.restore();
  }

  assert.deepEqual(l2Normalize([0, 0, 0]), [0, 0, 0]);

  const huge = l2Normalize(new Array(EMBEDDING_DIMENSIONS).fill(1e308));
  const expectedComponent = 1 / Math.sqrt(EMBEDDING_DIMENSIONS);
  assert.ok(huge.every((v) => Number.isFinite(v) && Math.abs(v - expectedComponent) < 1e-12));
  assert.ok(Array.from(new Float32Array(huge)).every(Number.isFinite));
});

test("RemoteEmbedder rejects wrong dims, zero vectors, non-finite values, HTTP errors, and non-JSON proxy pages without leaking secrets", async () => {
  const cases: Array<{
    name: string;
    reply: () => any;
    expected: RegExp | (new (...args: any[]) => Error);
    expectCancel?: boolean;
  }> = [
    {
      name: "wrong dimension",
      reply: () => ({ json: { embeddings: [makeVec(1, 2, 768)] } }),
      expected: EmbeddingDimensionError,
    },
    {
      name: "zero vector",
      reply: () => ({ json: { embeddings: [new Array(EMBEDDING_DIMENSIONS).fill(0)] } }),
      expected: /zero vector/,
    },
    {
      name: "non-finite value",
      reply: () => ({ json: { embeddings: [makeVec(Number.NaN, 1)] } }),
      expected: /non-finite/,
    },
    {
      name: "missing vector",
      reply: () => ({ json: { embeddings: [] } }),
      expected: /no embedding vector/,
    },
    {
      name: "HTTP 500 cancels body and redacts creds",
      reply: () => ({ status: 500, statusText: "Internal Server Error" }),
      expected: /^Embedding request to https:\/\/embed\.test\/api\/embed failed: 500 Internal Server Error$/,
      expectCancel: true,
    },
    {
      name: "HTTP 200 HTML proxy page",
      reply: () => ({ text: "<html>SSO Login</html>" }),
      expected: /^Embedding endpoint https:\/\/embed\.test\/api\/embed returned non-JSON response\.$/,
    },
  ];

  for (const tc of cases) {
    const fetchMock = mockFetch(tc.reply);
    try {
      const embedder = new RemoteEmbedder(
        getEmbeddingConfig({
          EMBEDDING_PROVIDER: "ollama",
          EMBEDDING_URL: "https://user:supersecret@embed.test/api/embed?api_key=leakme",
          EMBEDDING_API_KEY: "bearer-secret-xyz",
        }),
      );
      await assert.rejects(() => embedder.embed("text"), (err: any) => {
        if (tc.expected instanceof RegExp) {
          assert.match(err.message, tc.expected, tc.name);
        } else {
          assert.ok(err instanceof tc.expected, tc.name);
        }
        assert.ok(!err.message.includes("supersecret"), `${tc.name}: leaked URL password`);
        assert.ok(!err.message.includes("leakme"), `${tc.name}: leaked query param`);
        assert.ok(!err.message.includes("bearer-secret-xyz"), `${tc.name}: leaked API key`);
        return true;
      });
      if (tc.expectCancel) {
        assert.equal(fetchMock.getCancelledBodies(), 1, tc.name);
      }
    } finally {
      fetchMock.restore();
    }
  }
});

test("RemoteEmbedder aborts hung requests after EMBEDDING_TIMEOUT_MS", async () => {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  let signal: AbortSignal | undefined;
  const fetchMock = mock.method(globalThis, "fetch", (_url: any, init: any) => {
    signal = init?.signal;
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        clearTimeout(keepAlive);
        activeTimers.delete(keepAlive);
        reject(signal!.reason);
      };
      const keepAlive = setTimeout(() => {
        activeTimers.delete(keepAlive);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("mock fetch was not aborted before safety timeout"));
      }, 5_000);
      activeTimers.add(keepAlive);
      signal!.addEventListener("abort", onAbort, { once: true });
    });
  });

  const started = Date.now();
  try {
    const embedder = new RemoteEmbedder(
      getEmbeddingConfig({
        EMBEDDING_PROVIDER: "ollama",
        EMBEDDING_URL: "https://user:pw@embed.test/api/embed?key=q",
        EMBEDDING_TIMEOUT_MS: "50",
      }),
    );
    await assert.rejects(() => embedder.embed("slow"), (err: any) => {
      assert.equal(err.name, "TimeoutError");
      assert.ok(!err.message.includes("pw"));
      assert.ok(!err.message.includes("key=q"));
      return true;
    });
    assert.ok(signal?.aborted);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    fetchMock.mock.restore();
  }
});

test("embedding_metadata and reembed track provider + model and default legacy records to transformers", async () => {
  const db = createTestDb();
  try {
    // Legacy record with model only (no provider row) is treated as transformers.
    db.prepare("CREATE TABLE IF NOT EXISTS embedding_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
    db.prepare("INSERT INTO embedding_metadata (key, value) VALUES ('model', 'all-minilm')").run();

    const status = checkEmbeddingModel(db, "all-minilm", "ollama");
    assert.deepEqual(status, {
      status: "mismatch",
      storedProvider: "transformers",
      storedModel: "all-minilm",
      configuredProvider: "ollama",
      configuredModel: "all-minilm",
    });
    const warning = embeddingMismatchWarning(status, "/data/memory.db");
    assert.match(warning, /--provider ollama --model all-minilm/);
    assert.match(warning, /EMBEDDING_PROVIDER=transformers EMBEDDING_MODEL=all-minilm/);

    db.prepare("INSERT INTO memories (id, content) VALUES ('m1', 'airgapped fact')").run();
    const plan = planReembed(db, "all-minilm", "ollama");
    assert.equal(plan.storedProvider, "transformers");
    assert.equal(plan.targetProvider, "ollama");

    await assert.rejects(
      () => reembedDatabase(db, "all-minilm", async () => makeVec(Number.POSITIVE_INFINITY, 0), undefined, "ollama"),
      /non-finite/,
    );

    const res = await reembedDatabase(db, "all-minilm", async () => makeVec(1, 0), undefined, "ollama");
    assert.equal(res.targetProvider, "ollama");
    assert.equal(getStoredEmbeddingProvider(db), "ollama");
    assert.equal(getStoredEmbeddingModel(db), "all-minilm");
    assert.equal(checkEmbeddingModel(db, "all-minilm", "ollama").status, "match");

    recordEmbeddingModel(db, DEFAULT_EMBEDDING_MODEL);
    assert.equal(getStoredEmbeddingProvider(db), "transformers");
    assert.equal(getStoredEmbeddingModel(db), DEFAULT_EMBEDDING_MODEL);
  } finally {
    db.close();
  }
});

test("embedding_metadata unreadable vec0 defaults storedProvider to transformers without writing", (t) => {
  if (process.platform === "win32" && process.arch === "arm64") {
    t.skip("sqlite-vec unavailable on Windows ARM64");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-emb-unreadable-"));
  const dbPath = path.join(dir, "unreadable.db");
  try {
    // Create a real vec0 virtual table in a subprocess, then remove its rowids
    // shadow table so a plain connection without sqlite-vec cannot count it.
    const initScript = `
      import Database from 'better-sqlite3';
      import * as sqliteVec from 'sqlite-vec';
      const db = new Database(${JSON.stringify(dbPath)});
      sqliteVec.load(db);
      db.exec("CREATE TABLE embedding_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
      db.exec("CREATE VIRTUAL TABLE vec_items USING vec0(embedding float[384]);");
      db.close();
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", initScript]);
    const rw = new Database(dbPath);
    try {
      rw.exec("DROP TABLE vec_items_rowids;");
    } finally {
      rw.close();
    }

    const db = new Database(dbPath);
    try {
      const status = checkEmbeddingModel(db, "all-minilm", "ollama");
      assert.deepEqual(status, {
        status: "mismatch",
        storedProvider: "transformers",
        storedModel: DEFAULT_EMBEDDING_MODEL,
        configuredProvider: "ollama",
        configuredModel: "all-minilm",
      });
      assert.equal(getStoredEmbeddingModel(db), undefined);
      assert.equal(getStoredEmbeddingProvider(db), undefined);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts/reembed.mjs --dry-run --provider re-resolves config and scripts/retag-memories.mjs handles pre-metadata, failed, and matching remote providers", async (t) => {
  const distReembed = path.resolve("dist", "lib", "reembed.js");
  if (!fs.existsSync(distReembed)) {
    t.skip("dist/ not built yet");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mem-emb-cli-"));
  const dbPath = path.join(dir, "test.db");
  const legacyDbPath = path.join(dir, "legacy.db");
  const freshDbPath = path.join(dir, "fresh.db");
  const schemaSql = `
    CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, tags TEXT, importance REAL DEFAULT 0.5, lifecycle_state TEXT DEFAULT 'active', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags);
    CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT, type TEXT, auto_generated INTEGER DEFAULT 0);
    CREATE TABLE relations (source TEXT, target TEXT, relation TEXT, auto_generated INTEGER DEFAULT 0);
    CREATE TABLE entity_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT, content TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, conversation_id TEXT);
    CREATE TABLE embedding_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `;
  const hasSqliteVec = process.platform !== "win32" || process.arch !== "arm64";
  const addVecTables = (targetPath: string, seedFirstRow = false) => {
    const initScript = `
      import Database from 'better-sqlite3';
      import * as sqliteVec from 'sqlite-vec';
      const db = new Database(${JSON.stringify(targetPath)});
      sqliteVec.load(db);
      db.exec("CREATE VIRTUAL TABLE vec_items USING vec0(embedding float[384]); CREATE VIRTUAL TABLE vec_entities USING vec0(embedding float[384]);");
      ${seedFirstRow ? `db.prepare("INSERT INTO vec_items(rowid, embedding) VALUES (1, ?)").run(Buffer.from(new Float32Array(384).fill(0.1).buffer));` : ""}
      db.close();
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", initScript]);
  };

  try {
    const rw = new Database(dbPath);
    rw.exec(schemaSql);
    rw.exec("INSERT INTO memories (id, content, tags) VALUES ('m1', 'Local note', '[\"note\"]');");
    recordEmbeddingInfo(rw, DEFAULT_EMBEDDING_MODEL, "transformers");
    rw.close();

    const out = execFileSync(
      process.execPath,
      [path.resolve("scripts", "reembed.mjs"), "--db", dbPath, "--provider", "ollama"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          EMBEDDING_PROVIDER: "transformers",
          EMBEDDING_URL: "https://user:urlsecret@embed.test/api/embed?token=qsecret",
          EMBEDDING_API_KEY: "do-not-print-me",
        },
      },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.targetProvider, "ollama");
    assert.equal(parsed.targetModel, DEFAULT_OLLAMA_EMBEDDING_MODEL);
    assert.equal(parsed.endpoint, "https://embed.test/api/embed");
    assert.equal(parsed.upToDate, false);
    assert.ok(!out.includes("do-not-print-me"));
    assert.ok(!out.includes("urlsecret"));
    assert.ok(!out.includes("qsecret"));

    if (hasSqliteVec) {
      // 1) retag-memories.mjs --apply fails closed on provider mismatch.
      addVecTables(dbPath, false);
      let mismatchErr = "";
      try {
        execFileSync(
          process.execPath,
          [path.resolve("scripts", "retag-memories.mjs"), "--db", dbPath, "--apply"],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, EMBEDDING_PROVIDER: "ollama", EMBEDDING_MODEL: "all-minilm" },
          },
        );
        assert.fail("expected retag-memories.mjs to fail closed on provider mismatch");
      } catch (err: any) {
        mismatchErr = String(err.stderr ?? "");
      }
      assert.match(mismatchErr, /stored vectors were produced by "transformers:/);
      assert.match(mismatchErr, /"ollama:all-minilm"/);

      // 2) Legacy pre-metadata DB with vectors warns in --dry-run without mutating.
      const legacy = new Database(legacyDbPath);
      legacy.exec(schemaSql);
      legacy.exec(`
        INSERT INTO memories (id, content, tags) VALUES ('m1', 'Existing vec', '["note"]');
        INSERT INTO memories (id, content, tags) VALUES ('m2', 'Missing vec', '["note"]');
      `);
      legacy.close();
      addVecTables(legacyDbPath, true);
      const legacyDry = execFileSync(
        process.execPath,
        [path.resolve("scripts", "retag-memories.mjs"), "--db", legacyDbPath, "--dry-run"],
        {
          encoding: "utf8",
          env: { ...process.env, EMBEDDING_PROVIDER: "ollama", EMBEDDING_MODEL: "all-minilm" },
        },
      );
      assert.match(legacyDry, /WARNING: stored embedding metadata is "transformers:Xenova\/all-MiniLM-L6-v2"/);
      const legacyCheck = new Database(legacyDbPath, { readonly: true });
      try {
        assert.equal(getStoredEmbeddingModel(legacyCheck), undefined);
      } finally {
        legacyCheck.close();
      }

      // 3) Fresh DB (0 vectors): failed remote embed does NOT stamp embedding_metadata.
      const fresh = new Database(freshDbPath);
      fresh.exec(schemaSql);
      fresh.exec(`
        INSERT INTO memories (id, content, tags) VALUES ('m1', 'Fresh fact', '["note"]');
        INSERT INTO memories_fts (rowid, content, tags) VALUES (1, 'Fresh fact', '["note"]');
      `);
      fresh.close();
      addVecTables(freshDbPath, false);
      assert.throws(() =>
        execFileSync(
          process.execPath,
          [path.resolve("scripts", "retag-memories.mjs"), "--db", freshDbPath, "--apply"],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              EMBEDDING_PROVIDER: "ollama",
              EMBEDDING_URL: "http://127.0.0.1:1/api/embed",
              EMBEDDING_MODEL: "all-minilm",
              EMBEDDING_TIMEOUT_MS: "500",
            },
          },
        ),
      );
      const freshAfterFail = new Database(freshDbPath, { readonly: true });
      try {
        assert.equal(getStoredEmbeddingModel(freshAfterFail), undefined);
        assert.equal(getStoredEmbeddingProvider(freshAfterFail), undefined);
      } finally {
        freshAfterFail.close();
      }

      // 4) Fresh DB (0 vectors): successful remote embed backfills vec_items and stamps provider+model.
      const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ embeddings: [makeVec(3, 4)] }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      try {
        await execFileAsync(
          process.execPath,
          [path.resolve("scripts", "retag-memories.mjs"), "--db", freshDbPath, "--apply"],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              EMBEDDING_PROVIDER: "ollama",
              EMBEDDING_URL: `http://127.0.0.1:${port}/api/embed`,
              EMBEDDING_MODEL: "all-minilm",
            },
          },
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      const freshAfterOk = new Database(freshDbPath, { readonly: true });
      try {
        assert.equal(getStoredEmbeddingProvider(freshAfterOk), "ollama");
        assert.equal(getStoredEmbeddingModel(freshAfterOk), "all-minilm");
        assert.equal(freshAfterOk.prepare("SELECT COUNT(*) FROM vec_items_rowids").pluck().get(), 1);
      } finally {
        freshAfterOk.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
