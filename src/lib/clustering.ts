import { Database } from 'better-sqlite3';
import { isCorruptEntityName } from './tag_normalizer.js';

interface ClusterPoint {
    id: string;
    // Keep raw buffer or Float32Array. Float32Array is better for math.
    // Avoid re-creating Array<number> which is huge overhead.
    vector: Float32Array;
    norm: number; // Precompute norm for faster cosine
    content: string;
    type: 'memory' | 'entity';
}

interface ClusterResult {
    id: number;
    label: string;
    items: string[];
    size: number;
}

const mulberry32 = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};

const toFloat32View = (raw: unknown): Float32Array | null => {
    if (!raw) return null;
    if (raw instanceof Float32Array) {
        return raw.length > 0 ? raw : null;
    }
    if (ArrayBuffer.isView(raw)) {
        if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) return null;
        if (raw.byteOffset % 4 === 0) {
            return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
        }
        const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        return new Float32Array(copy);
    }
    if (raw instanceof ArrayBuffer) {
        if (raw.byteLength === 0 || raw.byteLength % 4 !== 0) return null;
        return new Float32Array(raw);
    }
    return null;
};

// Optimized Cosine Distance
// If we precompute norms, we save 2x SQRTs per distance check.
// Distance = 1 - (dot / (normA * normB))
const cosineDistance = (a: Float32Array, normA: number, b: Float32Array, normB: number): number => {
    if (normA === 0 || normB === 0) return 1.0;
    let dot = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
        dot += a[i] * b[i];
    }
    return 1.0 - (dot / (normA * normB));
};

// Compute Magnitude (Norm)
const computeNorm = (v: Float32Array): number => {
    let sum = 0;
    for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
    return Math.sqrt(sum);
};

// K-Means Implementation
export class MemoryClusterer {
    private db: Database;

    constructor(db: Database) {
        this.db = db;
    }

    async cluster(k: number = 5): Promise<ClusterResult[]> {
        const includeEntities = process.env.CLUSTER_INCLUDE_ENTITIES === 'true';
        console.error(
            `[Clusterer] Starting Deterministic ${includeEntities ? 'Mixed' : 'Memory-Only'} K-Means with k=${k}...`,
        );

        // 1. Fetch vectors (active memories by default; entities only when opted in)
        let memoryRows: any[] = [];
        try {
            memoryRows = this.db.prepare(`
                SELECT m.id, m.content, v.embedding
                FROM vec_items v
                JOIN memories m ON v.rowid = m.rowid
                WHERE m.lifecycle_state = 'active'
                ORDER BY m.id ASC
            `).all();
        } catch (e) {
            console.warn("[Clusterer] Failed to fetch memories:", e);
        }

        let entityRows: any[] = [];
        if (includeEntities) {
            try {
                const rawEntityRows = this.db.prepare(`
                    SELECT e.id, e.name as content, v.embedding
                    FROM vec_entities v
                    JOIN entities e ON v.rowid = e.rowid
                    WHERE COALESCE(e.type, '') != 'Trait'
                      AND (
                        NOT EXISTS (SELECT 1 FROM memory_entities me WHERE me.entity_id = e.id)
                        OR EXISTS (
                          SELECT 1 FROM memory_entities me
                          JOIN memories m ON m.id = me.memory_id
                          WHERE me.entity_id = e.id AND m.lifecycle_state = 'active'
                        )
                      )
                    ORDER BY e.id ASC
                `).all() as any[];
                entityRows = rawEntityRows.filter((r) => !isCorruptEntityName(r.content));
            } catch (e) {
                console.warn("[Clusterer] Failed to fetch entities:", e);
            }
        }

        // Convert to optimized points
        const points: ClusterPoint[] = [];

        const processRow = (r: any, type: 'memory' | 'entity') => {
            const f32 = toFloat32View(r.embedding);
            if (!f32) return;
            points.push({
                id: r.id,
                content: r.content,
                vector: f32,
                norm: computeNorm(f32),
                type
            });
        };

        memoryRows.forEach((r) => processRow(r, 'memory'));
        entityRows.forEach((r) => processRow(r, 'entity'));

        if (points.length === 0) return [];
        const requestedK = Number.isFinite(k) ? Math.max(1, Math.trunc(k)) : 5;
        const effectiveK = Math.min(requestedK, points.length);

        const dim = points[0].vector.length;

        // 2. Initialize Centroids deterministically with seeded mulberry32 PRNG
        const rng = mulberry32(0x9e3779b9 ^ points.length ^ Math.imul(effectiveK, 0x85ebca6b));
        const centroids: { vec: Float32Array; norm: number }[] = [];
        const indices = new Set<number>();
        while (indices.size < effectiveK) {
            indices.add(Math.floor(rng() * points.length));
        }

        indices.forEach((i) => {
            // Clone vector to avoid linking by reference
            const vec = new Float32Array(points[i].vector);
            centroids.push({ vec, norm: points[i].norm });
        });

        const assignments: number[] = new Array(points.length).fill(-1);
        let iterations = 0;
        const maxIter = 15;
        let changed = true;

        // 3. Loop
        while (changed && iterations < maxIter) {
            changed = false;
            iterations++;

            // E-Step: Assign points to nearest centroid
            for (let i = 0; i < points.length; i++) {
                let minDist = Infinity;
                let clusterIdx = 0;

                const pVec = points[i].vector;
                const pNorm = points[i].norm;

                for (let c = 0; c < effectiveK; c++) {
                    const dist = cosineDistance(pVec, pNorm, centroids[c].vec, centroids[c].norm);
                    if (dist < minDist) {
                        minDist = dist;
                        clusterIdx = c;
                    }
                }
                if (assignments[i] !== clusterIdx) {
                    assignments[i] = clusterIdx;
                    changed = true;
                }
            }

            // M-Step: Update centroids
            for (let c = 0; c < effectiveK; c++) {
                let count = 0;
                const newCentroid = new Float32Array(dim);

                for (let i = 0; i < points.length; i++) {
                    if (assignments[i] === c) {
                        const vec = points[i].vector;
                        const len = Math.min(dim, vec.length);
                        for (let d = 0; d < len; d++) newCentroid[d] += vec[d];
                        count++;
                    }
                }

                if (count > 0) {
                    for (let d = 0; d < dim; d++) newCentroid[d] /= count;
                    centroids[c] = { vec: newCentroid, norm: computeNorm(newCentroid) };
                }
            }
        }

        // 4. Generate Results
        const results: ClusterResult[] = [];
        const ollamaUrl = process.env.OLLAMA_URL || 'http://localhost:11434/api/generate';
        const ollamaModel = process.env.OLLAMA_MODEL || 'llama3';
        const parsedTimeout = Number(process.env.OLLAMA_TIMEOUT_MS);
        const ollamaTimeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 15_000;

        for (let c = 0; c < effectiveK; c++) {
            const clusterPoints = points.filter((_, i) => assignments[i] === c);
            if (clusterPoints.length === 0) continue;

            // Collect top 3 closest to centroid for labeling (tie-break deterministically by id)
            const sortedPoints = clusterPoints
                .map((p) => ({
                    ...p,
                    dist: cosineDistance(p.vector, p.norm, centroids[c].vec, centroids[c].norm)
                }))
                .sort((a, b) => (a.dist - b.dist) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

            const centerPoint = sortedPoints[0];
            const examples = sortedPoints.slice(0, 3).map((p) => p.content);

            let label = `Topic: ${centerPoint.content.substring(0, 20)}...`;

            // Try LLM Labeling
            if (process.env.ARCHIVIST_STRATEGY?.includes('llm')) {
                try {
                    const prompt = `
                        Generate a short 2-3 word TITLE for this cluster of memories.
                        Examples:
                        ${examples.map((e) => `- ${e}`).join('\n')}
                        
                        Return JSON: { "title": "My Title" }
                    `;
                    const res = await fetch(ollamaUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        signal: AbortSignal.timeout(ollamaTimeoutMs),
                        body: JSON.stringify({
                            model: ollamaModel,
                            prompt,
                            stream: false,
                            format: 'json'
                        })
                    });
                    if (res.ok) {
                        const data = await res.json();
                        const json = JSON.parse(data.response);
                        if (json.title) label = json.title;
                    }
                } catch (e) {
                    console.error("LLM Labeling failed", e);
                }
            }

            results.push({
                id: c,
                label,
                items: examples,
                size: clusterPoints.length
            });
        }

        return results;
    }
}
