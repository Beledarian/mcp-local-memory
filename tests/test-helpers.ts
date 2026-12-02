import Database from "better-sqlite3";
import { initSchema } from "../src/db/schema.js";
import { levenshtein } from "../src/lib/entity_resolution.js";

export function createTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.function("levenshtein", (a: unknown, b: unknown) =>
    levenshtein(String(a), String(b)),
  );
  initSchema(db);
  return db;
}
