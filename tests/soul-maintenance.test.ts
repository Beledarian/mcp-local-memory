import assert from "node:assert/strict";
import test from "node:test";
import { createTestDb } from "./test-helpers.js";
import { handleSoulMaintenance } from "../extensions/soul_maintenance.js";
import { handleReinforceMemory } from "../src/tools/core.js";

test("soul_maintenance preserves active memory baselines and skips outdated/incorrect rows", () => {
  const db = createTestDb();
  try {
    db.prepare(`
      INSERT INTO memories(id, content, tags, importance, lifecycle_state)
      VALUES
        ('fresh-default', 'Apollo default memory', '["apollo"]', 0.5, 'active'),
        ('fresh-high', 'Apollo high importance', '["apollo"]', 0.85, 'active'),
        ('active-immune', 'Core principle', '["core"]', 0.5, 'active'),
        ('incorrect-immune', 'Wrong identity claim', '["identity"]', 0.2, 'incorrect'),
        ('outdated-immune', 'Old core claim', '["core"]', 0.2, 'outdated')
    `).run();

    // Reinforce one memory explicitly
    handleReinforceMemory(db, { memory_id: "fresh-default", signal: "used" });
    const afterReinforce = (db.prepare(
      "SELECT importance FROM memories WHERE id = 'fresh-default'",
    ).get() as { importance: number }).importance;

    const result = handleSoulMaintenance(db);
    assert.equal(result.stats.processed, 3);
    assert.equal(result.stats.immune, 1);

    const getImp = (id: string) =>
      (db.prepare("SELECT importance FROM memories WHERE id = ?").get(id) as { importance: number }).importance;

    // Fresh/reinforced active memories are NOT crushed down to 0.10 or undercut
    assert.equal(getImp("fresh-default"), afterReinforce);
    assert.equal(getImp("fresh-high"), 0.85);
    // Active immune memory is kept vital
    assert.equal(getImp("active-immune"), 1.0);
    // Inactive immune memories are NOT boosted
    assert.equal(getImp("incorrect-immune"), 0.2);
    assert.equal(getImp("outdated-immune"), 0.2);
  } finally {
    db.close();
  }
});
