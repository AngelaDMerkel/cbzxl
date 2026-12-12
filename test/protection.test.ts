import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/database.ts";
import {
  activeLibrary,
  inheritedProtection,
  reconcileProtection,
} from "../src/library.ts";

test("fresh duplicates preserve eligibility while path replacements stay conservative", () => {
  const db = openDatabase(":memory:");
  try {
    const { id } = activeLibrary(db, "/source");
    for (const file of ["a.cbz", "b.cbz"]) {
      const state = inheritedProtection(db, id, file, "same");
      assert.equal(state, "unprocessed");
      db.prepare(
        `INSERT INTO archives(id,library_id,path,fingerprint,lossy_state,created_at,updated_at)
        VALUES (?,?,?,'same',?,'','')`,
      ).run(file, id, file, state);
    }
    reconcileProtection(db, id);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM archives WHERE lossy_state='unprocessed'",
        )
        .get()?.n,
      2,
    );
    assert.equal(inheritedProtection(db, id, "a.cbz", "different"), "unknown");
    db.exec("UPDATE archives SET lossy_state='lossy' WHERE path='a.cbz'");
    assert.equal(inheritedProtection(db, id, "c.cbz", "same"), "lossy");
  } finally {
    db.close();
  }
});
