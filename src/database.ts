import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Row = Record<string, unknown>;
export const now = () => new Date().toISOString();
export const json = (value: unknown) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
export const SCHEMA_ID = 1128421942;

export function lockDatabasePath(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  const gate = new DatabaseSync(path + ".lock.sqlite3", { timeout: 1000 });
  try {
    const id = Number(
      gate.prepare("PRAGMA application_id").get()!["application_id"],
    );
    const tables = gate
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    if ((id !== 0 && id !== SCHEMA_ID + 1) || (id === 0 && tables.length))
      throw new Error("Unrelated file occupies the database lock path");
    gate.exec(
      "PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS gate(id INTEGER); PRAGMA application_id=1128421943; COMMIT;",
    );
    return () => gate.close();
  } catch (error) {
    gate.close();
    throw new Error("Database is in use or its lock cannot be acquired", {
      cause: error,
    });
  }
}

export function openDatabase(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all();
    const application = db.prepare("PRAGMA application_id").get()![
      "application_id"
    ];
    if (tables.length && application !== SCHEMA_ID)
      throw new Error(
        "This is a legacy or unrelated database. Run the migration container first.",
      );
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;",
    );
    // One app process owns this database; SQLite releases the lock after a crash.
    db.exec("BEGIN EXCLUSIVE");
    if (!tables.length)
      db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
    else if (db.prepare("PRAGMA user_version").get()!["user_version"] !== 1)
      throw new Error("Unsupported database schema version");
    // Additive v1 changes also apply to installed databases. Take the queued
    // root from the persisted library, never from the incoming environment.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='library_root'").get()) {
      db.exec(`
        ALTER TABLE runs ADD COLUMN library_root TEXT;
        UPDATE runs SET library_root=(SELECT root_path FROM libraries WHERE id=runs.library_id)
          WHERE status='queued' AND source<>'import';
      `);
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='library_identity'").get())
      db.exec("ALTER TABLE runs ADD COLUMN library_identity TEXT");
    // A path alone cannot tell us which volume the operator selected. Never
    // bless the currently mounted directory on behalf of a pre-upgrade run.
    db.prepare(`
      UPDATE runs SET status='interrupted',finished_at=?,error=?
      WHERE status='queued' AND library_identity IS NULL
    `).run(
      now(),
      "No source directory identity was recorded. Verify the mounted library and submit a new run.",
    );
    db.exec(`
      CREATE INDEX IF NOT EXISTS archive_history_path ON archives(library_id,path);
      CREATE INDEX IF NOT EXISTS archive_protection ON archives(library_id,fingerprint,lossy_state)
        WHERE fingerprint IS NOT NULL;
      DROP INDEX IF EXISTS archive_fingerprint;
      CREATE INDEX IF NOT EXISTS issue_archive ON issues(archive_id,kind,state);
      CREATE INDEX IF NOT EXISTS issue_page ON issues(state,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS issue_kind_page ON issues(state,kind,created_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS transfer_archive ON transfers(archive_id);
      CREATE INDEX IF NOT EXISTS run_finish ON runs(library_id,finished_at)
        WHERE finished_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS results_history_path ON results(path,run_id);
      CREATE INDEX IF NOT EXISTS results_saved ON results(run_id,bytes_saved)
        WHERE outcome='optimized';
      CREATE TABLE IF NOT EXISTS review_events(
        id INTEGER PRIMARY KEY,
        issue_id INTEGER NOT NULL REFERENCES issues(id),
        state TEXT NOT NULL,
        note TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS review_history ON review_events(issue_id,id);
      CREATE TABLE IF NOT EXISTS retry_targets(
        run_id TEXT NOT NULL REFERENCES runs(id),
        archive_id TEXT NOT NULL REFERENCES archives(id),
        location TEXT NOT NULL,
        path TEXT NOT NULL,
        fingerprint TEXT,
        PRIMARY KEY(run_id,archive_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS protected_fingerprints(
        library_id TEXT NOT NULL REFERENCES libraries(id),
        fingerprint TEXT NOT NULL,
        lossy_state TEXT NOT NULL CHECK(lossy_state IN ('lossy','unknown')),
        PRIMARY KEY(library_id,fingerprint)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS issue_edits AFTER UPDATE ON issues BEGIN
        INSERT INTO meta(key,value) VALUES('issue_edits:'||NEW.kind,1)
        ON CONFLICT(key) DO UPDATE SET value=value+1;
      END;
    `);
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function rows(
  db: DatabaseSync,
  sql: string,
  ...params: SQLInputValue[]
): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

export function setting<T>(db: DatabaseSync, key: string, fallback: T): T {
  const row = db.prepare("SELECT value FROM meta WHERE key=?").get(key);
  return row ? (JSON.parse(String(row["value"])) as T) : fallback;
}

export function setSetting(
  db: DatabaseSync,
  key: string,
  value: unknown,
): void {
  db.prepare(
    "INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(key, json(value));
}

export function verifyDatabase(db: DatabaseSync): void {
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || Object.values(integrity[0]!)[0] !== "ok")
    throw new Error("Database integrity check failed");
  if (db.prepare("PRAGMA foreign_key_check").all().length)
    throw new Error("Database foreign-key check failed");
}
