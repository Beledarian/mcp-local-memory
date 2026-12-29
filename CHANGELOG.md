# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.5.0] - 2026-12-29

### Added

- Configurable `EMBEDDING_PROVIDER` (`transformers` default, `ollama` via
  `/api/embed`, or `openai` via `/v1/embeddings`) with `EMBEDDING_URL`,
  `EMBEDDING_API_KEY`, and `EMBEDDING_TIMEOUT_MS` for air-gapped and corporate
  environments without Hugging Face access. URLs and API keys stay isolated from
  `OLLAMA_URL`, `LLM_URL`, and `LLM_API_KEY`.
- Provider-aware `embedding_metadata` (`provider` + `model`, with legacy
  records defaulting to `transformers`) and `--provider` support in
  `npm run reembed`.

### Changed

- Remote embedding vectors are validated for 384 finite dimensions, zero
  vectors are rejected loudly (preventing `sqlite-vec` `NULL` cosine sort
  starvation), and vectors are L2-normalized with overflow-safe max-abs scaling.
- `scripts/retag-memories.mjs` uses `createEmbedder()` without calling `.init()`
  and fails closed on embedding provider/model mismatch before backfilling
  missing vectors.
- `reembedDatabase()` validates vector finiteness in addition to dimension size.

## [2.4.0] - 2026-12-24

### Added

- Switchable LLM for the `llm` archivist, consolidation and cluster labels.
  `LLM_PROVIDER=openai` talks to any OpenAI-compatible `/v1/chat/completions`
  server (LM Studio, llama.cpp server, vLLM, OpenRouter, OpenAI), with
  `LLM_URL`, `LLM_MODEL`, `LLM_API_KEY` (sent as a Bearer header only when set)
  and `LLM_TIMEOUT_MS`. Replies that are not pure JSON are tolerated, and a
  server that rejects `response_format` is retried once without it.
- The LLM prompts for the archivist, consolidation, and cluster labeling ask the
  model to keep entity names, observations, extracted facts, tags, and cluster
  titles in the text's original language instead of translating them.
- Opt-in `MEMORY_LANGUAGE` (default `en`, BCP-47 primary subtag) enabling
  trimmed German recall stopwords (unioned with English, preserving negations
  and ALL-CAPS ASCII acronyms), non-date stopword-only query fallback, and
  allowlisted Chrono Time Tunnel locale parsing with mid-word, bare-meridiem,
  and short-weekday false-positive guards plus day-boundary normalization.

### Changed

- Existing configs behave as before: the default provider is `ollama`, and
  `OLLAMA_URL`, `OLLAMA_MODEL` and `OLLAMA_TIMEOUT_MS` still work as fallbacks
  (`OLLAMA_URL` and `OLLAMA_MODEL` only with the `ollama` provider). There is no
  cloud default; a cloud `LLM_URL` sends memory text off the machine.
- An unknown `LLM_PROVIDER` disables the `llm` archivist and skips LLM cluster
  labeling with a single error log instead of guessing an endpoint or failing
  per cluster.
- Aligned `sqlite-vec` to `^0.1.9` across all 5 upstream npm platforms (removing
  the obsolete root `sqlite-vec-linux-arm64` alpha override) to match the
  bundled Windows ARM64 `vec0.dll`.
- Baked `EMBEDDING_CACHE_DIR=/data/models` into `Dockerfile` and
  `docker-compose.yml` (with commented multilingual and LLM provider templates),
  and refreshed `README.md`, `docs/extended-guide.md`, and `tests/README.md`.

### Fixed

- `LocalEmbedder.init()` now sets `@huggingface/transformers` `env.cacheDir`
  alongside `options.cache_dir` so `EMBEDDING_CACHE_DIR` caches `config.json`
  and `tokenizer_config.json` in addition to ONNX weights.
- Unicode NFC normalization and `\p{L}` / `\p{Lu}` word boundaries across
  `src/lib/tag_normalizer.ts`, `NlpArchivist`, `src/lib/context_provider.ts`,
  and `scripts/retag-memories.mjs`, plus typographic quote rejection in
  `isCorruptEntityName` and German article exclusion in `NlpArchivist`.
- Removed unused `chrono-node` import in `src/index.ts` and replaced hardcoded
  version strings in `tests/transport-dual.test.ts` with a dynamic
  `package.json` read.

## [2.3.0] - 2026-12-09

### Added

- **Configurable Embedding Model & Re-embedding (`EMBEDDING_MODEL`, `npm run reembed`):**
  - `EMBEDDING_MODEL` selects any 384-dimensional `transformers.js` model (e.g. `Xenova/paraphrase-multilingual-MiniLM-L12-v2` for non-English memories), plus optional `EMBEDDING_DTYPE` and `EMBEDDING_CACHE_DIR`. Defaults are unchanged.
  - Models returning a mismatched vector dimension fail with an explicit error (`EmbeddingDimensionError`).
  - New additive `embedding_metadata` table records which model produced stored vectors and warns at startup when `EMBEDDING_MODEL` differs.
  - `npm run reembed` (dry-run by default; `--apply` requires a new backup path) recomputes all memory and entity vectors and swaps them atomically. See [Changing the embedding model](docs/extended-guide.md#changing-the-embedding-model).
- **Stateless Streamable HTTP (`/mcp`) & Bearer Auth Hardening (`src/server/auth.ts`, `src/server/sse.ts`):**
  - Switched `/mcp` to stateless JSON mode (`sessionIdGenerator: undefined`, `enableJsonResponse: true`) so clients survive container restarts and idle periods without stale-session `404` errors (`GET`/`DELETE /mcp` return `405 Allow: POST`).
  - Added `MCP_AUTH_KEY_FILE`, `MCP_AUTH_KEY`, and `MCP_AUTH_MODE=required|optional|disabled` with SHA-256 `timingSafeEqual`, `WWW-Authenticate: Bearer`, Host-header DNS-rebinding guard (`MEMORY_MCP_ALLOWED_HOSTS` -> `421`), and bounded JSON body limits (`MCP_MAX_BODY_BYTES`, default `4 MiB` -> `413`).
  - Added `MCP_ENABLE_LEGACY_SSE=true|false` toggle (returns `410 Gone` when retired) and accepted `MCP_TRANSPORT=http|streamable-http|sse` plus `--http` / `--streamable-http` CLI flags.
  - Upstream defaults remain backward-compatible (`MCP_AUTH_MODE` defaults to `disabled` when no key is configured, `required` when a key is provided).
- **Configurable Tool Surface Profiles (`src/tools/profiles.ts`):**
  - Added `MCP_TOOL_PROFILE=full|core-with-tasks|core-minimal` (upstream default `full` for OSS compatibility; `core-minimal` exposes 13 high-signal memory + graph tools) with per-group `ENABLE_*_TOOL` overrides.
- **30-Day Runtime Changelog TTL (`CHANGELOG_TTL_DAYS`):**
  - Routine `change-log` memories stay searchable for 30 days by default (`CHANGELOG_TTL_DAYS=30`, `0` disables) and are automatically suppressed from default `recall` afterward without deleting data; pass `include_changelogs: true`, `include_outdated: true`, or an explicit date range to search historical changelogs.
- **Scheduled Unused-Conversation Pruning (`CONVERSATION_TTL_DAYS`):**
  - Automatically prunes taskless `conversations` rows older than `CONVERSATION_TTL_DAYS` (default `7`, `0` disables) on server startup and every 24 hours without affecting conversations linked to tasks.
- **Tag Normalization, Observation Provenance & Offline Hygiene CLI (`src/lib/tag_normalizer.ts`, `src/db/schema.ts`, `scripts/retag-memories.mjs`):**
  - Shared tag and entity sanitizer (`isCorruptEntityName`, `sanitizeExtractedEntity`) preserving valid names (`Kepler's`, `O'Reilly`, `C++`, `C#`, `.NET`, `Buffer: ...`, `Shader: ...`) while stripping NLP junk; respects caller-supplied tags (`>= 3` valid tags skip auto-tags, with `change-log` exemption).
  - Added `entity_observations.auto_generated`, `memory_observations(memory_id, observation_id)` provenance junction table, and missing graph indexes (`idx_relations_target`, `idx_entity_observations_entity`, `idx_entities_type_importance`) with idempotent legacy JSON observation migration and `PRAGMA foreign_keys = OFF` + `PRAGMA legacy_alter_table = ON` safety around `relations` table rebuild.
  - Offline idempotent migration CLI supporting `--dry-run`, `--checkpoint-only` (targeted LLM batching with mandatory PII/secret skip filter), `--apply`, vector backfill, and curated-entity-safe graph pruning.

### Fixed

- **Hardened `NlpArchivist`, `LlmArchivist`, and `WorkerArchivist` (`src/lib/archivist.ts`, `src/lib/worker.ts`):**
  - Preserved `ARCHIVIST_STRATEGY='nlp'` default while pre-stripping code blocks/URLs/paths, fixing hyphenated/uppercase project extraction and sub-span shadowing, enforcing single-clause + negation gates, and suppressing `"Project is"` junk.
  - `LlmArchivist`: added `AbortSignal.timeout`, configurable `OLLAMA_MODEL`, `memory_observations` provenance, `resolvedEntityMap` canonicalization, and pre-validation of both relation endpoints before creating stubs.
  - `WorkerArchivist`: falls back to in-thread archivist on `:memory:` DBs, bounds worker respawns, unrefs idle workers, exposes `close()`, and serializes worker tasks.
- **Entity resolution & graph mutation hardening (`src/lib/entity_resolution.ts`, `src/tools/graph_ops.ts`, `src/tools/core.ts`):**
  - Prevented false heuristic merges (`Context`/`Content`, `Transaction`/`Translation`, `BufferA`/`BufferB`, `Peter`/`Peters`, `Hans`/`Hansen`, `Window`/`Windows`) while preserving possessives, German genitive/plural variants, and alias resolution.
  - `mergeEntities` preserves `memory_observations` links during observation deduplication; `create_entity`/`update_entity` upgrade `'Unknown'` stubs, maintain `vec_entities`, and route delete/update lookups through canonical `findEntity`.
  - `handleForget` garbage-collects unreferenced `auto_generated = 1` observations before entity GC and guards `vec_items`/`vec_entities` deletes.
- **Graph surfaces, lifecycle & SQL bug fixes:**
  - `src/index.ts`: Fixed `memory://todos` SQL crash (`status = 'completed'`, removed nonexistent `completed_at`) and literal `\n` escapes in `memory://tasks` and `memory://todos`.
  - `src/tools/graph_reader.ts`: Fixed `id` vs `rowid` FTS5 join bug, escaped quotes/LIKE wildcards/Mermaid labels, and unified canonical graph reads.
  - `src/lib/context_provider.ts`: Replaced no-op `GROUP BY ... COUNT(*) DESC` relation query with clean-entity-filtered ranking.
  - `extensions/soul_maintenance.js`: Filtered to `lifecycle_state = 'active'` and removed destructive `0.10` baseline overwrites and double-decay against `scoring.ts`.
  - `src/tools/task_handlers.ts`: `complete_todo` embeds completed-task memories via `handleRememberFact`.
  - `src/tools/cli.ts`: Fixed unquoted `cli remember` splitting prose into single-word memories.
  - `src/lib/clustering.ts`: Guarded zero-norm vectors in `cosineDistance` against `0/0 = NaN`.
  - `src/lib/embeddings.ts`, `src/db/client.ts`, `src/index.ts`: Added single-flight `LocalEmbedder.init()` mutex, `PRAGMA busy_timeout = 5000`, `PRAGMA journal_mode = WAL`, wired `ENABLE_PASSIVE_DECAY` in `scoring.ts`, and added `SIGTERM`/`SIGINT` graceful shutdown with `PRAGMA wal_checkpoint(TRUNCATE)`.
  - `src/server/sse.ts`: Removed `?token=` query-param auth and wildcard CORS; fixed `serverInstance.close()` leak on legacy SSE disconnect.

## [2.2.0] - 2026-12-02

### Added

- Entity aliases: `update_entity` keeps the old name as an alias on rename, accepts
  `merge: true` to merge an entity into an existing one (observations, relations,
  memory links and aliases move over), and `add_aliases` / `remove_aliases` for
  names no rule can catch (`k8s` → `Kubernetes`). New additive `entity_aliases` table.
- Rule-based entity matching for automatic extraction: normalized names (case,
  trailing punctuation), an ending rule for possessive, genitive and plural forms
  (`Kepler's`, `Keplers`, `Klausuren`), and a restricted typo rule for long
  single-word names of the same type (`ENTITY_FUZZY_MATCH=0` disables it).
  See [Entity matching](README.md#entity-matching).

### Fixed

- Entity matching no longer merges unrelated short names (`AWS` → `Age`,
  `GCP` → `Gap`); replaces the unrestricted Levenshtein ≤ 2 match (PR #11 by @tabuto).
- Renaming an entity whose relations are linked to memories no longer fails with
  `FOREIGN KEY constraint failed` (PR #11 by @tabuto).
- `create_relation` and both archivists link relations to the matched entity
  instead of creating case or variant duplicates, and skip self-relations.
- The worker database connection now enforces foreign keys.

### Changed

- Normalized entity lookups use an expression index (`idx_entities_name_norm`)
  instead of scanning all entities.

## [2.1.1] - 2026-09-14

### Fixed

- Added dual-transport support for modern **Streamable HTTP** (MCP 2025-03 standard used by Google Antigravity, Claude Code, and Cursor) alongside legacy SSE transport.
- Fixed connection failure (`session not found: unspecified`) when Streamable HTTP clients send `POST /sse` handshake with JSON-RPC `initialize`.
- Added CORS headers `Mcp-Session-Id` and `Last-Event-ID` with `Access-Control-Expose-Headers: Mcp-Session-Id` for browser and cross-origin agent clients.
- Added session routing for `DELETE` (clean session termination) and standalone SSE notification streams via `GET` with `Mcp-Session-Id`.
- Maintained 100% backward compatibility for legacy `GET /sse` and `POST /messages?sessionId=...` clients.

## [2.1.0] - 2026-08-26

### Added

- Added opt-in native SSE / HTTP server transport (`--transport sse` / `--sse` or `MCP_TRANSPORT=sse`) powered by Node.js standard library `node:http` and `SSEServerTransport`.
- Added configurable port (`--port <number>` / `PORT`), host (`--host <ip>` / `HOST`), and timing-safe Bearer / query token authentication (`--token <token>` / `MCP_AUTH_TOKEN`).
- Added `/health` endpoint and automatic 25s SSE keep-alive heartbeat for NAT/reverse-proxy resilience.
- Added official `Dockerfile` and `docker-compose.yml` for zero-dependency containerized deployments.
- Added support for remote multi-client connections over LAN, Tailscale HTTPS, and Caddy reverse proxies with single-writer SQLite WAL concurrency.

### Changed

- Stdio transport remains the default mode when no transport arguments are passed, preserving 100% backward compatibility for all existing standard MCP configurations.

## [2.0.1] - 2026-07-29

### Fixed

- Prevented asynchronous LLM enrichment from creating orphan generated
  entities or relations after their source memory is forgotten. Post-embedding
  graph writes now recheck and attach provenance inside an immediate
  transaction.
- Explicitly creating an existing generated entity or relation now marks it as
  manually maintained, so forgetting the originating memory does not delete
  deliberately preserved graph knowledge.

### Added

- Added regression coverage for LLM enrichment racing with `forget` and for
  manual reaffirmation of generated graph knowledge.
- Added Node.js 22 GitHub Actions gates on Linux, Windows, and macOS.

## [2.0.0] - 2026-07-28

### Breaking changes

- Raised the minimum Node.js version to 22. Node.js 18 and 20 are already
  end-of-life and no longer receive upstream security fixes.
- Recall no longer raises stored importance, increments passive access count,
  or refreshes the decay anchor. Agents that relied on recall-driven
  consolidation must call `reinforce_memory` after confirmed use or correction.
- `MEMORY_SEMANTIC_WEIGHT` now controls overall retrieval relevance versus
  decayed importance, rather than selecting vector versus keyword scoring.

### Added

- Explicit, auditable `reinforce_memory` feedback with `used`, `important`,
  `irrelevant`, `incorrect`, `outdated`, and `restore` signals.
- Default suppression of outdated and incorrect memories, with
  `include_outdated=true` for explicit history searches.
- A dry-run-first importance normalization command that requires and verifies a
  SQLite backup before applying changes.
- A real stdio MCP smoke/probe command that verifies recall, reinforcement,
  cleanup, and lifecycle-preserving recall behavior.
- Additive `memory_recall_exposures` telemetry containing normalized query
  hashes rather than raw queries. The primary key deduplicates each
  memory/query/UTC-day exposure and cascades cleanup when a memory is forgotten.
- Native Windows ARM64 semantic search through a checksum-verified
  `sqlite-vec` v0.1.9 DLL, upstream licenses, provenance, and a reproducible MSVC
  build script.
- Authoritative isolated tests for scoring, lifecycle migration, privacy and
  provenance, MCP contracts, packaging, normalization, and vector integration.

### Changed

- Moved local embeddings to the maintained `@huggingface/transformers` package.
- Updated the source/runtime dependency resolution to
  `@huggingface/transformers` 4.2.0, ONNX Runtime 1.27.0, Sharp 0.35.3, and
  adm-zip 0.6.0.
- Changed the default relevance weight from `0.7` to `0.9`, limiting decayed
  importance to a mild 10% ranking contribution unless explicitly configured.
- Recall now merges semantic vector and FTS5 candidates instead of allowing one
  search path to suppress the other.
- Ranking uses bounded cosine similarity, reciprocal-rank evidence, whole-token
  coverage, proportional tag matching, time-decayed importance, relevance
  thresholds, and near-duplicate removal.
- `MEMORY_SEMANTIC_WEIGHT` remains backward compatible but now controls
  retrieval relevance versus importance rather than vector versus keyword
  search.
- Historical `access_count` no longer reinforces or stabilizes memories.
  Recall instead records bounded familiarity telemetry without changing
  importance, explicit reinforcement, lifecycle state, or decay timestamps.
- Recent distinct recall exposures contribute a saturating familiarity boost
  only after relevance gating. Defaults are a 30-day window, saturation at
  five exposures, and a maximum `0.03` headroom contribution; the hard
  configurable cap is `0.05`.
- Positive reinforcement is capped, cooldown-protected, and subject to
  diminishing returns. Database triggers cap importance writes to `0..1`.
- Memory writes now wait for embedding and archivist acknowledgement, including
  worker mode, before reporting success.
- Default context, recent-memory, clustering, and consolidation paths ignore
  memories explicitly marked outdated or incorrect.
- The official Soul Maintenance extension ships as runtime-loadable ESM
  JavaScript and uses explicit reinforcement rather than passive recall count.
- Agent prompts and operational documentation now describe actual initialization,
  WSL environment, privacy, scoring, lifecycle, extension, and packaging
  behavior.
- Split the landing documentation into a concise release-aware `README.md` and
  a packaged `docs/extended-guide.md` covering full configuration, scoring,
  migration, tools, operations, and platform details.

### Fixed

- Generic high-importance identity memories no longer bypass retrieval
  relevance or crowd specific recall results.
- Cosine distance is mapped across its full documented range and all final
  scores remain bounded.
- Compound identifiers such as `MEMORY_SEMANTIC_WEIGHT` contribute meaningful
  component tokens without substring false positives.
- `forget` cancels or removes derived auto-generated graph data without deleting
  manually maintained entities.
- MCP CLI task mutations return one valid protocol result instead of duplicate
  or malformed responses.
- FTS schema migrations backfill existing memories.
- Arbitrary local extensions and development-only artifacts are excluded from
  the npm package.

### Privacy and provenance

- Automatic graph entities and relations record provenance so memory deletion
  removes only generated knowledge.
- Optional LLM data flow is documented as crossing the configured
  `OLLAMA_URL` boundary; local storage and model-download behavior are stated
  explicitly.

### Migration notes

- Back up `MEMORY_DB_PATH` before upgrading.
- Existing databases automatically gain explicit reinforcement, lifecycle, and
  provenance fields plus the additive `memory_recall_exposures` table.
  Historical importance values are clamped to `0..1`; existing memory rows are
  not rewritten for familiarity.
- Installations affected by passive-access popularity can preview
  `npm run normalize:importance -- --db <path>` and apply only with explicit
  `--apply --backup <new-path>` arguments.
- WSL users should place scoring variables inside the Linux command environment;
  Windows-side MCP environment entries may not reach the Linux process.
[Unreleased]: https://github.com/Beledarian/mcp-local-memory/compare/v2.5.0...HEAD
[2.5.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/Beledarian/mcp-local-memory/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/Beledarian/mcp-local-memory/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/Beledarian/mcp-local-memory/compare/v1.1.0...v2.0.0
