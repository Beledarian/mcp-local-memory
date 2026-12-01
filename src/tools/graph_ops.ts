
import { Database } from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import {
    addAlias,
    findEntity,
    listAliases,
    mergeEntities,
    removeAlias,
} from '../lib/entity_resolution.js';

export async function handleCreateEntity(db: Database, args: any, embedder?: any) {
    const name = args?.name as string;
    const type = args?.type as string;
    const observations = (args?.observations as string[]) || [];

    // Manual creation only uses the safe rules (exact, normalized, alias); no
    // ending/fuzzy guessing, so "Windows" can always exist next to "Window".
    let existing = findEntity(db, name) as any;
    
    let entityId = existing?.id;
    let message = "";

    if (existing) {
         db.prepare(
             "UPDATE entities SET auto_generated = 0 WHERE id = ?",
         ).run(existing.id);
         message = `Entity '${name}' already exists (as '${existing.name}').`;
         if (observations.length > 0) {
             const insertObs = db.prepare("INSERT INTO entity_observations (entity_id, content) VALUES (?, ?)");
             const transaction = db.transaction((obsList) => {
                 for (const obs of obsList) insertObs.run(existing.id, obs);
             });
             transaction(observations);
             message += ` Appended ${observations.length} new observations.`;
         }
    } else {
         entityId = uuidv4();
         db.prepare(`INSERT INTO entities (id, name, type, observations) VALUES (?, ?, ?, ?)`).run(entityId, name, type, "[]");
         
         if (observations.length > 0) {
             const insertObs = db.prepare("INSERT INTO entity_observations (entity_id, content) VALUES (?, ?)");
             const transaction = db.transaction((obsList) => {
                 for (const obs of obsList) insertObs.run(entityId, obs);
             });
             transaction(observations);
         }
         
         // Generate Entity Embedding
         if (embedder) {
            try {
               const vec = await embedder.embed(name + " " + type);
               const float32 = new Float32Array(vec);
               db.prepare(`
                   INSERT INTO vec_entities (rowid, embedding)
                   SELECT rowid, ? FROM entities WHERE id = ?
               `).run(Buffer.from(float32.buffer), entityId);
            } catch (e) {
               console.warn("Entity embedding insert failed:", e);
            }
         }

         message = `Created entity '${name}' of type '${type}'.`;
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
    const source = args?.source as string;
    const target = args?.target as string;
    const relation = args?.relation as string;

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
    
    const entity = db.prepare("SELECT id FROM entities WHERE name = ?").get(name) as any;
    if (!entity) {
         return { content: [{ type: "text", text: `Entity '${name}' not found.` }], isError: true };
    }
    
    const tx = db.transaction(() => {
        // 1. Delete observations
        db.prepare("DELETE FROM entity_observations WHERE entity_id = ?").run(entity.id);
        // 2. Delete relations
        db.prepare("DELETE FROM relations WHERE source = ? OR target = ?").run(name, name);
        // 3. Delete vector embedding
        const rowid = db.prepare("SELECT rowid FROM entities WHERE id = ?").get(entity.id) as any;
        if (rowid) {
             db.prepare("DELETE FROM vec_entities WHERE rowid = ?").run(rowid.rowid);
        }
        // 4. Delete entity
        db.prepare("DELETE FROM entities WHERE id = ?").run(entity.id);
    });
    tx();
    
    return {
        content: [{ type: "text", text: `Deleted entity '${name}' and all associated data.` }]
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

    const entity = db.prepare("SELECT id, name, type FROM entities WHERE name = ?").get(currentName) as any;
    if (!entity) {
         return { content: [{ type: "text", text: `Entity '${currentName}' not found.` }], isError: true };
    }

    const renaming = Boolean(newName) && newName !== currentName;
    const changingType = Boolean(newType) && newType !== entity.type;
    if (!renaming && !changingType && aliasesToAdd.length === 0 && aliasesToRemove.length === 0) {
        return { content: [{ type: "text", text: "No changes requested." }] };
    }

    // Is the new name already taken by another entity (by name, normalized name or alias)?
    // Only the safe rules are used here, never the ending/fuzzy heuristics.
    const clash = renaming ? findEntity(db, newName!, { excludeId: entity.id }) : undefined;
    if (clash && !merge) {
        const via = clash.rule === 'alias' ? ` (via alias '${newName}')` : '';
        return {
            content: [{
                type: "text",
                text: `Entity '${clash.name}' already exists${via}. Pass merge: true to merge '${currentName}' into it.`,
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
            notes.push(`Merged '${currentName}' into '${clash.name}' (${relationsMoved} relations moved).`);
            const target = db.prepare("SELECT type FROM entities WHERE id = ?").get(clash.id) as { type: string | null };
            if (newType && newType !== target.type) {
                db.prepare("UPDATE entities SET type = ? WHERE id = ?").run(newType, clash.id);
                needsEmbedding = true;
            }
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
                db.prepare("UPDATE relations SET source = ? WHERE source = ?").run(newName, currentName);
                db.prepare("UPDATE relations SET target = ? WHERE target = ?").run(newName, currentName);
                db.prepare("UPDATE memory_relations SET source = ? WHERE source = ?").run(newName, currentName);
                db.prepare("UPDATE memory_relations SET target = ? WHERE target = ?").run(newName, currentName);
                // Keep resolving the old name to this entity; renaming back drops that alias.
                removeAlias(db, entity.id, newName!);
                if (addAlias(db, entity.id, currentName).status === 'added') {
                    notes.push(`'${currentName}' kept as alias.`);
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
        const row = db.prepare("SELECT rowid, name, type FROM entities WHERE id = ?").get(survivorId) as any;
        try {
            const vec = await embedder.embed(row.name + " " + row.type);
            const float32 = new Float32Array(vec);
            if (row) {
                db.prepare("DELETE FROM vec_entities WHERE rowid = ?").run(row.rowid);
                db.prepare("INSERT INTO vec_entities (rowid, embedding) VALUES (?, ?)").run(row.rowid, Buffer.from(float32.buffer));
            }
        } catch(e) {
            console.error("Re-embedding failed", e);
        }
    }

    const aliases = listAliases(db, survivorId);
    const aliasNote = aliases.length > 0 ? ` Aliases: ${aliases.join(', ')}.` : '';
    return {
        content: [{
            type: "text",
            text: [`Updated entity '${currentName}'`, ...notes].join(' ') + aliasNote,
        }]
    };
}

export function handleDeleteObservation(db: Database, args: any) {
    const entityName = args?.entity_name as string;
    const content = (args?.observations as string[]) || []; 
    
    const entity = db.prepare("SELECT id FROM entities WHERE name = ?").get(entityName) as any;
    if (!entity) {
         return { content: [{ type: "text", text: `Entity '${entityName}' not found.` }], isError: true };
    }
    
    let deletedCount = 0;
    const delStmt = db.prepare("DELETE FROM entity_observations WHERE entity_id = ? AND content = ?");
    
    const transaction = db.transaction((items) => {
        for (const obs of items) {
            const res = delStmt.run(entity.id, obs);
            deletedCount += res.changes;
        }
    });
    transaction(content);

    return {
        content: [{ type: "text", text: `Deleted ${deletedCount} observations from '${entityName}'.` }]
    };
}
