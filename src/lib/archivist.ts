import { Database } from 'better-sqlite3';
import nlp from 'compromise';
// @ts-ignore
import { v4 as uuidv4 } from 'uuid';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import { normalizeEntityName, resolveEntity } from './entity_resolution.js';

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
        await Promise.all(this.archivists.map(a => a.process(text, memoryId)));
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

        // 1. Tags Update
        if (memoryId && tags.length > 0) {
            try {
                const existing = this.db.prepare('SELECT tags FROM memories WHERE id = ?').get(memoryId) as any;
                let currentTags = [];
                try { currentTags = JSON.parse(existing?.tags || '[]'); } catch (e) {}
                const newTags = [...new Set([...currentTags, ...tags])];
                this.db.prepare('UPDATE memories SET tags = ? WHERE id = ?').run(JSON.stringify(newTags), memoryId);
            } catch (err) {}
        }

        // 2. Entities & Embeddings
        // Raw extracted name -> stored entity name, so relations point at what was resolved.
        const resolvedNames = new Map<string, string>();
        for (const e of entities) {
             const cleanName = e.name.trim().replace(/[-:;.,!? ]+$/, "").trim();
             if (cleanName.length < 2) continue;

             try {
                // Exact / normalized / alias, then the ending and fuzzy rules
                // (see entity_resolution.ts). No raw Levenshtein <= 2: it linked
                // memories to unrelated entities ("GCP" -> "Gap", "Tex" -> "Team").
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
    const doc = nlp(text);
    
    // --- Extraction Logic ---
    
    // 1. People, Places, Orgs (Standard NER)
    const people = doc.people().out('array');
    const places = doc.places().out('array');
    const orgs = doc.organizations().out('array');
    
    // 2. Custom Tech/Project detection
    // Heuristic: Capitalized words that follow "Project", "Operation", or are known tech terms?
    // User global rule: "WGSL", "SoA", "L1". These are often Nouns or Acronyms.
    const acronyms = doc.terms().filter((t: any) => {
        const text = typeof t.text === 'function' ? t.text() : (t.text || '');
        return typeof text === 'string' && text.length > 1 && text === text.toUpperCase() && /^[A-Z0-9]+$/.test(text);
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
    
    // Fallback if Regex failed (sometimes spacing/encoding varies)
    if (projects.length === 0) {
        const fallback = doc.match('(project|operation|initiative) .').out('array');
        // Filter to ensure TitleCase
        fallback.forEach((p: string) => {
            if (/[A-Z]/.test(p)) projects.push(p); 
        });
    }
    
    // 3. General Concepts (Capitalized Nouns)
    // Capture things like "WorkerArchivist", "DbPath", "Strategies".
    // Strategy: Filter for capitalized noun terms.
    const concepts = doc.match('#Noun')
        .not('#Pronoun')
        .terms().out('array')
        .map((n: string) => n.replace(/[.,!?]$/, "")) // Remove trailing punctuation
        .filter((n: string) => /^[A-Z][a-zA-Z0-9-]*$/.test(n)) // Allow CamelCase and hyphens
        .filter((n: string) => n.length > 2 && !['The', 'This', 'That'].includes(n))
        .filter((n: string) => !n.endsWith('-')); // Remove if ends with lone hyphen

    // 4. Complex Concepts (Modifiers + Capitalized Noun)
    // Captures: "optimized WGSL", "perfectly written WGSL", "fast Code"
    // Strategy: Look for modifier chains (Adj/Verb/Adverb) directly before a Capitalized Noun
    // But exclude the main sentence verb by using a more targeted pattern
    // OPT-OUT: Can be disabled via EXTRACT_COMPLEX_CONCEPTS=false
    const complexConcepts: string[] = [];
    const extractComplexConcepts = process.env.EXTRACT_COMPLEX_CONCEPTS !== 'false';
    
    if (extractComplexConcepts) {
        // Pattern 1: #Verb #Noun (e.g., "optimized WGSL")
        doc.match('#Verb #Noun').forEach((match: any) => {
            const text = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof text === 'string') {
                const terms = text.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^[A-Z][a-zA-Z0-9-]*$/.test(head) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(text.replace(/[.,!?]$/, ""));
                }
            }
        });
        
        // Pattern 2: #Adverb #Verb #Noun (e.g., "perfectly written WGSL")
        doc.match('#Adverb #Verb #Noun').forEach((match: any) => {
            const text = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof text === 'string') {
                const terms = text.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^[A-Z][a-zA-Z0-9-]*$/.test(head) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(text.replace(/[.,!?]$/, ""));
                }
            }
        });
        
        // Pattern 3: #Adjective #Noun (e.g., "fast Code")
        doc.match('#Adjective #Noun').forEach((match: any) => {
            const text = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof text === 'string') {
                const terms = text.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^[A-Z][a-zA-Z0-9-]*$/.test(head) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(text.replace(/[.,!?]$/, ""));
                }
            }
        });
    }

    // 5. Standalone Adjectives (Quality/Traits)
    // Captures: "optimistic", "pragmatic", "efficient" as standalone concepts
    // Useful for tracking user preferences and traits
    const adjectives = doc.adjectives()
        .out('array')
        .map((adj: string) => adj.replace(/[.,!?]$/, ""))
        .filter((adj: string) => adj.length > 3); // Filter short/common words

    // Create Typed Entities
    const rawEntities = [
        ...people.map((n: string) => ({ name: n, type: 'Person' })),
        ...places.map((n: string) => ({ name: n, type: 'Place' })),
        ...orgs.map((n: string) => ({ name: n, type: 'Organization' })),
        ...projects.map((n: string) => ({ name: n, type: 'Project' })),
        ...acronyms.map((n: string) => ({ name: n, type: 'Concept' })),
        ...concepts.map((n: string) => ({ name: n, type: 'Concept' })),
        ...complexConcepts.map((n: string) => ({ name: n, type: 'Concept' })),
        ...adjectives.map((n: string) => ({ name: n, type: 'Trait' }))
    ];
    
    // 6. Hyphenated Compounds Reconstruction
    // compromise splits "LLM-powered" into ["LLM", "powered"], we need to stitch them back
    // Strategy: Look for capitalized terms followed by another term with a hyphen between them in original text
    const hyphenatedCompounds: Array<{name: string, type: string}> = [];
    const hyphenTextStr = typeof doc.text === 'function' ? doc.text() : doc.text || '';
    
    if (typeof hyphenTextStr === 'string') {
        // Match patterns like "LLM-powered", "PDF-parser", "WebGPU-based"
        // Must start with capital, then hyphen, then lowercase word
        const compoundMatches = hyphenTextStr.matchAll(/\b([A-Z][A-Za-z0-9]*)-([a-z][a-z]*)\b/g);
        for (const match of compoundMatches) {
            const compound = match[0]; // e.g., "LLM-powered"
            hyphenatedCompounds.push({ name: compound, type: 'Concept' });
        }
    }
    
    rawEntities.push(...hyphenatedCompounds);
    
    // Clean & Dedupe
    const stopWords = new Set(['The', 'A', 'An', 'This', 'That', 'These', 'Those', 'In', 'On']);
    const uniqueMap = new Map();
    
    rawEntities.forEach(e => {
        const clean = e.name.replace(/[.,!?]$/, "").trim();
        if (!stopWords.has(clean) && clean.length > 1) {
            // Priority: specific types overwrite generic 'Entity'
            if (!uniqueMap.has(clean) || (uniqueMap.get(clean).type === 'Entity' && e.type !== 'Entity')) {
                uniqueMap.set(clean, { name: clean, type: e.type, embedding: null as Buffer | null });
            }
        }
    });

    const entities = Array.from(uniqueMap.values());

    // Pre-calculate Embeddings (Async) before Transaction
    if (this.embedder) {
        await Promise.all(entities.map(async (e) => {
            try {
                const vec = await this.embedder!(e.name + " " + e.type);
                e.embedding = Buffer.from(new Float32Array(vec).buffer);
            } catch (err) {}
        }));
    }

    // --- Relation Extraction (Simple) ---
    // Link entities in the same sentence
    const relations: {source: string, target: string, relation: string}[] = [];
    const sentences = doc.sentences().json();
    
    const entityNames = new Set(entities.map(e => e.name));

    (sentences as any[]).forEach((s: any) => {
        const sentText = s.text;
        // Sort entities by appearance in sentence to preserve Source -> Target flow
        const sentEntities = entities
            .filter(e => sentText.includes(e.name))
            .sort((a, b) => sentText.indexOf(a.name) - sentText.indexOf(b.name));
        
        if (sentEntities.length >= 2) {
             const sDoc = nlp(sentText);
             let verb = '';
             let isPassive = false;
             
             // Check explicit emotional/structural verbs first
             if (sDoc.match('(hate|hates|loathe|loathes)').found) verb = 'hates';
             else if (sDoc.match('(dislike|dislikes|not like)').found) verb = 'dislikes';
             else if (sDoc.match('(love|loves|adore|adores)').found) verb = 'loves';
             else if (sDoc.match('(like|likes|prefer|prefers|enjoy)').found) verb = 'likes';
             else if (sDoc.match('(contains|includes|consists of|has)').found) verb = 'contains';
             else if (sDoc.match('(uses|utilizes|employs|using)').found) verb = 'uses';
             else if (sDoc.match('(requires|needs)').found) verb = 'requires';
             
             // Passive Voice Detection
             if (sDoc.match('(is used by|used by)').found) { verb = 'uses'; isPassive = true; }
             else if (sDoc.match('(is created by|created by|made by|authored by)').found) { verb = 'authored'; isPassive = true; }
             else if (sDoc.match('(is owned by|owned by)').found) { verb = 'owns'; isPassive = true; }
             else if (sDoc.match('(run on|runs on)').found) { verb = 'runs_on'; isPassive = false; } // Active: Server -> runs_on -> Linux

             // Fallback to first main verb if no specific one found
             if (!verb) {
                 verb = sDoc.verbs().first().out('normal') || 'related_to';
                 if (verb.includes(" by")) isPassive = true;
             }
             
             // Normalize Verb
             const cleanVerb = verb.replace(' by', ''); 

             if (isPassive) {
                 // Passive: "Python (0) is used by Alice (1)". Source = Alice (last), Target = Python (others)
                 // Passive: "A (0) and B (1) are used by C (2)". Source = C, Targets = A, B
                 const source = sentEntities[sentEntities.length - 1].name;
                 for (let i = 0; i < sentEntities.length - 1; i++) {
                     relations.push({ source, target: sentEntities[i].name, relation: cleanVerb });
                 }
             } else {
                 // Active: "Alice (0) uses A (1) and B (2)". Source = Alice, Targets = A, B
                 const source = sentEntities[0].name;
                 for (let i = 1; i < sentEntities.length; i++) {
                     relations.push({ source, target: sentEntities[i].name, relation: cleanVerb });
                 }
             }
        }
    });

    // Execute Transaction
    this.insertTransaction({
        memoryId,
        entities,
        relations,
        tags: [ ...entityNames ] // Auto-tag memory with found entities
    });
    
    // Log summary
    if (entities.length > 0) {
       // console.error(`[NlpArchivist] Extracted ${entities.length} entities & ${relations.length} relations.`);
    }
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
