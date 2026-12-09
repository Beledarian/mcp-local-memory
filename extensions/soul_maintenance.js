/**
 * SOUL_MAINTENANCE - Manages the biological lifecycle of active memories
 *
 * Logic:
 * - Only processes `lifecycle_state = 'active'` memories (never mutates outdated/incorrect rows)
 * - Immunization: core/identity/value/principle tags maintain a vital floor (>= 0.9 -> 1.0)
 * - Non-destructive baseline: preserves stored importance for fresh & reinforced memories
 *   (no hardcoded 0.1 overwrite, no double-decay against query-time scoring.ts decay)
 * - Passive recall never changes importance
 */
export function handleSoulMaintenance(db) {
    const immuneTags = ['core', 'identity', 'value', 'principle'];
    const minImportance = 0.01;
    const maxImportance = 1.0;

    // 1. Fetch active memories only (never boost outdated/incorrect memories)
    const memories = db.prepare(`
        SELECT id, created_at, last_reinforced_at, reinforcement_count,
               tags, importance
        FROM memories
        WHERE lifecycle_state = 'active'
    `).all();

    let updatedCount = 0;
    let immuneCount = 0;

    const updateStmt = db.prepare('UPDATE memories SET importance = ? WHERE id = ?');

    const transaction = db.transaction((mems) => {
        for (const m of mems) {
            let tags = [];
            try {
                tags = m.tags ? JSON.parse(m.tags) : [];
            } catch {}
            const isImmune = Array.isArray(tags) && tags.some(
                (t) => typeof t === 'string' && immuneTags.includes(t.toLowerCase()),
            );

            const current = Number.isFinite(m.importance) ? m.importance : 0.5;

            if (isImmune) {
                immuneCount++;
                if (current < 0.9) {
                    updateStmt.run(1.0, m.id);
                    updatedCount++;
                }
                continue;
            }

            // Clamp out-of-range stored importance without destroying valid active baselines
            // (query-time exponential decay is handled once in src/lib/scoring.ts).
            const clamped = Math.max(minImportance, Math.min(maxImportance, current));
            if (Math.abs(clamped - current) > 0.001) {
                updateStmt.run(clamped, m.id);
                updatedCount++;
            }
        }
    });

    transaction(memories);

    return {
        message: "Soul maintenance complete.",
        stats: {
            processed: memories.length,
            updated: updatedCount,
            immune: immuneCount
        },
        logic: {
            scope: "lifecycle_state = 'active'",
            decay: "Query-time decay delegated to scoring.ts (no destructive startup overwrite)",
            bounds: `[${minImportance}, ${maxImportance}]`,
            immunization: immuneTags.join(', ')
        }
    };
}

// Startup Hook
export function init(db) {
    console.error("[Soul] Running maintenance on startup...");
    const result = handleSoulMaintenance(db);
    console.error("[Soul] Maintenance result:", JSON.stringify(result.stats));
}

export const SOUL_MAINTENANCE_TOOL = {
    name: "soul_maintenance",
    description: "Maintains memory lifecycle importance using explicit reinforcement, bounded decay, and immune tags. Passive recall has no effect.",
    inputSchema: {
        type: "object",
        properties: {}
    }
};
