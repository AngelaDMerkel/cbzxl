import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/database.ts";
import {
  activeLibrary,
  inheritedProtection,
  reconcileProtection,
} from "../src/library.ts";

test("matching history stays library-specific and lossy evidence wins across duplicates", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  db.exec(`
    INSERT INTO libraries(id,name,root_path) VALUES ('a','A','/a'),('b','B','/b');
    INSERT INTO archives(id,library_id,path,fingerprint,lossy_state,status,created_at,updated_at)
      VALUES ('old','a','old.cbz','x','unknown','missing','',''),
             ('moved','a','moved.cbz','x','lossy','missing','',''),
             ('new','a','new.cbz','x','unprocessed','new','',''),
             ('a1','a','a1.cbz','y','unknown','missing','',''),
             ('a2','a','a2.cbz','y','lossless','optimized','',''),
             ('b1','b','b1.cbz','y','lossy','optimized','',''),
             ('b2','b','b2.cbz','x','unprocessed','new','','');
  `);
  assert.equal(inheritedProtection(db, "a", "copy.cbz", "x"), "lossy");
  assert.equal(inheritedProtection(db, "a", "copy.cbz", "y"), "unknown");
  assert.equal(inheritedProtection(db, "b", "copy.cbz", "x"), "unprocessed");
  reconcileProtection(db, "a");
  const state = db.prepare("SELECT lossy_state FROM archives WHERE id=?");
  assert.equal(state.get("old")?.lossy_state, "lossy");
  assert.equal(state.get("new")?.lossy_state, "lossy");
  assert.equal(state.get("a2")?.lossy_state, "unknown");
  assert.equal(state.get("b2")?.lossy_state, "unprocessed");
});

test("a targeted retry preserves protection for undiscovered and cached copies", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  db.exec(`
    INSERT INTO libraries(id,name,root_path) VALUES ('a','A','/a'),('b','B','/b');
    INSERT INTO archives(id,library_id,path,fingerprint,lossy_state,created_at,updated_at)
      VALUES ('target','a','target.cbz','x','lossy','',''),
             ('cached','a','cached.cbz','x','unprocessed','',''),
             ('other','a','other.cbz','y','unknown','','');
  `);
  reconcileProtection(db, "a", ["target", "other"]);
  db.exec("UPDATE archives SET fingerprint=id WHERE id IN ('target','other')");
  assert.equal(inheritedProtection(db, "a", "new.cbz", "x"), "lossy");
  assert.equal(inheritedProtection(db, "a", "new.cbz", "y"), "unknown");
  assert.equal(inheritedProtection(db, "b", "new.cbz", "x"), "unprocessed");
  reconcileProtection(db, "a");
  assert.equal(db.prepare("SELECT lossy_state FROM archives WHERE id='cached'").get()?.lossy_state, "lossy");
});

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
