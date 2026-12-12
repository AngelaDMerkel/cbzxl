// A stopped v5 configuration is backed up, copied into a fresh v6 bind
// mount, migrated and started. All commands use a private project and paths.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = await mkdtemp(join(tmpdir(), "cbzxl-compose-"));
const project = "cbzxl-test-" + randomUUID().slice(0, 8);
const config = join(root, "config");
const env = {
  ...process.env,
  CBZXL_IMAGE: process.argv[2] ?? "cbzxl:local",
  CBZXL_MIGRATE_IMAGE: process.argv[3] ?? "cbzxl-migrate:local",
  PUID: String(process.getuid?.() ?? 1000),
  PGID: String(process.getgid?.() ?? 1000),
  SOURCE_DIR: "/library/source",
  LIBRARY_ROOT: join(root, "library"),
  CONVERTED_DIR: "",
  QUARANTINE_DIR: "",
  WORK_DIR: join(root, "work"),
  CONFIG_DIR: config,
  PORT: "0",
  API_TOKEN: "synthetic-" + project,
};
function compose(...args: string[]) {
  return execFileSync(
    "docker",
    [
      "compose",
      "--env-file",
      ".env.example",
      "-p",
      project,
      "-f",
      "docker-compose.yml",
      "--profile",
      "migration",
      ...args,
    ],
    { env, encoding: "utf8", timeout: 120000 },
  ).trim();
}

try {
  const source = join(env.LIBRARY_ROOT, "source");
  for (const directory of [source, config, env.WORK_DIR])
    await mkdir(directory, { recursive: true });
  const model = JSON.parse(compose("config", "--format", "json"));
  assert.deepEqual(Object.keys(model.services).sort(), ["cbzxl", "migrate"]);
  assert.equal(model.services.migrate.environment.API_TOKEN, undefined);
  const registry = JSON.parse(
    compose("-f", "docker-compose.registry.yml", "config", "--format", "json"),
  );
  for (const name of ["cbzxl", "migrate"]) {
    assert.equal(registry.services[name].build, undefined);
    assert.equal(registry.services[name].pull_policy, "always");
  }

  const backup = join(root, "cbzxl-v5.sqlite3");
  const old = new DatabaseSync(backup);
  old.exec(
    await readFile(new URL("./fixtures/rust-v5.sql", import.meta.url), "utf8"),
  );
  old.exec(`
    INSERT INTO schema_migrations VALUES(3,'2026-01-01');
    INSERT INTO libraries(id,name,root_path,created_at,updated_at)
      VALUES ('lib','Comics','/data','2026-01-01','2026-01-01');
    INSERT INTO archives(library_id,path,status,baseline_size,current_size,lossy_pages,review_status,created_at,updated_at)
      VALUES ('lib','book.cbz','processed',322,22,1,'reviewed','2026-01-01','2026-01-01');
  `);
  old.close();
  // An empty, valid stored ZIP. A scan must preserve both bytes and history.
  const book = Buffer.alloc(22);
  book.writeUInt32LE(0x06054b50);
  await writeFile(join(source, "book.cbz"), book);
  const original = await readFile(backup);
  const legacy = join(config, "cbzxl-v5.sqlite3");
  await copyFile(backup, legacy);
  const run = (...args: string[]) =>
    JSON.parse(
      compose(
        "run",
        "--rm",
        "--no-deps",
        "--pull",
        "never",
        "migrate",
        "/config/cbzxl-v5.sqlite3",
        "--map",
        "/data=/library/source",
        ...args,
      ),
    );
  assert.equal(run("--dry-run").status, "dry_run");
  await assert.rejects(stat(join(config, "cbzxl.sqlite3")), { code: "ENOENT" });
  assert.equal(run().status, "completed");
  assert.equal(run().sourceRemoved, false);
  assert.deepEqual(await readFile(legacy), original);

  compose(
    "up",
    "--no-build",
    "--pull",
    "never",
    "--wait",
    "--wait-timeout",
    "60",
    "cbzxl",
  );
  const base = "http://" + compose("port", "cbzxl", "5000");
  const headers = {
    Authorization: "Bearer " + env.API_TOKEN,
    "Content-Type": "application/json",
    "X-CBZXL-Request": "1",
  };
  assert.equal((await fetch(base + "/api/overview")).status, 401);
  const overview = async () =>
    (await fetch(base + "/api/overview", { headers })).json();
  const data = await overview();
  assert.equal(data.library.root_path, "/library/source");
  assert.equal(data.totals.archives, 1);
  assert.equal(data.totals.savedBytes, 300);
  assert.equal(data.totals.needsAttention, 0);
  const job = await fetch(base + "/api/runs", {
    headers,
    method: "POST",
    body: "{}",
  });
  assert.equal(job.status, 202);
  const { id } = await job.json();
  const deadline = Date.now() + 20000;
  while ((await overview()).previous?.id !== id) {
    assert.ok(Date.now() < deadline, "Migrated scan timed out");
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal((await overview()).previous.status, "succeeded");
  compose("stop", "cbzxl");
  const migrated = new DatabaseSync(join(config, "cbzxl.sqlite3"), {
    readOnly: true,
  });
  assert.equal(
    migrated
      .prepare("SELECT lossy_state FROM archives WHERE path='book.cbz'")
      .get()?.lossy_state,
    "lossy",
  );
  migrated.close();
  assert.deepEqual(await readFile(join(source, "book.cbz")), book);
  await copyFile(backup, join(root, "restored.sqlite3"));
  const restored = new DatabaseSync(join(root, "restored.sqlite3"), {
    readOnly: true,
  });
  assert.equal(
    restored.prepare("PRAGMA integrity_check").get()?.integrity_check,
    "ok",
  );
  assert.equal(restored.prepare("SELECT count(*) n FROM archives").get()?.n, 1);
  restored.close();
  console.log(
    "Compose v5 upgrade, authentication, scan, protected history and rollback copy passed.",
  );
} catch (error) {
  try {
    console.error(compose("logs", "--tail", "40", "cbzxl"));
  } catch {}
  throw error;
} finally {
  try {
    compose("down");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}
