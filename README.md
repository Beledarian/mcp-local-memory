# Local Memory MCP Server

A local-first MCP server that gives AI agents shared, durable memory through
hybrid semantic search, SQLite FTS5, and a knowledge graph—without Docker or a
required cloud service.

![Local Memory MCP demo](docs/image.png)

## Why use it?

- **Shared across agents:** one SQLite database can serve Codex, Claude,
  desktop clients, IDE integrations, and custom MCP clients.
- **Hybrid recall:** when `sqlite-vec` is available, local
  embeddings (`all-MiniLM-L6-v2` by default, or a multilingual model via
  `EMBEDDING_MODEL`) and FTS5 keyword evidence are merged. FTS remains
  available as the explicit fallback.
- **Temporal recall:** search natural-language periods such as `yesterday`,
  `last week`, or `March 2026` (set `MEMORY_LANGUAGE` for non-English temporal
  expressions such as `gestern`, `letzte Woche`, or `am 10. März 2026` with
  `MEMORY_LANGUAGE=de`), or pass an explicit ISO `startDate` and `endDate`.
- **Adaptive ranking:** relevance, time-decayed importance, tags, and bounded
  recent familiarity work together without rewriting importance on every
  recall.
- **Auditable lifecycle:** memories can be reinforced, marked outdated or
  incorrect, restored, exported, or forgotten.
- **Structured context:** entities, relations, observations, conversations,
  tasks, and todos live beside free-form memories.
- **Local by default:** memory data stays in your configured SQLite file.
  Optional LLM features send input only to the LLM endpoint you configure
  (`LLM_URL` or `OLLAMA_URL`, a local server by default). A cloud endpoint
  sends memory text off your machine.

For every option and tool, see the
[extended guide](docs/extended-guide.md).

## Requirements

- Node.js 22 or newer on a supported LTS release.
- Python and C++ build tools when `better-sqlite3` has no matching prebuild.
- Windows users can install **Desktop development with C++** through Visual
  Studio Build Tools.

Windows ARM64 semantic search is supported by a bundled, checksum-verified
`sqlite-vec` v0.1.9 DLL. WSL2 remains a supported alternative.

## Quick start

Add the published package to an MCP client:

```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "@beledarian/mcp-local-memory@2"],
      "env": {
        "ARCHIVIST_STRATEGY": "nlp"
      }
    }
  }
}
```

The default database is `~/.memory/memory.db`. The first semantic recall may
download the local embedding model.

Global installation provides both `memory` and `mcp-local-memory`:

```bash
npm install -g @beledarian/mcp-local-memory@2
memory --help
```

From source:

```bash
git clone https://github.com/Beledarian/mcp-local-memory.git
cd mcp-local-memory
npm install
npm run build
npm start
```

See the [Codex + WSL2 setup](docs/extended-guide.md#codex--wsl2) when the
database or server runs inside Linux.

## Remote Server & Docker Deployment (Streamable HTTP)

`mcp-local-memory` supports native stateless **Streamable HTTP (`POST /mcp`)** for centralized setups across multiple workstations, laptops, Tailnets, or VPS instances:

```bash
# Recommended: stateless Streamable HTTP (/mcp) with hardened Bearer auth (>= 24 chars);
# MCP_TRANSPORT=http retires legacy /sse by default (returning 410 Gone):
MCP_TRANSPORT=http MCP_AUTH_KEY_FILE=/run/secrets/mcp-memory/auth-key \
  MEMORY_MCP_ALLOWED_HOSTS=localhost:8320,your-server.ts.net:8320 \
  node dist/index.js --port 8320

# Quick local setup (or use MCP_AUTH_KEY; --http starts the HTTP server with
# MCP_ENABLE_LEGACY_SSE controlling whether /sse is enabled):
node dist/index.js --http --port 8320 --token "your-secret-token-at-least-24-chars"

# Or run via Docker Compose:
docker compose up -d
```

Configure your remote MCP client (`mcp_config.json`):

```json
{
  "mcpServers": {
    "memory": {
      "url": "https://your-server.ts.net:8320/mcp",
      "headers": {
        "Authorization": "Bearer your-secret-token-at-least-24-chars"
      }
    }
  }
}
```

For direct non-loopback connections, set `MEMORY_MCP_ALLOWED_HOSTS` (for example `your-server.ts.net:8320`) to allow the incoming `Host` header and avoid HTTP `421` responses, unless a reverse proxy rewrites `Host` to loopback. Deprecated legacy `/sse` remains available when needed via `--transport sse` or `MCP_ENABLE_LEGACY_SSE=true`.

## Essential configuration

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `MEMORY_DB_PATH` | `~/.memory/memory.db` | SQLite database location. |
| `MCP_TRANSPORT` | `stdio` | `stdio` (default), `http` / `streamable-http` (stateless Streamable HTTP on `POST /mcp`, retiring `/sse` by default), or `sse` (enables deprecated legacy `/sse`). |
| `PORT` / `MCP_PORT` | `8320` | HTTP port when running the Streamable HTTP or legacy SSE server. |
| `MCP_AUTH_KEY_FILE` / `MCP_AUTH_KEY` | unset | Hardened Bearer token for HTTP mode (file path recommended, at least 24 characters). Legacy `MCP_AUTH_TOKEN` / `AUTH_TOKEN` remains supported as a fallback. |
| `MEMORY_LANGUAGE` | `en` | BCP-47 language tag (primary subtag) selecting the active Chrono temporal parser locale and opt-in German recall stopwords (for example `de` or `de-DE`). |
| `ARCHIVIST_STRATEGY` | `nlp` | `passive`, `nlp`, `llm`, or a comma-separated combination. |
| `LLM_PROVIDER` | `ollama` | LLM API used by the `llm` archivist, consolidation and cluster labels: `ollama` (Ollama `/api/generate`) or `openai` (any OpenAI-compatible `/v1/chat/completions` server, such as LM Studio, llama.cpp server, vLLM, OpenRouter or OpenAI). |
| `LLM_URL` | `ollama`: `OLLAMA_URL`, else `http://localhost:11434/api/generate`; `openai`: `http://localhost:1234/v1/chat/completions` | LLM endpoint. For `openai` a base URL ending in `/v1` also works. |
| `LLM_MODEL` | `ollama`: `OLLAMA_MODEL`, else `llama3`; `openai`: `llama3` | Model name. For non-English memories choose a multilingual model. |
| `LLM_API_KEY` | unset | Sent as `Authorization: Bearer <key>` only when set. |
| `LLM_TIMEOUT_MS` | `OLLAMA_TIMEOUT_MS`, else `15000` | Request timeout; a hung LLM is aborted after this. |
| `OLLAMA_URL` | `http://localhost:11434/api/generate` | Older name for `LLM_URL`, still honoured with `LLM_PROVIDER=ollama` (ignored with `openai`). |
| `MEMORY_SEMANTIC_WEIGHT` | `0.9` | Retrieval relevance versus decayed importance. |
| `MEMORY_MIN_RELEVANCE` | `0.55` | Minimum relevance required before a candidate can be returned. |
| `MEMORY_RECALL_FAMILIARITY_MAX_BOOST` | `0.03` | Maximum temporary familiarity contribution; `0` disables future recording and scoring but does not purge existing rows. |
| `MEMORY_RECALL_FAMILIARITY_WINDOW_DAYS` | `30` | Recent exposure window. |
| `ENTITY_FUZZY_MATCH` | `1` | Typo matching for automatically extracted entity names (see [entity matching](#entity-matching)); `0` disables it. |
| `USE_WORKER` | `false` | Run archivist processing in a worker while retaining durable acknowledgement. |
| `EXTENSIONS_PATH` | unset | Directory containing opt-in JavaScript extensions. |
| `EMBEDDING_PROVIDER` | `transformers` | Embedding backend: `transformers` (default local ONNX), `ollama` (`/api/embed`), or `openai` (any OpenAI-compatible `/v1/embeddings` server). |
| `EMBEDDING_URL` | `ollama`: `http://localhost:11434/api/embed`; `openai`: `http://localhost:1234/v1/embeddings` | Endpoint for remote embedding providers (`http://` or `https://` only). Does not inherit `OLLAMA_URL` or `LLM_URL`. |
| `EMBEDDING_MODEL` | `transformers`: `Xenova/all-MiniLM-L6-v2`; `ollama`/`openai`: `all-minilm` | Embedding model name; must produce 384-dimensional vectors. See [Changing the embedding model](docs/extended-guide.md#changing-the-embedding-model). |
| `EMBEDDING_API_KEY` | unset | Sent as `Authorization: Bearer <key>` for remote embedding providers only when set. Does not inherit `LLM_API_KEY`. |
| `EMBEDDING_TIMEOUT_MS` | `15000` | Request timeout in milliseconds (`1..2147483647`) for remote embedding providers. |

> **Privacy warning:** `ARCHIVIST_STRATEGY=llm` sends the text of every saved
> memory to `LLM_URL`, and a remote `EMBEDDING_PROVIDER` sends every saved
> memory and recall query to `EMBEDDING_URL`. If either is a cloud service
> (OpenAI, OpenRouter or any remote host), your text leaves this machine and is
> stored and processed under that provider's terms. Keep both endpoints local
> if that is not acceptable.

All scoring, context, archivist, task, and extension variables are documented
in the [configuration reference](docs/extended-guide.md#configuration).

## How recall works

`recall` supports both topical and temporal questions:

- Semantic vector and FTS5 keyword candidates are retrieved independently and
  merged, so an exact term is not hidden by a semantic result.
- Natural-language dates such as `yesterday`, `last week`, and `March 2026`
  are recognized in the query. Set `MEMORY_LANGUAGE` (for example
  `MEMORY_LANGUAGE=de` for `gestern`, `letzte Woche`, or `am 10. März 2026`)
  to switch the active temporal parser locale. Explicit ISO `startDate` and
  `endDate` filters always work regardless of locale.
- Weak matches are omitted, near-duplicates are collapsed, and outdated or
  incorrect memories stay hidden unless explicitly requested.
- Relevant results are ranked using retrieval evidence, query coverage, tags,
  time-decayed importance, and a small recent-familiarity signal.
- Each returned active memory can record one familiarity exposure per
  normalized-query hash and UTC day. The contribution is temporary and bounded
  to `0.03` by default; it does not rewrite importance or refresh decay.

`reinforce_memory` provides the stronger, durable feedback path:

- `used` or `important` record positive evidence.
- `irrelevant` lowers importance.
- `incorrect` or `outdated` suppresses the memory without deleting history.
- `restore` returns a suppressed memory to active recall.

The [extended scoring guide](docs/extended-guide.md#hybrid-recall-scoring)
documents the formula, thresholds, deduplication, privacy limits, decay, and
every familiarity control.

## Entities, relations, and the graph

Free-form memories and structured knowledge complement each other:

- **Entities** represent people, projects, places, topics, or other named
  concepts. Each has a type, importance, and appendable observations.
- **Relations** are directional triples such as
  `Project A --[uses]--> SQLite`. Creating a relation also creates any missing
  endpoint as an `Unknown` entity.
- **Automatic extraction** can identify entities and relations while saving a
  fact. Use `ARCHIVIST_STRATEGY=nlp` for local extraction (best for English), `llm`
  for the configured LLM endpoint (keeps entity names in the text's language),
  or `passive` for manual graph maintenance.
- **Graph exploration** can return an overview or a centered one- or two-hop
  neighborhood with entity observations, relations, and related memories.
- **Graph maintenance** supports renaming, merging, or deleting entities,
  managing aliases, removing exact observations, and deleting individual
  relations. Entity renames update connected relations.
- **Clustering** groups semantically related active memories into topic
  overviews when embeddings are available (set `CLUSTER_INCLUDE_ENTITIES=true`
  to include entities).

### Entity matching

When a name is mentioned again, it is matched to an existing entity in this
order (first hit wins):

1. **Exact name.**
2. **Normalized name**: case-insensitive, trailing `- : ; . , ! ?` ignored
   (`credential-` = `credential`, `Yahoo` = `Yahoo!`). Names are stored as given.
3. **Alias**: names recorded by a rename or merge, or added with `add_aliases`
   (`k8s` → `Kubernetes`). Your own decisions win over the rules below.
4. **Ending rule** *(automatic extraction only)*: names that differ by one
   ending `'s ’s ' s es en n` (Kepler = Keplers = Kepler's, Klausur = Klausuren).
   The base needs 4+ letters; acronyms only take a lowercase `s` (API = APIs,
   but HTTP ≠ HTTPS). Types must be compatible (`Unknown`, `Concept` and
   `Entity` count as generic); `n`/`en` need equal types.
5. **Fuzzy rule** *(automatic extraction only; `ENTITY_FUZZY_MATCH=0` disables
   it)*: single-word names of the same type (never `Person`) that share their
   first three letters; 1 edit allowed from 7 letters, 2 edits from 11
   (Postgres = Postgras).

Manual `create_entity` and `create_relation` only use rules 1–3, so they never
merge on a guess. If a merge is wrong or missing, fix it with `update_entity`:

- `new_name` renames and keeps the old name as an alias;
- `new_name` + `merge: true` merges into an existing entity (observations,
  relations and memory links move over; the old name becomes an alias);
- `add_aliases` / `remove_aliases` manage alternative names.

The rules apply to new mentions only; existing duplicates stay until merged.
Case-insensitive matching folds ASCII letters only (`Über` ≠ `über`).

Use `recall` for ranked free-form retrieval and `read_graph` when connections
between named concepts matter. They are complementary views of the same local
knowledge base.

## MCP surface

| Area | Tools and resources |
| :--- | :--- |
| Memory | `remember_fact`, `remember_facts`, `recall`, `reinforce_memory`, `list_recent_memories`, `forget`, `export_memories` |
| Graph | `create_entity`, `update_entity`, `delete_entity`, `create_relation`, `delete_relation`, `delete_observation`, `read_graph`, `cluster_memories` |
| Conversations | `init_conversation`, `add_task`, `update_task_status`, `list_tasks`, `delete_task` |
| Todos | `add_todo`, `complete_todo`, `list_todos` |
| Optional extraction | `consolidate_context` when `ENABLE_CONSOLIDATE_TOOL=true` |
| Resources | `memory://current-context`, `memory://turn-context`, task and todo resources |

### Tool Profiles & Server Configuration (`v2.3.0+`)

- **`MCP_TOOL_PROFILE`**: `full` *(default, 24 tools — preserves all tools for existing clients)*, `core-with-tasks` *(18 tools — hides legacy `todos`, `cli`, `export_memories`, `cluster_memories`)*, or `core-minimal` *(13 tools — core memory + knowledge graph only)*. Fine-tune individual groups with `ENABLE_GRAPH_WRITE_TOOLS`, `ENABLE_TASK_TOOLS`, `ENABLE_TODO_TOOLS`, `ENABLE_CLI_TOOL`, `ENABLE_EXPORT_TOOL`, `ENABLE_CLUSTER_TOOL`, and `ENABLE_CONSOLIDATE_TOOL`.
- **Streamable HTTP & Bearer Auth**: Set `MCP_TRANSPORT=http` (or `--http`) for stateless JSON Streamable HTTP on `POST /mcp` (`GET`/`DELETE /mcp` return `405`). Configure `MCP_AUTH_KEY_FILE` (recommended) or `MCP_AUTH_KEY` (`>= 24` chars) with `MCP_AUTH_MODE=required|optional|disabled`, `MEMORY_MCP_ALLOWED_HOSTS` (DNS-rebinding guard), and `MCP_ENABLE_LEGACY_SSE=true|false` (`410 Gone` when retired).
- **Retention & Hygiene**:
  - `CHANGELOG_TTL_DAYS` *(default `30`, `0` disables)*: routine `change-log` memories stay searchable for 30 days and are suppressed from default `recall` afterward (pass `include_changelogs: true`, `include_outdated: true`, or an explicit date range to query older changelogs).
  - `CONVERSATION_TTL_DAYS` *(default `7`, `0` disables)*: automatically prunes unused taskless conversations on startup and every 24h.
  - `MEMORY_MAX_TAGS` *(default `8`)*, `MEMORY_MAX_AUTO_ENTITIES` *(default `5`)*, `EXTRACT_COMPLEX_CONCEPTS=false`, `EXTRACT_TRAIT_ADJECTIVES=false`.

See the [complete tool reference](docs/extended-guide.md#tools-for-agents) for
arguments and lifecycle behavior.

## Upgrading safely

When upgrading from 1.x:

- move to Node.js 22;
- back up `MEMORY_DB_PATH`;
- expect automatic additive schema migration;
- note that `MEMORY_SEMANTIC_WEIGHT` now means relevance versus importance;
- recall no longer raises importance or refreshes decay;
- run importance normalization only if you want to reset historical passive
  popularity.

The project does not claim crash-proof, zero-loss migration under every
interruption scenario, so a verified backup remains the safety boundary.

Older releases passively increased `importance` and `access_count` during
recall. Preview normalization before changing anything:

```bash
npm run normalize:importance -- --db ~/.memory/memory.db
```

Applying normalization is optional and requires an explicit, non-existing
backup path. See the
[migration and normalization guide](docs/extended-guide.md#one-time-importance-normalization).

## Documentation

- [Extended installation, configuration, and operations](docs/extended-guide.md)
- [Short agent instructions](docs/example_instructions.md)
- [Comprehensive agent prompt](docs/detailed_prompt.md)
- [Changelog](CHANGELOG.md)
- [Test and smoke-probe guide](tests/README.md)
- [Windows ARM64 sqlite-vec provenance](vendor/sqlite-vec/README.md)

## Development

These commands require a source checkout:

```bash
npm install
npm run build
npm test
```

`npm test` covers scoring, schema migration, lifecycle and familiarity,
privacy/provenance, MCP contracts, packaging, and native vector or FTS fallback.

## License

MIT
