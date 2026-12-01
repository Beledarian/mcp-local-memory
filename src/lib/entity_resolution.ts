import { Database } from 'better-sqlite3';

/**
 * Entity name resolution.
 *
 * Rule order (first hit wins):
 *   1. exact       - `name = ?` (UNIQUE index)
 *   2. normalized  - trailing `- : ; . , ! ?` / spaces stripped, ASCII case-insensitive
 *   3. alias       - `entity_aliases`, set by rename/merge or `add_aliases`
 *   4. ending      - differs only by a known ending ('s, ’s, ', s, es, en, n)   [heuristic]
 *   5. fuzzy       - small edit distance on long single-token names         [heuristic]
 *
 * Heuristic rules (4, 5) only run when `heuristics: true` (automatic extraction).
 * Manual tools only use 1-3, so a user can always create "Windows" next to "Window".
 *
 * Thresholds were chosen against a scan of a real 4k-entity database; see the
 * "Entity matching" section in the README.
 */

/** Characters stripped from the end of a name before comparing. Keep in sync with NORM_EXPR. */
const NORM_TRAILING = /[-:;.,!? ]+$/;
/** SQL expression for the normalized name. MUST be byte-identical to the index definition. */
export const NORM_EXPR = "rtrim(name, '-:;.,!? ')";
export const NORM_INDEX_SQL =
    `CREATE INDEX IF NOT EXISTS idx_entities_name_norm ON entities(${NORM_EXPR} COLLATE NOCASE)`;

/** Ending rule: minimum base length (acronyms like "API" may use 3 with a lowercase "s"). */
export const ENDING_MIN_BASE = 4;
export const ENDING_MIN_ACRONYM_BASE = 3;
const ENDINGS = ["'s", "’s", "'", "es", "en", "s", "n"];
/** Endings that are too ambiguous (List/Listen, Date/Daten) unless both types are equal. */
const STRICT_TYPE_ENDINGS = new Set(["en", "n"]);

/** Fuzzy rule: shorter name < 7 chars -> exact only, 7-10 -> 1 edit, >= 11 -> 2 edits. */
export const FUZZY_ONE_EDIT_MIN_LEN = 7;
export const FUZZY_TWO_EDIT_MIN_LEN = 11;
export const FUZZY_PREFIX_LEN = 3;
/** Names containing any of these are phrases or identifiers (`lo_buffer`/`hi_buffer`): never fuzzy. */
const NOT_SINGLE_TOKEN = /[\s_:/.\d]/;
const FUZZY_EXCLUDED_TYPES = new Set(["person"]);

export type MatchRule = 'exact' | 'normalized' | 'alias' | 'ending' | 'fuzzy';

export interface EntityRow {
    id: string;
    name: string;
    type: string | null;
    importance: number | null;
    auto_generated: number | null;
}

export interface ResolvedEntity extends EntityRow {
    rule: MatchRule;
}

export interface ResolveOptions {
    /** Type of the incoming mention; used by the heuristic rules. */
    type?: string | null;
    /** Enable the ending and fuzzy rules (automatic extraction only). */
    heuristics?: boolean;
    /** Ignore this entity id (used when checking rename targets). */
    excludeId?: string;
}

const ENTITY_COLUMNS = 'id, name, type, importance, auto_generated';

/** JS mirror of NORM_EXPR. Falls back to the trimmed input if stripping leaves < 2 chars. */
export function normalizeEntityName(name: string): string {
    const trimmed = String(name ?? '').trim();
    const stripped = trimmed.replace(NORM_TRAILING, '');
    return stripped.length >= 2 ? stripped : trimmed;
}

export function isFuzzyEnabled(): boolean {
    const v = (process.env.ENTITY_FUZZY_MATCH ?? '').trim().toLowerCase();
    return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

const isUnknownType = (t: string | null | undefined) =>
    !t || !t.trim() || t.trim().toLowerCase() === 'unknown';
/**
 * Generic fallback types the NLP extractor assigns to anything it cannot classify
 * (a possessive "Kepler's" or genitive "Keplers" usually comes out as Concept even
 * when "Kepler" is a Person). Treated like Unknown by typesCompatible only.
 */
const WEAK_TYPES = new Set(['concept', 'entity']);
const isWeakType = (t: string | null | undefined) =>
    isUnknownType(t) || WEAK_TYPES.has(t!.trim().toLowerCase());

/** Loose check (ending rule 's/s/es): equal, or either side unknown / generic. */
export function typesCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
    return isWeakType(a) || isWeakType(b) || a!.trim().toLowerCase() === b!.trim().toLowerCase();
}

/** Strict check (fuzzy rule, endings n/en): both concrete and equal. */
export function typesEqual(a: string | null | undefined, b: string | null | undefined): boolean {
    return !isUnknownType(a) && !isUnknownType(b) && a!.trim().toLowerCase() === b!.trim().toLowerCase();
}

export function levenshtein(a: string, b: string): number {
    if (a === b) return 0;
    if (a.length < b.length) [a, b] = [b, a];
    if (b.length === 0) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 0; i < a.length; i++) {
        const cur = [i + 1];
        for (let j = 0; j < b.length; j++) {
            cur.push(Math.min(prev[j + 1] + 1, cur[j] + 1, prev[j] + (a[i] === b[j] ? 0 : 1)));
        }
        prev = cur;
    }
    return prev[b.length];
}

/** Deterministic preference: same case as the input, manual over auto, higher importance, name. */
function pickBest(rows: EntityRow[], input: string): EntityRow | undefined {
    return [...rows].sort((x, y) =>
        Number(y.name === input) - Number(x.name === input) ||
        (x.auto_generated ?? 0) - (y.auto_generated ?? 0) ||
        (y.importance ?? 0) - (x.importance ?? 0) ||
        (x.name < y.name ? -1 : x.name > y.name ? 1 : 0),
    )[0];
}

function excludeFilter(rows: EntityRow[], excludeId?: string) {
    return excludeId ? rows.filter((r) => r.id !== excludeId) : rows;
}

/** Rules 1-3: exact, normalized, alias. Safe for manual tools. */
export function findEntity(db: Database, name: string, opts: ResolveOptions = {}): ResolvedEntity | undefined {
    if (typeof name !== 'string' || !name.trim()) return undefined;

    const exact = excludeFilter(
        db.prepare(`SELECT ${ENTITY_COLUMNS} FROM entities WHERE name = ?`).all(name) as EntityRow[],
        opts.excludeId,
    );
    if (exact.length) return { ...exact[0], rule: 'exact' };

    const key = normalizeEntityName(name);
    const normalized = excludeFilter(
        db.prepare(`SELECT ${ENTITY_COLUMNS} FROM entities WHERE ${NORM_EXPR} COLLATE NOCASE = ?`).all(key) as EntityRow[],
        opts.excludeId,
    );
    const bestNormalized = pickBest(normalized, name);
    if (bestNormalized) return { ...bestNormalized, rule: 'normalized' };

    const alias = excludeFilter(
        db.prepare(`
            SELECT e.id, e.name, e.type, e.importance, e.auto_generated
            FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
            WHERE a.alias = ?
        `).all(key) as EntityRow[],
        opts.excludeId,
    );
    if (alias.length) return { ...alias[0], rule: 'alias' };

    return undefined;
}

const isAcronym = (s: string) => /[A-Z]/.test(s) && /^[A-Z0-9]+$/.test(s);

/** Returns the ending that separates the two names, or null if the ending rule does not apply. */
export function endingBetween(a: string, b: string): string | null {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    if (short.length === long.length) return null;
    if (!long.toLowerCase().startsWith(short.toLowerCase())) return null;
    const suffix = long.slice(short.length);
    const ending = ENDINGS.find((e) => e === suffix.toLowerCase());
    if (!ending) return null;
    if (isAcronym(short)) {
        // HTTP/HTTPS, LDAP/LDAPS stay apart; API/APIs, URL/URLs merge.
        return suffix === 's' && short.length >= ENDING_MIN_ACRONYM_BASE ? ending : null;
    }
    if (short.length < ENDING_MIN_BASE || !/\p{L}/u.test(short)) return null;
    return ending;
}

function endingCandidates(key: string): string[] {
    const out = new Set<string>();
    const lower = key.toLowerCase();
    for (const e of ENDINGS) {
        out.add(key + e);
        if (lower.endsWith(e)) out.add(key.slice(0, key.length - e.length));
    }
    out.delete(key);
    return [...out].filter((c) => c.length >= ENDING_MIN_ACRONYM_BASE);
}

function resolveByEnding(db: Database, key: string, opts: ResolveOptions): ResolvedEntity | undefined {
    const candidates = endingCandidates(key);
    if (!candidates.length) return undefined;
    const placeholders = candidates.map(() => '?').join(',');
    const rows = excludeFilter(
        db.prepare(
            `SELECT ${ENTITY_COLUMNS} FROM entities WHERE ${NORM_EXPR} COLLATE NOCASE IN (${placeholders})`,
        ).all(...candidates) as EntityRow[],
        opts.excludeId,
    ).filter((row) => {
        const ending = endingBetween(key, normalizeEntityName(row.name));
        if (!ending) return false;
        return STRICT_TYPE_ENDINGS.has(ending)
            ? typesEqual(opts.type, row.type)
            : typesCompatible(opts.type, row.type);
    });
    const best = pickBest(rows, key);
    return best ? { ...best, rule: 'ending' } : undefined;
}

function allowedEdits(len: number): number {
    if (len >= FUZZY_TWO_EDIT_MIN_LEN) return 2;
    if (len >= FUZZY_ONE_EDIT_MIN_LEN) return 1;
    return 0;
}

function resolveByFuzzy(db: Database, key: string, opts: ResolveOptions): ResolvedEntity | undefined {
    if (!isFuzzyEnabled()) return undefined;
    // Fuzzy needs a concrete, matching type and never merges people (Christina/Christine).
    if (isUnknownType(opts.type) || FUZZY_EXCLUDED_TYPES.has(opts.type!.trim().toLowerCase())) return undefined;
    if (NOT_SINGLE_TOKEN.test(key) || key.length < FUZZY_ONE_EDIT_MIN_LEN) return undefined;

    const prefix = key.slice(0, FUZZY_PREFIX_LEN);
    const upper = prefix + String.fromCodePoint(0x10ffff);
    const rows = excludeFilter(
        db.prepare(`
            SELECT ${ENTITY_COLUMNS} FROM entities
            WHERE ${NORM_EXPR} COLLATE NOCASE >= ? AND ${NORM_EXPR} COLLATE NOCASE < ?
        `).all(prefix, upper) as EntityRow[],
        opts.excludeId,
    );

    const lowerKey = key.toLowerCase();
    let bestDistance = Infinity;
    let matches: EntityRow[] = [];
    for (const row of rows) {
        if (!typesEqual(opts.type, row.type)) continue;
        const other = normalizeEntityName(row.name);
        if (NOT_SINGLE_TOKEN.test(other)) continue;
        if (other.slice(0, FUZZY_PREFIX_LEN).toLowerCase() !== prefix.toLowerCase()) continue;
        const allowed = allowedEdits(Math.min(key.length, other.length));
        if (!allowed || Math.abs(key.length - other.length) > allowed) continue;
        const d = levenshtein(lowerKey, other.toLowerCase());
        if (d === 0 || d > allowed) continue;
        if (d < bestDistance) { bestDistance = d; matches = [row]; }
        else if (d === bestDistance) matches.push(row);
    }
    const best = pickBest(matches, key);
    return best ? { ...best, rule: 'fuzzy' } : undefined;
}

/** Full resolution: rules 1-3, then (if `heuristics`) the ending and fuzzy rules. */
export function resolveEntity(db: Database, name: string, opts: ResolveOptions = {}): ResolvedEntity | undefined {
    const found = findEntity(db, name, opts);
    if (found || !opts.heuristics) return found;
    const key = normalizeEntityName(name);
    return resolveByEnding(db, key, opts) ?? resolveByFuzzy(db, key, opts);
}

// ---------------------------------------------------------------------------
// Aliases
// ---------------------------------------------------------------------------

export type AliasResult =
    | { status: 'added' | 'exists' | 'self' }
    | { status: 'conflict'; owner: string };

/**
 * Map `alias` to `entityId`. Rejects aliases that name another entity or belong to
 * another entity's alias, unless `takeOver` is set (merge) - entity names are never taken over.
 */
export function addAlias(db: Database, entityId: string, alias: string, takeOver = false): AliasResult {
    const entity = db.prepare('SELECT name FROM entities WHERE id = ?').get(entityId) as { name: string } | undefined;
    if (!entity) throw new Error(`Entity ${entityId} not found`);
    const key = normalizeEntityName(alias);
    if (!key) return { status: 'self' };
    if (key.toLowerCase() === normalizeEntityName(entity.name).toLowerCase()) return { status: 'self' };

    const named = db.prepare(
        `SELECT name FROM entities WHERE id != ? AND (name = ? OR ${NORM_EXPR} COLLATE NOCASE = ?) LIMIT 1`,
    ).get(entityId, alias, key) as { name: string } | undefined;
    if (named) return { status: 'conflict', owner: named.name };

    const existing = db.prepare(`
        SELECT a.entity_id, e.name FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
        WHERE a.alias = ?
    `).get(key) as { entity_id: string; name: string } | undefined;
    if (existing?.entity_id === entityId) return { status: 'exists' };
    if (existing && !takeOver) return { status: 'conflict', owner: existing.name };

    db.prepare(`
        INSERT INTO entity_aliases(alias, entity_id) VALUES (?, ?)
        ON CONFLICT(alias) DO UPDATE SET entity_id = excluded.entity_id
    `).run(key, entityId);
    return { status: 'added' };
}

export function removeAlias(db: Database, entityId: string, alias: string): boolean {
    return db.prepare('DELETE FROM entity_aliases WHERE entity_id = ? AND alias = ?')
        .run(entityId, normalizeEntityName(alias)).changes > 0;
}

export function listAliases(db: Database, entityId: string): string[] {
    return (db.prepare('SELECT alias FROM entity_aliases WHERE entity_id = ? ORDER BY alias')
        .all(entityId) as { alias: string }[]).map((r) => r.alias);
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

/**
 * Merge `sourceId` into `targetId`. Must run inside a transaction.
 *
 * ON DELETE CASCADE fires immediately (defer_foreign_keys only defers checks), so every
 * dependent row is moved BEFORE the source entity is deleted.
 */
export function mergeEntities(db: Database, sourceId: string, targetId: string): { relationsMoved: number } {
    const source = db.prepare('SELECT rowid, * FROM entities WHERE id = ?').get(sourceId) as any;
    const target = db.prepare('SELECT rowid, * FROM entities WHERE id = ?').get(targetId) as any;
    if (!source || !target) throw new Error('mergeEntities: source or target not found');
    if (source.id === target.id) return { relationsMoved: 0 };
    const S = source.name as string;
    const T = target.name as string;

    db.pragma('defer_foreign_keys = ON');

    // 1. Relations + their memory provenance: insert re-pointed copies first.
    const rels = db.prepare(
        'SELECT source, target, relation, created_at, auto_generated FROM relations WHERE source = ? OR target = ?',
    ).all(S, S) as any[];
    const upsertRel = db.prepare(`
        INSERT INTO relations(source, target, relation, created_at, auto_generated)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source, target, relation)
        DO UPDATE SET auto_generated = MIN(relations.auto_generated, excluded.auto_generated)
    `);
    const copyMemRel = db.prepare(`
        INSERT OR IGNORE INTO memory_relations(memory_id, source, target, relation)
        SELECT memory_id, ?, ?, relation FROM memory_relations
        WHERE source = ? AND target = ? AND relation = ?
    `);
    let relationsMoved = 0;
    for (const r of rels) {
        const ns = r.source === S ? T : r.source;
        const nt = r.target === S ? T : r.target;
        if (ns === nt) continue; // would become a self-relation: drop
        upsertRel.run(ns, nt, r.relation, r.created_at, r.auto_generated ?? 0);
        copyMemRel.run(ns, nt, r.source, r.target, r.relation);
        relationsMoved++;
    }
    // Old rows go now; ON DELETE CASCADE removes their memory_relations copies.
    db.prepare('DELETE FROM relations WHERE source = ? OR target = ?').run(S, S);

    // 2. Observations (table + legacy JSON column), de-duplicated by content.
    db.prepare('UPDATE entity_observations SET entity_id = ? WHERE entity_id = ?').run(targetId, sourceId);
    let legacy: unknown = [];
    try { legacy = JSON.parse(source.observations || '[]'); } catch { legacy = []; }
    if (Array.isArray(legacy)) {
        const ins = db.prepare(`
            INSERT INTO entity_observations(entity_id, content)
            SELECT ?, ? WHERE NOT EXISTS (
                SELECT 1 FROM entity_observations WHERE entity_id = ? AND content = ?
            )
        `);
        for (const o of legacy) if (typeof o === 'string' && o.trim()) ins.run(targetId, o, targetId, o);
    }
    db.prepare(`
        DELETE FROM entity_observations
        WHERE entity_id = ? AND id NOT IN (
            SELECT MIN(id) FROM entity_observations WHERE entity_id = ? GROUP BY content
        )
    `).run(targetId, targetId);

    // 3. Memory links.
    db.prepare(`
        INSERT OR IGNORE INTO memory_entities(memory_id, entity_id)
        SELECT memory_id, ? FROM memory_entities WHERE entity_id = ?
    `).run(targetId, sourceId);
    db.prepare('DELETE FROM memory_entities WHERE entity_id = ?').run(sourceId);

    // 4. Aliases: move the source's aliases, then remember the source name itself.
    db.prepare('UPDATE entity_aliases SET entity_id = ? WHERE entity_id = ?').run(targetId, sourceId);
    db.prepare('DELETE FROM entity_aliases WHERE entity_id = ? AND alias = ?')
        .run(targetId, normalizeEntityName(T));

    // 5. Target metadata: keep the stronger signal, curated after a manual merge.
    db.prepare(`
        UPDATE entities SET
            importance = MAX(COALESCE(importance, 0.5), ?),
            type = CASE WHEN type IS NULL OR trim(type) = '' OR lower(type) = 'unknown' THEN ? ELSE type END,
            auto_generated = 0
        WHERE id = ?
    `).run(source.importance ?? 0.5, source.type, targetId);

    // 6. Source embedding, then the source itself (last: cascades fire immediately).
    try { db.prepare('DELETE FROM vec_entities WHERE rowid = ?').run(source.rowid); } catch { /* no vector table */ }
    db.prepare('DELETE FROM entities WHERE id = ?').run(sourceId);

    // The source name now points at the target (after delete, so it is no longer an entity name).
    addAlias(db, targetId, S, true);

    return { relationsMoved };
}
