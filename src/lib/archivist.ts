import { Database } from 'better-sqlite3';
import nlp from 'compromise';
// @ts-ignore
import { v4 as uuidv4 } from 'uuid';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import { normalizeEntityName, resolveEntity } from './entity_resolution.js';
import { describeEndpoint, generateJson, normalizeOpenAiUrl, resolveLlmConfig, type LlmConfig } from './llm.js';
import {
  CANONICAL_RELATIONS,
  extractFallbackTags,
  getMaxTags,
  sanitizeExtractedEntity,
  sanitizeTags,
  stripMarkdownAndPaths,
} from './tag_normalizer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface Archivist {
  process(text: string, memoryId?: string): Promise<void>;
  close?(): Promise<void>;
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
    private dbPath: string;
    private worker: Worker | null = null;
    private closed = false;
    private consecutiveFailures = 0;
    private readonly maxRespawnRetries: number;
    private pending = new Map<
        string,
        { resolve: () => void; reject: (error: Error) => void }
    >();

    constructor(dbPath: string, maxRespawnRetries: number = 3) {
        this.dbPath = dbPath;
        this.maxRespawnRetries = maxRespawnRetries;
        this.spawnWorker();
    }

    private spawnWorker(): Worker {
        const workerPath = path.resolve(__dirname, 'worker.js'); // Default for dist
        const devWorkerPath = path.resolve(__dirname, 'worker.ts'); // For tsx dev

        const isTs = __filename.endsWith('.ts');
        const finalPath = isTs ? devWorkerPath : workerPath;

        console.error(`[WorkerArchivist] Spawning worker from ${finalPath}`);

        const workerOptions: any = {
            workerData: { dbPath: this.dbPath }
        };

        if (isTs) {
            workerOptions.execArgv = ['--import', 'tsx/esm'];
        }

        const worker = new Worker(finalPath, workerOptions);
        this.worker = worker;
        if (this.pending.size === 0) {
            worker.unref();
        }

        worker.on('message', (message: {
            taskId?: string;
            error?: string;
        }) => {
            if (!message.taskId) return;
            const pending = this.pending.get(message.taskId);
            if (!pending) return;
            this.pending.delete(message.taskId);
            this.consecutiveFailures = 0;
            if (this.pending.size === 0 && this.worker === worker) {
                worker.unref();
            }
            if (message.error) {
                pending.reject(new Error(message.error));
            } else {
                pending.resolve();
            }
        });

        worker.on('error', (err) => {
            console.error("[WorkerArchivist] Worker Error:", err);
            if (this.worker === worker) {
                this.worker = null;
                if (!this.closed) {
                    this.consecutiveFailures++;
                }
            }
            for (const pending of this.pending.values()) pending.reject(err);
            this.pending.clear();
        });

        worker.on('exit', (code) => {
            if (code !== 0 && !this.closed) {
                console.error(`[WorkerArchivist] Worker stopped with exit code ${code}`);
            }
            if (this.worker === worker) {
                this.worker = null;
                if (!this.closed) {
                    this.consecutiveFailures++;
                }
            }
            const error = new Error(`Archivist worker exited with code ${code}`);
            for (const pending of this.pending.values()) pending.reject(error);
            this.pending.clear();
        });

        return worker;
    }

    private ensureWorker(): Worker {
        if (this.closed) {
            throw new Error('WorkerArchivist has been closed');
        }
        if (this.worker) {
            return this.worker;
        }
        if (this.consecutiveFailures > this.maxRespawnRetries) {
            throw new Error(
                `Archivist worker failed after ${this.maxRespawnRetries} respawn attempts`
            );
        }
        try {
            return this.spawnWorker();
        } catch (err: any) {
            this.worker = null;
            this.consecutiveFailures++;
            throw new Error(
                `Failed to respawn archivist worker: ${err?.message ?? String(err)}`
            );
        }
    }

    async process(text: string, memoryId?: string): Promise<void> {
        let worker: Worker;
        try {
            worker = this.ensureWorker();
        } catch (err: any) {
            return Promise.reject(err instanceof Error ? err : new Error(String(err)));
        }

        const taskId = uuidv4();
        return new Promise<void>((resolve, reject) => {
            this.pending.set(taskId, { resolve, reject });
            worker.ref();
            try {
                worker.postMessage({ taskId, text, memoryId });
            } catch (err: any) {
                this.pending.delete(taskId);
                if (this.pending.size === 0 && this.worker === worker) {
                    worker.unref();
                }
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    async close(): Promise<void> {
        this.closed = true;
        const worker = this.worker;
        this.worker = null;
        const error = new Error('WorkerArchivist closed');
        for (const pending of this.pending.values()) {
            pending.reject(error);
        }
        this.pending.clear();
        if (worker) {
            await worker.terminate();
        }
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
             const cleanName = sanitizeExtractedEntity(e.name);
             if (!cleanName) continue;

             try {
                // See entity_resolution.ts (no raw Levenshtein: it linked "GCP" -> "Gap").
                let existing: { id: string; name: string } | undefined =
                    resolveEntity(this.db, cleanName, { type: e.type, heuristics: true });

                if (!existing) {
                    const id = uuidv4();
                    this.db.prepare(
                        'INSERT INTO entities (id, name, type, observations, importance, auto_generated) VALUES (?, ?, ?, ?, ?, 1)'
                    ).run(id, cleanName, e.type, '[]', 0.5);
                    existing = { id, name: cleanName };
                    // better-sqlite3 transactions are synchronous, so embeddings are
                    // computed before the transaction and only stored here.
                    if (e.embedding) {
                        this.db.prepare('INSERT INTO vec_entities (rowid, embedding) VALUES ((SELECT rowid FROM entities WHERE id = ?), ?)').run(id, e.embedding);
                    }
                }
                resolvedNames.set(e.name, existing.name);
                if (memoryId && existing?.id) {
                    this.db.prepare(`
                        INSERT OR IGNORE INTO memory_entities(memory_id, entity_id)
                        VALUES (?, ?)
                    `).run(memoryId, existing.id);
                }
             } catch (err: any) {
                 if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
                     const raced = this.db.prepare(
                         'SELECT id, name FROM entities WHERE name = ?'
                     ).get(cleanName) as { id: string; name: string } | undefined;
                     resolvedNames.set(e.name, raced?.name ?? cleanName);
                     if (memoryId && raced?.id) {
                         this.db.prepare(`
                             INSERT OR IGNORE INTO memory_entities(memory_id, entity_id)
                             VALUES (?, ?)
                         `).run(memoryId, raced.id);
                     }
                 } else {
                     console.error("[NlpArchivist] Entity Error:", err.message);
                 }
             }
        }

        // 3. Relations (only between entities that exist; never self-relations)
        for (const raw of relations) {
            const source = resolvedNames.get(raw.source);
            const target = resolvedNames.get(raw.target);
            if (!source || !target || source === target) continue;
            const r = { source, target, relation: raw.relation };
            try {
                this.db.prepare(`
                    INSERT OR IGNORE INTO relations (source, target, relation, auto_generated)
                    VALUES (?, ?, ?, 1)
                `).run(r.source, r.target, r.relation);
                if (memoryId) {
                    this.db.prepare(`
                        INSERT OR IGNORE INTO memory_relations(
                            memory_id, source, target, relation
                        ) VALUES (?, ?, ?, ?)
                    `).run(memoryId, r.source, r.target, r.relation);
                }
            } catch (e) {}
        }
    });
  }

  async process(text: string, memoryId?: string): Promise<void> {
    // Pre-strip markdown code blocks, URLs, and file paths so compromise never turns paths/code into entities.
    const cleanText = stripMarkdownAndPaths(text).normalize('NFC');
    const doc = nlp(cleanText);
    
    // --- Extraction Logic ---
    
    // 1. People, Places, Orgs (Standard NER)
    const people = doc.people().out('array');
    const places = doc.places().out('array');
    const orgs = doc.organizations().out('array');
    
    // 2. Acronyms (uppercase tech terms like WGSL, SQL, GPU, ÖPNV)
    const acronyms = doc.terms().filter((t: any) => {
        const tText = typeof t.text === 'function' ? t.text() : (t.text || '');
        const cleaned = sanitizeExtractedEntity(tText);
        return cleaned !== null && cleaned.length > 1 && cleaned.length <= 8 && cleaned === cleaned.toUpperCase() && /^\p{Lu}[\p{Lu}0-9]+$/u.test(cleaned);
    }).out('array');
    
    // Robust Project Detection (preserves original surface span; no broken lowercase fallback)
    const projects: string[] = [];
    const rawTextStr = typeof doc.text === 'function' ? doc.text() : doc.text || '';
    const textStr = typeof rawTextStr === 'string' ? rawTextStr.normalize('NFC') : '';
    if (textStr) {
        const matches = textStr.matchAll(/(?<![\p{L}\p{N}_])(?:Project|Operation|Initiative)\s+(\p{Lu}[\p{L}0-9_-]*)/gu);
        for (const m of matches) {
            if (m[0]) projects.push(m[0].replace(/\s+/g, ' ').trim());
        }
    }
    
    // 3. General Concepts (Capitalized Nouns, including possessives like Kepler's and C++/C#)
    const concepts = doc.match('#Noun')
        .not('#Pronoun')
        .terms().out('array')
        .map((n: string) => sanitizeExtractedEntity(n))
        .filter((n: string | null): n is string => n !== null)
        .filter((n: string) => /^\p{Lu}(?:[\p{L}0-9'\u2019-]*[\p{L}0-9]|[+#]{1,2})$/u.test(n))
        .filter((n: string) => (n.length > 2 || /[+#]$/.test(n)) && !['The', 'This', 'That', 'Der', 'Die', 'Das', 'Ein', 'Eine'].includes(n));

    // 4. Complex Concepts (Opt-in only as of v2.3.0; default false to prevent phrase bloat)
    const complexConcepts: string[] = [];
    const extractComplexConcepts = process.env.EXTRACT_COMPLEX_CONCEPTS === 'true';
    
    if (extractComplexConcepts) {
        doc.match('#Verb #Noun').forEach((match: any) => {
            const mText = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof mText === 'string') {
                const terms = mText.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^\p{Lu}[\p{L}0-9-]*$/u.test(head.normalize('NFC')) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(mText.replace(/[.,!?]$/, ""));
                }
            }
        });
        doc.match('#Adverb #Verb #Noun').forEach((match: any) => {
            const mText = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof mText === 'string') {
                const terms = mText.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^\p{Lu}[\p{L}0-9-]*$/u.test(head.normalize('NFC')) && !head.endsWith('-') && terms.length > 1) {
                    complexConcepts.push(mText.replace(/[.,!?]$/, ""));
                }
            }
        });
        doc.match('#Adjective #Noun').forEach((match: any) => {
            const mText = typeof match.text === 'function' ? match.text() : match.text;
            if (typeof mText === 'string') {
                const terms = mText.split(' ');
                const head = terms[terms.length - 1].replace(/[.,!?]$/, "");
                if (/^\p{Lu}[\p{L}0-9-]*$/u.test(head.normalize('NFC')) && !head.endsWith('-') && terms.length > 1) {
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

    // 6. Hyphenated Compounds Reconstruction (supports UTF-8, API-v2, End-to-end, Baden-Württemberg)
    const hyphenatedCompounds: Array<{name: string, type: string}> = [];
    if (textStr) {
        const compoundMatches = textStr.matchAll(/(?<![\p{L}\p{N}_])\p{Lu}[\p{L}0-9]*(?:-[\p{L}0-9]+)+(?![\p{L}\p{N}_])/gu);
        for (const match of compoundMatches) {
            hyphenatedCompounds.push({ name: match[0], type: 'Concept' });
        }
    }

    // Create Typed Entities (ordered by priority)
    const rawEntities = [
        ...people.map((n: string) => ({ name: n, type: 'Person' })),
        ...projects.map((n: string) => ({ name: n, type: 'Project' })),
        ...orgs.map((n: string) => ({ name: n, type: 'Organization' })),
        ...places.map((n: string) => ({ name: n, type: 'Place' })),
        ...hyphenatedCompounds,
        ...acronyms.map((n: string) => ({ name: n, type: 'Concept' })),
        ...concepts.map((n: string) => ({ name: n, type: 'Concept' })),
        ...complexConcepts.map((n: string) => ({ name: n, type: 'Concept' })),
        ...adjectives.map((n: string) => ({ name: n, type: 'Trait' }))
    ];
    
    // Clean, Strictly Filter, Dedupe, Suppress Shadowed Sub-Spans & Cap auto-entities
    const maxAutoEntities = (() => {
        const p = Number.parseInt(process.env.MEMORY_MAX_AUTO_ENTITIES || '5', 10);
        return Number.isFinite(p) ? Math.min(20, Math.max(0, p)) : 5;
    })();
    const uniqueMap = new Map<string, { name: string; type: string; embedding: Buffer | null }>();
    
    for (const e of rawEntities) {
        const clean = sanitizeExtractedEntity(e.name);
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (!uniqueMap.has(key)) {
            uniqueMap.set(key, { name: clean, type: e.type, embedding: null });
        }
    }

    const deduped = Array.from(uniqueMap.values());
    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const isWholeWordSubspan = (shorter: string, longer: string): boolean => {
        if (shorter.length >= longer.length) return false;
        const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(shorter)}(?![\\p{L}\\p{N}_])`, 'iu');
        return re.test(longer);
    };

    const SHADOWING_TYPES = new Set(['Project', 'Organization', 'Person']);
    const shadowingSpans = deduped.filter((e) => SHADOWING_TYPES.has(e.type));
    const hyphenatedSpans = deduped.filter((e) => e.name.includes('-'));

    const unsuppressed = deduped.filter((candidate) => {
        if (candidate.type !== 'Concept') return true;
        if (shadowingSpans.some((longer) => isWholeWordSubspan(candidate.name, longer.name))) {
            return false;
        }
        if (hyphenatedSpans.some((longer) => isWholeWordSubspan(candidate.name, longer.name))) {
            const candRe = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(candidate.name)}(?![\\p{L}\\p{N}_])`, 'giu');
            const longerSpans: Array<{ start: number; end: number }> = [];
            for (const l of hyphenatedSpans) {
                if (!isWholeWordSubspan(candidate.name, l.name)) continue;
                const lRe = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(l.name)}(?![\\p{L}\\p{N}_])`, 'giu');
                let lm: RegExpExecArray | null;
                while ((lm = lRe.exec(cleanText)) !== null) {
                    longerSpans.push({ start: lm.index, end: lm.index + lm[0].length });
                }
            }
            let cm: RegExpExecArray | null;
            let hasStandalone = false;
            while ((cm = candRe.exec(cleanText)) !== null) {
                const start = cm.index;
                const end = cm.index + cm[0].length;
                if (!longerSpans.some((ls) => ls.start <= start && end <= ls.end)) {
                    hasStandalone = true;
                    break;
                }
            }
            if (!hasStandalone) return false;
        }
        return true;
    });

    const entities = unsuppressed.slice(0, maxAutoEntities);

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

    // --- Relation Extraction (Strict 2-Entity, Single-Clause, Whole-Word, Negation-Vetoed, Allowlisted) ---
    const relations: {source: string, target: string, relation: string}[] = [];
    const sentences = doc.sentences().json();

    const findAllWholeWordSpans = (
        haystack: string,
        needle: string,
    ): Array<{ start: number; end: number }> => {
        const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(needle)}(?![\\p{L}\\p{N}_])`, 'gu');
        const spans: Array<{ start: number; end: number }> = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(haystack)) !== null) {
            spans.push({ start: m.index, end: m.index + m[0].length });
        }
        return spans;
    };

    const MULTI_CLAUSE_RE = /\b(?:whereas|although|while|unless|however|but)\b/i;

    (sentences as any[]).forEach((s: any) => {
        const sentText: string = (s.text || '').normalize('NFC');

        // Single-clause gate: reject semicolons and contrasting/subordinating clause splitters
        if (sentText.includes(';') || MULTI_CLAUSE_RE.test(sentText)) return;

        // Match entity spans and suppress shorter spans strictly contained inside longer spans
        const allSpans = entities.flatMap((entity) =>
            findAllWholeWordSpans(sentText, entity.name).map((span) => ({
                entity,
                start: span.start,
                end: span.end,
            })),
        );
        const survivingSpans = allSpans.filter(
            (span) =>
                !allSpans.some(
                    (other) =>
                        other.start <= span.start &&
                        span.end <= other.end &&
                        (other.end - other.start) > (span.end - span.start),
                ),
        );

        const earliestByEntity = new Map<string, { entity: (typeof entities)[number]; idx: number }>();
        for (const span of survivingSpans) {
            const existing = earliestByEntity.get(span.entity.name);
            if (!existing || span.start < existing.idx) {
                earliestByEntity.set(span.entity.name, { entity: span.entity, idx: span.start });
            }
        }
        const matched = Array.from(earliestByEntity.values()).sort((a, b) => a.idx - b.idx);

        // Strict 2-entity gate eliminates star-graph fan-out across multi-entity prose
        if (matched.length !== 2) return;

        const sentEntities = matched.map((m) => m.entity);
        const sDoc = nlp(sentText);
        const hasNegation = /\b(?:not|never|no|don't|doesn't|didn't|won't|cannot|can't)\b/i.test(sentText);

        // Evaluate passive and active allowlisted patterns independently; reject mixed-voice sentences
        let rawPassiveVerb = '';
        if (sDoc.match('(is used by|are used by|used by)').found) rawPassiveVerb = 'uses';
        else if (sDoc.match('(is created by|created by|made by|authored by)').found) rawPassiveVerb = 'authored';
        else if (sDoc.match('(is owned by|owned by)').found) rawPassiveVerb = 'owns';

        let activeVerb = '';
        if (!hasNegation && sDoc.match('(hate|hates|loathe|loathes)').found) activeVerb = 'hates';
        else if (
            (!hasNegation && sDoc.match('(dislike|dislikes)').found) ||
            sDoc.match('(not like|does not like|do not like)').found
        ) activeVerb = 'dislikes';
        else if (!hasNegation && sDoc.match('(love|loves|adore|adores)').found) activeVerb = 'loves';
        else if (!hasNegation && sDoc.match('(prefer|prefers)').found) activeVerb = 'prefers';
        else if (!hasNegation && sDoc.match('(like|likes|enjoy|enjoys)').found) activeVerb = 'likes';
        else if (!hasNegation && sDoc.match('(contains|includes|consists of)').found) activeVerb = 'contains';
        else if (!hasNegation && sDoc.match('(uses|utilizes|employs|using)').found) activeVerb = 'uses';
        else if (!hasNegation && sDoc.match('(requires|needs)').found) activeVerb = 'requires';
        else if (!hasNegation && sDoc.match('(depends on|rely on|relies on)').found) activeVerb = 'depends_on';
        else if (!hasNegation && sDoc.match('(replaces|replaced|supersedes)').found) activeVerb = 'replaces';
        else if (!hasNegation && sDoc.match('(blocks|blocked)').found) activeVerb = 'blocks';
        else if (!hasNegation && sDoc.match('(works on|working on)').found) activeVerb = 'works_on';
        else if (!hasNegation && sDoc.match('(connects to|connected to)').found) activeVerb = 'connects_to';
        else if (!hasNegation && sDoc.match('(located in|hosted on|lives in)').found) activeVerb = 'located_in';
        else if (!hasNegation && sDoc.match('(part of|belongs to)').found) activeVerb = 'part_of';
        else if (!hasNegation && sDoc.match('(run on|runs on)').found) activeVerb = 'runs_on';

        if (rawPassiveVerb && activeVerb) return;

        const passiveVerb = hasNegation ? '' : rawPassiveVerb;
        const isPassive = Boolean(passiveVerb);
        const verb = passiveVerb || activeVerb;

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
  private endpoint?: string;
  private embedder?: EmbedderFn;

  /**
   * @param endpoint Optional URL override. When omitted, the URL comes from
   *   `LLM_URL` / `OLLAMA_URL` / the provider default (see `resolveLlmConfig`).
   */
  constructor(db: Database, endpoint?: string, embedder?: EmbedderFn) {
    this.db = db;
    this.endpoint = endpoint;
    this.embedder = embedder;
  }

  private config(): LlmConfig {
    const config = resolveLlmConfig();
    if (!this.endpoint) return config;
    return {
      ...config,
      url: config.provider === 'openai' ? normalizeOpenAiUrl(this.endpoint) : this.endpoint,
    };
  }

  async process(text: string, memoryId?: string): Promise<void> {
    console.error(`[LlmArchivist] Sending to LLM: "${text.substring(0, 50)}..."`);
    const prompt = `
      Extract entities and relations from the text.
      Keep entity names and observations in the original language of the text; do not translate them.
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
        const json = await generateJson(prompt, this.config());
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
        const resolvedEntityMap = new Map<string, { id: string; name: string }>();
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

                    const attachEntity = this.db.transaction((): { id: string; name: string } | null => {
                        if (!sourceMemoryExists()) return null;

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
                                ) VALUES (?, ?, ?, '[]', ?, 1)
                            `).run(
                                id,
                                name,
                                e.type,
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
                        }

                        if (Array.isArray(e.observations) && existing?.id) {
                            const findObs = this.db.prepare(`
                                SELECT id FROM entity_observations
                                WHERE entity_id = ? AND content = ?
                            `);
                            const insertObs = this.db.prepare(`
                                INSERT INTO entity_observations(entity_id, content, auto_generated)
                                VALUES (?, ?, 1)
                            `);
                            const linkObs = this.db.prepare(`
                                INSERT OR IGNORE INTO memory_observations(memory_id, observation_id)
                                VALUES (?, ?)
                            `);
                            for (const obs of e.observations) {
                                if (typeof obs !== 'string' || !obs.trim()) continue;
                                const obsContent = obs.trim();
                                let obsRow = findObs.get(existing.id, obsContent) as { id: number } | undefined;
                                if (!obsRow) {
                                    const res = insertObs.run(existing.id, obsContent);
                                    obsRow = { id: Number(res.lastInsertRowid) };
                                }
                                if (memoryId && obsRow?.id != null) {
                                    linkObs.run(memoryId, obsRow.id);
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
                        return existing;
                    });
                    const resolved = attachEntity.immediate();
                    if (!resolved) return;
                    resolvedEntityMap.set(e.name.trim().toLowerCase(), resolved);
                    resolvedEntityMap.set(name.toLowerCase(), resolved);
                    resolvedEntityMap.set(resolved.name.toLowerCase(), resolved);
                } catch (err) {
                    console.warn("[LlmArchivist] Entity write failed:", err);
                }
            }
        }

        // 3. Tags
        if (memoryId && Array.isArray(json.entities) && json.entities.length > 0) {
            const names = json.entities
                .map((e: any) => e?.name)
                .filter((n: unknown): n is string => typeof n === 'string');
            if (names.length > 0) {
                try {
                    const updateTags = this.db.transaction(() => {
                        if (!sourceMemoryExists()) return false;
                        const existing = this.db.prepare('SELECT tags FROM memories WHERE id = ?').get(memoryId) as any;
                        let currentTags: string[] = [];
                        try { currentTags = JSON.parse(existing?.tags || '[]'); } catch {}
                        const cleanCurrent = sanitizeTags(currentTags, getMaxTags());
                        const merged = sanitizeTags([...cleanCurrent, ...names], getMaxTags());
                        this.db.prepare('UPDATE memories SET tags = ? WHERE id = ?').run(JSON.stringify(merged), memoryId);
                        return true;
                    });
                    if (!updateTags.immediate()) return;
                } catch (err) {
                    console.warn("[LlmArchivist] Tag update failed:", err);
                }
            }
        }

        // 4. Relations (endpoints resolved to Step 2 entities first, then DB; no self-relations)
        if (json.relations) {
            for (const r of json.relations) {
                if (
                    typeof r?.source !== 'string' ||
                    typeof r?.target !== 'string' ||
                    typeof r?.relation !== 'string' ||
                    !r.relation.trim()
                ) continue;
                const relationLabel = r.relation.trim();
                const endpointSpecs = [r.source, r.target].map((rawName) => ({
                    rawName,
                    name: normalizeEntityName(rawName),
                }));
                if (endpointSpecs.some((ep) => ep.name.length < 2)) continue;
                try {
                    const attachRelation = this.db.transaction(() => {
                        if (!sourceMemoryExists()) return false;

                        const resolvedEndpoints = endpointSpecs.map(({ rawName, name }) => {
                            const mapped =
                                resolvedEntityMap.get(rawName.trim().toLowerCase()) ??
                                resolvedEntityMap.get(name.toLowerCase());
                            const resolved = mapped ?? resolveEntity(this.db, name, { heuristics: true });
                            return {
                                name,
                                resolved,
                                canonicalName: resolved?.name ?? name,
                            };
                        });

                        if (
                            resolvedEndpoints[0].canonicalName.toLowerCase() ===
                            resolvedEndpoints[1].canonicalName.toLowerCase()
                        ) {
                            return true;
                        }

                        const endpoints: string[] = [];
                        for (const ep of resolvedEndpoints) {
                            let entityId = ep.resolved?.id;
                            let entityName = ep.canonicalName;
                            if (!ep.resolved) {
                                this.db.prepare(`
                                    INSERT OR IGNORE INTO entities(
                                        id, name, type, observations, auto_generated
                                    ) VALUES (?, ?, 'Unknown', '[]', 1)
                                `).run(uuidv4(), ep.name);
                                const fetched = this.db.prepare(
                                    'SELECT id, name FROM entities WHERE name = ?',
                                ).get(ep.name) as { id: string; name: string } | undefined;
                                entityId = fetched?.id;
                                entityName = fetched?.name ?? ep.name;
                            }
                            endpoints.push(entityName);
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
                        `).run(source, target, relationLabel);
                        if (memoryId) {
                            this.db.prepare(`
                                INSERT OR IGNORE INTO memory_relations(
                                    memory_id, source, target, relation
                                ) VALUES (?, ?, ?, ?)
                            `).run(
                                memoryId,
                                source,
                                target,
                                relationLabel,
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
        if (!db.name || db.name === ':memory:') {
            console.warn('[Archivist] USE_WORKER=true is incompatible with in-memory SQLite databases; falling back to in-thread archivist.');
        } else {
            return new WorkerArchivist(db.name);
        }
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
    if (strategies.includes('llm')) {
        try {
            const llm = resolveLlmConfig();
            console.error(`[LlmArchivist] Provider ${llm.provider}, model ${llm.model}, endpoint ${describeEndpoint(llm.url)}`);
            archivists.push(new LlmArchivist(db, undefined, embedder));
        } catch (err) {
            console.error(`[LlmArchivist] Disabled: ${(err as Error).message}`);
        }
    }
    
    if (archivists.length === 0) {
        return new PassiveArchivist();
    }
    
    return new CompositeArchivist(archivists);
};
