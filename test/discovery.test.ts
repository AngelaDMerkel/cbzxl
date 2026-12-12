import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeArchive } from "../src/archive.ts";
import {
  configFromEnv,
  parsePolicy,
  prepareDirectories,
} from "../src/config.ts";
import { openDatabase } from "../src/database.ts";
import { hashFile } from "../src/files.ts";
import { activeLibrary, enqueue, totals } from "../src/library.ts";
import { Worker, type Progress } from "../src/worker.ts";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-audit-ops-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await fs.mkdir(source);
  const config = await prepareDirectories(
    configFromEnv({
      SOURCE_DIR: source,
      CONVERTED_DIR: join(root, "converted"),
      SCRATCH_DIR: join(root, "scratch"),
      DB_PATH: join(root, "db"),
      ARCHIVE_STABLE_SECONDS: "0",
    }),
  );
  const db = openDatabase(config.database);
  const library = activeLibrary(db, source);
  const tools = { encoder: "unused", decoder: "unused", imagemagick: "unused" };
  let worker = new Worker(db, config, tools);
  t.after(async () => {
    await worker.close();
    db.close();
  });
  await worker.initialize();
  async function run() {
    const id = enqueue(db, library, parsePolicy({}), "all");
    worker.wake();
    await worker.idle();
    return db.prepare("SELECT * FROM runs WHERE id=?").get(id)!;
  }
  async function disableConverted() {
    await worker.close();
    config.converted = undefined;
    worker = new Worker(db, config, tools);
    await worker.initialize();
  }
  return { db, library, config, run, worker, disableConverted };
}

test("scan reports discovery and indexing separately from conversion", async (t) => {
  const { config, run, worker } = await fixture(t);
  const nested = join(config.source, "series");
  await fs.mkdir(nested);
  for (let i = 0; i < 5; i++)
    await writeArchive(join(nested, i + ".cbz"), [], "");
  const snapshots: Progress[] = [];
  const { open, opendir } = fs;
  fs.opendir = async (...args) => {
    snapshots.push(structuredClone(worker.current!));
    return opendir(...args);
  };
  fs.open = async (...args) => {
    snapshots.push(structuredClone(worker.current!));
    return open(...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await run()).status, "succeeded");
  } finally {
    Object.assign(fs, { open, opendir });
    syncBuiltinESMExports();
  }
  const discovering = snapshots.find((p) => p.stage === "Scanning library");
  assert.ok(discovering?.scan);
  assert.equal(discovering.scan.found, 0);
  const indexing = snapshots.find((p) => p.scan && p.scan.indexed > 0);
  assert.equal(indexing?.scan?.directories, 3);
  assert.equal(indexing?.scan?.found, 5);
  assert.equal(indexing?.total, 0);
  const conversion = snapshots.find((p) => !p.scan);
  assert.equal(conversion?.total, 5);
  assert.equal(conversion.checked, 0);
  assert.ok(conversion.startedAt >= discovering.startedAt);
});

test("cancelling on the final index read leaves no snapshot or conversion", async (t) => {
  const { config, run, worker, db } = await fixture(t);
  const file = join(config.source, "book.cbz");
  await writeArchive(file, [], "");
  const original = fs.open;
  let opened = 0;
  fs.open = async (...args) => {
    if (args[0] === file && ++opened === 2)
      worker.cancel(worker.current!.runId);
    return original(...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await run()).status, "cancelled");
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
  assert.equal(opened, 2);
  assert.equal(worker.current, null);
  assert.equal(db.prepare("SELECT count(*) n FROM snapshots").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM results").get()?.n, 0);
});

test("overlapping reads stay bounded and retain ordered processing and cache hits", async (t) => {
  const { config, run, worker, db, library } = await fixture(t);
  config.threads = 2;
  const files = ["a.cbz", "b.cbz", "c.cbz", "d.cbz", "e.cbz"];
  for (const path of files) await writeArchive(join(config.source, path), [], "");
  const { realpath, open } = fs;
  let active = 0, peak = 0, reads = 0;
  fs.realpath = async (...args) => {
    if (worker.current?.scan && args[0] === config.source) {
      // Every I/O request in the current batch can start before the next
      // microtask. No timers or real filesystem timings are needed here.
      active++;
      peak = Math.max(active, peak);
      await Promise.resolve();
      active--;
    }
    return Reflect.apply(realpath, fs, args);
  };
  fs.open = async (...args) => {
    if (worker.current?.scan) {
      assert.equal(db.isTransaction, false);
      reads++;
    }
    return open(...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await run()).status, "succeeded");
    assert.equal(peak, 2);
    assert.ok(reads > 0);
    assert.deepEqual(
      db.prepare("SELECT path FROM results ORDER BY id").all().map((r) => r.path),
      files,
    );
    reads = 0;
    peak = 0;
    const id = enqueue(db, library, parsePolicy({ threads: 1 }), "changed");
    worker.wake();
    await worker.idle();
    assert.equal(peak, 1);
    assert.equal(config.threads, 2);
    assert.equal(db.prepare("SELECT found FROM runs WHERE id=?").get(id)?.found, 0);
    assert.equal(reads, 0);
  } finally {
    Object.assign(fs, { realpath, open });
    syncBuiltinESMExports();
  }
});

test("sequential hash reads include the last partial buffer exactly once", async (t) => {
  const { config } = await fixture(t);
  const file = join(config.source, "large.cbz");
  const data = Buffer.alloc(1024 * 1024 + 313, 9);
  data.writeUInt32LE(1234, data.length - 4);
  await fs.writeFile(file, data);
  assert.equal(await hashFile(file), createHash("sha256").update(data).digest("hex"));
});

test("deferred paths count as skipped without inflating the indexed count", async (t) => {
  const { config, run, worker } = await fixture(t);
  config.threads = 1;
  config.maxArchiveBytes = 128;
  await fs.writeFile(join(config.source, "a.cbz"), Buffer.alloc(129));
  await writeArchive(join(config.source, "b.cbz"), [], "");
  const { open } = fs;
  let scan: Progress["scan"];
  fs.open = async (...args) => {
    if (worker.current?.scan) scan = { ...worker.current.scan };
    return open(...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await run()).status, "partial");
    assert.deepEqual(scan, { directories: 2, found: 2, indexed: 0, skipped: 1 });
  } finally {
    fs.open = open;
    syncBuiltinESMExports();
  }
});

test("a file changing while indexed does not stop an unrelated lossless conversion run", async (t) => {
  const { db, config, run } = await fixture(t);
  const a = join(config.source, "a.cbz");
  const b = join(config.source, "b.cbz");
  await writeArchive(a, [], "");
  await writeArchive(b, [], "");
  const original = fs.open;
  let changed = false;
  fs.open = async (...args) => {
    if (!changed && args[0] === b) {
      changed = true;
      await fs.appendFile(b, "new data");
    }
    return original(...args);
  };
  syncBuiltinESMExports();
  let result;
  try {
    result = await run();
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
  assert.ok(changed, "The test did not change the second file");
  assert.ok(
    db
      .prepare("SELECT 1 FROM results WHERE run_id=? AND path='a.cbz'")
      .get(result.id!),
    "Stable archive was skipped, status " +
      result.status +
      ", checked " +
      result.checked +
      ", " +
      result.error,
  );
});

test("an interrupted initial scan cannot record a partial inventory as a measurement", async (t) => {
  const { db, config, run } = await fixture(t);
  await writeArchive(join(config.source, "a.cbz"), [], "");
  const b = join(config.source, "b.cbz");
  await writeArchive(b, [], "");
  const original = fs.open;
  fs.open = async (...args) => {
    if (args[0] === b)
      throw Object.assign(new Error("Unreadable synthetic file"), {
        code: "EIO",
      });
    return original(...args);
  };
  syncBuiltinESMExports();
  let result;
  try {
    result = await run();
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
  assert.notEqual(result.status, "succeeded");
  assert.deepEqual(
    db
      .prepare("SELECT archive_count FROM snapshots WHERE archive_count=1")
      .all(),
    [],
    "Both files still exist, but only one was counted",
  );
});

test("turning off converted storage does not leave an unreachable file in current inventory", async (t) => {
  const { db, library, config, run, disableConverted } = await fixture(t);
  await writeArchive(join(config.converted!, "converted.cbz"), [], "");
  assert.equal((await run()).status, "succeeded");
  assert.equal(totals(db, library.id).archives, 1);
  await disableConverted();
  assert.equal((await run()).status, "succeeded");
  assert.equal(totals(db, library.id).archives, 0);
  assert.equal(
    db.prepare("SELECT count(*) n FROM results").get()!.n,
    1,
    "Past conversion and inventory history should remain available",
  );
});

test("oversized files are deferred without hashing and block lossy runs", async (t) => {
  const { db, config, run, library, worker } = await fixture(t);
  const name = join(config.source, "too-big.cbz");
  await fs.writeFile(name, "larger than a byte");
  config.maxArchiveBytes = 1;
  const original = fs.open;
  let opened = false;
  fs.open = async (...args) => {
    if (args[0] === name) opened = true;
    return original(...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await run()).status, "partial");
    const id = enqueue(db, library, parsePolicy({ mode: "lossy" }), "all");
    worker.wake();
    await worker.idle();
    assert.equal(
      db.prepare("SELECT status FROM runs WHERE id=?").get(id)?.status,
      "interrupted",
    );
    assert.equal(
      db.prepare("SELECT kind FROM issues").get()?.kind,
      "resource_limit",
    );
    assert.equal(opened, false);
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
});
