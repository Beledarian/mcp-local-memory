#!/usr/bin/env node

// Re-embeds every memory and entity with the configured embedding model.
// Dry-run by default; --apply requires a non-existing --backup path.
// Requires a build (`npm run build`): it reuses the server's database and
// embedding code from dist/.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const distUrl = (...segments) => pathToFileURL(path.join(distDir, ...segments)).href;

function usage() {
  return (
    "Usage: npm run reembed -- --db <memory.db> [--provider <transformers|ollama|openai>] " +
    "[--model <model-id>] [--apply --backup <backup.db>]\n" +
    "Defaults come from EMBEDDING_PROVIDER (transformers), EMBEDDING_MODEL, EMBEDDING_URL, " +
    "EMBEDDING_API_KEY, EMBEDDING_TIMEOUT_MS, EMBEDDING_DTYPE, and EMBEDDING_CACHE_DIR. " +
    "Stop the MCP server first."
  );
}

function parseArgs(argv) {
  const options = {
    apply: false,
    backup: undefined,
    db: undefined,
    provider: undefined,
    model: undefined,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--db") options.db = argv[++index];
    else if (arg === "--backup") options.backup = argv[++index];
    else if (arg === "--provider") options.provider = argv[++index];
    else if (arg === "--model") options.model = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    } else throw new Error(`Unknown or incomplete argument: ${arg}\n${usage()}`);
  }
  if (!options.db) throw new Error(usage());
  if (options.apply && !options.backup) {
    throw new Error("--apply requires an explicit --backup path.");
  }
  return options;
}

function verifyBackup(backupPath, expectedMemories) {
  const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
  try {
    const integrity = backup.pragma("integrity_check", { simple: true });
    const count = backup.prepare("SELECT COUNT(*) FROM memories").pluck().get();
    if (integrity !== "ok" || count !== expectedMemories) {
      throw new Error(`Backup verification failed: integrity=${integrity}, memories=${count}`);
    }
  } finally {
    backup.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(distDir, "lib", "reembed.js"))) {
    throw new Error("dist/ not found: run `npm run build` first.");
  }
  const dbPath = path.resolve(options.db);
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);

  const { createEmbedder, getEmbeddingConfig } = await import(distUrl("lib", "embeddings.js"));
  const { describeEndpoint } = await import(distUrl("lib", "llm.js"));
  const { planReembed, reembedDatabase } = await import(distUrl("lib", "reembed.js"));

  const env = {
    ...process.env,
    ...(options.provider ? { EMBEDDING_PROVIDER: options.provider } : {}),
    ...(options.model ? { EMBEDDING_MODEL: options.model } : {}),
  };
  const config = getEmbeddingConfig(env);
  const isUpToDate = (plan) =>
    plan.storedModel === config.model &&
    (plan.storedProvider ?? "transformers") === config.provider;
  const endpointField = config.url ? { endpoint: describeEndpoint(config.url) } : {};

  if (!options.apply) {
    // Keep dry-run strictly read-only so no schema migrations or sidecar files are created.
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const plan = planReembed(db, config.model, config.provider);
      console.log(JSON.stringify({
        mode: "dry-run",
        database: dbPath,
        ...endpointField,
        ...plan,
        upToDate: isUpToDate(plan),
      }, null, 2));
      return;
    } finally {
      db.close();
    }
  }

  const backupPath = path.resolve(options.backup);
  if (backupPath === dbPath) throw new Error("Backup path must differ from the live database path.");
  if (fs.existsSync(backupPath)) throw new Error(`Refusing to overwrite existing backup: ${backupPath}`);

  const { getDb } = await import(distUrl("db", "client.js"));
  const { initSchema } = await import(distUrl("db", "schema.js"));

  const db = getDb(dbPath);
  db.pragma("busy_timeout = 10000");

  try {
    try {
      db.prepare("SELECT vec_version()").get();
    } catch (error) {
      throw new Error(
        `sqlite-vec extension is unavailable (${error instanceof Error ? error.message : String(error)}); ` +
        "refusing to re-embed without vector table support.",
      );
    }

    const plan = planReembed(db, config.model, config.provider);
    const preview = {
      mode: "apply",
      database: dbPath,
      ...endpointField,
      ...plan,
      upToDate: isUpToDate(plan),
    };

    // Back up and verify the database before running any schema migrations.
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    const backupMetadata = await db.backup(backupPath);
    verifyBackup(backupPath, plan.memories);

    initSchema(db); // additive migrations, same as a server start

    const embedder = createEmbedder(config);
    let lastReport = 0;
    const result = await reembedDatabase(
      db,
      config.model,
      (text) => embedder.embed(text),
      (done, total) => {
        if (done === total || Date.now() - lastReport > 2000) {
          lastReport = Date.now();
          console.error(`[reembed] ${done}/${total}`);
        }
      },
      config.provider,
    );

    console.log(JSON.stringify({
      ...preview,
      backup: { path: backupPath, pages: backupMetadata.totalPages, integrity: "ok" },
      result,
    }, null, 2));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
