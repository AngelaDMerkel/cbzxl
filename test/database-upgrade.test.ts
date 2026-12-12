import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDatabase, verifyDatabase } from "../src/database.ts";

test("upgrade interrupts unverifiable work, retains the prior root and indexes history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "app.sqlite3");
  const old = new DatabaseSync(path);
  const schema = await readFile(new URL("../src/schema.sql", import.meta.url), "utf8");
  old.exec(schema);
  old.exec(`
    CREATE INDEX archive_fingerprint ON archives(fingerprint);
    ALTER TABLE runs DROP COLUMN library_root;
    ALTER TABLE runs DROP COLUMN library_identity;
    INSERT INTO libraries(id,name,root_path) VALUES('books','Books','/original');
    INSERT INTO runs(id,library_id,source,status,policy_json,queued_at)
      VALUES('pending','books','manual','queued','{"mode":"lossy"}',''),
            ('old','books','import','interrupted','{}','');
  `);
  old.close();
  for (const root of ["/original", "/moved"]) {
    const db = openDatabase(path);
    try {
      verifyDatabase(db);
      assert.equal(db.prepare("SELECT root_path FROM libraries").get()!.root_path, root);
      const pending = db.prepare("SELECT * FROM runs WHERE id='pending'").get()!;
      assert.equal(pending.status, "interrupted");
      assert.equal(pending.library_identity, null);
      assert.equal(pending.started_at, null);
      assert.match(String(pending.error), /source directory identity/);
      const roots = db.prepare("SELECT library_root FROM runs ORDER BY id").all();
      assert.deepEqual(roots.map((row) => row.library_root), [null, "/original"]);
      for (const [table, index] of [
        ["archives", "archive_history_path"],
        ["archives", "archive_protection"],
        ["issues", "issue_archive"],
        ["results", "results_history_path"],
        ["results", "results_saved"],
      ] as const) {
        assert.ok(db.prepare("SELECT 1 FROM pragma_index_list(?) WHERE name=?").get(table, index));
      }
      db.exec("UPDATE libraries SET root_path='/moved'");
    } finally {
      db.close();
    }
  }
});
