import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { LlmArchivist, NlpArchivist } from "../src/lib/archivist.js";
import { initSchema } from "../src/db/schema.js";
import {
  NORM_EXPR,
  endingBetween,
  findEntity,
  normalizeEntityName,
  resolveEntity,
} from "../src/lib/entity_resolution.js";
import {
  handleCreateEntity,
  handleCreateRelation,
  handleDeleteEntity,
  handleUpdateEntity,
} from "../src/tools/graph_ops.js";
import { createTestDb } from "./test-helpers.js";

type Db = ReturnType<typeof createTestDb>;

const names = (db: Db) =>
  (db.prepare("SELECT name FROM entities ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const count = (db: Db, sql: string, ...params: unknown[]) =>
  (db.prepare(sql).get(...params) as { n: number }).n;
const auto = (db: Db, name: string, type: string) =>
  resolveEntity(db, name, { type, heuristics: true })?.name;

function withDb(fn: (db: Db) => Promise<void> | void) {
  return async () => {
    const db = createTestDb();
    try {
      await fn(db);
    } finally {
      db.close();
    }
  };
}

function addMemory(db: Db, id: string) {
  db.prepare("INSERT INTO memories(id, content) VALUES (?, ?)").run(id, `memory ${id}`);
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

test("normalizeEntityName strips trailing punctuation only", () => {
  assert.equal(normalizeEntityName("credential-"), "credential");
  assert.equal(normalizeEntityName("IMPLEMENTED:"), "IMPLEMENTED");
  assert.equal(normalizeEntityName("  Node.js "), "Node.js");
  assert.equal(normalizeEntityName("C++"), "C++");
  assert.equal(normalizeEntityName("C#"), "C#");
  assert.equal(normalizeEntityName("?!"), "?!"); // never normalizes to an empty name
});

test("create_entity matches normalized names but stores names as given", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Yahoo!", type: "Organization" });
  await handleCreateEntity(db, { name: "Yahoo", type: "Organization" });
  await handleCreateEntity(db, { name: "credential", type: "Concept" });
  await handleCreateEntity(db, { name: "credential-", type: "Concept" });
  await handleCreateEntity(db, { name: "Implemented", type: "Concept" });
  await handleCreateEntity(db, { name: "IMPLEMENTED:", type: "Concept" });

  assert.deepEqual(names(db), ["Implemented", "Yahoo!", "credential"]);
}));

test("create_entity never uses the ending or fuzzy heuristics", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Window", type: "Product" });
  await handleCreateEntity(db, { name: "Windows", type: "Product" });
  await handleCreateEntity(db, { name: "Postgres", type: "Technology" });
  await handleCreateEntity(db, { name: "Postgress", type: "Technology" });

  assert.deepEqual(names(db), ["Postgres", "Postgress", "Window", "Windows"]);
}));

// ---------------------------------------------------------------------------
// Ending rule (automatic extraction)
// ---------------------------------------------------------------------------

test("ending rule merges possessive, genitive and plural forms", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kepler", type: "Organization" });
  await handleCreateEntity(db, { name: "Herr", type: "Concept" });
  await handleCreateEntity(db, { name: "Klausur", type: "Concept" });
  await handleCreateEntity(db, { name: "API", type: "Concept" });

  assert.equal(auto(db, "Keplers", "Organization"), "Kepler");
  assert.equal(auto(db, "Kepler's", "Organization"), "Kepler");
  assert.equal(auto(db, "Kepler’s", "Organization"), "Kepler");
  // NLP types unclear names as Concept; that generic type must not block the merge.
  assert.equal(auto(db, "Keplers", "Concept"), "Kepler");
  assert.equal(auto(db, "Herrn", "Concept"), "Herr");
  assert.equal(auto(db, "Klausuren", "Concept"), "Klausur");
  assert.equal(auto(db, "APIs", "Concept"), "API");
}));

test("ending rule also works when the suffixed form was stored first", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Keplers", type: "Organization" });
  assert.equal(auto(db, "Kepler", "Organization"), "Keplers");
}));

test("ending rule keeps unrelated names apart", withDb(async (db) => {
  for (const [name, type] of [
    ["HTTP", "Concept"], ["Mar", "Concept"], ["Apple", "Organization"],
    ["List", "Concept"], ["Kepler", "Organization"],
  ]) {
    await handleCreateEntity(db, { name, type });
  }

  assert.equal(auto(db, "HTTPS", "Concept"), undefined);       // acronym + uppercase S
  assert.equal(auto(db, "Mars", "Location"), undefined);       // base shorter than 4
  assert.equal(auto(db, "Apply", "Organization"), undefined);  // "y" is not an ending
  assert.equal(auto(db, "Klaus", "Person"), undefined);        // "Klau" does not exist
  assert.equal(auto(db, "Listen", "Action"), undefined);       // n/en need equal types
  assert.equal(auto(db, "Keplers", "Person"), undefined);      // Person vs Organization
  assert.equal(endingBetween("HTTP", "HTTPs"), "s");
  assert.equal(endingBetween("HTTP", "HTTPS"), null);
}));

test("ending rule blocks bare suffixes on Person names while keeping apostrophe possessives", withDb(async (db) => {
  for (const [name, type] of [
    ["Peter", "Person"],
    ["Hans", "Person"],
    ["Gate", "Person"],
    ["Alice", "Person"],
    ["Orion", "Person"],
  ]) {
    await handleCreateEntity(db, { name, type });
  }

  assert.equal(auto(db, "Peters", "Person"), undefined);
  assert.equal(auto(db, "Peters", "Concept"), undefined);
  assert.equal(auto(db, "Hansen", "Person"), undefined);
  assert.equal(auto(db, "Hansen", "Concept"), undefined);
  assert.equal(auto(db, "Gates", "Person"), undefined);
  assert.equal(auto(db, "Gates", "Concept"), undefined);

  assert.equal(auto(db, "Alice's", "Person"), "Alice");
  assert.equal(auto(db, "Alice’s", "Person"), "Alice");
  assert.equal(auto(db, "Alice's", "Concept"), "Alice");
  assert.equal(auto(db, "Orion's", "Person"), "Orion");

  // Reverse storage order (Peters stored first) must also stay apart.
  await handleCreateEntity(db, { name: "Peters", type: "Person" });
  assert.equal(resolveEntity(db, "Peter", { type: "Person", heuristics: true, excludeId: findEntity(db, "Peter")!.id }), undefined);
}));

test("ending rule never stems NEVER_STEM_PLURALS like Window/Windows", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Window", type: "Concept" });
  await handleCreateEntity(db, { name: "Postgres", type: "Technology" });
  await handleCreateEntity(db, { name: "Kubernetes", type: "Technology" });
  await handleCreateEntity(db, { name: "Serverless", type: "Technology" });

  assert.equal(auto(db, "Windows", "Concept"), undefined);
  assert.equal(auto(db, "Windows", "Technology"), undefined);
  // Under Concept (where fuzzy is excluded), ending rule must not stem NEVER_STEM_PLURALS.
  assert.equal(auto(db, "Postgre", "Concept"), undefined);
  assert.equal(auto(db, "Kubernete", "Concept"), undefined);
  assert.equal(auto(db, "Serverles", "Concept"), undefined);

  // Reverse direction: Windows stored first must not absorb Window.
  await handleCreateEntity(db, { name: "Windows", type: "Technology" });
  const windowRow = findEntity(db, "Window")!;
  assert.equal(
    resolveEntity(db, "Window", { type: "Technology", heuristics: true, excludeId: windowRow.id }),
    undefined,
  );
  // Explicit possessive on Windows still resolves to Windows.
  assert.equal(auto(db, "Windows's", "Technology"), "Windows");
}));

// ---------------------------------------------------------------------------
// Fuzzy rule (automatic extraction)
// ---------------------------------------------------------------------------

test("fuzzy rule merges typos in long single-token names of the same type", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Postgres", type: "Technology" });
  await handleCreateEntity(db, { name: "Kubernetes", type: "Technology" });

  assert.equal(auto(db, "Postgras", "Technology"), "Postgres");
  assert.equal(auto(db, "Kubernets", "Technology"), "Kubernetes");
  assert.equal(resolveEntity(db, "Postgras", { type: "Technology", heuristics: true })?.rule, "fuzzy");
}));

test("fuzzy rule keeps short names, phrases, identifiers, people and other types apart", withDb(async (db) => {
  for (const [name, type] of [
    ["GCP", "Organization"], ["Tex", "Concept"], ["Berlin", "Location"],
    ["Buffer: firm_wages_lo_buffer", "Resource"], ["against NaN", "Concept"],
    ["Zorvalith", "Person"], ["Postgres", "Technology"],
  ]) {
    await handleCreateEntity(db, { name, type });
  }

  assert.equal(auto(db, "Gap", "Organization"), undefined);
  assert.equal(auto(db, "Team", "Concept"), undefined);
  assert.equal(auto(db, "Merlin", "Location"), undefined);
  assert.equal(auto(db, "Buffer: firm_wages_hi_buffer", "Resource"), undefined);
  assert.equal(auto(db, "against Hand", "Concept"), undefined);
  assert.equal(auto(db, "Zorvalath", "Person"), undefined);
  assert.equal(auto(db, "Postgras", "Organization"), undefined);
  assert.equal(resolveEntity(db, "Postgras", { heuristics: true }), undefined); // unknown type
}));

test("fuzzy rule blocks Concept/Trait/Entity types, CamelCase/PascalCase, and hyphenated tokens", withDb(async (db) => {
  for (const [name, type] of [
    ["Context", "Concept"],
    ["Transaction", "Concept"],
    ["Resilient", "Trait"],
    ["Sentinel", "Entity"],
    ["BufferA", "Resource"],
    ["FirmWagesLo", "Resource"],
    ["alpha-one", "Technology"],
  ]) {
    await handleCreateEntity(db, { name, type });
  }

  assert.equal(auto(db, "Content", "Concept"), undefined);
  assert.equal(auto(db, "Translation", "Concept"), undefined);
  assert.equal(auto(db, "Resilienz", "Trait"), undefined);
  assert.equal(auto(db, "Sentinal", "Entity"), undefined);
  assert.equal(auto(db, "BufferB", "Resource"), undefined);
  assert.equal(auto(db, "FirmWagesHi", "Resource"), undefined);
  assert.equal(auto(db, "alpha-onx", "Technology"), undefined);
}));

test("ENTITY_FUZZY_MATCH=0 disables the fuzzy rule", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Postgres", type: "Technology" });
  process.env.ENTITY_FUZZY_MATCH = "0";
  try {
    assert.equal(auto(db, "Postgras", "Technology"), undefined);
  } finally {
    delete process.env.ENTITY_FUZZY_MATCH;
  }
  assert.equal(auto(db, "Postgras", "Technology"), "Postgres");
}));

// ---------------------------------------------------------------------------
// Rename, aliases, merge
// ---------------------------------------------------------------------------

test("renaming keeps the old name as an alias", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Keplers", type: "Organization" });

  const result = await handleUpdateEntity(db, { current_name: "Keplers", new_name: "Kepler" });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.match(result.content[0].text, /^Updated entity 'Keplers'/);

  assert.equal(findEntity(db, "Keplers")?.name, "Kepler");
  assert.equal(findEntity(db, "Keplers")?.rule, "alias");
  await handleCreateEntity(db, { name: "Keplers", type: "Organization" });
  assert.deepEqual(names(db), ["Kepler"]);

  // Renaming back drops the alias that now equals the name, and keeps the other one.
  await handleUpdateEntity(db, { current_name: "Kepler", new_name: "Keplers" });
  assert.deepEqual(
    db.prepare("SELECT alias FROM entity_aliases").all(),
    [{ alias: "Kepler" }],
  );
}));

test("type-only and case-only updates behave as before", withDb(async (db) => {
  await handleCreateEntity(db, { name: "credential-", type: "Concept" });
  const typed = await handleUpdateEntity(db, { current_name: "credential-", new_type: "Trait" });
  assert.equal(typed.content[0].text, "Updated entity 'credential-'");

  await handleUpdateEntity(db, { current_name: "credential-", new_name: "credential" });
  assert.deepEqual(names(db), ["credential"]);
  assert.equal(count(db, "SELECT count(*) n FROM entity_aliases"), 0); // same normalized name

  const none = await handleUpdateEntity(db, { current_name: "credential" });
  assert.equal(none.content[0].text, "No changes requested.");
}));

test("renaming onto an existing entity requires merge: true", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kepler", type: "Organization" });
  await handleCreateEntity(db, { name: "Keplers", type: "Organization" });

  for (const new_name of ["Kepler", "kepler", "Kepler:"]) {
    const result = await handleUpdateEntity(db, { current_name: "Keplers", new_name });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /already exists.*merge: true/);
  }
  assert.deepEqual(names(db), ["Kepler", "Keplers"]);

  // An alias of another entity is taken as well.
  await handleUpdateEntity(db, { current_name: "Kepler", add_aliases: ["KPL"] });
  const viaAlias = await handleUpdateEntity(db, { current_name: "Keplers", new_name: "KPL" });
  assert.equal(viaAlias.isError, true);
  assert.match(viaAlias.content[0].text, /via alias/);
}));

test("merge moves everything onto the target and keeps the graph consistent", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kepler", type: "Unknown", observations: ["shared fact", "target fact"] });
  await handleCreateEntity(db, { name: "Keplers", type: "Organization", observations: ["shared fact", "source fact"] });
  await handleCreateEntity(db, { name: "Houston", type: "Location" });
  db.prepare("UPDATE entities SET importance = 0.9, observations = ? WHERE name = 'Keplers'")
    .run(JSON.stringify(["legacy fact"]));
  addMemory(db, "m1");
  addMemory(db, "m2");

  // Same relation from both sides (PK collision), manual on the source, auto on the target.
  await handleCreateRelation(db, { source: "Keplers", target: "Houston", relation: "based_in" });
  await handleCreateRelation(db, { source: "Kepler", target: "Houston", relation: "based_in" });
  db.prepare("UPDATE relations SET auto_generated = 1 WHERE source = 'Kepler'").run();
  // Becomes a self-relation after the merge and must disappear.
  await handleCreateRelation(db, { source: "Keplers", target: "Kepler", relation: "same_as" });
  for (const [m, s] of [["m1", "Keplers"], ["m2", "Kepler"]]) {
    db.prepare("INSERT INTO memory_relations VALUES (?, ?, 'Houston', 'based_in')").run(m, s);
  }
  db.prepare("INSERT INTO memory_relations VALUES ('m1', 'Keplers', 'Kepler', 'same_as')").run();
  const ids = Object.fromEntries(
    (db.prepare("SELECT name, id, rowid FROM entities").all() as any[]).map((r) => [r.name, r]),
  );
  db.prepare("INSERT INTO memory_entities VALUES ('m1', ?), ('m2', ?), ('m2', ?)")
    .run(ids.Keplers.id, ids.Keplers.id, ids.Kepler.id);
  db.prepare("INSERT INTO vec_entities(rowid, embedding) VALUES (?, ?)").run(ids.Keplers.rowid, Buffer.alloc(4));
  await handleUpdateEntity(db, { current_name: "Keplers", add_aliases: ["KPL"] });

  const result = await handleUpdateEntity(db, { current_name: "Keplers", new_name: "Kepler", merge: true });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.match(result.content[0].text, /Merged 'Keplers' into 'Kepler'/);

  assert.deepEqual(names(db), ["Houston", "Kepler"]);
  const kepler = db.prepare("SELECT * FROM entities WHERE name = 'Kepler'").get() as any;
  assert.equal(kepler.type, "Organization"); // Unknown target takes the source type
  assert.equal(kepler.importance, 0.9);
  assert.equal(kepler.auto_generated, 0);
  assert.deepEqual(
    (db.prepare("SELECT content FROM entity_observations WHERE entity_id = ? ORDER BY content")
      .all(ids.Kepler.id) as any[]).map((r) => r.content),
    ["legacy fact", "shared fact", "source fact", "target fact"],
  );
  assert.deepEqual(
    db.prepare("SELECT source, target, relation, auto_generated FROM relations").all(),
    [{ source: "Kepler", target: "Houston", relation: "based_in", auto_generated: 0 }],
  );
  assert.deepEqual(
    db.prepare("SELECT memory_id, source FROM memory_relations ORDER BY memory_id").all(),
    [{ memory_id: "m1", source: "Kepler" }, { memory_id: "m2", source: "Kepler" }],
  );
  assert.equal(count(db, "SELECT count(*) n FROM memory_entities WHERE entity_id = ?", ids.Kepler.id), 2);
  assert.equal(count(db, "SELECT count(*) n FROM vec_entities WHERE rowid = ?", ids.Keplers.rowid), 0);
  assert.deepEqual(
    db.prepare("SELECT alias FROM entity_aliases WHERE entity_id = ? ORDER BY alias").all(ids.Kepler.id),
    [{ alias: "Keplers" }, { alias: "KPL" }],
  );
  assert.equal(findEntity(db, "Keplers")?.name, "Kepler");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
}));

test("add_aliases resolves abbreviations and rejects names owned by other entities", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kubernetes", type: "Technology" });
  await handleCreateEntity(db, { name: "Kepler", type: "Organization" });

  const added = await handleUpdateEntity(db, { current_name: "Kubernetes", add_aliases: ["k8s"] });
  assert.match(added.content[0].text, /Added aliases: k8s/);
  await handleCreateEntity(db, { name: "K8s", type: "Technology" });
  assert.deepEqual(names(db), ["Kepler", "Kubernetes"]);

  const taken = await handleUpdateEntity(db, { current_name: "Kepler", add_aliases: ["K8S", "Kubernetes"] });
  assert.equal(taken.isError, true);
  assert.match(taken.content[0].text, /'K8S' belongs to 'Kubernetes'.*'Kubernetes' belongs to 'Kubernetes'/);
  assert.equal(count(db, "SELECT count(*) n FROM entity_aliases"), 1); // nothing partial

  await handleUpdateEntity(db, { current_name: "Kubernetes", remove_aliases: ["K8S"] });
  assert.equal(findEntity(db, "k8s"), undefined);
}));

test("deleting an entity removes its aliases", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kubernetes", type: "Technology" });
  await handleUpdateEntity(db, { current_name: "Kubernetes", add_aliases: ["k8s"] });
  handleDeleteEntity(db, { name: "Kubernetes" });
  assert.equal(count(db, "SELECT count(*) n FROM entity_aliases"), 0);
}));

// ---------------------------------------------------------------------------
// Relations use resolved names
// ---------------------------------------------------------------------------

test("create_relation links case variants and aliases to the existing entity", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kepler", type: "Organization" });
  await handleCreateEntity(db, { name: "Kubernetes", type: "Technology" });
  await handleUpdateEntity(db, { current_name: "Kubernetes", add_aliases: ["k8s"] });

  const result = handleCreateRelation(db, { source: "kepler", target: "K8S", relation: "uses" });
  assert.equal(result.content[0].text, "Created relation: Kepler --[uses]--> Kubernetes");
  assert.deepEqual(names(db), ["Kepler", "Kubernetes"]);
}));

test("NlpArchivist attaches variants to the existing entity and skips self-relations", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kepler", type: "Organization" });
  addMemory(db, "m1");

  await new NlpArchivist(db).process("Keplers uses Postgres daily.", "m1");

  assert.ok(!names(db).includes("Keplers"), JSON.stringify(names(db)));
  assert.equal(count(db, "SELECT count(*) n FROM relations WHERE source = 'Kepler' AND target = 'Postgres'"), 1);
  assert.equal(count(db, "SELECT count(*) n FROM memory_relations WHERE source = 'Kepler' AND target = 'Postgres'"), 1);
  assert.equal(count(db, "SELECT count(*) n FROM relations WHERE source = target"), 0);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
}));

test("LlmArchivist resolves entities and relation endpoints", withDb(async (db) => {
  await handleCreateEntity(db, { name: "Kepler", type: "Organization" });
  addMemory(db, "m1");
  const llmJson = {
    importance: 0.5,
    entities: [
      { name: "Keplers", type: "Organization", observations: ["opened an office"] },
      { name: "Houston", type: "Location" },
    ],
    relations: [
      { source: "Keplers", target: "Houston", relation: "based_in" },
      { source: "Kepler", target: "Kepler's", relation: "same_as" },
    ],
  };
  const fetchMock = mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({ response: JSON.stringify(llmJson) }),
  }) as any);
  try {
    await new LlmArchivist(db, "http://localhost:0/api/generate").process("text", "m1");
  } finally {
    fetchMock.mock.restore();
  }

  assert.deepEqual(names(db), ["Houston", "Kepler"]);
  assert.equal(
    count(db, "SELECT count(*) n FROM entity_observations WHERE content = 'opened an office'"),
    1,
  );
  assert.deepEqual(
    db.prepare("SELECT source, target, relation FROM relations").all(),
    [{ source: "Kepler", target: "Houston", relation: "based_in" }],
  );
  assert.deepEqual(db.pragma("foreign_key_check"), []);
}));

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

test("schema migration is additive, idempotent and the lookups use the index", withDb((db) => {
  initSchema(db); // second run must be a no-op
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'entity_aliases'").get());

  const plans = [
    `SELECT id FROM entities WHERE ${NORM_EXPR} COLLATE NOCASE = ?`,
    `SELECT id FROM entities WHERE ${NORM_EXPR} COLLATE NOCASE IN (?, ?)`,
    `SELECT id FROM entities WHERE ${NORM_EXPR} COLLATE NOCASE >= ? AND ${NORM_EXPR} COLLATE NOCASE < ?`,
  ].map((sql) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes("=") && !sql.includes(">=") ? ["a"] : ["a", "b"])) as { detail: string }[])
      .map((row) => row.detail).join(" "),
  );
  for (const plan of plans) assert.match(plan, /idx_entities_name_norm/);
}));
