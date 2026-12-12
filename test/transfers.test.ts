import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeArchive } from "../src/archive.ts";
import { findTools } from "../src/codec.ts";
import {
  configFromEnv,
  parsePolicy,
  prepareDirectories,
} from "../src/config.ts";
import { openDatabase } from "../src/database.ts";
import { exists, hashFile } from "../src/files.ts";
import { activeLibrary, enqueue } from "../src/library.ts";
import { recoverTransfers } from "../src/transfers.ts";
import { Worker } from "../src/worker.ts";

const invalid = "Synthetic invalid CBZ for quarantine";

async function fixture(t: TestContext, converted = false) {
  const root = await fs.mkdtemp(join(tmpdir(), "cbzxl-transfer-test-"));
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
    await fs.rm(root, { recursive: true, force: true });
  });
  await worker.initialize();
  async function run() {
    const id = enqueue(db, library, parsePolicy({ effort: 1 }), "all");
    worker.wake();
    await worker.idle();
    return db.prepare("SELECT * FROM runs WHERE id=?").get(id)!;
  }
  async function book(path: string, edition = "Original") {
    const page = join(root, "page.bmp");
    execFileSync(tools.imagemagick, [
      "-size",
      "256x256",
      "gradient:blue-white",
      "-depth",
      "8",
      page,
    ]);
    await writeArchive(
      path,
      [
        {
          name: "page.bmp",
          path: page,
          directory: false,
          size: (await fs.stat(page)).size,
          hash: await hashFile(page),
          format: "BMP",
          mtime: new Date(),
          mode: 0o100644,
          compressed: false,
          comment: "",
        },
      ],
      edition,
    );
    return hashFile(path);
  }
  return {
    root,
    config,
    db,
    book,
    run,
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
    const failurePath =
      part === "file"
        ? target
        : part === "directory"
          ? join(config.quarantine!, "series")
          : config.quarantine!;
    let attempts = 0;
    await duringOpen(
      async (path, handle) => {
        if (path === failurePath) {
          handle.sync = async () => {
            attempts++;
            throw Object.assign(new Error("Simulated sync failure"), {
              code: "EIO",
            });
          };
        }
      },
      async () => {
        await run();
        assert.ok(attempts > 0);
        assert.ok(await exists(source));
        assert.ok(await exists(target));
        const blocked = await recoverTransfers(db, config);
        assert.ok(await exists(source));
        assert.ok(blocked.has(source));
        assert.equal(attempts, 2);
      },
    );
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
    db
      .prepare("SELECT count(*) AS n FROM results WHERE outcome='quarantined'")
      .get()!.n,
    2,
  );
  assert.equal(
    db.prepare("SELECT status FROM archives WHERE id=?").get(first)!.status,
    "missing",
  );
  assert.ok(db.prepare("SELECT 1 FROM issues WHERE archive_id=?").get(first));
  assert.equal(await fs.readFile(target, "utf8"), invalid);
});

test("recovery resolves prior quarantine collisions after source and staging removal", async (t) => {
  const { config, db, source, target, run } = await fixture(t);
  await fs.writeFile(source, invalid);
  await duringOpen(async (path, handle) => {
    if (path === target)
      handle.sync = async () => {
        throw new Error("Interrupted");
      };
  }, run);
  const temporary = db.prepare("SELECT temporary_path FROM transfers").get()!
    .temporary_path;
  // Reproduce a legacy transfer that deleted the files before the history
  // update failed with a duplicate archive_active_path.
  assert.equal(await exists(String(temporary)), false);
  await fs.unlink(source);
  db.exec(
    "INSERT INTO archives(id,library_id,path,location,status,created_at,updated_at) " +
      "SELECT 'old',library_id,path,'quarantine','quarantined',created_at,updated_at FROM archives",
  );
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
  assert.equal(
    db.prepare("SELECT status FROM archives WHERE id='old'").get()!.status,
    "missing",
  );
  assert.equal(await fs.readFile(target, "utf8"), invalid);
});

test("in-place publication preserves an edition arriving during staged verification", async (t) => {
  const { root, db, book, source, run } = await fixture(t);
  await book(source);
  const replacement = join(root, "replacement.cbz");
  const replacementHash = await book(replacement, "New edition");
  let replaced = false;
  const result = await duringOpen(async (path) => {
    if (
      !replaced &&
      path.endsWith(".tmp") &&
      db.prepare("SELECT 1 FROM transfers WHERE state='prepared'").get()
    ) {
      replaced = true;
      await fs.rename(replacement, source);
    }
  }, run);
  assert.ok(replaced);
  assert.equal(await hashFile(source), replacementHash);
  assert.equal(result.optimized, 0);
});

test("an edition arriving at the instant of the move is restored and never credited", async (t) => {
  const { root, config, db, book, source, run } = await fixture(t);
  await book(source);
  const replacement = join(root, "replacement.cbz");
  const replacementHash = await book(replacement, "New edition");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (from === source) await rename(replacement, source);
    await rename(from, to);
  });
  assert.equal((await run()).optimized, 0);
  assert.equal(await hashFile(source), replacementHash);
  assert.ok((await recoverTransfers(db, config)).has(source));
  assert.equal(await hashFile(source), replacementHash);
});

for (const competing of [false, true]) {
  test(`interruption after moving the original, competing new source ${competing}`, async (t) => {
    const { config, db, book, source, run } = await fixture(t);
    const sourceHash = await book(source);
    const rename = fs.rename;
    const mock = t.mock.method(
      fs,
      "rename",
      async (from: string, to: string) => {
        await rename(from, to);
        if (from === source) {
          if (competing)
            await fs.writeFile(source, "New edition", { flag: "wx" });
          else throw new Error("Simulated interruption before publication");
        }
      },
    );
    assert.equal((await run()).optimized, 0);
    mock.mock.restore();
    const payload = db.prepare("SELECT payload_json FROM transfers").get()!;
    const directory = JSON.parse(String(payload.payload_json)).holding.path;
    assert.equal(await hashFile(join(directory, "original")), sourceHash);
    const blocked = await recoverTransfers(db, config);
    if (competing) {
      assert.ok(blocked.has(source));
      assert.equal(await fs.readFile(source, "utf8"), "New edition");
      assert.equal(await hashFile(join(directory, "original")), sourceHash);
    } else {
      assert.equal(blocked.size, 0);
      assert.notEqual(await hashFile(source), sourceHash);
      assert.equal(await exists(directory), false);
      assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
    }
  });
}

for (const converted of [false, true]) {
  for (const replace of [false, true]) {
    test(`${converted ? "conversion" : "quarantine"} preserves the source if the target is ${replace ? "replaced" : "removed"} during its final hash`, async (t) => {
      const { config, db, book, source, target, run } = await fixture(
        t,
        converted,
      );
      if (converted) await book(source);
      else await fs.writeFile(source, invalid);
      const original = await hashFile(source);
      let removed = false;
      const result = await duringOpen(async (path) => {
        if (
          !removed &&
          path === source &&
          db.prepare("SELECT 1 FROM transfers WHERE state='published'").get()
        ) {
          removed = true;
          await fs.unlink(target);
          if (replace) await fs.writeFile(target, "New file", { flag: "wx" });
        }
      }, run);
      assert.ok(removed);
      assert.equal(result.status, "interrupted");
      assert.equal(await hashFile(source), original);
      const transfer = db.prepare("SELECT * FROM transfers").get()!;
      assert.equal(await exists(String(transfer.temporary_path)), false);
      const blocked = await recoverTransfers(db, config);
      if (replace) {
        assert.ok(blocked.has(source));
        assert.equal(await fs.readFile(target, "utf8"), "New file");
        assert.equal(await hashFile(source), original);
      } else {
        assert.equal(blocked.size, 0);
        assert.equal(await hashFile(source), original);
        assert.equal(
          db.prepare("SELECT count(*) AS n FROM transfers").get()!.n,
          0,
        );
        assert.equal((await run()).checked, 1);
        assert.equal(await exists(target), true);
        assert.equal(await exists(source), false);
      }
    });
  }
}

test("interrupted cleanup cannot replay history or remove a new source", async (t) => {
  const { config, db, book, source, target, run } = await fixture(t, true);
  await book(source);
  const unlink = fs.unlink;
  const mock = t.mock.method(fs, "unlink", async (path: string) => {
    if (path.endsWith("/original")) throw new Error("Interrupted cleanup");
    await unlink(path);
  });
  assert.equal((await run()).optimized, 1);
  assert.equal(
    db.prepare("SELECT state FROM transfers").get()!.state,
    "committed",
  );
  const published = await hashFile(target);
  await fs.writeFile(source, "New edition", { flag: "wx" });
  assert.ok((await recoverTransfers(db, config)).has(source));
  mock.mock.restore();
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(await fs.readFile(source, "utf8"), "New edition");
  assert.equal(await hashFile(target), published);
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
  assert.equal(db.prepare("SELECT optimized FROM runs").get()!.optimized, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM transfers").get()!.n, 0);
});

test("routed recovery leaves a new edition alone after the original was held", async (t) => {
  const { config, db, source, target, book, run } = await fixture(t, true);
  const original = await book(source);
  db.exec(
    "CREATE TRIGGER fail_result BEFORE INSERT ON results " +
      "BEGIN SELECT RAISE(ABORT,'Interrupted history commit'); END",
  );
  assert.equal((await run()).status, "interrupted");
  db.exec("DROP TRIGGER fail_result");
  const row = db.prepare("SELECT * FROM transfers").get()!;
  const held = join(
    JSON.parse(String(row.payload_json)).holding.path,
    "original",
  );
  assert.equal(await hashFile(held), original);
  const arriving = await book(source, "New edition");
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(await hashFile(source), arriving);
  assert.equal(await hashFile(target), row.target_hash);
  assert.equal(await exists(held), false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
  assert.equal(db.prepare("SELECT optimized FROM runs").get()!.optimized, 1);
});

test("a converted file removed after discovery releases only its stale archive record", async (t) => {
  const { config, db, source, target, book, run } = await fixture(t, true);
  await book(source);
  assert.equal((await run()).optimized, 1);
  const first = db
    .prepare("SELECT id FROM archives WHERE location='converted'")
    .get()!.id!;
  await book(source, "New edition");
  let removed = false;
  const next = await duringOpen(async (path) => {
    if (
      removed ||
      path !== source ||
      !db.prepare("SELECT 1 FROM runs WHERE status='running' AND found>0").get()
    )
      return;
    await fs.unlink(target);
    removed = true;
  }, run);
  assert.ok(removed);
  assert.equal(next.status, "succeeded");
  assert.equal(next.optimized, 1);
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(
    db.prepare("SELECT status FROM archives WHERE id=?").get(first)!.status,
    "missing",
  );
  assert.equal(
    db
      .prepare("SELECT count(*) AS n FROM results WHERE outcome='optimized'")
      .get()!.n,
    2,
  );
  const active = db
    .prepare(
      "SELECT id,fingerprint FROM archives WHERE location='converted' AND status='optimized'",
    )
    .get()!;
  assert.notEqual(active.id, first);
  assert.equal(await hashFile(target), active.fingerprint);
});

test("recovery keeps an earlier generation reserved by a pending transfer", async (t) => {
  const { config, db, source, target, book, run } = await fixture(t, true);
  const original = await book(source);
  await duringOpen(async (path, handle) => {
    if (path === target)
      handle.sync = async () => {
        throw new Error("Interrupted");
      };
  }, run);
  db.exec(`
    INSERT INTO archives(id,library_id,path,location,status,created_at,updated_at)
      SELECT 'old',library_id,path,'converted','optimized',created_at,updated_at FROM archives;
    INSERT INTO transfers(id,archive_id,source_path,target_path,temporary_path,
                          source_hash,target_hash,kind,state,payload_json,created_at)
      SELECT 'other','old','/offline/book.cbz','/offline/book.cbz','/offline/.cbzxl-other.tmp',
             source_hash,target_hash,kind,'blocked',payload_json,created_at FROM transfers;
  `);
  assert.ok((await recoverTransfers(db, config)).has(source));
  assert.equal(await hashFile(source), original);
  assert.equal(
    db.prepare("SELECT status FROM archives WHERE id='old'").get()!.status,
    "optimized",
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 0);
  db.exec("DELETE FROM transfers WHERE id='other'");
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(
    db.prepare("SELECT status FROM archives WHERE id='old'").get()!.status,
    "missing",
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
});

for (const route of ["source", "converted", "quarantine"]) {
  test("no hard links required for " + route, async (t) => {
    const { source, target, book, run } = await fixture(
      t,
      route === "converted",
    );
    if (route === "quarantine") await fs.writeFile(source, invalid);
    else await book(source);
    const link = t.mock.method(fs, "link", async () => {
      throw Object.assign(new Error("Hard links unsupported"), {
        code: "EOPNOTSUPP",
      });
    });
    const result = await run();
    assert.equal(link.mock.callCount(), 0);
    assert.equal(result.optimized, route === "quarantine" ? 0 : 1);
    assert.equal(result.checked, 1);
    assert.equal(await exists(route === "source" ? source : target), true);
  });
  test("preserve both copies during a final upload to " + route, async (t) => {
    const { source, target, db, root, book, run } = await fixture(
      t,
      route === "converted",
    );
    const destination = route === "source" ? source : target;
    if (route === "quarantine") await fs.writeFile(source, invalid);
    else await book(source);
    const before = await hashFile(source);
    const incoming = join(root, "upload.cbz");
    const after = await book(incoming, "New edition");
    const unlink = fs.unlink;
    t.mock.method(fs, "unlink", async (path: string) => {
      if (path.endsWith("/original")) await fs.rename(incoming, destination);
      await unlink(path);
    });
    const result = await run();
    assert.equal(result.status, "interrupted");
    const row = db.prepare("SELECT payload_json FROM transfers").get()!;
    const held = join(
      JSON.parse(String(row.payload_json)).holding.path,
      "original",
    );
    assert.equal(await hashFile(destination), after);
    assert.equal(await hashFile(held), before);
  });
}

test("a competing file in the holding directory is never replaced", async (t) => {
  const { db, source, book, run } = await fixture(t);
  const original = await book(source);
  let occupied = "";
  await duringOpen(async (path) => {
    if (occupied || path !== source) return;
    const row = db.prepare("SELECT payload_json FROM transfers").get();
    const holding = row && JSON.parse(String(row.payload_json)).holding;
    if (!holding) return;
    occupied = join(holding.path, "original");
    await fs.writeFile(occupied, "Other data", { flag: "wx" });
  }, run);
  assert.ok(occupied);
  assert.equal(await fs.readFile(occupied, "utf8"), "Other data");
  assert.equal(await hashFile(source), original);
});

test("a failed history write retains both the original and verified output until retry", async (t) => {
  const { config, db, source, book, run } = await fixture(t);
  const original = await book(source);
  db.exec(
    "CREATE TRIGGER fail_result BEFORE INSERT ON results " +
      "BEGIN SELECT RAISE(ABORT,'Interrupted history commit'); END",
  );
  assert.equal((await run()).optimized, 0);
  const row = db.prepare("SELECT * FROM transfers").get()!;
  const held = join(
    JSON.parse(String(row.payload_json)).holding.path,
    "original",
  );
  assert.equal(await hashFile(held), original);
  assert.equal(await hashFile(source), row.target_hash);
  db.exec("DROP TRIGGER fail_result");
  assert.equal((await recoverTransfers(db, config)).size, 0);
  assert.equal(await exists(held), false);
  assert.equal(await hashFile(source), row.target_hash);
  assert.equal(db.prepare("SELECT count(*) AS n FROM results").get()!.n, 1);
});
