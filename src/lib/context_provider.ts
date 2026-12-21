import { Database } from 'better-sqlite3';
import { isCorruptEntityName } from './tag_normalizer.js';

export interface ContextConfig {
    windowLimit: number; // in tokens
    maxEntities: number;
    maxMemories: number;
    todoLimit: number;
}

export const getConfig = (): ContextConfig => {
    const limitEnv = process.env.CONTEXT_WINDOW_LIMIT;
    const tokenLimit = limitEnv ? parseInt(limitEnv, 10) : 2500; // Default 2.5k tokens (~10k chars)

    return {
        windowLimit: tokenLimit,
        maxEntities: parseInt(process.env.CONTEXT_MAX_ENTITIES || '10', 10),
        maxMemories: parseInt(process.env.CONTEXT_MAX_MEMORIES || '10', 10),
        todoLimit: parseInt(process.env.CONTEXT_TODO_LIMIT || '5', 10)
    };
};

const ACTIVE_ENTITY_PROVENANCE_SQL = `
    (
        NOT EXISTS (SELECT 1 FROM memory_entities me WHERE me.entity_id = e.id)
        OR EXISTS (
            SELECT 1
            FROM memory_entities me
            JOIN memories m ON m.id = me.memory_id
            WHERE me.entity_id = e.id AND m.lifecycle_state = 'active'
        )
    )
`;

const ACTIVE_OBS_PROVENANCE_SQL = `
    (
        NOT EXISTS (SELECT 1 FROM memory_observations mo WHERE mo.observation_id = eo.id)
        OR EXISTS (
            SELECT 1
            FROM memory_observations mo
            JOIN memories m ON m.id = mo.memory_id
            WHERE mo.observation_id = eo.id AND m.lifecycle_state = 'active'
        )
    )
`;

const ACTIVE_REL_PROVENANCE_SQL = `
    (
        NOT EXISTS (
            SELECT 1
            FROM memory_relations mr
            WHERE mr.source = r.source AND mr.target = r.target AND mr.relation = r.relation
        )
        OR EXISTS (
            SELECT 1
            FROM memory_relations mr
            JOIN memories m ON m.id = mr.memory_id
            WHERE mr.source = r.source AND mr.target = r.target AND mr.relation = r.relation
              AND m.lifecycle_state = 'active'
        )
    )
`;

const escapeRegExp = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchesWholeEntity = (haystack: string, entityName: string): boolean => {
    const name = String(entityName ?? '').trim().normalize('NFC');
    if (!name || !haystack) return false;
    const normalizedHaystack = haystack.normalize('NFC');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, 'iu');
    return pattern.test(normalizedHaystack);
};

const getActiveObservations = (db: Database, entityId: string, limit: number): Array<{ content: string }> => {
    try {
        return db.prepare(`
            SELECT eo.content
            FROM entity_observations eo
            WHERE eo.entity_id = ?
              AND ${ACTIVE_OBS_PROVENANCE_SQL}
            ORDER BY eo.created_at DESC, eo.id DESC
            LIMIT ?
        `).all(entityId, limit) as Array<{ content: string }>;
    } catch {
        return [];
    }
};

const getRankedEntities = (db: Database, limit: number): any[] => {
    const sqlLimit = Math.min(400, Math.max(limit * 5, 50));
    try {
        const rows = db.prepare(`
            WITH ranked AS (
                SELECT
                    e.id,
                    e.name,
                    e.type,
                    e.observations,
                    COALESCE(e.importance, 0.5) AS importance,
                    COALESCE(e.auto_generated, 0) AS auto_generated,
                    e.rowid AS rowid,
                    (
                        SELECT COUNT(*)
                        FROM entity_observations eo
                        WHERE eo.entity_id = e.id
                          AND ${ACTIVE_OBS_PROVENANCE_SQL}
                    ) AS obs_count,
                    (
                        SELECT COUNT(*)
                        FROM memory_entities me
                        JOIN memories m ON m.id = me.memory_id
                        WHERE me.entity_id = e.id AND m.lifecycle_state = 'active'
                    ) AS active_mem_count,
                    (
                        SELECT COUNT(*)
                        FROM relations r
                        WHERE (r.source = e.name OR r.target = e.name)
                          AND COALESCE(r.auto_generated, 0) = 0
                          AND ${ACTIVE_REL_PROVENANCE_SQL}
                    ) AS manual_rel_degree,
                    (
                        SELECT COUNT(*)
                        FROM relations r
                        WHERE (r.source = e.name OR r.target = e.name)
                          AND ${ACTIVE_REL_PROVENANCE_SQL}
                    ) AS total_rel_degree
                FROM entities e
                WHERE COALESCE(e.type, '') != 'Trait'
                  AND ${ACTIVE_ENTITY_PROVENANCE_SQL}
            )
            SELECT id, name, type, observations
            FROM ranked
            ORDER BY
                importance DESC,
                CASE WHEN obs_count > 0 THEN 1 ELSE 0 END DESC,
                auto_generated ASC,
                (manual_rel_degree * 2 + active_mem_count + total_rel_degree) DESC,
                rowid DESC
            LIMIT ?
        `).all(sqlLimit) as any[];

        return rows.filter((e) => !isCorruptEntityName(e.name)).slice(0, limit);
    } catch {
        const fallback = db.prepare(`
            SELECT id, name, type, observations
            FROM entities
            WHERE COALESCE(type, '') != 'Trait'
            LIMIT ?
        `).all(sqlLimit) as any[];
        return fallback.filter((e) => !isCorruptEntityName(e.name)).slice(0, limit);
    }
};

const getTypedPrimaryEntity = (db: Database, primaryType: string, secondaryType: string): any | undefined => {
    try {
        const rows = db.prepare(`
            WITH candidates AS (
                SELECT
                    e.id,
                    e.name,
                    e.type,
                    COALESCE(e.importance, 0.5) AS importance,
                    COALESCE(e.auto_generated, 0) AS auto_generated,
                    e.rowid AS rowid,
                    (
                        SELECT COUNT(*)
                        FROM entity_observations eo
                        WHERE eo.entity_id = e.id
                          AND ${ACTIVE_OBS_PROVENANCE_SQL}
                    ) AS obs_count
                FROM entities e
                WHERE e.type IN (?, ?)
                  AND ${ACTIVE_ENTITY_PROVENANCE_SQL}
            )
            SELECT id, name, type
            FROM candidates
            ORDER BY
                CASE WHEN type = ? THEN 0 ELSE 1 END ASC,
                obs_count DESC,
                auto_generated ASC,
                importance DESC,
                rowid ASC
            LIMIT 25
        `).all(primaryType, secondaryType, primaryType) as any[];

        return rows.find((e) => !isCorruptEntityName(e.name));
    } catch {
        return undefined;
    }
};

const getTopRelations = (db: Database, limit: number = 10): any[] => {
    const sqlLimit = Math.min(200, Math.max(limit * 5, 50));
    try {
        const rows = db.prepare(`
            WITH rel_stats AS (
                SELECT
                    r.source,
                    r.relation,
                    r.target,
                    COALESCE(r.auto_generated, 0) AS auto_generated,
                    r.created_at,
                    r.rowid AS rowid,
                    (
                        SELECT COUNT(*)
                        FROM memory_relations mr
                        JOIN memories m ON m.id = mr.memory_id
                        WHERE mr.source = r.source
                          AND mr.target = r.target
                          AND mr.relation = r.relation
                          AND m.lifecycle_state = 'active'
                    ) AS active_mem_rel_count,
                    (
                        SELECT COUNT(*)
                        FROM entity_observations eo
                        WHERE eo.entity_id = es.id
                          AND ${ACTIVE_OBS_PROVENANCE_SQL}
                    ) AS obs_es,
                    (
                        SELECT COUNT(*)
                        FROM entity_observations eo
                        WHERE eo.entity_id = et.id
                          AND ${ACTIVE_OBS_PROVENANCE_SQL}
                    ) AS obs_et
                FROM relations r
                LEFT JOIN entities es ON es.name = r.source
                LEFT JOIN entities et ON et.name = r.target
                WHERE COALESCE(es.type, '') != 'Trait'
                  AND COALESCE(et.type, '') != 'Trait'
                  AND ${ACTIVE_REL_PROVENANCE_SQL}
                  AND (
                    es.id IS NULL
                    OR NOT EXISTS (SELECT 1 FROM memory_entities me WHERE me.entity_id = es.id)
                    OR EXISTS (
                      SELECT 1
                      FROM memory_entities me
                      JOIN memories m ON m.id = me.memory_id
                      WHERE me.entity_id = es.id AND m.lifecycle_state = 'active'
                    )
                  )
                  AND (
                    et.id IS NULL
                    OR NOT EXISTS (SELECT 1 FROM memory_entities me WHERE me.entity_id = et.id)
                    OR EXISTS (
                      SELECT 1
                      FROM memory_entities me
                      JOIN memories m ON m.id = me.memory_id
                      WHERE me.entity_id = et.id AND m.lifecycle_state = 'active'
                    )
                  )
            )
            SELECT source, relation, target
            FROM rel_stats
            ORDER BY
                auto_generated ASC,
                active_mem_rel_count DESC,
                (obs_es + obs_et) DESC,
                created_at DESC,
                rowid DESC
            LIMIT ?
        `).all(sqlLimit) as any[];

        return rows
            .filter((r) => !isCorruptEntityName(r.source) && !isCorruptEntityName(r.target))
            .slice(0, limit);
    } catch {
        return [];
    }
};

export const getCurrentContext = (db: Database, config: ContextConfig = getConfig()): string => {
    const charLimit = config.windowLimit * 4;

    // 0. Todo Context (Pending & Overdue)
    const todos = db.prepare(`SELECT * FROM todos WHERE status = 'pending' ORDER BY created_at DESC LIMIT ?`).all(config.todoLimit) as any[];

    // 1. Recent Memories
    const recentMemories = db.prepare(`
        SELECT content, created_at FROM memories
        WHERE lifecycle_state = 'active'
        ORDER BY created_at DESC LIMIT ?
    `).all(config.maxMemories) as any[];

    // 2. Bounded Ranked Entities (filtered for Traits, corrupt names, and Trap C inactive provenance)
    const candidatePoolSize = Math.min(300, Math.max(config.maxEntities * 10, 100));
    const rankedCandidates = getRankedEntities(db, candidatePoolSize);
    const importantEntities = rankedCandidates.slice(0, config.maxEntities);

    // 3. Recently Active Entities (bounded pool + whole-word boundary matching)
    const recentContent = recentMemories.map((m) => m.content).join(' ');
    const activeEntities = recentContent
        ? rankedCandidates
            .filter((e) => matchesWholeEntity(recentContent, e.name))
            .slice(0, config.maxEntities)
        : [];

    // Deduplicate Important vs Active
    const combinedEntities = [...importantEntities];
    const seenEntityNames = new Set(combinedEntities.map((ce) => ce.name));
    for (const ae of activeEntities) {
        if (!seenEntityNames.has(ae.name)) {
            seenEntityNames.add(ae.name);
            combinedEntities.push(ae);
        }
    }

    let context = "=== CURRENT CONTEXT ===\n\n";

    if (todos.length > 0) {
        context += "Active Todos:\n";
        todos.forEach((t) => {
            const due = t.due_date ? ` (Due: ${t.due_date})` : '';
            context += `[ ] ${t.content}${due} (ID: ${t.id})\n`;
        });
        context += "\n";
    }

    if (combinedEntities.length > 0) {
        context += "Relevant Entities:\n";
        combinedEntities.forEach((e) => {
            context += `- ${e.name} [${e.type}]\n`;

            const observations = getActiveObservations(db, e.id, 3);
            if (observations.length > 0) {
                observations.forEach((obs) => {
                    const truncated = obs.content.length > 60 ? obs.content.substring(0, 60) + '...' : obs.content;
                    context += `    • ${truncated}\n`;
                });
            }
        });
        context += "\n";
    }

    // --- ENTITY CONTEXT (User & Agent) ---
    const userEntity = getTypedPrimaryEntity(db, 'User', 'Person');
    if (userEntity) {
        context += `=== USER INFO ===\nName: ${userEntity.name} (${userEntity.type})\n`;
        const observations = getActiveObservations(db, userEntity.id, 5);
        if (observations.length > 0) {
            context += "Observations:\n";
            observations.forEach((obs) => {
                context += `- ${obs.content}\n`;
            });
        }
        context += "\n";
    }

    const agentEntity = getTypedPrimaryEntity(db, 'AI Agent', 'Agent');
    if (agentEntity) {
        context += `=== AGENT INFO ===\nName: ${agentEntity.name} (${agentEntity.type})\n`;
        const observations = getActiveObservations(db, agentEntity.id, 5);
        if (observations.length > 0) {
            context += "Observations:\n";
            observations.forEach((obs) => {
                context += `- ${obs.content}\n`;
            });
        }
        context += "\n";
    }

    // === PROMINENT RELATIONS ===
    const topRelations = getTopRelations(db, 10);
    if (topRelations.length > 0) {
        context += "Prominent Relations:\n";
        topRelations.forEach((r) => {
            context += `- ${r.source} --[${r.relation}]--> ${r.target}\n`;
        });
        context += "\n";
    }

    context += "Recent Memories:\n";
    recentMemories.forEach((m) => {
        context += `- ${m.content} (${m.created_at})\n`;
    });

    // Truncate if needed
    if (context.length > charLimit) {
        context = context.substring(0, charLimit) + "... (truncated)";
    }

    return context;
};

export const getTurnContext = (db: Database, config: ContextConfig = getConfig()): string => {
    const charLimit = config.windowLimit * 4;

    // Get recent tasks (both global and conversation-specific)
    let recentTasks: any[] = [];
    try {
        recentTasks = db.prepare(`
            SELECT * FROM tasks
            WHERE status != 'complete'
            ORDER BY created_at DESC LIMIT 5
        `).all() as any[];
    } catch {
        // Ignore task errors (table might not exist yet in tests)
    }

    const recentMemories = db.prepare(`
        SELECT content, created_at FROM memories
        WHERE lifecycle_state = 'active'
        ORDER BY created_at DESC LIMIT ?
    `).all(config.maxMemories) as any[];

    const activeEntities = getRankedEntities(db, config.maxEntities);
    const topRelations = getTopRelations(db, 10);

    let context = "=== TURN CONTEXT (Dynamic Refresh) ===\n\n";

    if (recentTasks.length > 0) {
        context += "Active Tasks:\n";
        recentTasks.forEach((t: any) => {
            const status = t.status === 'in-progress' ? '[/]' : '[ ]';
            const section = t.section ? ` (${t.section})` : '';
            context += `${status} ${t.content}${section} (ID: ${t.id})\n`;
        });
        context += "\n";
    }

    context += "Active Entities:\n";
    activeEntities.forEach((e: any) => {
        context += `- ${e.name} [${e.type}]\n`;
    });
    context += "\n";

    if (topRelations.length > 0) {
        context += "Key Relations:\n";
        topRelations.forEach((r: any) => {
            context += `- ${r.source} --[${r.relation}]--> ${r.target}\n`;
        });
        context += "\n";
    }

    context += "Recent Activity:\n";
    recentMemories.forEach((m: any) => {
        const truncated = m.content.length > 80 ? m.content.substring(0, 80) + '...' : m.content;
        context += `- ${truncated}\n`;
    });

    // Truncate if needed
    if (context.length > charLimit) {
        context = context.substring(0, charLimit) + "... (truncated)";
    }

    return context;
};
