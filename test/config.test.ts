import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configFromEnv,
  parsePolicy,
  prepareDirectories,
  runThreads,
} from "../src/config.ts";
import { openDatabase, transaction, verifyDatabase } from "../src/database.ts";

test("per-run thread counts respect the server limit at submission and execution", () => {
  const config = configFromEnv({ CPU_LIMIT: "2" });
  assert.equal(runThreads(parsePolicy({}), config), 2);
  assert.equal(runThreads(parsePolicy({ threads: 1 }), config), 1);
  assert.equal(runThreads(parsePolicy({ threads: 4 }), config), 2);
  for (const threads of [0, -1, 3, 1.5, "1", false, null, NaN])
    assert.throws(() => parsePolicy({ threads }, 7, config.threads), /CPU threads/);
});

test("optional paths enable routing, defaults are lossless, and aliases cannot route into the source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-config-"));
  try {
    const source = join(dir, "source");
    await mkdir(source);
    const config = configFromEnv({
      SOURCE_DIR: source,
      SCRATCH_DIR: join(dir, "work"),
      CONVERTED_DIR: " ",
    });
    assert.equal(config.converted, undefined);
    assert.deepEqual(parsePolicy({ mode: "lossless", distance: 3 }), {
      mode: "lossless",
      effort: 7,
      distance: 0,
    });
    assert.throws(() => parsePolicy({ mode: "lossy", distance: NaN }));
    assert.throws(() => parsePolicy({ effort: true }));
    assert.throws(() => configFromEnv({ CPU_LIMIT: "Infinity" }));
    await prepareDirectories(config);
    await symlink(source, join(dir, "alias"));
    await assert.rejects(
      prepareDirectories({ ...config, converted: join(dir, "alias") }),
      /must not equal/,
    );
    const routed = await prepareDirectories({
      ...config,
      converted: join(dir, "converted"),
      quarantine: join(dir, "quarantine"),
    });
    assert.ok(routed.converted && routed.quarantine);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("schema constraints and transactions preserve data after failed writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-db-"));
  const db = openDatabase(join(dir, "app.sqlite3"));
  try {
    db.prepare("INSERT INTO libraries(id,name,root_path) VALUES (?,?,?)").run(
      "main",
      "Comics",
      "/data/source",
    );
    assert.throws(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO meta VALUES ('test','before')").run();
        db.prepare(
          "INSERT INTO libraries(id,name,root_path) VALUES ('main','Duplicate','/data')",
        ).run();
      }),
    );
    assert.equal(
      db.prepare("SELECT * FROM meta WHERE key='test'").get(),
      undefined,
    );
    verifyDatabase(db);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
