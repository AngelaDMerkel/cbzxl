import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeArchive } from "../src/archive.ts";
import { openDatabase } from "../src/database.ts";
import {
  activeLibrary,
  enqueue,
  nextRun,
  remapSource,
  updateSettings,
} from "../src/library.ts";
import { configFromEnv, parsePolicy } from "../src/config.ts";
import { Worker } from "../src/worker.ts";

test("lossy jobs stay bound to their library and a paused queue does not drain", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cbzxl-queue-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = join(dir, "first"), second = join(dir, "second");
  await mkdir(first);
  await mkdir(second);
  const db = openDatabase(":memory:");
  const library = activeLibrary(db, first);
  const id = enqueue(db, library, parsePolicy({ mode: "lossy" }), "all");
  const worker = new Worker(db, configFromEnv({ SOURCE_DIR: first }), {
    encoder: "unused",
    decoder: "unused",
    imagemagick: "unused",
  });
  try {
    assert.throws(() => activeLibrary(db, second), /SOURCE_DIR/);
    assert.throws(() => remapSource(db, first, second), /pending/);
    updateSettings(db, library, library.name, false, 1);
    assert.throws(
      () => enqueue(db, library, parsePolicy({}), "all"),
      /disabled/,
    );
    worker.wake();
    await worker.idle();
    const row = db.prepare("SELECT * FROM runs WHERE id=?").get(id)!;
    assert.equal(row["library_root"], first);
    assert.equal(row["status"], "queued");
    assert.equal(worker.unavailable, false);
    worker.cancel(id);
    remapSource(db, first, second);
    assert.equal(activeLibrary(db, second).id, library.id);
    assert.throws(() => activeLibrary(db, first), /SOURCE_DIR/);
  } finally {
    await worker.close();
    db.close();
  }
});

test("a different directory at the same path cannot inherit queued work after restart", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cbzxl-remount-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = configFromEnv({
    SOURCE_DIR: join(dir, "source"),
    SCRATCH_DIR: join(dir, "scratch"),
    DB_PATH: join(dir, "app.sqlite3"),
    ARCHIVE_STABLE_SECONDS: "0",
  });
  await mkdir(config.source);
  const before = openDatabase(config.database);
  const library = activeLibrary(before, config.source);
  const oldJobs = [
    enqueue(before, library, parsePolicy({ mode: "lossy" }), "all"),
    enqueue(before, library, parsePolicy({}), "all"),
  ];
  before.close();

  // Keep the first directory so its inode cannot be reused by the replacement.
  const old = join(dir, "old");
  await rename(config.source, old);
  await mkdir(config.source);
  assert.notEqual((await stat(old)).ino, (await stat(config.source)).ino);
  await writeArchive(join(config.source, "new.cbz"), [], "");

  const db = openDatabase(config.database);
  const worker = new Worker(db, config, {
    encoder: "unused", decoder: "unused", imagemagick: "unused",
  });
  try {
    await worker.initialize();
    worker.wake();
    await worker.idle();
    for (const id of oldJobs) {
      const job = db.prepare("SELECT * FROM runs WHERE id=?").get(id)!;
      assert.equal(job.status, "interrupted");
      assert.equal(job.started_at, null);
      assert.match(String(job.error), /source directory/i);
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM archives").get()!.n, 0);
    assert.equal(worker.unavailable, false);

    // The operator has verified a genuine remount and explicitly resubmits.
    const fresh = enqueue(db, activeLibrary(db, config.source), parsePolicy({}), "all");
    worker.wake();
    await worker.idle();
    assert.equal(db.prepare("SELECT status FROM runs WHERE id=?").get(fresh)!.status, "succeeded");
    assert.equal(db.prepare("SELECT run_id FROM results").get()!.run_id, fresh);
  } finally {
    await worker.close();
    db.close();
  }
});

test("adding books without changing the directory keeps a queued job eligible", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cbzxl-same-root-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, "app.sqlite3"), source = join(dir, "source");
  await mkdir(source);
  const before = openDatabase(database);
  const id = enqueue(before, activeLibrary(before, source), parsePolicy({ mode: "lossy" }), "all");
  before.close();
  await writeArchive(join(source, "added.cbz"), [], "");
  const db = openDatabase(database);
  try {
    assert.equal(nextRun(db, source)?.id, id);
  } finally {
    db.close();
  }
});
