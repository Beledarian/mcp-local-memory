# Test layout

`tests/*.test.ts` are the authoritative release tests run by `npm test` (via `scripts/run-tests.mjs`).
Every test uses assertions, isolated in-memory (`createTestDb()`) or temporary databases, neutral fixtures, and non-zero exit codes on failure.

Test modules:

- `archivist-hygiene.test.ts` — Tag sanitization, changelog TTL, archivist precision gates, and tool profiles.
- `embedding-model.test.ts`: Configurable `EMBEDDING_MODEL`, `EMBEDDING_CACHE_DIR` (`env.cacheDir`), dimension guard, `embedding_metadata` mismatch detection, and atomic `reembed`.
- `embedding-provider.test.ts`: Remote `ollama` (`/api/embed`) and `openai` (`/v1/embeddings`) embedding providers, URL/key isolation, strict validation, overflow-safe L2 normalization, zero-vector rejection, timeouts, provider-aware metadata/reembed, and `retag-memories` fail-closed mismatch check.
- `entity-resolution.test.ts` — Canonical entity resolution, aliases, fuzzy/ending rules, and merges.
- `graph-entity-matching.test.ts` — Manual entity creation, case normalization, and rename cascades.
- `graph-surfaces.test.ts` — `read_graph` (alias lookup, provenance-first memories, BFS depth, Mermaid safety, Trap B/C), `context_provider` (ranking, neutral User/Agent lookup, Trap B/C, whole-word matching), and `clustering` (memory-only default, determinism, zero-norm safety).
- `llm-provider.test.ts`: Switchable `ollama`/`openai` LLM provider config, JSON extraction, retries, timeouts, and original-language prompts.
- `mcp-contract.test.ts` — End-to-end stdio MCP protocol contract (tools, resources, validation, CLI mutations).
- `normalize-importance.test.ts` — Importance clamping and normalization maintenance script.
- `packaging.test.ts` — Publish allowlist and package metadata checks.
- `privacy.test.ts` — `forget` provenance garbage collection and concurrent enrichment cancellation.
- `schema.test.ts` — Schema migrations, FTS backfill, and foreign-key cascade safety.
- `scoring.test.ts` — Recall ranking, bounded familiarity, reinforcement, and lifecycle states.
- `soul-maintenance.test.ts` — Extension baseline preservation and lifecycle filtering.
- `temporal-locale.test.ts`: `MEMORY_LANGUAGE` BCP-47 resolution, allowlisted Chrono Time Tunnel locales, false-positive guards, and day-boundary normalization.
- `transport-dual.test.ts` — Streamable HTTP (`/mcp`), auth hardening, host guard, and legacy SSE toggle.
- `vector-integration.test.ts` — `sqlite-vec` / FTS fallback integration.

Additional checks:

- `npm run test:cli` verifies the built-in CLI workflow.
- `npm run audit:recall` runs a live ranking diagnostic against the configured
  database; it is intentionally not part of the isolated release suite.
- `npm run smoke:mcp -- --db <path>` starts the compiled stdio server, writes a
  temporary sentinel, proves recall preserves lifecycle fields while recording
  bounded familiarity, proves explicit reinforcement is durable, and removes
  the sentinel.
- Add `--probe-only --probe-query "<query>"` for a lifecycle-preserving live
  ranking probe. It can write deduplicated familiarity telemetry.
- `npm pack --dry-run --json` runs `prepack`, shows the exact publish allowlist,
  and should include the prompt docs, the official extension, and the
  checksum-verified Windows ARM64 DLL while excluding arbitrary local
  extensions.
