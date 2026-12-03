# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Configurable embedding model: `EMBEDDING_MODEL` (any 384-dimensional
  `transformers.js` model, e.g. `Xenova/paraphrase-multilingual-MiniLM-L12-v2`
  for non-English memories), `EMBEDDING_DTYPE` and `EMBEDDING_CACHE_DIR`.
  Defaults are unchanged.
- A model with the wrong vector size fails with an explicit error.
- New additive `embedding_metadata` table records which model produced the
  stored vectors; the server warns at startup when `EMBEDDING_MODEL` differs.
- `npm run reembed`: dry-run by default, `--apply` requires a new backup path;
  recomputes all memory and entity vectors and swaps them in one transaction.
  See [Changing the embedding model](docs/extended-guide.md#changing-the-embedding-model).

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
[2.2.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/Beledarian/mcp-local-memory/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/Beledarian/mcp-local-memory/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/Beledarian/mcp-local-memory/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/Beledarian/mcp-local-memory/compare/v1.1.0...v2.0.0
