import assert from "node:assert/strict";
import test from "node:test";
import { NlpArchivist } from "../src/lib/archivist.js";
import { handleRememberFact } from "../src/tools/core.js";
import {
  handleCreateEntity,
  handleCreateRelation,
  handleUpdateEntity,
} from "../src/tools/graph_ops.js";
import { createTestDb } from "./test-helpers.js";

const entityNames = (db: ReturnType<typeof createTestDb>) =>
  (db.prepare("SELECT name FROM entities ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);

test("create_entity does not merge short names within Levenshtein distance 2", async () => {
  const db = createTestDb();
  try {
    await handleCreateEntity(db, { name: "Age", type: "Concept" });
    await handleCreateEntity(db, { name: "AWS", type: "Organization" });
    await handleCreateEntity(db, { name: "Gap", type: "Concept" });
    await handleCreateEntity(db, { name: "GCP", type: "Organization" });

    assert.deepEqual(entityNames(db), ["AWS", "Age", "GCP", "Gap"]);
  } finally {
    db.close();
  }
});

test("create_entity still reuses an entity that differs only by case", async () => {
  const db = createTestDb();
  try {
    await handleCreateEntity(db, { name: "Kubernetes", type: "Technology" });
    await handleCreateEntity(db, { name: "kubernetes", type: "Technology" });

    assert.deepEqual(entityNames(db), ["Kubernetes"]);
  } finally {
    db.close();
  }
});

test("update_entity renames an entity whose relations are linked to memories", async () => {
  const db = createTestDb();
  try {
    await handleCreateEntity(db, { name: "Apollo", type: "Project" });
    await handleCreateEntity(db, { name: "Houston", type: "Location" });
    await handleCreateRelation(db, { source: "Apollo", target: "Houston", relation: "based_in" });

    await handleRememberFact(
      db,
      { embed: async () => new Array(384).fill(0.1) },
      new NlpArchivist(db),
      { text: "Apollo is based in Houston." },
    );
    const memory = db.prepare("SELECT id FROM memories").get() as { id: string };
    db.prepare(
      "INSERT OR IGNORE INTO memory_relations(memory_id, source, target, relation) VALUES (?, 'Apollo', 'Houston', 'based_in')",
    ).run(memory.id);

    const result = await handleUpdateEntity(db, { current_name: "Apollo", new_name: "Artemis" });
    assert.notEqual(result.isError, true, JSON.stringify(result));

    assert.equal(
      db.prepare("SELECT count(*) n FROM relations WHERE source = 'Artemis' AND relation = 'based_in'").get().n,
      1,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM memory_relations WHERE source = 'Artemis' AND relation = 'based_in'").get().n,
      1,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM memory_relations WHERE source = 'Apollo'").get().n,
      0,
    );
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});
