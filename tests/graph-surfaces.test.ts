import assert from "node:assert/strict";
import test from "node:test";
import { MemoryClusterer } from "../src/lib/clustering.js";
import { getCurrentContext, getTurnContext } from "../src/lib/context_provider.js";
import { addAlias } from "../src/lib/entity_resolution.js";
import { NoOpEmbedder } from "../src/lib/embeddings.js";
import { handleCLI } from "../src/tools/cli.js";
import { handleReinforceMemory } from "../src/tools/core.js";
import { handleReadGraph } from "../src/tools/graph_reader.js";
import { createTestDb } from "./test-helpers.js";

const vecBuf = (values: number[]): Buffer => {
  const arr = new Float32Array(384);
  for (let i = 0; i < values.length && i < 384; i++) arr[i] = values[i];
  return Buffer.from(arr.buffer);
};

test("graph_reader resolves center via alias and prefers memory_entities provenance before FTS/LIKE fallback", () => {
  const db = createTestDb();
  try {
    db.prepare(`
      INSERT INTO entities (id, name, type, observations, importance, auto_generated)
      VALUES ('e-apollo', 'Apollo', 'Project', 'not-valid-json', 0.9, 0)
    `).run();
    addAlias(db, "e-apollo", "Project-A");

    // 5 provenance-linked active memories whose content does NOT contain "Apollo"
    for (let i = 1; i <= 5; i++) {
      const memId = `m-prov-${i}`;
      db.prepare(`
        INSERT INTO memories (id, content, tags, importance, lifecycle_state)
        VALUES (?, ?, '["orbital"]', ?, 'active')
      `).run(memId, `Provenance telemetry note #${i}`, 0.5 + i * 0.05);
      db.prepare(`
        INSERT INTO memory_entities (memory_id, entity_id) VALUES (?, 'e-apollo')
      `).run(memId);
    }

    // 1 outdated provenance-linked memory (must NOT appear)
    db.prepare(`
      INSERT INTO memories (id, content, tags, importance, lifecycle_state)
      VALUES ('m-outdated', 'Outdated telemetry note for Apollo', '["orbital"]', 0.99, 'outdated')
    `).run();
    db.prepare(`
      INSERT INTO memory_entities (memory_id, entity_id) VALUES ('m-outdated', 'e-apollo')
    `).run();

    // 1 unlinked active memory mentioning Apollo (should not displace the 5 provenance memories)
    db.prepare(`
      INSERT INTO memories (id, content, tags, importance, lifecycle_state)
      VALUES ('m-fts-only', 'Unlinked Apollo mention', '["misc"]', 0.95, 'active')
    `).run();

    const res = handleReadGraph(db, { center: "Project-A", json: true });
    assert.notEqual(res.isError, true);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.nodes.length, 1);
    assert.equal(parsed.nodes[0].name, "Apollo");
    assert.deepEqual(parsed.nodes[0].observations, []);
    assert.equal(parsed.relatedMemories.length, 5);
    assert.ok(
      parsed.relatedMemories.every((m: any) => m.content.startsWith("Provenance telemetry note")),
      "Provenance-linked active memories must take precedence over FTS/LIKE when 5 exist",
    );
  } finally {
    db.close();
  }
});

test("graph_reader falls back to quote-escaped FTS5 and escaped LIKE when provenance yields < 5", () => {
  const db = createTestDb();
  try {
    db.prepare(`
      INSERT INTO entities (id, name, type, observations)
      VALUES ('e-quoted', '"Kepler" 100%_core', 'Concept', '[]')
    `).run();
    db.prepare(`
      INSERT INTO memories (id, content, tags, importance, lifecycle_state)
      VALUES
        ('m-active', 'Benchmark notes for "Kepler" 100%_core scheduler', '["wgsl"]', 0.8, 'active'),
        ('m-like-decoy', 'Benchmark notes for "Kepler" 1000Xcore scheduler', '["wgsl"]', 0.9, 'active')
    `).run();

    const res = handleReadGraph(db, { center: '"Kepler" 100%_core', json: true });
    assert.notEqual(res.isError, true);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.nodes.length, 1);
    assert.ok(
      parsed.relatedMemories.some((m: any) => m.content.includes('100%_core')),
      "Seeded active memory must be retrieved via quote-escaped FTS5 or escaped LIKE",
    );
    assert.ok(
      !parsed.relatedMemories.some((m: any) => m.content.includes('1000Xcore')),
      "Escaped LIKE must not treat % or _ as unescaped wildcards",
    );
  } finally {
    db.close();
  }
});

test("graph_reader performs true BFS for depth=3 and renders collision-free escaped Mermaid IDs", () => {
  const db = createTestDb();
  try {
    db.prepare(`
      INSERT INTO entities (id, name, type, observations) VALUES
        ('e1', 'Kepler', 'Project', '[]'),
        ('e2', 'Apollo', 'System', '[]'),
        ('e3', 'Artemis', 'Service', '[]'),
        ('e4', 'Vega', 'Engine', '[]'),
        ('e5', 'C++', 'Language', '[]'),
        ('e6', 'C#', 'Language', '[]'),
        ('e7', 'Buffer: grid[0] | "alpha"', 'Resource', '[]')
    `).run();
    db.prepare(`
      INSERT INTO relations (source, target, relation) VALUES
        ('Kepler', 'Apollo', 'uses'),
        ('Apollo', 'Artemis', 'depends_on'),
        ('Artemis', 'Vega', 'runs_on'),
        ('Kepler', 'C++', 'uses'),
        ('Kepler', 'C#', 'uses'),
        ('Kepler', 'Buffer: grid[0] | "alpha"', 'reads|writes')
    `).run();

    const depth1 = JSON.parse(handleReadGraph(db, { center: "Kepler", depth: 1, json: true }).content[0].text);
    const depth1Names = depth1.nodes.map((n: any) => n.name);
    assert.ok(depth1Names.includes("Apollo"));
    assert.ok(!depth1Names.includes("Artemis"));
    assert.ok(!depth1Names.includes("Vega"));

    const depth3 = JSON.parse(handleReadGraph(db, { center: "Kepler", depth: 3, json: true }).content[0].text);
    const depth3Names = depth3.nodes.map((n: any) => n.name);
    assert.ok(depth3Names.includes("Kepler"));
    assert.ok(depth3Names.includes("Apollo"));
    assert.ok(depth3Names.includes("Artemis"));
    assert.ok(depth3Names.includes("Vega"), "depth=3 BFS must reach 3-hop neighbor Vega");

    const rendered = handleReadGraph(db, { center: "Kepler", depth: 1 }).content[0].text;
    assert.match(rendered, /```mermaid/);
    const cppMatch = rendered.match(/^\s+(n\d+)\["C\+\+ \(Language\)"\]$/m);
    const csMatch = rendered.match(/^\s+(n\d+)\["C# \(Language\)"\]$/m);
    assert.ok(cppMatch, "C++ node must have collision-free nK id");
    assert.ok(csMatch, "C# node must have collision-free nK id");
    assert.notEqual(cppMatch[1], csMatch[1], "C++ and C# must have distinct Mermaid node IDs");
    assert.ok(
      rendered.includes('Buffer: grid&#91;0&#93; &#124; &quot;alpha&quot; (Resource)'),
      "Special Mermaid label characters must be escaped",
    );
    assert.ok(
      rendered.includes('-->|reads&#124;writes|'),
      "Pipe characters in relation labels must be escaped",
    );
  } finally {
    db.close();
  }
});

test("graph_reader overview filters Traits, corrupt names, and Trap C inactive provenance while preserving Trap B names", () => {
  const db = createTestDb();
  try {
    db.prepare(`
      INSERT INTO entities (id, name, type, observations, importance, auto_generated) VALUES
        ('e-trait', 'Deterministic', 'Trait', '[]', 0.9, 1),
        ('e-corrupt', '"BrokenFragment', 'Concept', '[]', 0.9, 1),
        ('e-buf', 'Buffer: firm_wages_lo_buffer', 'Buffer', '[]', 0.8, 0),
        ('e-cs', 'C#', 'Language', '[]', 0.8, 0),
        ('e-net', '.NET', 'Framework', '[]', 0.8, 0),
        ('e-wgsl', 'b2b_logistics.wgsl', 'Shader', '[]', 0.8, 0),
        ('e-prov', 'Orion', 'Project', '[]', 0.85, 1)
    `).run();

    const memId = "11111111-1111-4111-8111-111111111111";
    db.prepare(`
      INSERT INTO memories (id, content, tags, importance, lifecycle_state)
      VALUES (?, 'Orion runs WGSL shaders', '["wgsl"]', 0.8, 'active')
    `).run(memId);
    db.prepare(`INSERT INTO memory_entities (memory_id, entity_id) VALUES (?, 'e-prov')`).run(memId);

    // Mark memory outdated -> Orion should disappear from overview (Trap C)
    handleReinforceMemory(db, { memory_id: memId, signal: "outdated" });

    const overviewOutdated = JSON.parse(handleReadGraph(db, { json: true }).content[0].text);
    const namesOutdated = overviewOutdated.nodes.map((n: any) => n.name);
    assert.ok(!namesOutdated.includes("Deterministic"), "Trait must be excluded from overview");
    assert.ok(!namesOutdated.includes('"BrokenFragment'), "Corrupt name must be excluded from overview");
    assert.ok(!namesOutdated.includes("Orion"), "Entity with only outdated supporting memory must be suppressed");
    assert.ok(namesOutdated.includes("Buffer: firm_wages_lo_buffer"), "Trap B technical buffer name must be preserved");
    assert.ok(namesOutdated.includes("C#"), "Trap B C# must be preserved");
    assert.ok(namesOutdated.includes(".NET"), "Trap B .NET must be preserved");
    assert.ok(namesOutdated.includes("b2b_logistics.wgsl"), "Trap B WGSL filename must be preserved");

    // Restore memory -> Orion must automatically reappear
    handleReinforceMemory(db, { memory_id: memId, signal: "restore" });
    const overviewRestored = JSON.parse(handleReadGraph(db, { json: true }).content[0].text);
    const namesRestored = overviewRestored.nodes.map((n: any) => n.name);
    assert.ok(namesRestored.includes("Orion"), "Restored memory must automatically restore entity in overview");
  } finally {
    db.close();
  }
});

test("context_provider ranks Relevant Entities, USER INFO, neutral AGENT INFO, and Prominent Relations with Trap B & Trap C", () => {
  const db = createTestDb();
  try {
    // Entities for ranking test:
    // Same importance (0.8):
    // 1. Kepler: manual, has obs, high manual relation degree -> should rank above Vega
    // 2. Vega: auto, has obs, no relations -> below Kepler
    // 3. Artemis: manual, NO obs -> below Vega because (obs_count > 0) DESC beats auto_generated ASC
    // Plus Trap B manual technical entities & junk entities
    db.prepare(`
      INSERT INTO entities (id, name, type, observations, importance, auto_generated) VALUES
        ('e-kepler', 'Kepler', 'Project', '[]', 0.8, 0),
        ('e-vega', 'Vega', 'Project', '[]', 0.8, 1),
        ('e-artemis', 'Artemis', 'Project', '[]', 0.8, 0),
        ('e-trait', 'Fast', 'Trait', '[]', 0.99, 1),
        ('e-corrupt', '(Broken', 'Concept', '[]', 0.99, 1),
        ('e-buf', 'Buffer: firm_wages_lo_buffer', 'Buffer', '[]', 0.75, 0),
        ('e-cs', 'C#', 'Language', '[]', 0.75, 0),
        ('e-net', '.NET', 'Framework', '[]', 0.75, 0),
        ('e-wgsl', 'b2b_logistics.wgsl', 'Shader', '[]', 0.75, 0),
        ('e-ada', 'Ada', 'Language', '[]', 0.3, 0),
        ('e-postgres', 'Postgres', 'Database', '[]', 0.7, 0)
    `).run();

    // User & Agent candidates (verifying neutral selection without hardcoded client names or name='I')
    db.prepare(`
      INSERT INTO entities (id, name, type, observations, importance, auto_generated) VALUES
        ('u-person', 'Orion', 'Person', '[]', 0.95, 0),
        ('u-corrupt', '"BadUser', 'User', '[]', 0.99, 0),
        ('u-user', 'Ada Researcher', 'User', '[]', 0.6, 0),
        ('a-pronoun', 'I', 'Concept', '[]', 0.99, 0),
        ('a-agent-generic', 'HelperBot', 'Agent', '[]', 0.95, 0),
        ('a-ai-agent', 'Orion Assistant', 'AI Agent', '[]', 0.7, 0)
    `).run();

    db.prepare(`
      INSERT INTO entity_observations (entity_id, content, auto_generated) VALUES
        ('e-kepler', 'Primary orbital simulator', 0),
        ('e-vega', 'Secondary telemetry pipeline', 1),
        ('u-user', 'Studies economics and systems', 0),
        ('a-ai-agent', 'Neutral research assistant', 0),
        ('e-postgres', 'Relational storage engine', 0)
    `).run();

    // Relations for Prominent Relations & Trap C
    const memActive = "22222222-2222-4222-8222-222222222222";
    const memTemp = "33333333-3333-4333-8333-333333333333";
    db.prepare(`
      INSERT INTO memories (id, content, tags, importance, lifecycle_state) VALUES
        (?, 'Kepler uses Postgres and Adapter modules in WGSL', '["wgsl"]', 0.8, 'active'),
        (?, 'Orion Assistant runs_on Apollo temporary cluster', '["cluster"]', 0.7, 'active')
    `).run(memActive, memTemp);

    db.prepare(`
      INSERT INTO entities (id, name, type, observations, importance, auto_generated)
      VALUES ('e-apollo-temp', 'Apollo', 'Cluster', '[]', 0.9, 1)
    `).run();
    db.prepare(`INSERT INTO memory_entities (memory_id, entity_id) VALUES (?, 'e-apollo-temp')`).run(memTemp);

    db.prepare(`
      INSERT INTO relations (source, target, relation, auto_generated) VALUES
        ('Kepler', 'Postgres', 'uses', 0),
        ('Vega', 'Artemis', 'depends_on', 1),
        ('Kepler', 'Fast', 'is', 1),
        ('Kepler', '(Broken', 'uses', 1),
        ('Kepler', 'Apollo', 'runs_on', 1)
    `).run();
    db.prepare(`
      INSERT INTO memory_relations (memory_id, source, target, relation) VALUES
        (?, 'Kepler', 'Postgres', 'uses'),
        (?, 'Kepler', 'Apollo', 'runs_on')
    `).run(memActive, memTemp);

    // Mark memTemp outdated -> Apollo entity and Kepler--[runs_on]-->Apollo relation must suppress (Trap C)
    handleReinforceMemory(db, { memory_id: memTemp, signal: "outdated" });

    const ctx = getCurrentContext(db, {
      windowLimit: 4000,
      maxEntities: 10,
      maxMemories: 10,
      todoLimit: 5,
    });

    // Ranking order check in Relevant Entities
    const idxKepler = ctx.indexOf("- Kepler [Project]");
    const idxVega = ctx.indexOf("- Vega [Project]");
    const idxArtemis = ctx.indexOf("- Artemis [Project]");
    assert.ok(idxKepler !== -1 && idxVega !== -1 && idxArtemis !== -1);
    assert.ok(idxKepler < idxVega, "Manual observed entity Kepler must rank above auto observed Vega");
    assert.ok(idxVega < idxArtemis, "Observed entity Vega must rank above unobserved Artemis at equal importance");

    // Junk & Trait filtering
    assert.ok(!ctx.includes("- Fast [Trait]"), "Trait must be excluded from context");
    assert.ok(!ctx.includes("(Broken"), "Corrupt entity must be excluded from context");

    // Whole-word boundary check: "Adapter" in recent memory must NOT activate low-ranked "Ada"
    // Use tight maxEntities to verify Ada isn't injected via substring match on "Adapter"
    const tightCtx = getCurrentContext(db, {
      windowLimit: 4000,
      maxEntities: 3,
      maxMemories: 10,
      todoLimit: 5,
    });
    assert.ok(!tightCtx.includes("- Ada [Language]"), "Whole-word matching must not match Ada inside Adapter");

    // Trap B preservation
    assert.ok(ctx.includes("Buffer: firm_wages_lo_buffer"));
    assert.ok(ctx.includes("- C# [Language]"));
    assert.ok(ctx.includes("- .NET [Framework]"));
    assert.ok(ctx.includes("- b2b_logistics.wgsl [Shader]"));

    // USER INFO & neutral AGENT INFO
    assert.match(ctx, /=== USER INFO ===\nName: Ada Researcher \(User\)/);
    assert.match(ctx, /=== AGENT INFO ===\nName: Orion Assistant \(AI Agent\)/);
    assert.ok(!ctx.includes("Name: I ("), "AGENT INFO must not match pronoun 'I'");

    // Prominent Relations ordering and Trap C suppression
    assert.ok(ctx.includes("- Kepler --[uses]--> Postgres"));
    assert.ok(!ctx.includes("- Kepler --[runs_on]--> Apollo"), "Relation backed only by outdated memory must be suppressed");
    assert.ok(!ctx.includes("- Apollo [Cluster]"), "Entity backed only by outdated memory must be suppressed");
    assert.ok(!ctx.includes("--[is]--> Fast"), "Trait endpoint relation must be excluded");
    const relKeplerIdx = ctx.indexOf("- Kepler --[uses]--> Postgres");
    const relVegaIdx = ctx.indexOf("- Vega --[depends_on]--> Artemis");
    assert.ok(relKeplerIdx < relVegaIdx, "Manual relation with active provenance must rank above auto relation");

    // Turn context consistency
    const turnCtx = getTurnContext(db, {
      windowLimit: 4000,
      maxEntities: 10,
      maxMemories: 10,
      todoLimit: 5,
    });
    assert.ok(turnCtx.includes("- Kepler [Project]"));
    assert.ok(!turnCtx.includes("- Fast [Trait]"));
    assert.ok(!turnCtx.includes("- Apollo [Cluster]"));
    assert.ok(turnCtx.includes("- Kepler --[uses]--> Postgres"));
    assert.ok(!turnCtx.includes("- Kepler --[runs_on]--> Apollo"));

    // Trap C restore check: restore memTemp -> Apollo & runs_on relation reappear automatically
    handleReinforceMemory(db, { memory_id: memTemp, signal: "restore" });
    const restoredCtx = getCurrentContext(db, {
      windowLimit: 4000,
      maxEntities: 15,
      maxMemories: 10,
      todoLimit: 5,
    });
    assert.ok(restoredCtx.includes("- Apollo [Cluster]"), "Restoring memory must restore entity automatically");
    assert.ok(restoredCtx.includes("- Kepler --[runs_on]--> Apollo"), "Restoring memory must restore relation automatically");
  } finally {
    db.close();
  }
});

test("MemoryClusterer clusters active memories only by default, is deterministic, and handles zero-norm vectors safely", async () => {
  const db = createTestDb();
  const prevIncludeEntities = process.env.CLUSTER_INCLUDE_ENTITIES;
  delete process.env.CLUSTER_INCLUDE_ENTITIES;
  try {
    // Seed 4 active memories in 2 clean clusters + 1 zero-norm memory + 1 outdated memory
    const mems = [
      { id: "m1", content: "WGSL compute shaders run on Vulkan", vec: [1, 0, 0, 0], state: "active" },
      { id: "m2", content: "Vulkan storage buffers align to 16 bytes", vec: [0.95, 0.05, 0, 0], state: "active" },
      { id: "m3", content: "Postgres indexes speed up B-tree lookups", vec: [0, 0, 1, 0], state: "active" },
      { id: "m4", content: "Postgres vacuum reclaims dead tuples", vec: [0, 0, 0.95, 0.05], state: "active" },
      { id: "m5", content: "Zero vector memory edge case", vec: [0, 0, 0, 0], state: "active" },
      { id: "m6", content: "Outdated memory must be ignored", vec: [0, 1, 0, 0], state: "outdated" },
    ];

    for (const m of mems) {
      db.prepare(`
        INSERT INTO memories (id, content, tags, lifecycle_state) VALUES (?, ?, '[]', ?)
      `).run(m.id, m.content, m.state);
      const row = db.prepare("SELECT rowid FROM memories WHERE id = ?").get(m.id) as { rowid: number };
      db.prepare("INSERT INTO vec_items (rowid, embedding) VALUES (?, ?)").run(row.rowid, vecBuf(m.vec));
    }

    // Seed entity spam in vec_entities (must be ignored by default)
    const spamEntities = [
      { id: "ent1", name: "SpamEntityAlpha", type: "Concept", vec: [0, 1, 0, 0] },
      { id: "ent2", name: "TraitSpam", type: "Trait", vec: [0, 1, 0, 0] },
      { id: "ent3", name: '"CorruptSpam', type: "Concept", vec: [0, 1, 0, 0] },
    ];
    for (const e of spamEntities) {
      db.prepare("INSERT INTO entities (id, name, type, observations) VALUES (?, ?, ?, '[]')").run(
        e.id,
        e.name,
        e.type,
      );
      const row = db.prepare("SELECT rowid FROM entities WHERE id = ?").get(e.id) as { rowid: number };
      db.prepare("INSERT INTO vec_entities (rowid, embedding) VALUES (?, ?)").run(row.rowid, vecBuf(e.vec));
    }

    const clusterer = new MemoryClusterer(db);
    const run1 = await clusterer.cluster(2);
    const run2 = await clusterer.cluster(2);

    assert.deepEqual(run1, run2, "Clusterer output must be 100% deterministic across runs");
    const totalClustered = run1.reduce((sum, c) => sum + c.size, 0);
    assert.equal(totalClustered, 5, "Only the 5 active memories should be clustered by default");
    const allItems = run1.flatMap((c) => c.items);
    assert.ok(!allItems.includes("SpamEntityAlpha"), "Entities must not pollute memory clusters by default");
    assert.ok(!allItems.includes("Outdated memory must be ignored"), "Outdated memories must be excluded");

    // Opt-in entity clustering still filters out Trait and corrupt names
    process.env.CLUSTER_INCLUDE_ENTITIES = "true";
    const withEntities = await clusterer.cluster(3);
    const optInTotal = withEntities.reduce((sum, c) => sum + c.size, 0);
    assert.equal(optInTotal, 6, "Opt-in entity clustering should include only clean non-Trait entities");
    const optInItems = withEntities.flatMap((c) => c.items);
    assert.ok(!optInItems.includes("TraitSpam"), "Trait entity must be filtered even when opted in");
    assert.ok(!optInItems.includes('"CorruptSpam'), "Corrupt entity must be filtered even when opted in");
  } finally {
    if (prevIncludeEntities === undefined) delete process.env.CLUSTER_INCLUDE_ENTITIES;
    else process.env.CLUSTER_INCLUDE_ENTITIES = prevIncludeEntities;
    db.close();
  }
});

test("CLI help and routing support reinforce outdated/restore and recall --include-outdated --debug", async () => {
  const db = createTestDb();
  const embedder = new NoOpEmbedder();
  try {
    const helpRes = await handleCLI(db, embedder, null, "help");
    const helpText = helpRes.content[0].text;
    assert.match(helpText, /outdated/);
    assert.match(helpText, /restore/);
    assert.match(helpText, /--include-outdated/);
    assert.match(helpText, /--debug/);

    const usageRes = await handleCLI(db, embedder, null, "reinforce");
    assert.equal(usageRes.isError, true);
    assert.match(usageRes.content[0].text, /outdated\|restore/);

    const memId = "44444444-4444-4444-8444-444444444444";
    db.prepare(`
      INSERT INTO memories (id, content, tags, lifecycle_state)
      VALUES (?, 'Kepler calibration target for CLI recall', '["kepler"]', 'outdated')
    `).run(memId);

    const hiddenRes = await handleCLI(db, embedder, null, 'recall "Kepler calibration" --json');
    const hiddenParsed = JSON.parse(hiddenRes.content[0].text);
    const hiddenList = Array.isArray(hiddenParsed) ? hiddenParsed : (hiddenParsed.results || []);
    assert.equal(hiddenList.length, 0);

    const shownRes = await handleCLI(
      db,
      embedder,
      null,
      'recall "Kepler calibration" --include-outdated --debug --json',
    );
    const shownParsed = JSON.parse(shownRes.content[0].text);
    const shownList = Array.isArray(shownParsed) ? shownParsed : (shownParsed.results || []);
    assert.equal(shownList.length, 1);
    assert.equal(shownList[0].id, memId);
    assert.ok(Array.isArray(shownParsed.debug), "--debug flag must be forwarded to handleRecall");
  } finally {
    db.close();
  }
});
