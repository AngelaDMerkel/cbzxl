import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  configFromEnv,
  parsePolicy,
  prepareDirectories,
} from "../src/config.ts";
import { findTools } from "../src/codec.ts";
import { openDatabase } from "../src/database.ts";
import { activeLibrary, enqueue } from "../src/library.ts";
import { legacyProtection } from "../src/legacy-fingerprints.ts";
import { migrate } from "../src/migrate.ts";
import { Worker } from "../src/worker.ts";

// Stored ZIP of two synthetic 1x1 images, 1.jxl and 2.bmp. The fixed vectors
// use Python v3's BLAKE2b-160 metadata and Rust v5's little-endian BLAKE3 input.
const book = Buffer.from(
  "UEsDBBQAAAAAAAAAIQDU0ZOfPwAAAD8AAAAFAAAAMS5qeGz/CgCQAQATCADQAJfpKAEAUKEyyrjBy7meLz90WEzbuM7QVtsWliSKjGOTdAKHJJEeNi5AGLABZm66cYBYSQJQSwMEFAAAAAAAAAAhAHq5eGc6AAAAOgAAAAUAAAAyLmJtcEJNOgAAAAAAAAA2AAAAKAAAAAEAAAABAAAAAQAYAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAP8AAABQSwECFAMUAAAAAAAAACEA1NGTnz8AAAA/AAAABQAAAAAAAAAAAAAAgAEAAAAAMS5qeGxQSwECFAMUAAAAAAAAACEAerl4ZzoAAAA6AAAABQAAAAAAAAAAAAAAgAFiAAAAMi5ibXBQSwUGAAAAAAIAAgBmAAAAvwAAAAAA",
  "base64",
);
const python = "c57aa4b1f8847ecacf79a16bae4a479230897cb9";
const rust = "202f070dafdf22a6aa4ed0c4a3af6a3a8415ef611c5e650ad38ae0b1f29f9230";

for (const [format, signature, state, evidence] of [
  ["python-v3", python, "lossy", "BLAKE2b"],
  ["rust-v5", rust, "lossy", "BLAKE3"],
  ["rust-v5", python, "unknown", "BLAKE2b"],
  ["python-v3", null, "unknown", "missing signature"],
  ["rust-v5", "not-a-valid-signature", "unknown", "malformed signature"],
] as const) {
  test(`${format} rename with ${evidence} retains ${state} protection`, async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-legacy-signatures-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const books = join(root, "books");
    const sourceRoot = join(root, "linked-library");
    await fs.mkdir(books);
    await fs.symlink(books, sourceRoot, "dir");
    const config = await prepareDirectories(
      configFromEnv({
        SOURCE_DIR: sourceRoot,
        SCRATCH_DIR: join(root, "scratch"),
        DB_PATH: join(root, "cbzxl.db"),
        ARCHIVE_STABLE_SECONDS: "0",
      }),
    );
    const original = join(books, "original.cbz");
    await fs.writeFile(original, book);
    const source = join(root, "old.db");
    const legacy = new DatabaseSync(source);
    try {
      legacy.exec(
        await fs.readFile(
          new URL("./fixtures/" + format + ".sql", import.meta.url),
          "utf8",
        ),
      );
      if (format === "python-v3") {
        legacy
          .prepare(
            `
          UPDATE archives SET path='original.cbz',lossy_pages=1,lossless_pages=0,
            original_size=?,final_size=?,content_fingerprint=?,conversion_mode='Lossy'
        `,
          )
          .run(book.length + 100, book.length, signature);
        legacy.exec(`
          UPDATE archive_results SET path='original.cbz',lossy_pages=1,lossless_pages=0,conversion_mode='Lossy';
          UPDATE page_decisions SET path='original.cbz',mode='Lossy',distance=0.5;
        `);
      } else {
        legacy.exec(`
          INSERT INTO schema_migrations VALUES(3,'2026-01-01');
          INSERT INTO libraries(id,name,root_path,created_at,updated_at)
            VALUES('lib','Library','/old','2026-01-01','2026-01-01');
        `);
        legacy
          .prepare(
            `
          INSERT INTO archives(library_id,path,status,baseline_size,current_size,fingerprint,lossy_pages,created_at,updated_at)
          VALUES('lib','original.cbz','processed',?,?,?,?,'2026-01-01','2026-01-01')
        `,
          )
          .run(
            book.length + 100,
            book.length,
            signature,
            state === "lossy" ? 1 : 0,
          );
      }
    } finally {
      legacy.close();
    }
    const report = await migrate({
      source,
      sourceRoot,
      target: config.database,
    });
    assert.equal(report.sourceRoot, config.source);
    const renamed = join(books, "renamed.cbz");
    await fs.rename(original, renamed);
    if (format === "rust-v5")
      await fs.copyFile(renamed, join(books, "copy.cbz"));

    const db = openDatabase(config.database);
    const worker = new Worker(db, config, await findTools(config));
    try {
      const library = activeLibrary(db, config.source);
      await worker.initialize();
      const id = enqueue(db, library, parsePolicy({ mode: "lossy" }, 1), "all");
      worker.wake();
      await worker.idle();
      const rows = db
        .prepare(
          `
        SELECT r.outcome, a.lossy_state FROM results r
        JOIN archives a ON a.id=r.archive_id WHERE run_id=?
      `,
        )
        .all(id);
      assert.equal(rows.length, format === "rust-v5" ? 2 : 1);
      for (const row of rows) {
        assert.equal(row.outcome, "blocked");
        assert.equal(row.lossy_state, state);
      }
      assert.deepEqual(await fs.readFile(renamed), book);
    } finally {
      await worker.close();
      db.close();
    }
  });
}

test("size alone only protects unresolved imports in the same library", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-legacy-size-"));
  const db = openDatabase(join(root, "cbzxl.db"));
  t.after(async () => {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const config = configFromEnv({ SOURCE_DIR: root });
  const path = join(root, "new.cbz");
  await fs.writeFile(path, book);
  const check = () => legacyProtection(
    db, "lib", path, book.length, config, new AbortController().signal,
  );
  db.exec(`
    INSERT INTO libraries(id,name,root_path) VALUES
      ('lib','Books','/books'), ('other','Other','/other');
  `);
  const insert = db.prepare(`
    INSERT INTO archives(
      id,library_id,path,size,lossy_state,legacy_json,fingerprint,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,'2026-01-01','2026-01-01')
  `);
  const missing = JSON.stringify({ content_fingerprint: null });
  const valid = JSON.stringify({
    current_size: book.length,
    fingerprint: "0".repeat(64),
  });
  insert.run("native", "lib", "native.cbz", book.length, "unknown", "{}", null);
  insert.run("fresh", "lib", "fresh.cbz", book.length, "unprocessed", missing, null);
  insert.run("safe", "lib", "safe.cbz", book.length, "lossless", missing, null);
  insert.run("other", "other", "other.cbz", book.length, "lossy", missing, null);
  insert.run("bigger", "lib", "bigger.cbz", book.length + 1, "lossy", missing, null);
  insert.run("legacy", "lib", "signature.cbz", book.length, "lossy", valid, null);
  insert.run("sha", "lib", "sha.cbz", book.length, "unknown", missing, "a".repeat(64));
  assert.equal(await check(), undefined);
  // The signature lookup is built once, while SHA evidence can be learned
  // during this scan. Compare against the live SHA for every candidate.
  db.exec("UPDATE archives SET fingerprint=NULL WHERE id='sha'");
  assert.equal(await check(), "unknown");
  db.prepare("UPDATE archives SET fingerprint=? WHERE id='sha'").run("b".repeat(64));
  assert.equal(await check(), undefined);
});

for (const [restart, sparse] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const) {
  const timing = (restart ? "after restarting" : "in the same scan") +
    (sparse ? " with only a cached size" : "");
  test(`a same-size replacement cannot clear unresolved legacy protection ${timing}`, async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-legacy-replaced-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const books = join(root, "books");
    await fs.mkdir(books);
    const config = await prepareDirectories(configFromEnv({
      SOURCE_DIR: books,
      SCRATCH_DIR: join(root, "scratch"),
      DB_PATH: join(root, "cbzxl.db"),
      ARCHIVE_STABLE_SECONDS: "0",
    }));
    const source = join(root, "old.db");
    const legacy = new DatabaseSync(source);
    try {
      legacy.exec(await fs.readFile(
        new URL("./fixtures/python-v3.sql", import.meta.url), "utf8",
      ));
      legacy.prepare(`
        UPDATE archives SET path='a-original.cbz',lossy_pages=1,lossless_pages=0,
          original_size=?,final_size=?,content_fingerprint=NULL,conversion_mode='Lossy'
      `).run(book.length + 100, book.length);
      legacy.exec(`
        UPDATE archive_results SET path='a-original.cbz',lossy_pages=1,lossless_pages=0,conversion_mode='Lossy';
        UPDATE page_decisions SET path='a-original.cbz',mode='Lossy',distance=0.5;
      `);
    } finally {
      legacy.close();
    }
    await migrate({ source, sourceRoot: books, target: config.database });

    if (sparse) {
      // Some pre-existing rows have a size in the archive record alone.
      const db = openDatabase(config.database);
      db.prepare("UPDATE archives SET legacy_json=?").run(
        JSON.stringify({ content_fingerprint: null }),
      );
      db.close();
    }

    // Change the page name in both ZIP headers, preserving the archive size.
    const replacement = Buffer.from(
      book.toString("latin1").replaceAll("2.bmp", "3.bmp"), "latin1",
    );
    assert.notDeepEqual(replacement, book);
    assert.equal(replacement.length, book.length);
    await fs.writeFile(join(books, "a-original.cbz"), replacement);
    const tools = await findTools(config);
    async function scan() {
      const db = openDatabase(config.database);
      const worker = new Worker(db, config, tools);
      try {
        await worker.initialize();
        const library = activeLibrary(db, config.source);
        const run = enqueue(db, library, parsePolicy({ mode: "lossy" }, 1), "all");
        worker.wake();
        await worker.idle();
        return db.prepare(`
          SELECT r.path, r.outcome, a.lossy_state, a.fingerprint
          FROM results r JOIN archives a ON a.id=r.archive_id
          WHERE run_id=? ORDER BY r.path
        `).all(run);
      } finally {
        await worker.close();
        db.close();
      }
    }
    if (restart) assert.equal((await scan()).length, 1);
    const renamed = join(books, "z-renamed.cbz");
    await fs.writeFile(renamed, book);
    const rows = await scan();
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0]!.fingerprint, rows[1]!.fingerprint);
    assert.equal(rows[1]!.path, "z-renamed.cbz");
    assert.equal(rows[1]!.outcome, "blocked");
    assert.equal(rows[1]!.lossy_state, "unknown");
    assert.deepEqual(await fs.readFile(renamed), book);
  });
}
