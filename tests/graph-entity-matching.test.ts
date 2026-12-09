import assert from "node:assert/strict";
import test from "node:test";
import { NlpArchivist } from "../src/lib/archivist.js";
import { handleRememberFact } from "../src/tools/core.js";
import {
  handleCreateEntity,
  handleCreateRelation,
  handleDeleteEntity,
  handleDeleteObservation,
  handleDeleteRelation,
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

test("create_entity upgrades Unknown stub type and backfills vec_entities", async () => {
  const db = createTestDb();
  try {
    // create_relation creates an 'Unknown' stub with no vec_entities entry.
    handleCreateRelation(db, { source: "Orion", target: "Vega", relation: "tracks" });
    const stubBefore = db.prepare("SELECT id, rowid, type, observations FROM entities WHERE name = 'Orion'").get() as any;
    assert.equal(stubBefore.type, "Unknown");
    assert.equal(
      (db.prepare("SELECT count(*) n FROM vec_entities WHERE rowid = ?").get(stubBefore.rowid) as any).n,
      0,
    );

    let embedCalls = 0;
    const embedder = {
      embed: async (text: string) => {
        embedCalls++;
        assert.match(text, /Orion Project/);
        return new Array(384).fill(0.25);
      },
    };

    const res = await handleCreateEntity(
      db,
      { name: "Orion", type: "Project", observations: ["tracks orbital telemetry"] },
      embedder,
    );
    assert.notEqual(res.isError, true, JSON.stringify(res));
    assert.equal(embedCalls, 1);

    const after = db.prepare("SELECT id, rowid, type, observations, auto_generated FROM entities WHERE name = 'Orion'").get() as any;
    assert.equal(after.type, "Project");
    assert.equal(after.observations, "[]");
    assert.equal(after.auto_generated, 0);
    assert.equal(
      (db.prepare("SELECT count(*) n FROM vec_entities WHERE rowid = ?").get(after.rowid) as any).n,
      1,
    );
    const obs = db.prepare("SELECT content, auto_generated FROM entity_observations WHERE entity_id = ?").all(after.id) as any[];
    assert.deepEqual(obs, [{ content: "tracks orbital telemetry", auto_generated: 0 }]);

    // Subsequent call on concrete entity with existing embedding does not overwrite type or re-embed.
    await handleCreateEntity(db, { name: "Orion", type: "Organization" }, embedder);
    assert.equal(embedCalls, 1);
    assert.equal((db.prepare("SELECT type FROM entities WHERE name = 'Orion'").get() as any).type, "Project");
  } finally {
    db.close();
  }
});

test("create_entity manual reaffirmation flips entity_observations.auto_generated to 0", async () => {
  const db = createTestDb();
  try {
    db.prepare(
      "INSERT INTO entities(id, name, type, observations, auto_generated) VALUES ('e-vega', 'Vega', 'Project', '[]', 1)",
    ).run();
    db.prepare(
      "INSERT INTO entity_observations(entity_id, content, auto_generated) VALUES ('e-vega', 'uses WGSL', 1)",
    ).run();

    await handleCreateEntity(db, {
      name: "Vega",
      type: "Project",
      observations: ["uses WGSL", "curated benchmark note"],
    });

    const entity = db.prepare("SELECT auto_generated, observations FROM entities WHERE id = 'e-vega'").get() as any;
    assert.equal(entity.auto_generated, 0);
    assert.equal(entity.observations, "[]");

    const obs = db.prepare(
      "SELECT content, auto_generated FROM entity_observations WHERE entity_id = 'e-vega' ORDER BY content",
    ).all() as any[];
    assert.deepEqual(obs, [
      { content: "curated benchmark note", auto_generated: 0 },
      { content: "uses WGSL", auto_generated: 0 },
    ]);
  } finally {
    db.close();
  }
});

test("create_entity post-await embedding skips write safely if entity is deleted mid-embed", async () => {
  const db = createTestDb();
  try {
    const embedder = {
      embed: async () => {
        // Simulate concurrent delete while awaiting embedding.
        db.prepare("DELETE FROM entities WHERE name = 'Artemis'").run();
        return new Array(384).fill(0.5);
      },
    };
    const res = await handleCreateEntity(db, { name: "Artemis", type: "Project" }, embedder);
    assert.notEqual(res.isError, true);
    assert.equal((db.prepare("SELECT count(*) n FROM vec_entities").get() as any).n, 0);
  } finally {
    db.close();
  }
});

test("update_entity merge upgrades Unknown target, migrates target legacy JSON observations, and populates vec_entities", async () => {
  const db = createTestDb();
  try {
    // Seed Unknown target with legacy JSON observations and no vec_entities row.
    db.prepare(
      "INSERT INTO entities(id, name, type, observations, auto_generated) VALUES ('t-orion', 'Orion', 'Unknown', ?, 1)",
    ).run(JSON.stringify(["legacy target fact"]));
    await handleCreateEntity(db, {
      name: "OrionPrime",
      type: "Project",
      observations: ["source fact"],
    });

    let embeddedText = "";
    const embedder = {
      embed: async (text: string) => {
        embeddedText = text;
        return new Array(384).fill(0.3);
      },
    };

    const res = await handleUpdateEntity(
      db,
      { current_name: "OrionPrime", new_name: "Orion", merge: true },
      embedder,
    );
    assert.notEqual(res.isError, true, JSON.stringify(res));
    assert.equal(embeddedText, "Orion Project");

    const survivor = db.prepare("SELECT id, rowid, type, observations, auto_generated FROM entities WHERE id = 't-orion'").get() as any;
    assert.equal(survivor.type, "Project");
    assert.equal(survivor.observations, "[]");
    assert.equal(survivor.auto_generated, 0);
    assert.equal(
      (db.prepare("SELECT count(*) n FROM vec_entities WHERE rowid = ?").get(survivor.rowid) as any).n,
      1,
    );
    const obs = (
      db.prepare("SELECT content FROM entity_observations WHERE entity_id = 't-orion' ORDER BY content").all() as any[]
    ).map((r) => r.content);
    assert.deepEqual(obs, ["legacy target fact", "source fact"]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("alias-aware update_entity, delete_observation, delete_relation, and delete_entity bind canonical names without heuristics", async () => {
  const db = createTestDb();
  try {
    await handleCreateEntity(db, { name: "Kubernetes", type: "Technology", observations: ["runs pods", "scales services"] });
    await handleCreateEntity(db, { name: "Orion", type: "Project" });
    await handleCreateEntity(db, { name: "Windows", type: "Technology" });
    await handleUpdateEntity(db, { current_name: "Kubernetes", add_aliases: ["k8s"] });
    await handleUpdateEntity(db, { current_name: "Orion", add_aliases: ["orn"] });
    handleCreateRelation(db, { source: "Orion", target: "Kubernetes", relation: "deploys_on" });
    handleCreateRelation(db, { source: "Kubernetes", target: "Orion", relation: "monitors" });

    // update_entity via alias updates type cleanly.
    const upd = await handleUpdateEntity(db, { current_name: "k8s", new_type: "Platform" });
    assert.notEqual(upd.isError, true, JSON.stringify(upd));
    assert.equal((db.prepare("SELECT type FROM entities WHERE name = 'Kubernetes'").get() as any).type, "Platform");

    // delete_observation via alias deletes from canonical entity.
    const delObs = handleDeleteObservation(db, { entity_name: "k8s", observations: ["runs pods"] });
    assert.notEqual(delObs.isError, true, JSON.stringify(delObs));
    const remainingObs = (
      db.prepare("SELECT content FROM entity_observations WHERE entity_id = (SELECT id FROM entities WHERE name = 'Kubernetes')").all() as any[]
    ).map((r) => r.content);
    assert.deepEqual(remainingObs, ["scales services"]);

    // delete_relation via aliases deletes canonical relation.
    const delRel = handleDeleteRelation(db, { source: "orn", target: "k8s", relation: "deploys_on" });
    assert.notEqual(delRel.isError, true, JSON.stringify(delRel));
    assert.equal(
      (db.prepare("SELECT count(*) n FROM relations WHERE source = 'Orion' AND target = 'Kubernetes' AND relation = 'deploys_on'").get() as any).n,
      0,
    );

    // delete_entity must NOT use ending/fuzzy heuristics ("Window" must not delete "Windows").
    const miss = handleDeleteEntity(db, { name: "Window" });
    assert.equal(miss.isError, true);
    assert.ok(entityNames(db).includes("Windows"));

    // delete_entity via alias deletes canonical entity, remaining relations, observations, aliases, and vec_entities.
    const k8sRow = db.prepare("SELECT id, rowid FROM entities WHERE name = 'Kubernetes'").get() as any;
    db.prepare("INSERT INTO vec_entities(rowid, embedding) VALUES (?, ?)").run(k8sRow.rowid, Buffer.alloc(4));

    const delEnt = handleDeleteEntity(db, { name: "k8s" });
    assert.notEqual(delEnt.isError, true, JSON.stringify(delEnt));
    assert.deepEqual(entityNames(db), ["Orion", "Windows"]);
    assert.equal((db.prepare("SELECT count(*) n FROM relations WHERE source = 'Kubernetes' OR target = 'Kubernetes'").get() as any).n, 0);
    assert.equal((db.prepare("SELECT count(*) n FROM entity_observations WHERE entity_id = ?").get(k8sRow.id) as any).n, 0);
    assert.equal((db.prepare("SELECT count(*) n FROM entity_aliases WHERE entity_id = ?").get(k8sRow.id) as any).n, 0);
    assert.equal((db.prepare("SELECT count(*) n FROM vec_entities WHERE rowid = ?").get(k8sRow.rowid) as any).n, 0);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});

test("update_entity renames via alias cleanly with linked relations and memory_relations", async () => {
  const db = createTestDb();
  try {
    await handleCreateEntity(db, { name: "Apollo", type: "Project" });
    await handleCreateEntity(db, { name: "Postgres", type: "Technology" });
    await handleUpdateEntity(db, { current_name: "Apollo", add_aliases: ["apl"] });
    handleCreateRelation(db, { source: "Apollo", target: "Postgres", relation: "uses" });
    db.prepare("INSERT INTO memories(id, content) VALUES ('m-alias', 'Apollo uses Postgres.')").run();
    db.prepare(
      "INSERT INTO memory_relations(memory_id, source, target, relation) VALUES ('m-alias', 'Apollo', 'Postgres', 'uses')",
    ).run();

    const res = await handleUpdateEntity(db, { current_name: "apl", new_name: "Artemis" });
    assert.notEqual(res.isError, true, JSON.stringify(res));
    assert.equal(
      (db.prepare("SELECT count(*) n FROM relations WHERE source = 'Artemis' AND target = 'Postgres'").get() as any).n,
      1,
    );
    assert.equal(
      (db.prepare("SELECT count(*) n FROM memory_relations WHERE source = 'Artemis' AND target = 'Postgres'").get() as any).n,
      1,
    );
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally {
    db.close();
  }
});
