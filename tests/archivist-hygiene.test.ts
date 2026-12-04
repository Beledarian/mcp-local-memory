import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDb } from './test-helpers.js';
import {
  extractFallbackTags,
  isChangelogContent,
  isCleanEntityName,
  sanitizeTag,
  sanitizeTags,
} from '../src/lib/tag_normalizer.js';
import { NlpArchivist } from '../src/lib/archivist.js';
import { handleRecall, handleRememberFact } from '../src/tools/core.js';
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
  assert.equal(sanitizeTag('is Laurin'), null);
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
    'CeoSim runs on Vulkan WGSL on maindor with Rust',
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
