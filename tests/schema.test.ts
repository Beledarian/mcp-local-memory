import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { initSchema } from "../src/db/schema.js";

test("schema migration clamps historical importance and backfills FTS", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        source TEXT,
        tags TEXT,
        importance FLOAT,
        last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP,
        access_count INTEGER DEFAULT 0
      );
      CREATE TABLE memory_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_id TEXT NOT NULL,
        signal TEXT NOT NULL
          CHECK(signal IN ('used', 'important', 'irrelevant', 'incorrect')),
        delta FLOAT NOT NULL,
        reason TEXT,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE
      );
      INSERT INTO memories(id, content, tags, importance)
      VALUES ('old', 'Historical WSL workaround', '["wsl"]', 1.53);
      INSERT INTO memory_feedback(memory_id, signal, delta)
      VALUES ('old', 'used', 0.05);
    `);
    initSchema(db);

    const memory = db.prepare(
      "SELECT importance, lifecycle_state FROM memories WHERE id = 'old'",
    ).get() as { importance: number; lifecycle_state: string };
    assert.equal(memory.importance, 1);
    assert.equal(memory.lifecycle_state, "active");
    db.prepare(`
      INSERT INTO memory_feedback(memory_id, signal, delta)
      VALUES ('old', 'outdated', 0)
    `).run();
    db.prepare(`
      INSERT INTO memory_feedback(memory_id, signal, delta)
      VALUES ('old', 'restore', 0)
    `).run();
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM memory_feedback").pluck().get(),
      3,
    );
    assert.deepEqual(
      db.prepare(`
        SELECT id, content, tags, lifecycle_state
        FROM memories WHERE id = 'old'
      `).get(),
      {
        id: "old",
        content: "Historical WSL workaround",
        tags: '["wsl"]',
        lifecycle_state: "active",
      },
    );
    assert.equal(
      db.prepare(`
        SELECT COUNT(*) FROM sqlite_master
        WHERE type = 'table' AND name = 'memory_recall_exposures'
      `).pluck().get(),
      1,
    );
    db.prepare(`
      UPDATE memories SET importance = 9 WHERE id = 'old'
    `).run();
    assert.equal(
      (db.prepare(
        "SELECT importance FROM memories WHERE id = 'old'",
      ).get() as { importance: number }).importance,
      1,
    );
    db.prepare(`
      INSERT INTO memories(id, content, tags, importance)
      VALUES ('negative', 'Negative importance', '[]', -3)
    `).run();
    assert.equal(
      (db.prepare(
        "SELECT importance FROM memories WHERE id = 'negative'",
      ).get() as { importance: number }).importance,
      0,
    );
    const ftsCount = db.prepare(
      "SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'WSL'",
    ).get() as { n: number };
    assert.equal(ftsCount.n, 1);
  } finally {
    db.close();
  }
});

test("schema unconditionally migrates legacy JSON observations and preserves memory_relations on relations rebuild", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        source TEXT,
        tags TEXT,
        importance FLOAT DEFAULT 0.5,
        last_accessed DATETIME DEFAULT CURRENT_TIMESTAMP,
        access_count INTEGER DEFAULT 0
      );
      CREATE TABLE entities (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        type TEXT,
        observations TEXT,
        importance FLOAT DEFAULT 0.5,
        auto_generated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE entity_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(entity_id) REFERENCES entities(id) ON DELETE CASCADE
      );
      CREATE TABLE relations (
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        relation TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        auto_generated INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY(source) REFERENCES entities(name) ON DELETE CASCADE,
        FOREIGN KEY(target) REFERENCES entities(name) ON DELETE CASCADE,
        PRIMARY KEY (source, target, relation)
      );
      CREATE TABLE memory_relations (
        memory_id TEXT NOT NULL,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        relation TEXT NOT NULL,
        PRIMARY KEY(memory_id, source, target, relation),
        FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE,
        FOREIGN KEY(source, target, relation)
          REFERENCES relations(source, target, relation) ON DELETE CASCADE
      );
      INSERT INTO memories(id, content, tags) VALUES ('m1', 'Apollo uses WGSL', '[]');
      INSERT INTO entities(id, name, type, observations, auto_generated) VALUES
        ('e1', 'Apollo', 'Project', '["Legacy JSON fact"]', 0),
        ('e2', 'WGSL', 'Technology', '[]', 0);
      INSERT INTO entity_observations(entity_id, content) VALUES ('e2', 'Existing table fact');
      INSERT INTO relations(source, target, relation, auto_generated) VALUES ('Apollo', 'WGSL', 'uses', 0);
      INSERT INTO memory_relations(memory_id, source, target, relation) VALUES ('m1', 'Apollo', 'WGSL', 'uses');
    `);

    initSchema(db);

    // JSON observation migrated even though entity_observations was non-empty, and JSON column cleared
    const migratedObs = db.prepare(
      "SELECT content, auto_generated FROM entity_observations WHERE entity_id = 'e1'",
    ).all() as Array<{ content: string; auto_generated: number }>;
    assert.deepEqual(migratedObs, [{ content: "Legacy JSON fact", auto_generated: 0 }]);
    const jsonCol = db.prepare("SELECT observations FROM entities WHERE id = 'e1'").pluck().get();
    assert.equal(jsonCol, "[]");

    // memory_relations survived relations table rebuild and still references relations (not relations_old)
    const mrCount = db.prepare("SELECT COUNT(*) FROM memory_relations").pluck().get();
    assert.equal(mrCount, 1);
    db.prepare(
      "INSERT INTO memories(id, content, tags) VALUES ('m2', 'Second ref', '[]')",
    ).run();
    db.prepare(
      "INSERT INTO memory_relations(memory_id, source, target, relation) VALUES ('m2', 'Apollo', 'WGSL', 'uses')",
    ).run();
    assert.equal(db.prepare("SELECT COUNT(*) FROM memory_relations").pluck().get(), 2);

    // memory_observations and new indexes exist
    const objects = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE name IN (
        'memory_observations',
        'idx_memory_observations_obs',
        'idx_relations_target',
        'idx_entity_observations_entity',
        'idx_entities_type_importance'
      )
    `).pluck().all() as string[];
    assert.equal(objects.length, 5);
  } finally {
    db.close();
  }
});
