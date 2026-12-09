
import { Database } from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import {
    addAlias,
    findEntity,
    listAliases,
    mergeEntities,
    removeAlias,
} from '../lib/entity_resolution.js';

const isUnknownType = (type: unknown): boolean =>
    typeof type !== 'string' || !type.trim() || type.trim().toLowerCase() === 'unknown';

function hasEntityEmbedding(db: Database, entityId: string): boolean {
    try {
        const ent = db.prepare("SELECT rowid FROM entities WHERE id = ?").get(entityId) as
            | { rowid: number | bigint }
            | undefined;
        if (!ent) return false;
        const row = db.prepare("SELECT 1 FROM vec_entities WHERE rowid = ?").get(ent.rowid);
        return Boolean(row);
    } catch {
        return false;
    }
}

async function upsertEntityEmbedding(db: Database, entityId: string, embedder: any): Promise<void> {
    if (!embedder) return;
    const pre = db.prepare("SELECT name, type FROM entities WHERE id = ?").get(entityId) as
        | { name: string; type: string | null }
        | undefined;
    if (!pre) return;
    try {
        const vec = await embedder.embed(`${pre.name} ${pre.type ?? ''}`.trim());
        const float32 = new Float32Array(vec);
        const buf = Buffer.from(float32.buffer);
        const writeTx = db.transaction(() => {
            const current = db.prepare("SELECT rowid FROM entities WHERE id = ?").get(entityId) as
                | { rowid: number | bigint }
                | undefined;
            if (!current) return;
            db.prepare("DELETE FROM vec_entities WHERE rowid = ?").run(current.rowid);
            db.prepare("INSERT INTO vec_entities (rowid, embedding) VALUES (?, ?)").run(current.rowid, buf);
        });
        writeTx();
    } catch (e) {
        console.warn("Entity embedding upsert failed:", e);
    }
}

function migrateLegacyEntityObservations(db: Database, entityId: string): void {
    const row = db.prepare(
        "SELECT observations, COALESCE(auto_generated, 0) AS auto_generated FROM entities WHERE id = ?",
    ).get(entityId) as { observations: string | null; auto_generated: number } | undefined;
    if (!row) return;
    const raw = (row.observations ?? '').trim();
    if (raw && raw !== '[]') {
        let parsed: unknown = [];
        try { parsed = JSON.parse(raw); } catch { parsed = []; }
        if (Array.isArray(parsed)) {
            const insert = db.prepare(`
                INSERT INTO entity_observations (entity_id, content, auto_generated)
                SELECT ?, ?, ? WHERE NOT EXISTS (
                    SELECT 1 FROM entity_observations WHERE entity_id = ? AND content = ?
                )
            `);
            for (const o of parsed) {
                if (typeof o === 'string' && o.trim()) {
                    insert.run(entityId, o, row.auto_generated, entityId, o);
                }
            }
        }
    }
    db.prepare("UPDATE entities SET observations = '[]' WHERE id = ?").run(entityId);
}

export async function handleCreateEntity(db: Database, args: any, embedder?: any) {
    const name = args?.name as string;
    const type = args?.type as string;
    const observations = (args?.observations as string[]) || [];

    // Manual: exact/normalized/alias only, no ending/fuzzy guessing.
    const existing = findEntity(db, name);

    let entityId = existing?.id;
    let message = "";
    let needsEmbedding = false;

    if (existing) {
        const typeUpgraded = isUnknownType(existing.type) && !isUnknownType(type);
        let addedCount = 0;

        const updateTx = db.transaction(() => {
            migrateLegacyEntityObservations(db, existing.id);
            if (typeUpgraded) {
                db.prepare(
                    "UPDATE entities SET type = ?, auto_generated = 0, observations = '[]' WHERE id = ?",
                ).run(type, existing.id);
            } else {
                db.prepare(
                    "UPDATE entities SET auto_generated = 0, observations = '[]' WHERE id = ?",
                ).run(existing.id);
            }

            if (observations.length > 0) {
                const reaffirmObs = db.prepare(
                    "UPDATE entity_observations SET auto_generated = 0 WHERE entity_id = ? AND content = ?",
                );
                const insertObs = db.prepare(
                    "INSERT INTO entity_observations (entity_id, content, auto_generated) VALUES (?, ?, 0)",
                );
                for (const obs of observations) {
                    const updated = reaffirmObs.run(existing.id, obs);
                    if (updated.changes === 0) {
                        insertObs.run(existing.id, obs);
                        addedCount++;
                    }
                }
            }
        });
        updateTx();

        message = `Entity '${name}' already exists (as '${existing.name}').`;
        if (typeUpgraded) {
            message += ` Upgraded type to '${type}'.`;
        }
        if (addedCount > 0) {
            message += ` Appended ${addedCount} new observations.`;
        }
        if (embedder && (typeUpgraded || !hasEntityEmbedding(db, existing.id))) {
            needsEmbedding = true;
        }
    } else {
        entityId = uuidv4();
        const createTx = db.transaction(() => {
            db.prepare(
                "INSERT INTO entities (id, name, type, observations, auto_generated) VALUES (?, ?, ?, '[]', 0)",
            ).run(entityId, name, type);

            if (observations.length > 0) {
                const insertObs = db.prepare(
                    "INSERT INTO entity_observations (entity_id, content, auto_generated) VALUES (?, ?, 0)",
                );
                const seen = new Set<string>();
                for (const obs of observations) {
                    if (seen.has(obs)) continue;
                    seen.add(obs);
                    insertObs.run(entityId, obs);
                }
            }
        });
        createTx();

        needsEmbedding = Boolean(embedder);
        message = `Created entity '${name}' of type '${type}'.`;
    }

    if (embedder && needsEmbedding && entityId) {
        await upsertEntityEmbedding(db, entityId, embedder);
    }

    return {
        content: [{ type: "text", text: message }]
    };
}

export function handleCreateRelation(db: Database, args: any) {
    let source = args?.source as string;
    let target = args?.target as string;
    const relation = args?.relation as string;

    const createRelation = db.transaction(() => {
        // Returns the stored name the relation must point at.
        const ensureManualEntity = (name: string): string => {
            const existing = findEntity(db, name);
            if (existing) {
                db.prepare(
                    "UPDATE entities SET auto_generated = 0 WHERE id = ?",
                ).run(existing.id);
                return existing.name;
            }
            const id = uuidv4();
            db.prepare(`
                INSERT INTO entities(
                    id, name, type, observations, auto_generated
                ) VALUES (?, ?, 'Unknown', '[]', 0)
            `).run(id, name);
            return name;
        };

        source = ensureManualEntity(source);
        target = ensureManualEntity(target);

        const existingRelation = db.prepare(`
            SELECT 1 FROM relations
            WHERE source = ? AND target = ? AND relation = ?
        `).get(source, target, relation);
        if (existingRelation) {
            db.prepare(`
                UPDATE relations
                SET auto_generated = 0
                WHERE source = ? AND target = ? AND relation = ?
            `).run(source, target, relation);
            return false;
        }
        db.prepare(`
            INSERT INTO relations(
                source, target, relation, auto_generated
            ) VALUES (?, ?, ?, 0)
        `).run(source, target, relation);
        return true;
    });

    const created = createRelation.immediate();
    return {
        content: [{
            type: "text",
            text: created
                ? `Created relation: ${source} --[${relation}]--> ${target}`
                : "Relation already exists and is now manually maintained.",
        }],
    };
}

export function handleDeleteRelation(db: Database, args: any) {
    const rawSource = args?.source as string;
    const rawTarget = args?.target as string;
    const relation = args?.relation as string;

    const source = findEntity(db, rawSource)?.name ?? rawSource;
    const target = findEntity(db, rawTarget)?.name ?? rawTarget;

    const res = db.prepare("DELETE FROM relations WHERE source = ? AND target = ? AND relation = ?").run(source, target, relation);
    
    if (res.changes === 0) {
        return { content: [{ type: "text", text: `Relation not found: ${source} --[${relation}]--> ${target}` }], isError: true };
    }
    
    return {
        content: [{ type: "text", text: `Deleted relation: ${source} --[${relation}]--> ${target}` }]
    };
}

export function handleDeleteEntity(db: Database, args: any) {
    const name = args?.name as string;
    
    const entity = findEntity(db, name);
    if (!entity) {
         return { content: [{ type: "text", text: `Entity '${name}' not found.` }], isError: true };
    }
    const canonicalName = entity.name;
    
    const tx = db.transaction(() => {
        // 1. Delete observations
        db.prepare("DELETE FROM entity_observations WHERE entity_id = ?").run(entity.id);
        // 2. Delete relations (always bind canonical name)
        db.prepare("DELETE FROM relations WHERE source = ? OR target = ?").run(canonicalName, canonicalName);
        // 3. Delete vector embedding
        const rowid = db.prepare("SELECT rowid FROM entities WHERE id = ?").get(entity.id) as
            | { rowid: number | bigint }
            | undefined;
        if (rowid) {
            try {
                db.prepare("DELETE FROM vec_entities WHERE rowid = ?").run(rowid.rowid);
            } catch { /* no vector table */ }
        }
        // 4. Delete entity
        db.prepare("DELETE FROM entities WHERE id = ?").run(entity.id);
    });
    tx();
    
    return {
        content: [{ type: "text", text: `Deleted entity '${canonicalName}' and all associated data.` }]
    };
}

class AliasConflictError extends Error {}

const stringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];

export async function handleUpdateEntity(db: Database, args: any, embedder?: any) {
    const currentName = args?.current_name as string;
    const newName = args?.new_name as string | undefined;
    const newType = args?.new_type as string | undefined;
    const merge = args?.merge === true;
    const aliasesToAdd = stringList(args?.add_aliases);
    const aliasesToRemove = stringList(args?.remove_aliases);

    const entity = findEntity(db, currentName);
    if (!entity) {
         return { content: [{ type: "text", text: `Entity '${currentName}' not found.` }], isError: true };
    }
    const canonicalCurrentName = entity.name;

    const renaming = Boolean(newName) && newName !== canonicalCurrentName;
    const changingType = Boolean(newType) && newType !== entity.type;
    if (!renaming && !changingType && aliasesToAdd.length === 0 && aliasesToRemove.length === 0) {
        return { content: [{ type: "text", text: "No changes requested." }] };
    }

    // Taken by another entity (name, normalized name or alias)? No heuristics here.
    const clash = renaming ? findEntity(db, newName!, { excludeId: entity.id }) : undefined;
    if (clash && !merge) {
        const via = clash.rule === 'alias' ? ` (via alias '${newName}')` : '';
        return {
            content: [{
                type: "text",
                text: `Entity '${clash.name}' already exists${via}. Pass merge: true to merge '${canonicalCurrentName}' into it.`,
            }],
            isError: true,
        };
    }

    const notes: string[] = [];
    let survivorId: string = entity.id;
    let needsEmbedding = false;

    const tx = db.transaction(() => {
        if (clash) {
            const { relationsMoved } = mergeEntities(db, entity.id, clash.id);
            survivorId = clash.id;
            notes.push(`Merged '${canonicalCurrentName}' into '${clash.name}' (${relationsMoved} relations moved).`);
            migrateLegacyEntityObservations(db, clash.id);
            const target = db.prepare("SELECT type FROM entities WHERE id = ?").get(clash.id) as { type: string | null };
            if (newType && newType !== target.type) {
                db.prepare("UPDATE entities SET type = ? WHERE id = ?").run(newType, clash.id);
            }
            // Always populate/refresh survivor embedding after a merge.
            needsEmbedding = true;
        } else if (renaming || changingType) {
            const updates: string[] = [];
            const params: string[] = [];
            if (renaming) { updates.push("name = ?"); params.push(newName!); }
            if (changingType) { updates.push("type = ?"); params.push(newType!); }

            // memory_relations references relations without ON UPDATE CASCADE, so the
            // entities -> relations cascade left it dangling ("FOREIGN KEY constraint
            // failed"). Defer FK checks to commit and update it explicitly.
            db.pragma('defer_foreign_keys = ON');
            db.prepare(`UPDATE entities SET ${updates.join(", ")} WHERE id = ?`).run(...params, entity.id);

            if (renaming) {
                db.prepare("UPDATE relations SET source = ? WHERE source = ?").run(newName, canonicalCurrentName);
                db.prepare("UPDATE relations SET target = ? WHERE target = ?").run(newName, canonicalCurrentName);
                db.prepare("UPDATE memory_relations SET source = ? WHERE source = ?").run(newName, canonicalCurrentName);
                db.prepare("UPDATE memory_relations SET target = ? WHERE target = ?").run(newName, canonicalCurrentName);
                // Keep resolving the old name to this entity; renaming back drops that alias.
                removeAlias(db, entity.id, newName!);
                if (addAlias(db, entity.id, canonicalCurrentName).status === 'added') {
                    notes.push(`'${canonicalCurrentName}' kept as alias.`);
                }
            }
            needsEmbedding = true;
        }

        const conflicts: string[] = [];
        const added: string[] = [];
        for (const alias of aliasesToAdd) {
            const result = addAlias(db, survivorId, alias);
            if (result.status === 'conflict') conflicts.push(`'${alias}' belongs to '${result.owner}'`);
            else if (result.status === 'added') added.push(alias);
        }
        if (conflicts.length > 0) {
            throw new AliasConflictError(
                `Alias conflict: ${conflicts.join('; ')}. Use new_name with merge: true to merge entities instead.`,
            );
        }
        if (added.length > 0) notes.push(`Added aliases: ${added.join(', ')}.`);

        const removed = aliasesToRemove.filter((alias) => removeAlias(db, survivorId, alias));
        if (removed.length > 0) notes.push(`Removed aliases: ${removed.join(', ')}.`);

        // Anything a user explicitly curated must not be garbage-collected by forget.
        db.prepare("UPDATE entities SET auto_generated = 0 WHERE id = ?").run(survivorId);
    });

    try {
        tx();
    } catch (err) {
        if (err instanceof AliasConflictError) {
            return { content: [{ type: "text", text: err.message }], isError: true };
        }
        throw err;
    }

    if (embedder && needsEmbedding) {
        await upsertEntityEmbedding(db, survivorId, embedder);
    }

    const aliases = listAliases(db, survivorId);
    const aliasNote = aliases.length > 0 ? ` Aliases: ${aliases.join(', ')}.` : '';
    return {
        content: [{
            type: "text",
            text: [`Updated entity '${canonicalCurrentName}'`, ...notes].join(' ') + aliasNote,
        }]
    };
}

export function handleDeleteObservation(db: Database, args: any) {
    const entityName = args?.entity_name as string;
    const content = (args?.observations as string[]) || []; 
    
    const entity = findEntity(db, entityName);
    if (!entity) {
         return { content: [{ type: "text", text: `Entity '${entityName}' not found.` }], isError: true };
    }
    
    let deletedCount = 0;
    const delStmt = db.prepare("DELETE FROM entity_observations WHERE entity_id = ? AND content = ?");
    
    const transaction = db.transaction((items: string[]) => {
        for (const obs of items) {
            const res = delStmt.run(entity.id, obs);
            deletedCount += res.changes;
        }
    });
    transaction(content);

    return {
        content: [{ type: "text", text: `Deleted ${deletedCount} observations from '${entity.name}'.` }]
    };
}
