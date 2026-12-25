#!/usr/bin/env node
/**
 * Offline idempotent DB hygiene, targeted LLM re-tagging, vector backfill,
 * and junk graph pruning CLI for @beledarian/mcp-local-memory (v2.3.0).
 *
 * SAFETY CONTRACT:
 * - NEVER run VACUUM or .dump/re-import (memories/entities use implicit rowids keyed into vec_items/vec_entities).
 * - Always load sqlite-vec fail-closed and enforce PRAGMA foreign_keys = ON before mutations.
 * - Mandatory pre-flight PII/secret scanner routes sensitive rows to deterministic-only (zero external egress).
 * - Preserves all curated entities (entity_observations > 0 or manual non-NLP types) and non-junk manual stubs.
 *
 * Usage:
 *   # 1) Generate checkpoint on host (CLIProxyAPI 127.0.0.1:8318/v1) for targeted under-tagged durable rows:
 *   node scripts/retag-memories.mjs --db /tmp/memory_dryrun.db --backend cliproxy --checkpoint /path/to/ckpt.jsonl --checkpoint-only
 *
 *   # 2) Dry-run report on cloned snapshot (inside container or host):
 *   node scripts/retag-memories.mjs --db /tmp/memory_dryrun.db --from-checkpoint /path/to/ckpt.jsonl --dry-run
 *
 *   # 3) Apply inside container runtime (uses bundled Xenova/all-MiniLM-L6-v2 cache + sqlite-vec):
 *   node scripts/retag-memories.mjs --db /data/memory.db --from-checkpoint /backups/ckpt.jsonl --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import {
  CANONICAL_RELATIONS,
  IMMUNE_TAGS,
  extractFallbackTags,
  isChangelogContent,
  isCleanEntityName,
  sanitizeTag,
  sanitizeTags,
} from '../dist/lib/tag_normalizer.js';
import { DEFAULT_EMBEDDING_MODEL, createEmbedder, getEmbeddingConfig } from '../dist/lib/embeddings.js';
import {
  countStoredVectors,
  embeddingMismatchWarning,
  getStoredEmbeddingModel,
  getStoredEmbeddingProvider,
  recordEmbeddingInfo,
} from '../dist/lib/embedding_metadata.js';

const SENSITIVE_PATTERNS = [
  { cat: 'credentials', re: /\b(?:password|passwd|secret|api[_-]?key|bearer|auth[_-]?key|oauth|private[_-]?key|ssh-ed25519|ssh-rsa|token|sk-[a-z0-9]{12,}|ghp_[a-z0-9]{20,})\b/i },
  { cat: 'financial_tax', re: /\b(?:steuer|finanzamt|gewerbe|iban|bic|kontonummer|rechnung|umsatzsteuer|einkommensteuer|elster|bankkonto|bank|gehalt|bafög|bafoeg|salary|invoice)\b/i },
  { cat: 'health_personal', re: /\b(?:diagnose|therapie|medikament|arzt|krankenkasse|psychotherapie|patient)\b/i },
  { cat: 'private_ip', re: /\b(?:192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|fd7a:[0-9a-f:]+)\b/i },
];

const JUNK_RELATION_VERBS = new Set([
  'is', 'was', 'were', 'are', 'be', 'been', 'being', 'has', 'have', 'had', 'do', 'does', 'did',
  'related_to', 'a', 'an', 'the', 'of', 'in', 'on', 'to', 'for', 'with',
]);

class AuthFatalError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'AuthFatalError';
  }
}

const PROTECTED_MANUAL_TYPES = new Set([
  'AI Agent',
  'AI Persona',
  'Agent',
  'CodeComponent',
  'Resource',
  'Skill',
  'Shader',
  'Component',
  'Report',
]);

function parseArgs(argv) {
  const opts = {
    db: process.env.MEMORY_DB_PATH || '',
    backend: 'deterministic', // deterministic | cliproxy | openai-compat
    baseUrl: process.env.CLIPROXY_BASE_URL || 'http://127.0.0.1:8318/v1',
    model: process.env.RETAG_MODEL || 'gemini-3.5-flash-lite',
    apiKeyEnv: 'CLIPROXY_API_KEY',
    apiKeyFile: '',
    checkpoint: '',
    fromCheckpoint: '',
    checkpointOnly: false,
    dryRun: false,
    apply: false,
    allRows: false,
    batchSize: 15,
    concurrency: 4,
    skipVecBackfill: false,
    fixCorrupted: true,
    pruneConversations: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--db') opts.db = next();
    else if (a === '--backend') opts.backend = next();
    else if (a === '--base-url') opts.baseUrl = next();
    else if (a === '--model') opts.model = next();
    else if (a === '--api-key-env') opts.apiKeyEnv = next();
    else if (a === '--api-key-file') opts.apiKeyFile = next();
    else if (a === '--checkpoint') opts.checkpoint = next();
    else if (a === '--from-checkpoint') opts.fromCheckpoint = next();
    else if (a === '--checkpoint-only') opts.checkpointOnly = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--all-rows') opts.allRows = true;
    else if (a === '--batch-size') opts.batchSize = Math.max(1, parseInt(next(), 10) || 15);
    else if (a === '--concurrency') opts.concurrency = Math.max(1, parseInt(next(), 10) || 4);
    else if (a === '--skip-vec-backfill') opts.skipVecBackfill = true;
    else if (a === '--no-fix-corrupted') opts.fixCorrupted = false;
    else if (a === '--no-prune-conversations') opts.pruneConversations = false;
  }

  if (!opts.db) throw new Error('--db <path> is required');
  if (!opts.checkpointOnly && !opts.dryRun && !opts.apply) {
    opts.dryRun = true;
  }
  return opts;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex').slice(0, 16);
}

function detectSensitivity(text) {
  const hits = [];
  for (const { cat, re } of SENSITIVE_PATTERNS) {
    if (re.test(text)) hits.push(cat);
  }
  return hits;
}

function parseJsonTags(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function isLegacyChangelogRow(row, rawTags) {
  if (rawTags.some((t) => t.toLowerCase() === 'change_log' || t.toLowerCase() === 'change-log')) {
    return true;
  }
  if (isChangelogContent(row.content)) return true;
  if (/^(?:Modified|Updated|Fixed|Added|Implemented|Created|Removed|Replaced|Moved|Refactored)\s+/.test((row.content || '').trim())) {
    return true;
  }
  return false;
}

function isCorruptedSingleWordRow(row) {
  const c = (row.content || '').trim();
  return c.length > 0 && c.length < 20 && !/\s/.test(c);
}

function isImmuneRow(rawTags) {
  return rawTags.some((t) => IMMUNE_TAGS.has(t.trim().toLowerCase()));
}

function isCuratedEntity(entity, protectedIds) {
  if (!entity) return false;
  if (protectedIds.has(entity.id)) return true;
  if (PROTECTED_MANUAL_TYPES.has(entity.type)) return true;
  const name = (entity.name || '').trim();
  if (
    entity.auto_generated === 0 &&
    entity.type !== 'Trait' &&
    (
      /\.(?:wgsl|rs|ts|js|py|md|json|toml)$/i.test(name) ||
      /^(?:Shader|Buffer):/i.test(name) ||
      name === 'C++' ||
      name === 'C#' ||
      name === '.NET' ||
      /^@[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(name)
    )
  ) {
    return true;
  }
  return false;
}

function isObviousJunkEntity(entity, protectedIds) {
  if (isCuratedEntity(entity, protectedIds)) return false;
  if (entity.type === 'Trait') return true;
  const name = (entity.name || '').trim();
  if (!isCleanEntityName(name)) return true;
  if (/\s/.test(name) && /^\p{Ll}/u.test(name.normalize('NFC'))) return true;
  return false;
}

function isCleanManualPredicate(rel) {
  const r = (rel || '').trim().toLowerCase().normalize('NFC');
  if (!r || JUNK_RELATION_VERBS.has(r)) return false;
  return /^\p{L}[\p{L}0-9_]{1,24}$/u.test(r);
}

function filterLegacyTagsBeforeSanitize(rawTags, junkEntityNames, traitEntityNames) {
  return rawTags.filter((t) => {
    if (typeof t !== 'string') return false;
    const trimmed = t.trim();
    // Drop multi-word whitespace NLP phrases from legacy auto-tagging
    if (/\s/.test(trimmed)) return false;
    if (junkEntityNames.has(trimmed) || traitEntityNames.has(trimmed.toLowerCase())) return false;
    return true;
  });
}

function resolveApiKey(opts) {
  if (opts.apiKeyFile) {
    return fs.readFileSync(opts.apiKeyFile, 'utf8').trim();
  }
  const key = (process.env[opts.apiKeyEnv] || '').trim();
  if (!key) {
    throw new Error(`Missing LLM API key: set ${opts.apiKeyEnv} or pass --api-key-file`);
  }
  return key;
}

async function callLlmBatch(batch, opts, apiKey) {
  const endpoint = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const payload = {
    model: opts.model,
    temperature: 0,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'memory_retag_batch',
        strict: true,
        schema: {
          type: 'object',
          required: ['items'],
          additionalProperties: false,
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'tags', 'kind'],
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  tags: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                  kind: { type: 'string', enum: ['durable', 'changelog', 'corrupted'] },
                },
              },
            },
          },
        },
      },
    },
    messages: [
      {
        role: 'system',
        content:
          'You tag personal research/engineering memories. For each item return 3 to 5 concise lowercase kebab-case domain/topic tags (no punctuation, no generic verbs like modified/added/local/main, no pure numbers) and classify kind as durable, changelog (routine file-edit log), or corrupted (broken single-word fragment). Return JSON matching the schema with every input id preserved verbatim.',
      },
      {
        role: 'user',
        content: JSON.stringify(
          batch.map((r) => ({
            id: r.id,
            existing_tags: r.cleanTags,
            text: r.content.slice(0, 1200),
          })),
        ),
      },
    ],
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    if (res.status === 401 || res.status === 403) {
      throw new AuthFatalError(`LLM endpoint auth failed (${res.status}) — check ${opts.apiKeyEnv}`);
    }
    if (res.status === 429 || res.status >= 500) {
      const waitMs = Math.min(15000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
      console.error(`[retag] HTTP ${res.status} on batch, retrying in ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`LLM request failed (${res.status}): ${errTxt.slice(0, 200)}`);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty LLM response content');
    const parsed = JSON.parse(content);
    if (!Array.isArray(parsed?.items)) throw new Error('Malformed LLM response: missing items array');
    return parsed.items;
  }

  throw new Error('Exhausted retries calling LLM batch');
}

function loadCheckpoint(filePath) {
  const map = new Map();
  if (!filePath || !fs.existsSync(filePath)) return map;
  const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (rec?.id && Array.isArray(rec.tags)) map.set(rec.id, rec);
    } catch {}
  }
  return map;
}

async function runCheckpointGeneration(rows, opts, junkEntityNames, traitEntityNames) {
  if (!opts.checkpoint) throw new Error('--checkpoint <path> is required with --checkpoint-only');
  const existing = loadCheckpoint(opts.checkpoint);
  const apiKey = resolveApiKey(opts);

  const candidates = [];
  let skippedSensitive = 0;
  let skippedAlreadyTagged = 0;
  let skippedChangelog = 0;
  let skippedCorrupted = 0;

  for (const row of rows) {
    // Only skip rows already cleanly checkpointed by LLM (never skip transient fallbacks!)
    const prev = existing.get(row.id);
    if (prev && prev.source === 'llm' && prev.hash === sha256(row.content)) continue;
    const rawTags = parseJsonTags(row.tags);
    const filteredLegacy = filterLegacyTagsBeforeSanitize(rawTags, junkEntityNames, traitEntityNames);
    const cleanTags = sanitizeTags(filteredLegacy, 8);
    const isCl = isLegacyChangelogRow(row, rawTags);
    const isCorr = isCorruptedSingleWordRow(row);
    // Scan BOTH content and tags for sensitive patterns (P1-B)
    const sens = detectSensitivity(`${row.content} ${rawTags.join(' ')}`);

    if (sens.length > 0) {
      skippedSensitive++;
      continue;
    }
    if (isCorr) {
      skippedCorrupted++;
      continue;
    }
    if (!opts.allRows) {
      if (isCl) {
        skippedChangelog++;
        continue;
      }
      if (cleanTags.length >= 3) {
        skippedAlreadyTagged++;
        continue;
      }
    }
    candidates.push({ id: row.id, content: row.content, cleanTags, hash: sha256(row.content) });
  }

  console.log(
    `[checkpoint] Targets=${candidates.length} (skipped: sensitive=${skippedSensitive}, changelog=${skippedChangelog}, already>=3=${skippedAlreadyTagged}, corrupted=${skippedCorrupted}, cached_llm=${existing.size})`,
  );

  fs.mkdirSync(path.dirname(path.resolve(opts.checkpoint)), { recursive: true });
  const batches = [];
  for (let i = 0; i < candidates.length; i += opts.batchSize) {
    batches.push(candidates.slice(i, i + opts.batchSize));
  }

  let doneBatches = 0;
  let failedBatches = 0;
  let nextIdx = 0;
  let fatalAuthErr = null;
  const worker = async () => {
    while (true) {
      if (fatalAuthErr) break;
      const idx = nextIdx++;
      if (idx >= batches.length) break;
      const batch = batches[idx];
      try {
        const items = await callLlmBatch(batch, opts, apiKey);
        const byId = new Map(items.map((it) => [it.id, it]));
        const outLines = [];
        for (const reqItem of batch) {
          const got = byId.get(reqItem.id);
          if (!got) continue; // omit missing item so re-run can retry cleanly
          const mergedTags = sanitizeTags([...reqItem.cleanTags, ...(got.tags || [])], 8);
          outLines.push(JSON.stringify({
            id: reqItem.id,
            hash: reqItem.hash,
            tags: mergedTags,
            kind: got.kind || 'durable',
            source: 'llm',
          }));
        }
        if (outLines.length > 0) {
          fs.appendFileSync(opts.checkpoint, outLines.join('\n') + '\n', 'utf8');
        }
        doneBatches++;
        console.log(`[checkpoint] Batch ${doneBatches}/${batches.length} saved (${outLines.length}/${batch.length} rows)`);
      } catch (err) {
        if (err instanceof AuthFatalError) {
          fatalAuthErr = err;
          throw err;
        }
        // Do NOT write deterministic-fallback to checkpoint so re-runs cleanly retry failed batches
        failedBatches++;
        console.error(`[checkpoint] Batch ${idx + 1} failed (${err.message}); left uncheckpointed for retry`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(1, batches.length)) }, worker));
  if (fatalAuthErr) throw fatalAuthErr;
  console.log(`[checkpoint] Complete -> ${opts.checkpoint} (okBatches=${doneBatches}, failedBatches=${failedBatches})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const readonlyMode = opts.checkpointOnly || opts.dryRun;

  const db = new Database(opts.db, { readonly: readonlyMode });
  try {
    // Fail-closed sqlite-vec load (mandatory P0-4 guardrail)
    sqliteVec.load(db);
    const vecVer = db.prepare('SELECT vec_version() AS v').get();
    if (!vecVer?.v) throw new Error('sqlite-vec failed to initialize');

    if (!readonlyMode) {
      db.pragma('foreign_keys = ON');
      const fk = db.pragma('foreign_keys', { simple: true });
      if (fk !== 1) throw new Error('Failed to enforce PRAGMA foreign_keys = ON');
      db.pragma('busy_timeout = 5000');
    }

    const memories = db.prepare(
      'SELECT rowid, id, content, tags, importance, lifecycle_state, created_at FROM memories ORDER BY rowid ASC',
    ).all();

    const protectedEntityIds = new Set(
      db.prepare('SELECT DISTINCT entity_id FROM entity_observations').all().map((r) => r.entity_id),
    );
    const entities = db.prepare('SELECT rowid, id, name, type, auto_generated FROM entities').all();
    const entityByName = new Map(entities.map((e) => [e.name, e]));
    const junkEntities = entities.filter((e) => isObviousJunkEntity(e, protectedEntityIds));
    const junkEntityNames = new Set(junkEntities.map((e) => e.name));
    const traitEntityNames = new Set(
      entities.filter((e) => e.type === 'Trait').map((e) => (e.name || '').toLowerCase()),
    );

    if (opts.checkpointOnly) {
      await runCheckpointGeneration(memories, opts, junkEntityNames, traitEntityNames);
      return;
    }

    const ckpt = loadCheckpoint(opts.fromCheckpoint || opts.checkpoint);

    const relations = db.prepare('SELECT rowid, source, target, relation, auto_generated FROM relations').all();
    const junkRelations = relations.filter((r) => {
      if (junkEntityNames.has(r.source) || junkEntityNames.has(r.target)) return true;
      const srcEnt = entityByName.get(r.source);
      const tgtEnt = entityByName.get(r.target);
      // Preserve ALL relations between two curated entities (incl. Shader:* --[reads/writes]--> Buffer:*)
      if (isCuratedEntity(srcEnt, protectedEntityIds) && isCuratedEntity(tgtEnt, protectedEntityIds)) {
        return false;
      }
      // Preserve clean manual (auto_generated=0) predicates between surviving non-junk entities
      if (r.auto_generated === 0 && isCleanManualPredicate(r.relation)) {
        return false;
      }
      if (CANONICAL_RELATIONS.has((r.relation || '').trim().toLowerCase())) {
        return false;
      }
      return true;
    });

    const missingVecRows = db.prepare(
      'SELECT rowid, id, content FROM memories WHERE rowid NOT IN (SELECT rowid FROM vec_items_rowids)',
    ).all();

    const orphanConvCount = db.prepare(`
      SELECT COUNT(*) AS cnt FROM conversations
      WHERE id NOT IN (SELECT DISTINCT conversation_id FROM tasks WHERE conversation_id IS NOT NULL)
    `).get().cnt;

    // Plan memory tag + importance + corrupted-row updates
    const memoryUpdates = [];
    let totalTagsBefore = 0;
    let totalTagsAfter = 0;
    let maxTagsAfter = 0;
    let changelogTagged = 0;
    let corruptedMarked = 0;
    let llmApplied = 0;
    let immuneCount = 0;

    for (const row of memories) {
      const rawTags = parseJsonTags(row.tags);
      totalTagsBefore += rawTags.length;

      const filteredLegacy = filterLegacyTagsBeforeSanitize(rawTags, junkEntityNames, traitEntityNames);
      const cleanExisting = sanitizeTags(filteredLegacy, 8);
      const immune = isImmuneRow(rawTags);
      const isCorr = opts.fixCorrupted && isCorruptedSingleWordRow(row);
      const isCl = !isCorr && isLegacyChangelogRow(row, rawTags);

      let newTags;
      const ck = ckpt.get(row.id);
      if (ck && ck.hash === sha256(row.content) && !isCorr) {
        newTags = sanitizeTags([...cleanExisting, ...ck.tags], 8);
        if (ck.source === 'llm') llmApplied++;
        if ((isCl || ck.kind === 'changelog') && !newTags.includes('change-log')) {
          if (newTags.length >= 8) newTags[7] = 'change-log';
          else newTags.push('change-log');
        }
      } else {
        newTags = extractFallbackTags(row.content, cleanExisting, 8);
        if (isCl && !newTags.includes('change-log')) {
          if (newTags.length >= 8) newTags[7] = 'change-log';
          else newTags.push('change-log');
        }
      }

      // Preserve immune tags verbatim if originally present
      for (const t of rawTags) {
        const low = t.trim().toLowerCase();
        if (IMMUNE_TAGS.has(low) && !newTags.includes(low)) {
          if (newTags.length >= 8) newTags[7] = low;
          else newTags.push(low);
        }
      }

      if (newTags.includes('change-log')) changelogTagged++;
      if (immune) immuneCount++;
      if (isCorr) corruptedMarked++;

      totalTagsAfter += newTags.length;
      if (newTags.length > maxTagsAfter) maxTagsAfter = newTags.length;

      let newImportance = row.importance;
      let newLifecycle = row.lifecycle_state;
      if (isCorr) {
        newLifecycle = 'incorrect';
        newImportance = 0.1;
      } else if (row.lifecycle_state === 'outdated' || row.lifecycle_state === 'incorrect') {
        newImportance = 0.1;
      } else if (immune) {
        newImportance = 0.85;
      } else if (newTags.includes('change-log')) {
        newImportance = 0.35;
      } else {
        newImportance = 0.5;
      }

      memoryUpdates.push({
        id: row.id,
        tagsJson: JSON.stringify(newTags),
        importance: newImportance,
        lifecycle_state: newLifecycle,
        oldTags: rawTags,
        newTags,
        content: row.content,
      });
    }

    const summary = {
      mode: opts.apply ? 'APPLY' : 'DRY-RUN',
      sqliteVecVersion: vecVer.v,
      memoriesTotal: memories.length,
      avgTagsBefore: +(totalTagsBefore / Math.max(1, memories.length)).toFixed(2),
      avgTagsAfter: +(totalTagsAfter / Math.max(1, memories.length)).toFixed(2),
      maxTagsAfter,
      llmCheckpointApplied: llmApplied,
      changelogTagged,
      immunePreserved: immuneCount,
      corruptedMarkedIncorrect: corruptedMarked,
      missingVecBackfill: missingVecRows.length,
      entitiesTotal: entities.length,
      entitiesProtectedWithObs: protectedEntityIds.size,
      entitiesPruned: junkEntities.length,
      entitiesRemaining: entities.length - junkEntities.length,
      relationsTotal: relations.length,
      relationsPruned: junkRelations.length,
      relationsRemaining: relations.length - junkRelations.length,
      orphanConversationsPruned: opts.pruneConversations ? orphanConvCount : 0,
    };

    console.log('=== HYGIENE SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));

    const resolveStoredEmbeddingStatus = (embedCfg) => {
      const storedModel = getStoredEmbeddingModel(db);
      const storedProvider = getStoredEmbeddingProvider(db);
      if (storedModel) {
        return {
          hasRecord: true,
          storedModel,
          storedProvider: storedProvider ?? 'transformers',
          mismatch:
            storedModel !== embedCfg.model ||
            (storedProvider ?? 'transformers') !== embedCfg.provider,
        };
      }
      const existingVectors = countStoredVectors(db);
      if (existingVectors > 0) {
        return {
          hasRecord: false,
          storedModel: DEFAULT_EMBEDDING_MODEL,
          storedProvider: 'transformers',
          mismatch:
            embedCfg.model !== DEFAULT_EMBEDDING_MODEL ||
            embedCfg.provider !== 'transformers',
        };
      }
      return {
        hasRecord: false,
        storedModel: undefined,
        storedProvider: undefined,
        mismatch: false,
      };
    };

    if (opts.dryRun) {
      if (!opts.skipVecBackfill && missingVecRows.length > 0) {
        const embedCfg = getEmbeddingConfig();
        const status = resolveStoredEmbeddingStatus(embedCfg);
        if (status.mismatch) {
          console.log(
            `\n[dry-run] WARNING: stored embedding metadata is "${status.storedProvider}:${status.storedModel}" ` +
            `but active config is "${embedCfg.provider}:${embedCfg.model}". Apply will abort before vector backfill.`,
          );
        }
      }
      console.log('\n=== SAMPLE TAG DIFFS (12 rows) ===');
      const samples = memoryUpdates
        .filter((u) => JSON.stringify(u.oldTags) !== JSON.stringify(u.newTags))
        .slice(0, 12);
      for (const s of samples) {
        console.log(`- [${s.id.slice(0, 8)}] ${s.content.slice(0, 75).replace(/\n/g, ' ')}...`);
        console.log(`    BEFORE (${s.oldTags.length}): ${JSON.stringify(s.oldTags.slice(0, 10))}`);
        console.log(`    AFTER  (${s.newTags.length}): ${JSON.stringify(s.newTags)}`);
      }
      return;
    }

    // Precompute embeddings for missing vec_items BEFORE entering EXCLUSIVE transaction.
    // Check compatibility read-only first and defer stamping embedding_metadata
    // until applyTx commits so a failed remote call never mutates metadata.
    const backfilledEmbeddings = [];
    let pendingEmbeddingMeta = null;
    if (!opts.skipVecBackfill && missingVecRows.length > 0) {
      const embedCfg = getEmbeddingConfig();
      const status = resolveStoredEmbeddingStatus(embedCfg);
      if (status.mismatch) {
        throw new Error(
          embeddingMismatchWarning(
            {
              status: 'mismatch',
              storedProvider: status.storedProvider,
              storedModel: status.storedModel,
              configuredProvider: embedCfg.provider,
              configuredModel: embedCfg.model,
            },
            opts.db,
          ),
        );
      }
      if (!status.hasRecord) {
        pendingEmbeddingMeta = { model: embedCfg.model, provider: embedCfg.provider };
      }
      console.log(
        `[apply] Computing embeddings for ${missingVecRows.length} missing vec_items rows ` +
        `(${embedCfg.provider}:${embedCfg.model})...`,
      );
      const embedder = createEmbedder(embedCfg);
      for (const r of missingVecRows) {
        const vec = await embedder.embed(r.content);
        backfilledEmbeddings.push({
          id: r.id,
          buf: Buffer.from(new Float32Array(vec).buffer),
        });
      }
    }

    // Apply all mutations atomically in ONE EXCLUSIVE transaction (NO VACUUM, NO .dump)
    const applyTx = db.transaction(() => {
      const updMem = db.prepare(
        'UPDATE memories SET tags = ?, importance = ?, lifecycle_state = ? WHERE id = ?',
      );
      for (const u of memoryUpdates) {
        updMem.run(u.tagsJson, u.importance, u.lifecycle_state, u.id);
      }

      if (backfilledEmbeddings.length > 0) {
        const insVec = db.prepare(
          'INSERT INTO vec_items (rowid, embedding) SELECT rowid, ? FROM memories WHERE id = ?',
        );
        for (const b of backfilledEmbeddings) {
          insVec.run(b.buf, b.id);
        }
        if (pendingEmbeddingMeta) {
          recordEmbeddingInfo(db, pendingEmbeddingMeta.model, pendingEmbeddingMeta.provider);
        }
      }

      const delRel = db.prepare('DELETE FROM relations WHERE rowid = ?');
      for (const r of junkRelations) {
        delRel.run(r.rowid);
      }

      // Delete vec_entities BEFORE deleting entities (no FK cascade on vec0 virtual table)
      const delVecEnt = db.prepare('DELETE FROM vec_entities WHERE rowid = CAST(? AS INTEGER)');
      const delEnt = db.prepare('DELETE FROM entities WHERE id = ?');
      for (const e of junkEntities) {
        delVecEnt.run(BigInt(e.rowid));
        delEnt.run(e.id);
      }

      if (opts.pruneConversations) {
        db.prepare(`
          DELETE FROM conversations
          WHERE id NOT IN (SELECT DISTINCT conversation_id FROM tasks WHERE conversation_id IS NOT NULL)
        `).run();
      }

      // Rebuild FTS index cleanly
      db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')").run();
    });

    applyTx.exclusive();

    // Post-apply hard integrity assertions
    const ic = db.prepare('PRAGMA integrity_check').get();
    const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
    const orphanVecItems = db.prepare(
      'SELECT COUNT(*) AS cnt FROM vec_items_rowids WHERE rowid NOT IN (SELECT rowid FROM memories)',
    ).get().cnt;
    const missingVecAfter = db.prepare(
      'SELECT COUNT(*) AS cnt FROM memories WHERE rowid NOT IN (SELECT rowid FROM vec_items_rowids)',
    ).get().cnt;
    const orphanVecEnt = db.prepare(
      'SELECT COUNT(*) AS cnt FROM vec_entities_rowids WHERE rowid NOT IN (SELECT rowid FROM entities)',
    ).get().cnt;
    const ftsCount = db.prepare('SELECT COUNT(*) AS cnt FROM memories_fts').get().cnt;
    const memCount = db.prepare('SELECT COUNT(*) AS cnt FROM memories').get().cnt;
    const protectedAfter = db.prepare('SELECT COUNT(DISTINCT entity_id) AS cnt FROM entity_observations').get().cnt;

    console.log('=== POST-APPLY VERIFICATION ===');
    console.log(JSON.stringify({
      integrity_check: ic,
      foreign_key_errors: fkErrors.length,
      orphanVecItems,
      missingVecAfter,
      orphanVecEnt,
      ftsCount,
      memCount,
      protectedEntitiesPreserved: protectedAfter,
    }, null, 2));

    if (Object.values(ic)[0] !== 'ok') throw new Error(`integrity_check failed: ${JSON.stringify(ic)}`);
    if (fkErrors.length > 0) throw new Error(`foreign_key_check failed: ${fkErrors.length} errors`);
    if (orphanVecItems > 0 || orphanVecEnt > 0) throw new Error('Orphan vec0 rowids detected!');
    if (!opts.skipVecBackfill && missingVecAfter > 0) throw new Error(`Missing vec_items after backfill: ${missingVecAfter}`);
    if (ftsCount !== memCount) throw new Error(`FTS count mismatch: ${ftsCount} vs ${memCount}`);
    if (protectedAfter !== protectedEntityIds.size) throw new Error('Curated entity observation count changed!');
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error('[retag-memories] FATAL:', err);
  process.exit(1);
});
