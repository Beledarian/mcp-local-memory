import { Database } from 'better-sqlite3';
import nlp from 'compromise';
// @ts-ignore
import { v4 as uuidv4 } from 'uuid';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import { normalizeEntityName, resolveEntity } from './entity_resolution.js';
import {
  CANONICAL_RELATIONS,
  extractFallbackTags,
  getMaxTags,
  isCleanEntityName,
  sanitizeTags,
  stripMarkdownAndPaths,
} from './tag_normalizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface Archivist {
  process(text: string, memoryId?: string): Promise<void>;
}

export class CompositeArchivist implements Archivist {
    private archivists: Archivist[];

    constructor(archivists: Archivist[]) {
        this.archivists = archivists;
    }

    async process(text: string, memoryId?: string): Promise<void> {
        // Sequential execution prevents concurrent archivists racing on memories.tags
        for (const archivist of this.archivists) {
            await archivist.process(text, memoryId);
        }
    }
}

export class WorkerArchivist implements Archivist {
    private worker: Worker;
    private pending = new Map<
        string,
        { resolve: () => void; reject: (error: Error) => void }
    >();

    constructor(dbPath: string) {
        // Detect if we are in a TS environment (approximate check)
        // If the current file is .ts, we assume we might need tsx to run the worker?
        // Actually, simple heuristic: try to find worker.js, if not calculate worker.ts
        const workerPath = path.resolve(__dirname, 'worker.js'); // Default for dist
        const devWorkerPath = path.resolve(__dirname, 'worker.ts'); // For tsx dev
        
        const isTs = __filename.endsWith('.ts');
        
        const finalPath = isTs ? devWorkerPath : workerPath;
        
        console.error(`[WorkerArchivist] Spawning worker from ${finalPath}`);

        // If running in TS (dev), we assume we need tsx/esm loader
        const workerOptions: any = {
            workerData: { dbPath }
        };

        if (isTs) {
            workerOptions.execArgv = ['--import', 'tsx/esm'];
        }
        
        this.worker = new Worker(finalPath, workerOptions);
        
        this.worker.on('message', (message: {
            taskId?: string;
            error?: string;
        }) => {
            if (!message.taskId) return;
            const pending = this.pending.get(message.taskId);
            if (!pending) return;
            this.pending.delete(message.taskId);
            if (message.error) {
                pending.reject(new Error(message.error));
            } else {
                pending.resolve();
            }
        });
        this.worker.on('error', (err) => {
            console.error("[WorkerArchivist] Worker Error:", err);
            for (const pending of this.pending.values()) pending.reject(err);
            this.pending.clear();
        });
        this.worker.on('exit', (code) => {
            if (code !== 0) console.error(`[WorkerArchivist] Worker stopped with exit code ${code}`);
            const error = new Error(`Archivist worker exited with code ${code}`);
            for (const pending of this.pending.values()) pending.reject(error);
            this.pending.clear();
        });
    }

    async process(text: string, memoryId?: string): Promise<void> {
        const taskId = uuidv4();
        return new Promise<void>((resolve, reject) => {
            this.pending.set(taskId, { resolve, reject });
            this.worker.postMessage({ taskId, text, memoryId });
        });
    }
}

export class PassiveArchivist implements Archivist {
  async process(text: string, memoryId?: string): Promise<void> {
    console.error(`[PassiveArchivist] Ignoring text: "${text.substring(0, 50)}..."`);
  }
}


type EmbedderFn = (text: string) => Promise<number[]>;

export class NlpArchivist implements Archivist {
  private db: Database;
  private embedder?: EmbedderFn;
  private insertTransaction: (data: any) => void;
  private language: string;

  constructor(db: Database, embedder?: EmbedderFn, language: string = 'en') {
    this.db = db;
    this.embedder = embedder;
    this.language = language;
    
    // Warn if non-English
    if (this.language !== 'en') {
        console.warn(`[NlpArchivist] Language '${this.language}' requested, but only 'en' is fully supported by the current NLP engine.`);
    }
    
    // Pre-compile the transaction for performance/atomicity
    this.insertTransaction = this.db.transaction((data: any) => {
        const { memoryId, entities, relations, tags } = data;
        if (
            memoryId &&
            !this.db.prepare('SELECT 1 FROM memories WHERE id = ?').get(memoryId)
        ) {
            return;
        }

        // 1. Tags Update (honor sanitized caller tags, enforce cap & changelog exemption)
        if (memoryId && tags.length > 0) {
            try {
                const existing = this.db.prepare('SELECT tags FROM memories WHERE id = ?').get(memoryId) as any;
                let currentTags: string[] = [];
                try { currentTags = JSON.parse(existing?.tags || '[]'); } catch (e) {}
                const cleanCurrent = sanitizeTags(currentTags, getMaxTags());
                const merged = sanitizeTags([...cleanCurrent, ...tags], getMaxTags());
                this.db.prepare('UPDATE memories SET tags = ? WHERE id = ?').run(JSON.stringify(merged), memoryId);
            } catch (err) {}
        }

        // 2. Entities & Embeddings
        // Raw extracted name -> stored entity name, so relations point at what was resolved.
        const resolvedNames = new Map<string, string>();
        for (const e of entities) {
             const cleanName = e.name.trim().replace(/[-:;.,!? ]+$/, "").trim();
             if (cleanName.length < 2) continue;

             try {
                // See entity_resolution.ts (no raw Levenshtein: it linked "GCP" -> "Gap").
                let existing: { id: string; name: string } | undefined =
                    resolveEntity(this.db, cleanName, { type: e.type, heuristics: true });

                if (!existing) {
                    const id = uuidv4();
                    this.db.prepare('INSERT INTO entities (id, name, type, observations, importance) VALUES (?, ?, ?, ?, ?)').run(id, cleanName, e.type, '[]', 0.5);
                    try {
                        this.db.prepare(
                            'UPDATE entities SET auto_generated = 1 WHERE id = ?'
                        ).run(id);
                    } catch {}
                    existing = { id, name: cleanName };
                    // better-sqlite3 transactions are synchronous, so embeddings are
                    // computed before the transaction and only stored here.
                    if (e.embedding) {
                        this.db.prepare('INSERT INTO vec_entities (rowid, embedding) VALUES ((SELECT rowid FROM entities WHERE id = ?), ?)').run(id, e.embedding);
                    }
                }
                resolvedNames.set(e.name, existing.name);
                if (memoryId && existing?.id) {
                    try {
                        this.db.prepare(`
                            INSERT OR IGNORE INTO memory_entities(memory_id, entity_id)
                            VALUES (?, ?)
                        `).run(memoryId, existing.id);
                    } catch {}
                }
             } catch (err: any) {
                 if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') resolvedNames.set(e.name, cleanName);
                 else console.error("[NlpArchivist] Entity Error:", err.message);
             }
        }

        // 3. Relations (only between entities that exist; never self-relations)
        for (const raw of relations) {
            const source = resolvedNames.get(raw.source);
            const target = resolvedNames.get(raw.target);
            if (!source || !target || source === target) continue;
            const r = { source, target, relation: raw.relation };
            try {
                const existing = this.db.prepare(`
                    SELECT 1 FROM relations
                    WHERE source = ? AND target = ? AND relation = ?
                `).get(r.source, r.target, r.relation);
                if (!existing) {
                    this.db.prepare(`
                        INSERT INTO relations (source, target, relation)
                        VALUES (?, ?, ?)
                    `).run(r.source, r.target, r.relation);
                    try {
                        this.db.prepare(`
                            UPDATE relations SET auto_generated = 1
                            WHERE source = ? AND target = ? AND relation = ?
                        `).run(r.source, r.target, r.relation);
                    } catch {}
                }
                if (memoryId) {
                    try {
                        this.db.prepare(`
                            INSERT OR IGNORE INTO memory_relations(
                                memory_id, source, target, relation
                            ) VALUES (?, ?, ?, ?)
                        `).run(memoryId, r.source, r.target, r.relation);
                    } catch {}
                }
            } catch (e) {}
        }
    });
  }

  async process(text: string, memoryId?: string): Promise<void> {
    // Pre-strip markdown code blocks, URLs, and file paths so compromise never turns paths/code into entities.
    const cleanText = stripMarkdownAndPaths(text);
    const doc = nlp(cleanText);
    
    // --- Extraction Logic ---
    
    // 1. People, Places, Orgs (Standard NER)
    const people = doc.people().out('array');
    const places = doc.places().out('array');
    const orgs = doc.organizations().out('array');
    
    // 2. Acronyms (uppercase tech terms like WGSL, SQL, GPU)
    const acronyms = doc.terms().filter((t: any) => {
        const tText = typeof t.text === 'function' ? t.text() : (t.text || '');
        return typeof tText === 'string' && tText.length > 1 && tText.length <= 8 && tText === tText.toUpperCase() && /^[A-Z][A-Z0-9]+$/.test(tText);
    }).out('array');
    
    // Robust Project Detection
    let projects: string[] = [];
    const textStr = typeof doc.text === 'function' ? doc.text() : doc.text || '';
    if (typeof textStr === 'string') {
        const matches = textStr.matchAll(/(?:Project|Operation|Initiative)\s+([A-Z][a-z0-9]+)/g);
        for (const m of matches) {
            if (m[1]) projects.push("Project " + m[1]);
        }
    }
    
    if (projects.length === 0) {
        const fallback = doc.match('(project|operation|initiative) .').out('array');
        fallback.forEach((p: string) => {
            if (/[A-Z]/.test(p)) projects.push(p); 
        });
    }
    
    // 3. General Concepts (Capitalized Nouns)
    const concepts = doc.match('#Noun')
        .not('#Pronoun')
        .terms().out('array')
        .map((n: string) => n.replace(/[.,!?]$/, ""))
        .filter((n: string) => /^[A-Z][a-zA-Z0-9-]*$/.test(n))
        .filter((n: string) => n.length > 2 && !['The', 'This', 'That'].includes(n))
        .filter((n: string) => !n.endsWith('-'));

    // 4. Complex Concepts (Opt-in only as of v2.3.0; default false to prevent phrase bloat)
    const complexConcepts: string[] = [];
    const extractComplexConcepts = process.env.EXTRACT_COMPLEX_CONCEPTS === 'true';
    
    if (extractComplexConcepts) {
        doc.match('#Verb #Noun').forEach((match: any) => {
            const mText = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof mText === 'string') {
                const terms = mText.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^[A-Z][a-zA-Z0-9-]*$/.test(head) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(mText.replace(/[.,!?]$/, ""));
                }
            }
        });
        doc.match('#Adverb #Verb #Noun').forEach((match: any) => {
            const mText = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof mText === 'string') {
                const terms = mText.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^[A-Z][a-zA-Z0-9-]*$/.test(head) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(mText.replace(/[.,!?]$/, ""));
                }
            }
        });
        doc.match('#Adjective #Noun').forEach((match: any) => {
            const mText = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof mText === 'string') {
                const terms = mText.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^[A-Z][a-zA-Z0-9-]*$/.test(head) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(mText.replace(/[.,!?]$/, ""));
                }
            }
        });
    }

    // 5. Standalone Adjectives / Traits (Opt-in only as of v2.3.0; default false)
    const extractTraitAdjectives = process.env.EXTRACT_TRAIT_ADJECTIVES === 'true';
    const adjectives = extractTraitAdjectives
        ? doc.adjectives()
            .out('array')
            .map((adj: string) => adj.replace(/[.,!?]$/, ""))
            .filter((adj: string) => adj.length > 3)
        : [];

    // Create Typed Entities (ordered by priority)
    const rawEntities = [
        ...people.map((n: string) => ({ name: n, type: 'Person' })),
        ...projects.map((n: string) => ({ name: n, type: 'Project' })),
        ...orgs.map((n: string) => ({ name: n, type: 'Organization' })),
        ...places.map((n: string) => ({ name: n, type: 'Place' })),
        ...acronyms.map((n: string) => ({ name: n, type: 'Concept' })),
        ...concepts.map((n: string) => ({ name: n, type: 'Concept' })),
        ...complexConcepts.map((n: string) => ({ name: n, type: 'Concept' })),
        ...adjectives.map((n: string) => ({ name: n, type: 'Trait' }))
    ];
    
    // 6. Hyphenated Compounds Reconstruction
    const hyphenatedCompounds: Array<{name: string, type: string}> = [];
    if (typeof textStr === 'string') {
        const compoundMatches = textStr.matchAll(/\b([A-Z][A-Za-z0-9]*)-([a-z][a-z]*)\b/g);
        for (const match of compoundMatches) {
            hyphenatedCompounds.push({ name: match[0], type: 'Concept' });
        }
    }
    rawEntities.push(...hyphenatedCompounds);
    
    // Clean, Strictly Filter, Dedupe & Cap auto-entities
    const maxAutoEntities = (() => {
        const p = Number.parseInt(process.env.MEMORY_MAX_AUTO_ENTITIES || '5', 10);
        return Number.isFinite(p) ? Math.min(20, Math.max(0, p)) : 5;
    })();
    const uniqueMap = new Map<string, { name: string; type: string; embedding: Buffer | null }>();
    
    for (const e of rawEntities) {
        const clean = e.name.replace(/[-:;.,!?]+$/, "").trim();
        if (!isCleanEntityName(clean)) continue;
        const key = clean.toLowerCase();
        if (!uniqueMap.has(key)) {
            if (uniqueMap.size >= maxAutoEntities) continue;
            uniqueMap.set(key, { name: clean, type: e.type, embedding: null });
        }
    }

    const entities = Array.from(uniqueMap.values());

    // Pre-calculate Embeddings (Async) ONLY for entities that do not already resolve in DB
    if (this.embedder) {
        await Promise.all(entities.map(async (e) => {
            try {
                const alreadyExists = resolveEntity(this.db, e.name, { type: e.type, heuristics: true });
                if (alreadyExists) return;
                const vec = await this.embedder!(e.name + " " + e.type);
                e.embedding = Buffer.from(new Float32Array(vec).buffer);
            } catch (err) {}
        }));
    }

    // --- Relation Extraction (Strict 2-Entity, Whole-Word, Negation-Vetoed, Allowlisted) ---
    const relations: {source: string, target: string, relation: string}[] = [];
    const sentences = doc.sentences().json();

    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const findWholeWordIndex = (haystack: string, needle: string): number => {
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(needle)}(?![A-Za-z0-9_])`);
        const m = re.exec(haystack);
        return m ? m.index : -1;
    };

    (sentences as any[]).forEach((s: any) => {
        const sentText: string = s.text || '';
        const matched = entities
            .map((e) => ({ entity: e, idx: findWholeWordIndex(sentText, e.name) }))
            .filter((m) => m.idx >= 0)
            .sort((a, b) => a.idx - b.idx);

        // Strict 2-entity gate eliminates star-graph fan-out across multi-entity prose
        if (matched.length !== 2) return;

        const sentEntities = matched.map((m) => m.entity);
        const sDoc = nlp(sentText);
        const hasNegation = /\b(?:not|never|no|don't|doesn't|didn't|won't|cannot|can't)\b/i.test(sentText);
        let verb = '';
        let isPassive = false;

        // Check passive voice first with exclusive branches so active clauses aren't flipped
        if (sDoc.match('(is used by|are used by|used by)').found) { verb = 'uses'; isPassive = true; }
        else if (sDoc.match('(is created by|created by|made by|authored by)').found) { verb = 'authored'; isPassive = true; }
        else if (sDoc.match('(is owned by|owned by)').found) { verb = 'owns'; isPassive = true; }
        else if (sDoc.match('(hate|hates|loathe|loathes)').found) verb = 'hates';
        else if (sDoc.match('(dislike|dislikes|not like|does not like|do not like)').found) verb = 'dislikes';
        else if (!hasNegation && sDoc.match('(love|loves|adore|adores)').found) verb = 'loves';
        else if (!hasNegation && sDoc.match('(prefer|prefers)').found) verb = 'prefers';
        else if (!hasNegation && sDoc.match('(like|likes|enjoy|enjoys)').found) verb = 'likes';
        else if (!hasNegation && sDoc.match('(contains|includes|consists of)').found) verb = 'contains';
        else if (!hasNegation && sDoc.match('(uses|utilizes|employs|using)').found) verb = 'uses';
        else if (!hasNegation && sDoc.match('(requires|needs)').found) verb = 'requires';
        else if (!hasNegation && sDoc.match('(depends on|rely on|relies on)').found) verb = 'depends_on';
        else if (!hasNegation && sDoc.match('(replaces|replaced|supersedes)').found) verb = 'replaces';
        else if (!hasNegation && sDoc.match('(blocks|blocked)').found) verb = 'blocks';
        else if (!hasNegation && sDoc.match('(works on|working on)').found) verb = 'works_on';
        else if (!hasNegation && sDoc.match('(connects to|connected to)').found) verb = 'connects_to';
        else if (!hasNegation && sDoc.match('(located in|hosted on|lives in)').found) verb = 'located_in';
        else if (!hasNegation && sDoc.match('(part of|belongs to)').found) verb = 'part_of';
        else if (!hasNegation && sDoc.match('(run on|runs on)').found) verb = 'runs_on';

        if (!verb || !CANONICAL_RELATIONS.has(verb)) return;

        if (isPassive) {
            relations.push({ source: sentEntities[1].name, target: sentEntities[0].name, relation: verb });
        } else {
            relations.push({ source: sentEntities[0].name, target: sentEntities[1].name, relation: verb });
        }
    });

    // Compute clean fallback tags decoupled from entities (honoring caller-supplied tags)
    let existingCallerTags: string[] = [];
    if (memoryId) {
        try {
            const row = this.db.prepare('SELECT tags FROM memories WHERE id = ?').get(memoryId) as any;
            existingCallerTags = sanitizeTags(JSON.parse(row?.tags || '[]'), getMaxTags());
        } catch {}
    }
    const finalTags = extractFallbackTags(text, existingCallerTags, getMaxTags());

    // Execute IMMEDIATE Transaction (avoids SQLITE_BUSY_SNAPSHOT under concurrent writers)
    (this.insertTransaction as any).immediate({
        memoryId,
        entities,
        relations,
        tags: finalTags
    });
  }
}

export class LlmArchivist implements Archivist {
  private db: Database;
  private endpoint: string;
  private embedder?: EmbedderFn;

  constructor(db: Database, endpoint: string = 'http://localhost:11434/api/generate', embedder?: EmbedderFn) {
    this.db = db;
    this.endpoint = endpoint;
    this.embedder = embedder;
  }

  async process(text: string, memoryId?: string): Promise<void> {
    console.error(`[LlmArchivist] Sending to LLM: "${text.substring(0, 50)}..."`);
    // ... (Keep existing prompt logic, just update Entity Insertion part)
    // Actually simpler to just define prompt again to avoid complex partial replace blocks
    
    // For brevity in this diff, I will rely on the fact that I am replacing the class. 
    // I need to copy the prompt logic.
    const prompt = `
      Extract entities and relations from the text.
      Also rate the IMPORTANCE of this memory from 0.0 (trivial) to 1.0 (vital).
      Return JSON only:
      {
        "importance": 0.5,
        "entities": [{"name": "Name", "type": "Person", "observations": ["fact1"]}],
        "relations": [{"source": "EntityA", "target": "EntityB", "relation": "knows"}]
      }
      Text: "${text}"
    `;

    try {
        const response = await fetch(this.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'llama3', 
                prompt: prompt,
                stream: false,
                format: 'json'
            })
        });

        if (!response.ok) { console.error(`[LlmArchivist] LLM failed: ${response.statusText}`); return; }
        const data = await response.json();
        const json = JSON.parse(data.response); 
        const sourceMemoryExists = () =>
            !memoryId ||
            Boolean(
                this.db.prepare('SELECT 1 FROM memories WHERE id = ?')
                    .get(memoryId),
            );
        if (!sourceMemoryExists()) {
            return;
        }

        // 1. Importance
        if (memoryId && typeof json.importance === 'number') {
            const boundedImportance = Math.min(1, Math.max(0, json.importance));
            try { this.db.prepare('UPDATE memories SET importance = ? WHERE id = ?').run(boundedImportance, memoryId); } catch(e){}
        }

        // 2. Entities (resolved like NlpArchivist: exact/normalized/alias, then ending/fuzzy)
        if (json.entities) {
            for (const e of json.entities) {
                if (typeof e?.name !== 'string') continue;
                const name = normalizeEntityName(e.name);
                if (name.length < 2) continue;
                try {
                    const existingBeforeEmbed = resolveEntity(
                        this.db, name, { type: e.type, heuristics: true },
                    );
                    let embedded: Float32Array | undefined;
                    if (!existingBeforeEmbed && this.embedder) {
                        try {
                            const vec = await this.embedder(
                                name + " " + e.type,
                            );
                            embedded = new Float32Array(vec);
                        } catch (err) {
                            console.warn("[LlmArchivist] Embed failed:", err);
                        }
                    }

                    const attachEntity = this.db.transaction(() => {
                        if (!sourceMemoryExists()) return false;

                        let existing: { id: string; name: string } | undefined =
                            resolveEntity(this.db, name, { type: e.type, heuristics: true });
                        if (!existing) {
                            const id = uuidv4();
                            const imp = typeof json.importance === 'number'
                                ? Math.min(1, Math.max(0, json.importance))
                                : 0.5;
                            this.db.prepare(`
                                INSERT INTO entities(
                                    id, name, type, observations, importance,
                                    auto_generated
                                ) VALUES (?, ?, ?, ?, ?, 1)
                            `).run(
                                id,
                                name,
                                e.type,
                                JSON.stringify(e.observations || []),
                                imp,
                            );
                            existing = { id, name };

                            if (embedded) {
                                try {
                                    this.db.prepare(`
                                        INSERT INTO vec_entities(rowid, embedding)
                                        SELECT rowid, ? FROM entities
                                        WHERE id = ?
                                    `).run(
                                        Buffer.from(embedded.buffer),
                                        id,
                                    );
                                } catch (err) {
                                    console.warn(
                                        "[LlmArchivist] Embed insert failed:",
                                        err,
                                    );
                                }
                            }
                        } else if (Array.isArray(e.observations)) {
                            // Resolved to an existing entity: keep the new facts.
                            const addObs = this.db.prepare(`
                                INSERT INTO entity_observations(entity_id, content)
                                SELECT ?, ? WHERE NOT EXISTS (
                                    SELECT 1 FROM entity_observations
                                    WHERE entity_id = ? AND content = ?
                                )
                            `);
                            for (const obs of e.observations) {
                                if (typeof obs === 'string' && obs.trim()) {
                                    addObs.run(existing.id, obs, existing.id, obs);
                                }
                            }
                        }
                        if (memoryId && existing?.id) {
                            this.db.prepare(`
                                INSERT OR IGNORE INTO memory_entities(
                                    memory_id, entity_id
                                ) VALUES (?, ?)
                            `).run(memoryId, existing.id);
                        }
                        return true;
                    });
                    if (!attachEntity.immediate()) return;
                } catch (err) {
                    console.warn("[LlmArchivist] Entity write failed:", err);
                }
            }
        }

        // 3. Tags
        if (memoryId && json.entities?.length > 0) {
             const names = json.entities.map((e: any) => e.name);
             try {
                const existing = this.db.prepare('SELECT tags FROM memories WHERE id = ?').get(memoryId) as any;
                let tags = [];
                try { tags = JSON.parse(existing.tags || '[]'); } catch (e) {}
                const newTags = [...new Set([...tags, ...names])];
                this.db.prepare('UPDATE memories SET tags = ? WHERE id = ?').run(JSON.stringify(newTags), memoryId);
             } catch (err) {}
        }

        // 4. Relations (endpoints resolved to existing entities; no self-relations)
        if (json.relations) {
            for (const r of json.relations) {
                if (typeof r?.source !== 'string' || typeof r?.target !== 'string') continue;
                try {
                    const attachRelation = this.db.transaction(() => {
                        if (!sourceMemoryExists()) return false;

                        const endpoints: string[] = [];
                        for (const rawName of [r.source, r.target]) {
                            const name = normalizeEntityName(rawName);
                            const resolved = resolveEntity(this.db, name, { heuristics: true });
                            let entityId = resolved?.id;
                            if (!resolved) {
                                this.db.prepare(`
                                    INSERT OR IGNORE INTO entities(
                                        id, name, type, observations, auto_generated
                                    ) VALUES (?, ?, 'Unknown', '[]', 1)
                                `).run(uuidv4(), name);
                                entityId = (this.db.prepare(
                                    'SELECT id FROM entities WHERE name = ?',
                                ).get(name) as { id: string } | undefined)?.id;
                            }
                            endpoints.push(resolved?.name ?? name);
                            if (memoryId && entityId) {
                                this.db.prepare(`
                                    INSERT OR IGNORE INTO memory_entities(
                                        memory_id, entity_id
                                    ) VALUES (?, ?)
                                `).run(memoryId, entityId);
                            }
                        }

                        const [source, target] = endpoints;
                        if (source === target) return true;
                        this.db.prepare(`
                            INSERT OR IGNORE INTO relations(
                                source, target, relation, auto_generated
                            ) VALUES (?, ?, ?, 1)
                        `).run(source, target, r.relation);
                        if (memoryId) {
                            this.db.prepare(`
                                INSERT OR IGNORE INTO memory_relations(
                                    memory_id, source, target, relation
                                ) VALUES (?, ?, ?, ?)
                            `).run(
                                memoryId,
                                source,
                                target,
                                r.relation,
                            );
                        }
                        return true;
                    });
                    if (!attachRelation.immediate()) return;
                } catch (err) {
                    console.warn("[LlmArchivist] Relation write failed:", err);
                }
            }
        }

    } catch (error) { console.error("[LlmArchivist] Error:", error); }
  }
}

export const getArchivist = (db: Database, embedder?: EmbedderFn): Archivist => {
    if (process.env.USE_WORKER === 'true') {
        return new WorkerArchivist(db.name);
    }

    const strategyEnv = process.env.ARCHIVIST_STRATEGY || 'nlp';
    console.error(`Initializing Archivist with strategy: ${strategyEnv}`);
    
    const strategies = strategyEnv.split(',').map(s => s.trim().toLowerCase());
    const archivists: Archivist[] = [];

    if (strategies.includes('nlp')) {
        archivists.push(
            new NlpArchivist(
                db,
                embedder,
                process.env.ARCHIVIST_LANGUAGE || 'en',
            ),
        );
    }
    if (strategies.includes('llm')) archivists.push(new LlmArchivist(db, process.env.OLLAMA_URL, embedder));
    
    if (archivists.length === 0) {
        return new PassiveArchivist();
    }
    
    return new CompositeArchivist(archivists);
};
