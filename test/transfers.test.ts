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
