import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

export function openDatabase(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // secure_delete: deleted rows are overwritten with zeros instead of lingering in free pages ("forget this").
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;");
  if (path !== ":memory:" && existsSync(path)) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // permissions are best effort (no-op on some platforms)
    }
  }
  return db;
}

/**
 * Applies numbered SQL migrations (0001_name.sql, ...) in order.
 * An applied migration must never change: its checksum is verified on every start.
 */
export function migrate(db: Db, dir: string): string[] {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const applied: string[] = [];
  const known = new Map<string, string>();
  for (const row of db.prepare("SELECT version, checksum FROM schema_migrations").all()) {
    known.set(String(row.version), String(row.checksum));
  }
  for (const file of files) {
    // Line endings and a byte-order mark depend on the checkout (Windows vs Linux), not on the migration:
    // normalise them so a database moved between machines still starts.
    const sql = readFileSync(join(dir, file), "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const previous = known.get(file);
    if (previous !== undefined) {
      if (previous !== checksum) throw new Error(`Migration ${file} was modified after being applied`);
      continue;
    }
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)").run(
        file,
        checksum,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    applied.push(file);
  }
  return applied;
}
