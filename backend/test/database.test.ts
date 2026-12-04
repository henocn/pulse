import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrate, openDatabase } from "../src/db/database.ts";
import { MIGRATIONS } from "./helpers.ts";

test("applies the real migrations once and is idempotent", () => {
  const db = openDatabase(":memory:");
  const first = migrate(db, MIGRATIONS);
  assert.ok(first.length >= 1);
  assert.deepEqual(migrate(db, MIGRATIONS), []);
});

test("the schema is single-user: no user_id column anywhere", () => {
  const db = openDatabase(":memory:");
  migrate(db, MIGRATIONS);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
    assert.ok(!cols.some((c) => c.name === "user_id"), `${name} has a user_id column`);
  }
});

test("migration 0002 drops the phone column and keeps the people", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-mig-"));
  try {
    const db = openDatabase(":memory:");
    copyFileSync(join(MIGRATIONS, "0001_init.sql"), join(dir, "0001_init.sql"));
    migrate(db, dir);
    db.prepare("INSERT INTO people (name, phone, created_at) VALUES ('enc1:x', 'enc1:y', '2026-01-01')").run();
    assert.ok(migrate(db, MIGRATIONS).includes("0002_drop_people_phone.sql"));
    const cols = (db.prepare("PRAGMA table_info(people)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!cols.includes("phone"));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM people").get() as { n: number }).n, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to start when an applied migration was edited", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-mig-"));
  try {
    writeFileSync(join(dir, "0001_a.sql"), "CREATE TABLE a (id INTEGER);");
    const db = openDatabase(":memory:");
    migrate(db, dir);
    writeFileSync(join(dir, "0001_a.sql"), "CREATE TABLE a (id INTEGER, extra TEXT);");
    assert.throws(() => migrate(db, dir), /modified/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the checksum ignores line endings (a database moved between Windows and Linux still starts)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-mig-"));
  try {
    writeFileSync(join(dir, "0001_a.sql"), "CREATE TABLE a (\r\n  id INTEGER\r\n);\r\n");
    const db = openDatabase(":memory:");
    migrate(db, dir);
    writeFileSync(join(dir, "0001_a.sql"), "CREATE TABLE a (\n  id INTEGER\n);\n");
    assert.deepEqual(migrate(db, dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing migration is rolled back", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-mig-"));
  try {
    writeFileSync(join(dir, "0001_bad.sql"), "CREATE TABLE ok (id INTEGER); CREATE TABLE ok (id INTEGER);");
    const db = openDatabase(":memory:");
    assert.throws(() => migrate(db, dir));
    const t = db.prepare("SELECT name FROM sqlite_master WHERE name = 'ok'").all();
    assert.equal(t.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
