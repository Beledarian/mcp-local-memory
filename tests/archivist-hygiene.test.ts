import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { createTestDb } from './test-helpers.js';
import {
  extractFallbackTags,
  isChangelogContent,
  isCleanEntityName,
  sanitizeExtractedEntity,
  sanitizeTag,
  sanitizeTags,
} from '../src/lib/tag_normalizer.js';
import {
  CompositeArchivist,
  getArchivist,
  LlmArchivist,
  NlpArchivist,
  WorkerArchivist,
} from '../src/lib/archivist.js';
import { handleForget, handleRecall, handleRememberFact } from '../src/tools/core.js';
import { handleReadGraph } from '../src/tools/graph_reader.js';
import { pruneUnusedConversations } from '../src/tools/task_handlers.js';
import { getEnabledToolSet } from '../src/tools/profiles.js';
import { NoOpEmbedder } from '../src/lib/embeddings.js';
import { MemoryClusterer } from '../src/lib/clustering.js';

test('tag_normalizer rejects NLP punctuation/stopword/number junk and normalizes aliases', () => {
  assert.equal(sanitizeTag('(INTEL'), null);
  assert.equal(sanitizeTag('100000);'), null);
  assert.equal(sanitizeTag('plugin_bin & plugin_data)'), null);
  assert.equal(sanitizeTag('Modified'), null);
  assert.equal(sanitizeTag('2026'), null);
  assert.equal(sanitizeTag('crates/control-'), null);
  assert.equal(sanitizeTag('higher-'), null);
  assert.equal(sanitizeTag('CMA-'), null);
  assert.equal(sanitizeTag('is Kepler'), null);
  assert.equal(sanitizeTag('"unbalanced'), null);

  assert.equal(sanitizeTag('Hand-lang'), 'hand-lang');
  assert.equal(sanitizeTag('change_log'), 'change-log');
  assert.equal(sanitizeTag('InvisibleHand'), 'ceosim');
  assert.equal(sanitizeTag('source:antigravity'), 'source:antigravity');

  const cleaned = sanitizeTags(['GPU', 'gpu', 'Modified', '(44)', 'Hand-lang', 'rust'], 8);
  assert.deepEqual(cleaned, ['gpu', 'hand-lang', 'rust']);
});

test('caller tags >= 3 skip auto-tags except mandatory change-log exemption', () => {
  const durable = extractFallbackTags(
    'CeoSim runs on Vulkan WGSL on linux-host with Rust',
    ['ceosim', 'vulkan', 'rust'],
    8,
  );
  assert.deepEqual(durable, ['ceosim', 'vulkan', 'rust']);

  assert.equal(isChangelogContent('Modified src/index.ts to fix shutdown'), true);
  const changelog = extractFallbackTags(
    'change_log: Modified src/index.ts to fix shutdown',
    ['mcp', 'transport', 'shutdown'],
    8,
  );
  assert.ok(changelog.includes('change-log'));
});

test('NlpArchivist defangs Trait adjectives, complexConcepts, negation, and star-graph fanout', async () => {
  const db = createTestDb();
  const embedder = new NoOpEmbedder();
  const archivist = new NlpArchivist(db);

  // Negation veto: must NOT emit loves/likes relation
  await handleRememberFact(db, embedder, archivist, {
    text: 'Alice does not love Python and avoids manual boilerplate.',
    tags: ['preferences', 'python', 'alice'],
  });

  const traits = db.prepare("SELECT * FROM entities WHERE type = 'Trait'").all();
  assert.equal(traits.length, 0, 'Trait adjectives must be disabled by default');

  const negRels = db.prepare("SELECT * FROM relations WHERE relation IN ('loves', 'likes')").all();
  assert.equal(negRels.length, 0, 'Negated sentence must not emit positive relation');

  // Strict 2-entity allowlisted relation works
  await handleRememberFact(db, embedder, archivist, {
    text: 'CeoSim uses Vulkan.',
    tags: ['ceosim', 'vulkan', 'gpu'],
  });
  const goodRel = db.prepare("SELECT * FROM relations WHERE relation = 'uses'").all() as any[];
  assert.equal(goodRel.length, 1);
  assert.equal(goodRel[0].source, 'CeoSim');
  assert.equal(goodRel[0].target, 'Vulkan');

  // 3+ entities in one sentence must NOT star-graph fan out
  await handleRememberFact(db, embedder, archivist, {
    text: 'Docker uses Caddy and Forgejo and Tailscale.',
    tags: ['infra', 'docker', 'caddy'],
  });
  const dockerRels = db.prepare("SELECT * FROM relations WHERE source = 'Docker'").all();
  assert.equal(dockerRels.length, 0, 'Multi-entity sentence must not create star-graph fanout');

  db.close();
});

test('handleRecall enforces 30-day CHANGELOG_TTL_DAYS across SQL branches and honors bypasses', async () => {
  const db = createTestDb();
  const embedder = new NoOpEmbedder();
  const archivist = new NlpArchivist(db);

  // Insert one old changelog (60 days ago), one fresh changelog (5 days ago), and one old durable fact (60 days ago)
  db.prepare(`
    INSERT INTO memories (id, content, tags, importance, lifecycle_state, created_at)
    VALUES
      ('old-cl', 'change_log: Modified wgpu pipeline shader layout', '["change-log","wgpu"]', 0.35, 'active', datetime('now', '-60 days')),
      ('new-cl', 'change_log: Updated wgpu pipeline bind group', '["change-log","wgpu"]', 0.35, 'active', datetime('now', '-5 days')),
      ('old-durable', 'wgpu pipeline requires deterministic subgroup fallback', '["wgpu","ceosim"]', 0.50, 'active', datetime('now', '-60 days'))
  `).run();

  const defaultRes = await handleRecall(db, embedder, { query: 'wgpu pipeline', limit: 10, json: true });
  const defaultParsed = JSON.parse(defaultRes.content[0].text);
  const defaultArr = Array.isArray(defaultParsed) ? defaultParsed : (defaultParsed.results || defaultParsed.memories || []);
  const defaultIds = defaultArr.map((r: any) => r.id);
  assert.ok(defaultIds.includes('old-durable'), 'Old durable memory must remain searchable');
  assert.ok(defaultIds.includes('new-cl'), 'Recent (<30d) changelog must remain searchable');
  assert.ok(!defaultIds.includes('old-cl'), 'Expired (>30d) changelog must be excluded by default');

  const bypassRes = await handleRecall(db, embedder, {
    query: 'wgpu pipeline',
    limit: 10,
    json: true,
    include_changelogs: true,
  });
  const bypassParsed = JSON.parse(bypassRes.content[0].text);
  const bypassArr = Array.isArray(bypassParsed) ? bypassParsed : (bypassParsed.results || bypassParsed.memories || []);
  const bypassIds = bypassArr.map((r: any) => r.id);
  assert.ok(bypassIds.includes('old-cl'), 'include_changelogs=true must return expired changelogs');

  db.close();
});

test('pruneUnusedConversations removes expired taskless rows and preserves task-linked rows', () => {
  const db = createTestDb();
  db.prepare(`
    INSERT INTO conversations (id, name, created_at, last_active) VALUES
      ('old-orphan', 'Old Orphan', datetime('now', '-30 days'), datetime('now', '-30 days')),
      ('fresh-orphan', 'Fresh Orphan', datetime('now', '-1 days'), datetime('now', '-1 days')),
      ('old-with-task', 'Active Task Convo', datetime('now', '-30 days'), datetime('now', '-30 days'))
  `).run();
  db.prepare(`
    INSERT INTO tasks (id, conversation_id, content, status) VALUES ('t1', 'old-with-task', 'Keep me', 'pending')
  `).run();

  const pruned = pruneUnusedConversations(db, 7);
  assert.equal(pruned, 1);

  const remaining = db.prepare('SELECT id FROM conversations ORDER BY id').all().map((r: any) => r.id);
  assert.deepEqual(remaining, ['fresh-orphan', 'old-with-task']);
  db.close();
});

test('MCP_TOOL_PROFILE gates tools cleanly (full=24, core-with-tasks=18, core-minimal=13)', () => {
  assert.equal(getEnabledToolSet({ MCP_TOOL_PROFILE: 'full' }).size, 24);
  assert.equal(getEnabledToolSet({ MCP_TOOL_PROFILE: 'core-with-tasks' }).size, 18);
  const minimal = getEnabledToolSet({ MCP_TOOL_PROFILE: 'core-minimal' });
  assert.equal(minimal.size, 13);
  assert.ok(minimal.has('recall'));
  assert.ok(minimal.has('read_graph'));
  assert.ok(!minimal.has('add_todo'));
  assert.ok(!minimal.has('init_conversation'));
  assert.ok(!minimal.has('add_task'));
  assert.ok(!minimal.has('cli'));
});

test('read_graph escapes quotes in FTS lookup and joins by rowid; MemoryClusterer handles zero-norm vectors', async () => {
  const db = createTestDb();
  db.prepare(`INSERT INTO entities (id, name, type, observations) VALUES ('e1', '"QuotedEntity', 'Concept', '[]')`).run();
  db.prepare(`INSERT INTO memories (id, content, tags) VALUES ('m1', 'Notes about QuotedEntity in research', '["research"]')`).run();

  // Must not throw SqliteError: unterminated string
  const graphRes = handleReadGraph(db, { center: '"QuotedEntity', json: true });
  const parsed = JSON.parse(graphRes.content[0].text);
  assert.equal(parsed.nodes.length, 1);

  // Clean entity name check
  assert.equal(isCleanEntityName('(UHD'), false);
  assert.equal(isCleanEntityName('Vulkan'), true);

  // Zero-norm vector guard in clusterer
  const clusterer = new MemoryClusterer(db);
  const clusters = await clusterer.cluster(2);
  assert.ok(Array.isArray(clusters));

  db.close();
});

test('NlpArchivist sanitizes extracted entities, rejects "Project is", and supports uppercase/hyphenated projects and compounds', async () => {
  assert.equal(sanitizeExtractedEntity('"(WGSL)"'), 'WGSL');
  assert.equal(sanitizeExtractedEntity('"Kepler"'), 'Kepler');
  assert.equal(sanitizeExtractedEntity('Project is'), null);
  assert.equal(sanitizeExtractedEntity('100000);'), null);
  assert.equal(sanitizeExtractedEntity('UTF-8'), 'UTF-8');
  assert.equal(sanitizeExtractedEntity('API-v2'), 'API-v2');
  assert.equal(sanitizeExtractedEntity('End-to-end'), 'End-to-end');

  const db = createTestDb();
  try {
    const embedder = new NoOpEmbedder();
    const archivist = new NlpArchivist(db);

    await handleRememberFact(db, embedder, archivist, {
      text: 'Project is ready and uses "(WGSL)" with UTF-8 and API-v2.',
      tags: ['kepler', 'wgsl', 'encoding'],
    });

    const names = (
      db.prepare('SELECT name FROM entities ORDER BY name').all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.ok(!names.includes('Project is'), `Must never extract "Project is": ${JSON.stringify(names)}`);
    assert.ok(names.includes('WGSL'), `Sanitized wrapper entity WGSL expected: ${JSON.stringify(names)}`);
    assert.ok(names.includes('UTF-8'), `Hyphenated compound UTF-8 expected: ${JSON.stringify(names)}`);
    assert.ok(names.includes('API-v2'), `Hyphenated compound API-v2 expected: ${JSON.stringify(names)}`);

    await handleRememberFact(db, embedder, archivist, {
      text: 'Project GPU uses Postgres. Project Alpha-1 runs on Orion.',
      tags: ['apollo', 'postgres', 'orion'],
    });
    const projectNames = (
      db.prepare("SELECT name FROM entities WHERE type = 'Project' ORDER BY name").all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.ok(projectNames.includes('Project GPU'), `Expected Project GPU in ${JSON.stringify(projectNames)}`);
    assert.ok(projectNames.includes('Project Alpha-1'), `Expected Project Alpha-1 in ${JSON.stringify(projectNames)}`);
  } finally {
    db.close();
  }
});

test('NlpArchivist suppresses shadowed sub-spans so "Project Apollo uses WGSL." preserves its relation', async () => {
  const db = createTestDb();
  try {
    const embedder = new NoOpEmbedder();
    const archivist = new NlpArchivist(db);

    await handleRememberFact(db, embedder, archivist, {
      text: 'Project Apollo uses WGSL.',
      tags: ['apollo', 'wgsl', 'shaders'],
    });

    const entities = db.prepare('SELECT name, type, auto_generated FROM entities ORDER BY name').all() as Array<{
      name: string;
      type: string;
      auto_generated: number;
    }>;
    assert.deepEqual(entities, [
      { name: 'Project Apollo', type: 'Project', auto_generated: 1 },
      { name: 'WGSL', type: 'Concept', auto_generated: 1 },
    ]);

    const relations = db.prepare('SELECT source, target, relation, auto_generated FROM relations').all() as Array<{
      source: string;
      target: string;
      relation: string;
      auto_generated: number;
    }>;
    assert.deepEqual(relations, [
      { source: 'Project Apollo', target: 'WGSL', relation: 'uses', auto_generated: 1 },
    ]);
  } finally {
    db.close();
  }
});

test('NlpArchivist rejects multi-clause and mixed-voice relations while keeping clean single-clause passive relations', async () => {
  const db = createTestDb();
  try {
    const embedder = new NoOpEmbedder();
    const archivist = new NlpArchivist(db);

    // Semicolon clause split
    await handleRememberFact(db, embedder, archivist, {
      text: 'Kepler uses Postgres; however Vega prefers Orion.',
      tags: ['kepler', 'postgres', 'vega'],
    });
    // Subordinating / contrasting clause splitters
    await handleRememberFact(db, embedder, archivist, {
      text: 'Apollo uses WGSL, whereas Artemis prefers Postgres.',
      tags: ['apollo', 'artemis', 'wgsl'],
    });
    await handleRememberFact(db, embedder, archivist, {
      text: 'Orion uses Postgres although it is slow.',
      tags: ['orion', 'postgres', 'perf'],
    });
    // Mixed passive + active allowlisted patterns in same sentence
    await handleRememberFact(db, embedder, archivist, {
      text: 'WGSL is used by Vega and requires WGSL.',
      tags: ['vega', 'wgsl', 'mixed'],
    });

    const badRels = db.prepare('SELECT * FROM relations').all();
    assert.equal(badRels.length, 0, `Multi-clause / mixed-voice sentences must not emit relations: ${JSON.stringify(badRels)}`);

    // Clean single-clause passive voice still works
    await handleRememberFact(db, embedder, archivist, {
      text: 'Postgres is used by Ada.',
      tags: ['ada', 'postgres', 'db'],
    });
    const passiveRels = db.prepare('SELECT source, target, relation FROM relations').all();
    assert.deepEqual(passiveRels, [
      { source: 'Ada', target: 'Postgres', relation: 'uses' },
    ]);
  } finally {
    db.close();
  }
});

test('LlmArchivist records observation provenance in entity_observations + memory_observations, sanitizes tags, uses resolvedEntityMap, and cleans up on handleForget', async () => {
  const db = createTestDb();
  const prevModel = process.env.OLLAMA_MODEL;
  const prevTimeout = process.env.OLLAMA_TIMEOUT_MS;
  process.env.OLLAMA_MODEL = 'qwen-test';
  process.env.OLLAMA_TIMEOUT_MS = '5000';

  const capturedBodies: any[] = [];
  const capturedSignals: any[] = [];
  let payloadIdx = 0;
  const payloads = [
    {
      importance: 0.75,
      entities: [
        { name: 'Artemis', type: 'Project', observations: ['uses WGSL kernels', 'shared fact'] },
        { name: 'Kepler', type: 'Organization', observations: ['maintains Artemis'] },
        { name: 'Keplers', type: 'Person', observations: ['lead researcher'] },
      ],
      relations: [
        { source: 'Keplers', target: 'Artemis', relation: 'works_on' },
      ],
    },
    {
      importance: 0.65,
      entities: [
        { name: 'Artemis', type: 'Project', observations: ['shared fact', 'runs on Orion'] },
      ],
      relations: [],
    },
  ];

  const fetchMock = mock.method(globalThis, 'fetch', async (_url: any, init: any) => {
    capturedBodies.push(JSON.parse(init?.body || '{}'));
    capturedSignals.push(init?.signal);
    const body = payloads[payloadIdx++];
    return {
      ok: true,
      json: async () => ({ response: JSON.stringify(body) }),
    } as any;
  });

  try {
    const embedder = new NoOpEmbedder();
    const archivist = new LlmArchivist(db, 'http://localhost:0/api/generate');

    const res1 = await handleRememberFact(db, embedder, archivist, {
      text: 'Keplers works on Artemis for Kepler.',
      tags: ['(BAD', 'artemis'],
    });
    const mem1 = res1.content[0].text.match(/ID: ([0-9a-f-]+)/)?.[1];
    assert.ok(mem1);

    // Check Ollama model & AbortSignal were sent
    assert.equal(capturedBodies[0].model, 'qwen-test');
    assert.ok(capturedSignals[0] instanceof AbortSignal);

    // Entities JSON column must stay '[]'; observations must live in entity_observations with auto_generated=1
    const artemis = db.prepare("SELECT id, observations, auto_generated FROM entities WHERE name = 'Artemis'").get() as any;
    assert.equal(artemis.observations, '[]');
    assert.equal(artemis.auto_generated, 1);

    const obsRows1 = db.prepare(
      'SELECT content, auto_generated FROM entity_observations WHERE entity_id = ? ORDER BY content',
    ).all(artemis.id) as Array<{ content: string; auto_generated: number }>;
    assert.deepEqual(obsRows1, [
      { content: 'shared fact', auto_generated: 1 },
      { content: 'uses WGSL kernels', auto_generated: 1 },
    ]);

    const memObsCount1 = (
      db.prepare('SELECT COUNT(*) AS n FROM memory_observations WHERE memory_id = ?').get(mem1) as { n: number }
    ).n;
    assert.equal(memObsCount1, 4);

    // Step 4 relation endpoint must use Step 2 resolvedEntityMap ('Keplers' Person, NOT colliding with 'Kepler' Org)
    const rels = db.prepare('SELECT source, target, relation FROM relations').all();
    assert.deepEqual(rels, [
      { source: 'Keplers', target: 'Artemis', relation: 'works_on' },
    ]);

    // Step 3 tags must be sanitized and exclude corrupt '(BAD'
    const mem1Row = db.prepare('SELECT tags FROM memories WHERE id = ?').get(mem1) as { tags: string };
    const mem1Tags = JSON.parse(mem1Row.tags) as string[];
    assert.ok(!mem1Tags.includes('(BAD'), `Corrupt tag must be stripped: ${JSON.stringify(mem1Tags)}`);
    assert.ok(mem1Tags.includes('artemis'));

    // Second memory shares 'shared fact' and adds 'runs on Orion' on existing entity Artemis
    const res2 = await handleRememberFact(db, embedder, archivist, {
      text: 'Artemis runs on Orion.',
      tags: ['artemis', 'orion'],
    });
    const mem2 = res2.content[0].text.match(/ID: ([0-9a-f-]+)/)?.[1];
    assert.ok(mem2);

    // Forget mem1: 'uses WGSL kernels' and 'Keplers'/'Kepler' are deleted, 'shared fact' & 'runs on Orion' survive
    handleForget(db, { memory_id: mem1 });
    const remainingObsAfter1 = (
      db.prepare('SELECT content FROM entity_observations WHERE entity_id = ? ORDER BY content').all(artemis.id) as Array<{ content: string }>
    ).map((r) => r.content);
    assert.deepEqual(remainingObsAfter1, ['runs on Orion', 'shared fact']);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM entities WHERE name = 'Keplers'").get().n, 0);

    // Forget mem2: all remaining auto-generated observations and Artemis entity are cleanly removed
    handleForget(db, { memory_id: mem2 });
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM entity_observations').get() as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM memory_observations').get() as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM entities').get() as { n: number }).n, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM relations').get() as { n: number }).n, 0);
  } finally {
    fetchMock.mock.restore();
    if (prevModel === undefined) delete process.env.OLLAMA_MODEL;
    else process.env.OLLAMA_MODEL = prevModel;
    if (prevTimeout === undefined) delete process.env.OLLAMA_TIMEOUT_MS;
    else process.env.OLLAMA_TIMEOUT_MS = prevTimeout;
    db.close();
  }
});

test('getArchivist falls back to in-thread archivist when USE_WORKER=true on :memory: DB', async () => {
  const db = createTestDb();
  const prevUseWorker = process.env.USE_WORKER;
  const prevStrategy = process.env.ARCHIVIST_STRATEGY;
  process.env.USE_WORKER = 'true';
  process.env.ARCHIVIST_STRATEGY = 'nlp';

  const warnings: string[] = [];
  const warnMock = mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  try {
    const archivist = getArchivist(db);
    assert.ok(!(archivist instanceof WorkerArchivist), 'Must not spawn WorkerArchivist for :memory: DB');
    assert.ok(archivist instanceof CompositeArchivist, 'Should fall back to in-thread CompositeArchivist');
    assert.ok(
      warnings.some((w) => w.includes('in-memory')),
      `Expected warning about in-memory DB fallback, got: ${JSON.stringify(warnings)}`,
    );

    // Verify fallback archivist processes facts against the :memory: DB cleanly
    const embedder = new NoOpEmbedder();
    await handleRememberFact(db, embedder, archivist, {
      text: 'Vega uses Postgres.',
      tags: ['vega', 'postgres', 'db'],
    });
    const rels = db.prepare('SELECT source, target, relation FROM relations').all();
    assert.deepEqual(rels, [{ source: 'Vega', target: 'Postgres', relation: 'uses' }]);
  } finally {
    warnMock.mock.restore();
    if (prevUseWorker === undefined) delete process.env.USE_WORKER;
    else process.env.USE_WORKER = prevUseWorker;
    if (prevStrategy === undefined) delete process.env.ARCHIVIST_STRATEGY;
    else process.env.ARCHIVIST_STRATEGY = prevStrategy;
    db.close();
  }
});

test('sanitizeExtractedEntity and NlpArchivist preserve possessives (Kepler\'s, O\'Reilly) and C++/C#', async () => {
  assert.equal(isCleanEntityName("Kepler's"), true);
  assert.equal(isCleanEntityName("Kepler’s"), true);
  assert.equal(isCleanEntityName("O'Reilly"), true);
  assert.equal(isCleanEntityName('C++'), true);
  assert.equal(isCleanEntityName('C#'), true);
  assert.equal(isCleanEntityName("'Quoted"), false);
  assert.equal(isCleanEntityName("Quoted'"), false);

  const db = createTestDb();
  try {
    db.prepare(`
      INSERT INTO entities(id, name, type, observations, auto_generated)
      VALUES ('e-kepler', 'Kepler', 'Organization', '[]', 0)
    `).run();
    const archivist = new NlpArchivist(db);
    db.prepare(`INSERT INTO memories(id, content, tags) VALUES ('m-poss', ?, '[]')`).run("Kepler's uses Postgres daily.");
    await archivist.process("Kepler's uses Postgres daily.", 'm-poss');
    const rels = db.prepare('SELECT source, target, relation FROM relations').all();
    assert.deepEqual(rels, [{ source: 'Kepler', target: 'Postgres', relation: 'uses' }]);

    db.prepare(`INSERT INTO memories(id, content, tags) VALUES ('m-neg-hate', 'Apollo does not hate Postgres.', '[]')`).run();
    await archivist.process('Apollo does not hate Postgres.', 'm-neg-hate');
    const hateRels = db.prepare("SELECT * FROM relations WHERE relation = 'hates'").all();
    assert.equal(hateRels.length, 0);
  } finally {
    db.close();
  }
});

test('LlmArchivist Step 4 pre-validates both relation endpoints before creating stub entities', async () => {
  const db = createTestDb();
  const fetchMock = mock.method(globalThis, 'fetch', async () => {
    return new Response(
      JSON.stringify({
        response: JSON.stringify({
          importance: 0.6,
          entities: [],
          relations: [
            { source: 'OrphanSource', target: 'X', relation: 'uses' },
            { source: 'SelfStub', target: 'selfstub', relation: 'uses' },
          ],
        }),
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  try {
    db.prepare(`INSERT INTO memories(id, content, tags) VALUES ('m-p3', 'OrphanSource uses X.', '[]')`).run();
    const archivist = new LlmArchivist(db);
    await archivist.process('OrphanSource uses X.', 'm-p3');

    const entities = db.prepare('SELECT name FROM entities').all();
    const relations = db.prepare('SELECT * FROM relations').all();
    const memEntities = db.prepare('SELECT * FROM memory_entities WHERE memory_id = ?').all('m-p3');
    assert.deepEqual(entities, []);
    assert.deepEqual(relations, []);
    assert.deepEqual(memEntities, []);
  } finally {
    fetchMock.mock.restore();
    db.close();
  }
});
