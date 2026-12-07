import { Database } from 'better-sqlite3';
import { findEntity } from '../lib/entity_resolution.js';
import { isCorruptEntityName } from '../lib/tag_normalizer.js';

const MAX_BFS_DEPTH = 10;
const SQL_IN_CHUNK_SIZE = 400;

const parseJsonStringArray = (raw: unknown): string[] => {
    if (typeof raw !== 'string' || !raw.trim()) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is string => typeof item === 'string');
    } catch {
        return [];
    }
};

const escapeLikePattern = (value: string): string =>
    value
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_');

const safeMermaidLabel = (value: unknown): string =>
    String(value ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/"/g, '&quot;')
        .replace(/\|/g, '&#124;')
        .replace(/\[/g, '&#91;')
        .replace(/\]/g, '&#93;');

const queryChunks = <T>(items: string[], runner: (chunk: string[]) => T[]): T[] => {
    const out: T[] = [];
    for (let i = 0; i < items.length; i += SQL_IN_CHUNK_SIZE) {
        const chunk = items.slice(i, i + SQL_IN_CHUNK_SIZE);
        if (chunk.length > 0) {
            out.push(...runner(chunk));
        }
    }
    return out;
};

export const handleReadGraph = (db: Database, args: any) => {
    const center = typeof args?.center === 'string' ? args.center.trim() : '';
    const rawDepth = Number(args?.depth ?? 1);
    const depth = Number.isFinite(rawDepth)
        ? Math.min(MAX_BFS_DEPTH, Math.max(1, Math.trunc(rawDepth)))
        : 1;
    const returnJson = args?.json === true;

    let nodes: any[] = [];
    let edges: any[] = [];
    let relatedMemories: any[] = [];

    if (center) {
        // 1. Find Center Entity via canonical resolution (exact, normalized, alias) with ID fallback
        const resolved = findEntity(db, center);
        const centerEntity = resolved
            ? (db.prepare('SELECT * FROM entities WHERE id = ?').get(resolved.id) as any)
            : (db.prepare('SELECT * FROM entities WHERE id = ?').get(center) as any);

        if (!centerEntity) {
            return {
                content: [{ type: "text", text: `Entity "${center}" not found.` }],
                isError: true
            };
        }

        nodes.push(centerEntity);

        // 2. True BFS traversal up to clamped depth (1..10)
        const visitedNames = new Set<string>([centerEntity.name]);
        const seenEdgeKeys = new Set<string>();
        let frontier = new Set<string>([centerEntity.name]);

        for (let level = 0; level < depth && frontier.size > 0; level++) {
            const frontierList = Array.from(frontier);
            const hopEdges = queryChunks(frontierList, (chunk) => {
                const ph = chunk.map(() => '?').join(',');
                return db.prepare(`
                    SELECT r.* FROM relations r
                    WHERE (r.source IN (${ph}) OR r.target IN (${ph}))
                      AND (
                        COALESCE(r.auto_generated, 0) = 0
                        OR NOT EXISTS (
                            SELECT 1 FROM memory_relations mr
                            WHERE mr.source = r.source AND mr.target = r.target AND mr.relation = r.relation
                        )
                        OR EXISTS (
                            SELECT 1 FROM memory_relations mr
                            JOIN memories m ON m.id = mr.memory_id
                            WHERE mr.source = r.source AND mr.target = r.target AND mr.relation = r.relation
                              AND m.lifecycle_state = 'active'
                        )
                      )
                `).all(...chunk, ...chunk) as any[];
            });

            const nextFrontier = new Set<string>();
            for (const edge of hopEdges) {
                const edgeKey = `${edge.source}\0${edge.relation}\0${edge.target}`;
                if (!seenEdgeKeys.has(edgeKey)) {
                    seenEdgeKeys.add(edgeKey);
                    edges.push(edge);
                }
                if (!visitedNames.has(edge.source)) {
                    visitedNames.add(edge.source);
                    nextFrontier.add(edge.source);
                }
                if (!visitedNames.has(edge.target)) {
                    visitedNames.add(edge.target);
                    nextFrontier.add(edge.target);
                }
            }

            if (nextFrontier.size > 0) {
                const nextNames = Array.from(nextFrontier);
                const nextNodes = queryChunks(nextNames, (chunk) => {
                    const ph = chunk.map(() => '?').join(',');
                    return db.prepare(`SELECT * FROM entities WHERE name IN (${ph})`).all(...chunk) as any[];
                });
                nodes.push(...nextNodes);
            }

            frontier = nextFrontier;
        }

        // 3. Fetch top 5 active related memories:
        //    Primary: memory_entities provenance; Fallback: quote-escaped FTS5 + escaped LIKE only when < 5.
        const seenMemIds = new Set<string>();
        const pushMemories = (rows: any[]) => {
            for (const row of rows) {
                if (relatedMemories.length >= 5) break;
                const key = row.id ?? `${row.content}\0${row.importance}`;
                if (seenMemIds.has(key)) continue;
                seenMemIds.add(key);
                relatedMemories.push({
                    content: row.content,
                    importance: row.importance,
                    tags: row.tags
                });
            }
        };

        try {
            const provenanceRows = db.prepare(`
                SELECT DISTINCT m.id, m.content, m.importance, m.tags
                FROM memory_entities me
                JOIN memories m ON m.id = me.memory_id
                WHERE me.entity_id = ?
                  AND m.lifecycle_state = 'active'
                ORDER BY m.importance DESC, m.created_at DESC
                LIMIT 5
            `).all(centerEntity.id) as any[];
            pushMemories(provenanceRows);
        } catch {
            // memory_entities might not exist in minimal legacy schemas
        }

        if (relatedMemories.length < 5) {
            try {
                const escapedName = String(centerEntity.name).replaceAll('"', '""');
                const ftsRows = db.prepare(`
                    SELECT id, content, importance, tags
                    FROM memories
                    WHERE lifecycle_state = 'active'
                      AND rowid IN (SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?)
                    ORDER BY importance DESC, created_at DESC
                    LIMIT 10
                `).all(`"${escapedName}"`) as any[];
                pushMemories(ftsRows);
            } catch {
                // Ignore malformed FTS expressions and fall through to LIKE
            }
        }

        if (relatedMemories.length < 5) {
            const escapedLike = escapeLikePattern(String(centerEntity.name));
            const likeRows = db.prepare(`
                SELECT id, content, importance, tags
                FROM memories
                WHERE lifecycle_state = 'active'
                  AND content LIKE ? ESCAPE '\\'
                ORDER BY importance DESC, created_at DESC
                LIMIT 10
            `).all(`%${escapedLike}%`) as any[];
            pushMemories(likeRows);
        }
    } else {
        // Overview mode: exclude Traits, corrupt names (Trap B: preserve valid manual tech names),
        // and provenance-tracked entities whose supporting memories are ALL non-active (Trap C).
        const candidateNodes = db.prepare(`
            SELECT e.*
            FROM entities e
            WHERE COALESCE(e.type, '') != 'Trait'
              AND (
                NOT EXISTS (SELECT 1 FROM memory_entities me WHERE me.entity_id = e.id)
                OR EXISTS (
                  SELECT 1 FROM memory_entities me
                  JOIN memories m ON m.id = me.memory_id
                  WHERE me.entity_id = e.id AND m.lifecycle_state = 'active'
                )
              )
            ORDER BY COALESCE(e.importance, 0.5) DESC, COALESCE(e.auto_generated, 0) ASC, e.rowid DESC
            LIMIT 200
        `).all() as any[];

        nodes = candidateNodes
            .filter((n) => !isCorruptEntityName(n.name))
            .slice(0, 50);

        const names = nodes.map((n) => n.name);
        if (names.length > 0) {
            const ph = names.map(() => '?').join(',');
            edges = db.prepare(`
                SELECT r.*
                FROM relations r
                WHERE r.source IN (${ph}) AND r.target IN (${ph})
                  AND (
                    NOT EXISTS (
                      SELECT 1 FROM memory_relations mr
                      WHERE mr.source = r.source AND mr.target = r.target AND mr.relation = r.relation
                    )
                    OR EXISTS (
                      SELECT 1 FROM memory_relations mr
                      JOIN memories m ON m.id = mr.memory_id
                      WHERE mr.source = r.source AND mr.target = r.target AND mr.relation = r.relation
                        AND m.lifecycle_state = 'active'
                    )
                  )
                ORDER BY COALESCE(r.auto_generated, 0) ASC, r.created_at DESC
                LIMIT 100
            `).all(...names, ...names) as any[];
        }
    }

    // Enrich nodes with observations from entity_observations (respecting active provenance)
    const nodeIds = nodes.map((n) => n.id);
    if (nodeIds.length > 0) {
        const allObs = queryChunks(nodeIds, (chunk) => {
            const ph = chunk.map(() => '?').join(',');
            return db.prepare(`
                SELECT eo.entity_id, eo.content
                FROM entity_observations eo
                WHERE eo.entity_id IN (${ph})
                  AND (
                    NOT EXISTS (SELECT 1 FROM memory_observations mo WHERE mo.observation_id = eo.id)
                    OR EXISTS (
                      SELECT 1 FROM memory_observations mo
                      JOIN memories m ON m.id = mo.memory_id
                      WHERE mo.observation_id = eo.id AND m.lifecycle_state = 'active'
                    )
                  )
            `).all(...chunk) as any[];
        });

        const obsByEntity = new Map<string, string[]>();
        for (const o of allObs) {
            let list = obsByEntity.get(o.entity_id);
            if (!list) {
                list = [];
                obsByEntity.set(o.entity_id, list);
            }
            list.push(o.content);
        }

        nodes.forEach((n) => {
            const myObs = obsByEntity.get(n.id) ?? [];
            const legacyObs = parseJsonStringArray(n.observations);
            n.observations = [...new Set([...legacyObs, ...myObs])];
        });
    }

    if (returnJson) {
        return { content: [{ type: "text", text: JSON.stringify({ nodes, edges, relatedMemories }, null, 2) }] };
    }

    let output = center ? `Knowledge Graph for "${center}":\n` : `Knowledge Graph Overview:\n`;

    if (edges.length > 0) {
        output += "\n--- Relations ---\n";
        output += edges.map((e) => `- ${e.source} --(${e.relation})--> ${e.target}`).join('\n');

        // Mermaid Graph with collision-free n0..nK IDs and safe label escaping
        output += "\n\n```mermaid\ngraph TD\n";

        const nodeIdMap = new Map<string, string>();
        let nextId = 0;
        const getNodeId = (name: string): string => {
            let id = nodeIdMap.get(name);
            if (!id) {
                id = `n${nextId++}`;
                nodeIdMap.set(name, id);
            }
            return id;
        };

        const nodeByName = new Map<string, any>();
        nodes.forEach((n) => nodeByName.set(n.name, n));

        const relevantNodes = new Set<string>();
        edges.forEach((e) => {
            relevantNodes.add(e.source);
            relevantNodes.add(e.target);
        });

        relevantNodes.forEach((nName) => {
            const node = nodeByName.get(nName);
            const type = node?.type || 'Unknown';
            output += `  ${getNodeId(nName)}["${safeMermaidLabel(nName)} (${safeMermaidLabel(type)})"]\n`;
        });

        output += edges
            .map((e) => `  ${getNodeId(e.source)} -->|${safeMermaidLabel(e.relation)}| ${getNodeId(e.target)}`)
            .join('\n');
        output += "\n```\n";
    } else {
        output += "\nNo relations found in this range.";
    }

    if (nodes.length > 1) {
        output += "\n\n--- Key Entities ---\n";
        output += nodes.map((n) => `- ${n.name} (${n.type})${n.importance >= 0.8 ? " ⭐" : ""}`).join('\n');
    }

    if (relatedMemories.length > 0) {
        output += "\n\n--- Top Related Memories ---\n";
        output += relatedMemories.map((m) => {
            const tags = parseJsonStringArray(m.tags);
            return `- ${m.content}${tags.length > 0 ? ` [${tags.join(', ')}]` : ''}`;
        }).join('\n');
    }

    return { content: [{ type: "text", text: output }] };
};
