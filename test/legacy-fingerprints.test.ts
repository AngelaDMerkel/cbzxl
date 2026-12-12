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

for (const [format, signature, state] of [
  ["python-v3", python, "lossy"],
  ["rust-v5", rust, "lossy"],
  ["rust-v5", python, "unknown"],
] as const) {
  test(`${format} retains ${state} protection through a rename before first discovery`, async (t) => {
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
