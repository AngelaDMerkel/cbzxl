import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTools } from "../src/codec.ts";
import { configFromEnv, parsePolicy, prepareDirectories } from "../src/config.ts";
import { openDatabase } from "../src/database.ts";
import { exists } from "../src/files.ts";
import { activeLibrary, enqueue } from "../src/library.ts";
import { recoverTransfers } from "../src/transfers.ts";
import { Worker } from "../src/worker.ts";

const invalid = "Synthetic invalid CBZ for quarantine";

async function fixture(t: TestContext, converted = false) {
  const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-transfer-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(join(root, "source", "series"), { recursive: true });
  const config = await prepareDirectories(
    configFromEnv({
      SOURCE_DIR: join(root, "source"),
      QUARANTINE_DIR: join(root, "quarantine"),
      CONVERTED_DIR: converted ? join(root, "converted") : undefined,
      SCRATCH_DIR: join(root, "scratch"),
      DB_PATH: join(root, "test.sqlite3"),
      ARCHIVE_STABLE_SECONDS: "0",
      CPU_LIMIT: "1",
    }),
  );
  const db = openDatabase(config.database);
  const library = activeLibrary(db, config.source);
  const tools = await findTools(config);
  const worker = new Worker(db, config, tools);
  t.after(async () => {
    await worker.close();
    db.close();
  });
  await worker.initialize();
  async function run() {
    const id = enqueue(db, library, parsePolicy({ effort: 1 }), "all");
    worker.wake();
    await worker.idle();
    return db.prepare("SELECT * FROM runs WHERE id=?").get(id)!;
  }
  return {
    root, config, db, tools, run,
    source: join(config.source, "series/book.cbz"),
    target: join(config.converted ?? config.quarantine!, "series/book.cbz"),
  };
}

// Inject a failure during an actual file operation. The app imports open by
// name, so restore the ESM bindings as well as the default export.
async function duringOpen<T>(
  intercept: (path: string, handle: FileHandle) => Promise<void>,
  action: () => Promise<T>,
): Promise<T> {
  const original = fs.open;
  fs.open = async (...args) => {
    const handle = await original(...args);
    try {
      await intercept(String(args[0]), handle);
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  syncBuiltinESMExports();
  try {
    return await action();
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
}

for (const part of ["file", "directory", "parent"]) {
  test(`recovery preserves the source until the destination ${part} is synced`, async (t) => {
    const { config, db, source, target, run } = await fixture(t);
    await fs.writeFile(source, invalid);
    const failurePath = part === "file" ? target
      : part === "directory" ? join(config.quarantine!, "series")
      : config.quarantine!;
    let attempts = 0;
    await duringOpen(async (path, handle) => {
      if (path === failurePath) {
        handle.sync = async () => {
          attempts++;
          throw Object.assign(new Error("Simulated sync failure"), { code: "EIO" });
        };
      }
    }, async () => {
      await run();
      assert.ok(attempts > 0);
      assert.ok(await exists(source));
      assert.ok(await exists(target));
      const blocked = await recoverTransfers(db, config);
      assert.ok(await exists(source));
      assert.ok(blocked.has(source));
      assert.equal(attempts, 2);
    });
    assert.equal((await recoverTransfers(db, config)).size, 0);
    assert.equal(await exists(source), false);
    assert.equal(await fs.readFile(target, "utf8"), invalid);
  });
}

test("returning an inspected book to source permits a second quarantine without losing reviews", async (t) => {
  const { config, db, source, target, run } = await fixture(t);
  await fs.writeFile(source, invalid);
  assert.equal((await run()).status, "partial");
  const first = db.prepare("SELECT id FROM archives").get()!.id!;
  await fs.rename(target, source);
  const second = await run();
  assert.equal(second.status, "partial");
  assert.equal(second.checked, 1);
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM transfers").get()!.n, 0);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM results WHERE outcome='quarantined'").get()!.n,
    2,
  );
  assert.equal(db.prepare("SELECT status FROM archives WHERE id=?").get(first)!.status, "missing");
  assert.ok(db.prepare("SELECT 1 FROM issues WHERE archive_id=?").get(first));
  assert.equal(await fs.readFile(target, "utf8"), invalid);
});

test("recovery resolves prior quarantine collisions after source and staging removal", async (t) => {
  const { config, db, source, target, run } = await fixture(t);
  await fs.writeFile(source, invalid);
  await duringOpen(async (path, handle) => {
    if (path === target) handle.sync = async () => { throw new Error("Interrupted"); };
  }, run);
  const temporary = db.prepare("SELECT temporary_path FROM transfers").get()!.temporary_path;
  // Reproduce a legacy transfer that deleted the files before the history
  // update failed with a duplicate archive_active_path.
  await fs.unlink(String(temporary));
  await fs.unlink(source);
  db.exec(
    "INSERT INTO archives(id,library_id,path,location,status,created_at,updated_at) " +
    "SELECT 'old',library_id,path,'quarantine','quarantined',created_at,updated_at FROM archives",
  );
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
  assert.equal(db.prepare("SELECT status FROM archives WHERE id='old'").get()!.status, "missing");
  assert.equal(await fs.readFile(target, "utf8"), invalid);
});
