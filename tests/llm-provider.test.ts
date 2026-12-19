import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createTestDb } from "./test-helpers.js";
import { getArchivist, LlmArchivist, PassiveArchivist } from "../src/lib/archivist.js";
import {
  DEFAULT_OLLAMA_URL,
  DEFAULT_OPENAI_URL,
  describeEndpoint,
  extractJsonObject,
  generateJson,
  normalizeOpenAiUrl,
  resolveLlmConfig,
} from "../src/lib/llm.js";

const LLM_ENV = [
  "LLM_PROVIDER",
  "LLM_URL",
  "LLM_MODEL",
  "LLM_API_KEY",
  "LLM_TIMEOUT_MS",
  "OLLAMA_URL",
  "OLLAMA_MODEL",
  "OLLAMA_TIMEOUT_MS",
  "ARCHIVIST_STRATEGY",
  "USE_WORKER",
] as const;

/** Runs `fn` with only the given LLM-related env vars set, then restores them. */
async function withEnv(
  overrides: Partial<Record<(typeof LLM_ENV)[number], string>>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const saved = new Map(LLM_ENV.map((key) => [key, process.env[key]]));
  for (const key of LLM_ENV) delete process.env[key];
  Object.assign(process.env, overrides);
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type Captured = { url: string; init: any; body: any };

/** Mocks fetch; `reply` builds the JSON body returned for each request. */
function mockFetch(reply: (call: Captured, index: number) => { status?: number; json?: unknown }) {
  const calls: Captured[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const call = { url: String(url), init, body: JSON.parse(init?.body ?? "{}") };
    calls.push(call);
    const { status = 200, json = {} } = reply(call, calls.length - 1);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Bad Request",
      json: async () => json,
    } as any;
  });
  return { calls, restore: () => fetchMock.mock.restore() };
}

const extraction = {
  importance: 0.6,
  entities: [
    { name: "Stadtbibliothek", type: "Organization", observations: ["hat montags geschlossen"] },
    { name: "Lesekreis", type: "Project", observations: [] },
  ],
  relations: [{ source: "Lesekreis", target: "Stadtbibliothek", relation: "trifft_sich_in" }],
};

const ollamaReply = () => ({ json: { response: JSON.stringify(extraction) } });

function dbWithMemory(id = "m1") {
  const db = createTestDb();
  db.prepare("INSERT INTO memories(id, content, tags) VALUES (?, ?, '[]')").run(
    id,
    "Der Lesekreis trifft sich in der Stadtbibliothek.",
  );
  return db;
}

const entityNames = (db: ReturnType<typeof createTestDb>) =>
  (db.prepare("SELECT name FROM entities ORDER BY name").all() as { name: string }[]).map(
    (row) => row.name,
  );

test("default config is the unchanged Ollama request", async () => {
  await withEnv({}, async () => {
    const db = dbWithMemory();
    const fetchMock = mockFetch(ollamaReply);
    try {
      await new LlmArchivist(db).process("Der Lesekreis trifft sich in der Stadtbibliothek.", "m1");
    } finally {
      fetchMock.restore();
    }
    assert.equal(fetchMock.calls.length, 1);
    const [call] = fetchMock.calls;
    assert.equal(call.url, DEFAULT_OLLAMA_URL);
    assert.equal(call.init.method, "POST");
    assert.deepEqual(call.init.headers, { "Content-Type": "application/json" });
    assert.deepEqual(Object.keys(call.body), ["model", "prompt", "stream", "format"]);
    assert.equal(call.body.model, "llama3");
    assert.equal(call.body.stream, false);
    assert.equal(call.body.format, "json");
    assert.match(call.body.prompt, /original language of the text/);
    assert.match(call.body.prompt, /Stadtbibliothek/);
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.deepEqual(entityNames(db), ["Lesekreis", "Stadtbibliothek"]);
    db.close();
  });
});

test("getArchivist keeps OLLAMA_URL and OLLAMA_MODEL working; LLM_* takes precedence", async () => {
  await withEnv(
    {
      ARCHIVIST_STRATEGY: "llm",
      OLLAMA_URL: "http://ollama.test:11434/api/generate",
      OLLAMA_MODEL: "legacy-model",
    },
    async () => {
      const db = dbWithMemory();
      const fetchMock = mockFetch(ollamaReply);
      try {
        await getArchivist(db).process("text", "m1");
        process.env.LLM_URL = "http://llm.test:11434/api/generate";
        process.env.LLM_MODEL = "new-model";
        await getArchivist(db).process("text", "m1");
      } finally {
        fetchMock.restore();
      }
      assert.equal(fetchMock.calls[0].url, "http://ollama.test:11434/api/generate");
      assert.equal(fetchMock.calls[0].body.model, "legacy-model");
      assert.equal(fetchMock.calls[1].url, "http://llm.test:11434/api/generate");
      assert.equal(fetchMock.calls[1].body.model, "new-model");
      db.close();
    },
  );
});

test("openai provider sends chat completions and parses choices[0].message.content", async () => {
  await withEnv(
    {
      LLM_PROVIDER: "openai",
      LLM_URL: "http://llm.test:1234/v1/",
      LLM_MODEL: "local-model",
    },
    async () => {
      const db = dbWithMemory();
      const fetchMock = mockFetch(() => ({
        json: {
          choices: [
            {
              message: {
                role: "assistant",
                content: `Hier ist das Ergebnis:\n\`\`\`json\n${JSON.stringify(extraction)}\n\`\`\``,
              },
            },
          ],
        },
      }));
      try {
        await new LlmArchivist(db).process("Der Lesekreis trifft sich in der Stadtbibliothek.", "m1");
      } finally {
        fetchMock.restore();
      }
      const [call] = fetchMock.calls;
      assert.equal(call.url, "http://llm.test:1234/v1/chat/completions");
      assert.equal(call.body.model, "local-model");
      assert.equal(call.body.stream, false);
      assert.deepEqual(call.body.response_format, { type: "json_object" });
      assert.equal(call.body.messages.length, 1);
      assert.equal(call.body.messages[0].role, "user");
      assert.match(call.body.messages[0].content, /Stadtbibliothek/);
      assert.equal(call.body.format, undefined);
      assert.equal(call.body.prompt, undefined);
      assert.equal(call.init.headers.Authorization, undefined);
      assert.deepEqual(entityNames(db), ["Lesekreis", "Stadtbibliothek"]);
      assert.deepEqual(
        db.prepare("SELECT source, target, relation FROM relations").all(),
        [{ source: "Lesekreis", target: "Stadtbibliothek", relation: "trifft_sich_in" }],
      );
      db.close();
    },
  );
});

test("openai provider retries without response_format when the server rejects it", async () => {
  await withEnv({ LLM_PROVIDER: "openai" }, async () => {
    const fetchMock = mockFetch((_call, index) =>
      index === 0
        ? { status: 400, json: { error: "response_format.type must be json_schema" } }
        : { json: { choices: [{ message: { content: '{"title":"Lesen"}' } }] } },
    );
    let result: any;
    try {
      result = await generateJson("prompt", resolveLlmConfig());
    } finally {
      fetchMock.restore();
    }
    assert.equal(fetchMock.calls.length, 2);
    assert.equal(fetchMock.calls[0].url, DEFAULT_OPENAI_URL);
    assert.deepEqual(fetchMock.calls[0].body.response_format, { type: "json_object" });
    assert.equal(fetchMock.calls[1].body.response_format, undefined);
    assert.deepEqual(result, { title: "Lesen" });
  });
});

test("LLM_API_KEY is sent as a Bearer header only when set", async () => {
  for (const provider of ["ollama", "openai"]) {
    await withEnv({ LLM_PROVIDER: provider, LLM_API_KEY: "test-key-123" }, async () => {
      const fetchMock = mockFetch(() => ({
        json: provider === "openai"
          ? { choices: [{ message: { content: "{}" } }] }
          : { response: "{}" },
      }));
      try {
        await generateJson("prompt");
      } finally {
        fetchMock.restore();
      }
      assert.deepEqual(fetchMock.calls[0].init.headers, {
        "Content-Type": "application/json",
        Authorization: "Bearer test-key-123",
      });
    });
  }
});

test("OLLAMA_URL and OLLAMA_MODEL only apply to the ollama provider", async () => {
  await withEnv(
    { OLLAMA_URL: "http://ollama.test/api/generate", OLLAMA_MODEL: "legacy-model" },
    () => {
      const ollama = resolveLlmConfig();
      assert.equal(ollama.url, "http://ollama.test/api/generate");
      assert.equal(ollama.model, "legacy-model");

      process.env.LLM_PROVIDER = "openai";
      const openai = resolveLlmConfig();
      assert.equal(openai.url, DEFAULT_OPENAI_URL);
      assert.equal(openai.model, "llama3");
    },
  );
});

test("an unknown LLM_PROVIDER disables the LLM archivist instead of guessing", async () => {
  await withEnv({ ARCHIVIST_STRATEGY: "llm", LLM_PROVIDER: "opnai" }, () => {
    assert.throws(() => resolveLlmConfig(), /Unknown LLM_PROVIDER "opnai"/);
    const db = createTestDb();
    assert.ok(getArchivist(db) instanceof PassiveArchivist);
    db.close();
  });
});

test("a hung LLM is aborted after LLM_TIMEOUT_MS and nothing is written", async () => {
  await withEnv({ LLM_TIMEOUT_MS: "50", OLLAMA_TIMEOUT_MS: "60000" }, async () => {
    assert.equal(resolveLlmConfig().timeoutMs, 50);
    const db = dbWithMemory();
    let signal: AbortSignal | undefined;
    const fetchMock = mock.method(globalThis, "fetch", (_url: any, init: any) => {
      signal = init?.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    });
    const started = Date.now();
    try {
      await assert.rejects(generateJson("prompt"), { name: "TimeoutError" });
      await new LlmArchivist(db).process("text", "m1");
    } finally {
      fetchMock.mock.restore();
    }
    assert.ok(signal?.aborted);
    assert.ok(Date.now() - started < 5_000);
    assert.deepEqual(entityNames(db), []);
    db.close();
  });
});

test("timeout falls back to OLLAMA_TIMEOUT_MS, then 15 s", async () => {
  await withEnv({ OLLAMA_TIMEOUT_MS: "5000" }, () => {
    assert.equal(resolveLlmConfig().timeoutMs, 5000);
    delete process.env.OLLAMA_TIMEOUT_MS;
    assert.equal(resolveLlmConfig().timeoutMs, 15_000);
    process.env.LLM_TIMEOUT_MS = "not-a-number";
    assert.equal(resolveLlmConfig().timeoutMs, 15_000);
  });
});

test("helpers: URL normalization, endpoint redaction, JSON extraction", () => {
  assert.equal(normalizeOpenAiUrl("http://h:1234/v1"), "http://h:1234/v1/chat/completions");
  assert.equal(
    normalizeOpenAiUrl("https://h/v1/chat/completions/"),
    "https://h/v1/chat/completions",
  );
  assert.equal(
    describeEndpoint("https://user:secret@llm.test/v1/chat/completions?key=abc"),
    "https://llm.test/v1/chat/completions",
  );
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(
    extractJsonObject('Sure! {"a":"x } y","b":{"c":[1,2]}} trailing {'),
    { a: "x } y", b: { c: [1, 2] } },
  );
  assert.deepEqual(extractJsonObject('{broken {"ok":true}'), { ok: true });
  assert.throws(() => extractJsonObject("no json here"), /no JSON object/);
});
