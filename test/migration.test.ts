import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { migrate } from "../src/migrate.ts";
import { migrationMain } from "../src/migration-cli.ts";
import { hashFile } from "../src/files.ts";
import { openDatabase, verifyDatabase } from "../src/database.ts";

function legacy(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE converted_archives(path TEXT PRIMARY KEY,original_size INTEGER,final_size INTEGER,status TEXT,conversion_mode TEXT,review_status TEXT,review_note TEXT,converted_at TEXT);" +
      "INSERT INTO converted_archives VALUES('Series/Book.cbz',1000,700,'processed','Lossless','dismissed','Old note','2026-01-01T00:00:00Z');" +
      "CREATE TABLE runs(id TEXT,status TEXT,processed INTEGER,skipped INTEGER,failed INTEGER,bytes_saved INTEGER,started_at TEXT);" +
      "INSERT INTO runs VALUES('old-run','running',1,0,0,300,'2026-01-01T00:00:00Z');" +
      "CREATE TABLE archive_results(run_id TEXT,path TEXT,status TEXT,original_size INTEGER,final_size INTEGER,bytes_saved INTEGER);" +
      "INSERT INTO archive_results VALUES('old-run','Series/Book.cbz','processed',1000,700,300)",
  );
  db.close();
}
async function fixture() {
  const dir = await fs.mkdtemp(join(tmpdir(), "cbzxl-migration-"));
  return {
    dir,
    source: join(dir, "old.db"),
    target: join(dir, "new.db"),
    sourceRoot: join(dir, "comics"),
  };
}

test("dry run and repeat imports retain the original database", async () => {
  const f = await fixture();
  legacy(f.source);
  try {
    const before = await hashFile(f.source);
    const dry = await migrate({ ...f, dryRun: true });
    assert.equal(dry.counts.archives, 1);
    assert.equal(await hashFile(f.source), before);
    await assert.rejects(fs.stat(f.target));
    const kept = await migrate(f);
    assert.equal(kept.status, "completed");
    assert.equal(kept.sourceRemoved, false);
    assert.equal(await hashFile(f.source), before);
    assert.equal((await migrate(f)).sourceRemoved, false);
    assert.equal(await hashFile(f.source), before);
    const db = openDatabase(f.target);
    try {
      verifyDatabase(db);
      assert.equal(
        db.prepare("SELECT lossy_state FROM archives").get()!["lossy_state"],
        "unknown",
      );
      assert.equal(
        db.prepare("SELECT status FROM runs").get()!["status"],
        "interrupted",
      );
      assert.equal(
        db.prepare("SELECT state FROM issues").get()!["state"],
        "needs_review",
      );
      assert.equal(
        db.prepare("SELECT note FROM issues").get()!["note"],
        "Old note",
      );
    } finally {
      db.close();
    }
    assert.equal(await hashFile(f.source), before);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("legacy receipts recover after an earlier migrator already removed the source", async () => {
  const f = await fixture();
  try {
    legacy(f.source);
    const report = await migrate(f);
    await fs.rename(f.source, f.source + ".backup");
    await fs.writeFile(
      f.target + ".migration.json",
      JSON.stringify({ ...report, status: "published" }),
    );
    const receipt = await migrate(f);
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.sourceRemoved, true);
    assert.equal((await migrate(f)).status, "completed");
    const db = new DatabaseSync(f.target, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM imports").get()?.n, 1);
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

// Faults are injected during the first sync of the renamed database. This
// runs after a real no-replace move and before the completed receipt.
async function atPublication(
  f: Awaited<ReturnType<typeof fixture>>,
  fault: (target: string) => Promise<void>,
) {
  const path = join(await fs.realpath(f.dir), relative(f.dir, f.target));
  const open = fs.open;
  let fired = false;
  fs.open = async (...args) => {
    const handle = await open(...args);
    if (args[0] === path && !fired) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        fired = true;
        await fault(path);
        await sync();
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try {
    return await migrate(f);
  } finally {
    fs.open = open;
    syncBuiltinESMExports();
    assert.ok(fired, "the database must reach publication");
  }
}

test("publication detects a changed destination and retains the original", async () => {
  const f = await fixture();
  legacy(f.source);
  const original = await hashFile(f.source);
  try {
    await assert.rejects(
      atPublication(f, async (target) => {
        const published = new DatabaseSync(target);
        published.exec("UPDATE archives SET size=size+1");
        published.close();
      }),
      /destination changed/i,
    );
    assert.equal(await hashFile(f.source), original);
    const report = JSON.parse(
      await fs.readFile(f.target + ".migration.json", "utf8"),
    );
    assert.equal(report.sourceRemoved, false);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("publication and retry reject a replaced inode even with identical bytes", async () => {
  const f = await fixture();
  legacy(f.source);
  const original = await hashFile(f.source);
  try {
    await assert.rejects(
      atPublication(f, async (target) => {
        await fs.copyFile(target, target + ".replacement");
        await fs.rename(target + ".replacement", target);
      }),
      /destination changed/i,
    );
    await assert.rejects(migrate(f), /receipt changed/i);
    assert.equal(await hashFile(f.source), original);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("a substituted migration receipt survives without being overwritten", async () => {
  const f = await fixture();
  legacy(f.source);
  try {
    const receipt = f.target + ".migration.json";
    await assert.rejects(
      atPublication(f, async () => {
        await fs.writeFile(receipt + ".replacement", "retain this replacement");
        await fs.rename(receipt + ".replacement", receipt);
      }),
      /receipt changed/i,
    );
    assert.equal(await fs.readFile(receipt, "utf8"), "retain this replacement");
    await fs.stat(f.source);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("captured Python v3 schema and real Rust v5 schema remain valid migration inputs", async () => {
  for (const kind of ["python-v3", "rust-v5"]) {
    const f = await fixture(),
      db = new DatabaseSync(f.source);
    try {
      db.exec(
        await fs.readFile(
          new URL("./fixtures/" + kind + ".sql", import.meta.url),
          "utf8",
        ),
      );
      if (kind === "rust-v5")
        db.exec(
          "INSERT INTO schema_migrations VALUES(3,'2026-01-01T00:00:00Z');INSERT INTO libraries(id,name,root_path,created_at,updated_at) VALUES('lib','Comics','/old','2026-01-01','2026-01-01')",
        );
      db.close();
      const report = await migrate(f);
      assert.equal(report.sourceKind, kind);
      assert.equal(report.counts.libraries, 1);
      assert.ok(report.omittedTables.includes("schema_migrations"));
      if (kind === "python-v3")
        assert.deepEqual(report.omittedTables.sort(), [
          "archive_format_stats",
          "conversion_profiles",
          "schema_migrations",
        ]);
      const target = new DatabaseSync(f.target, { readOnly: true });
      verifyDatabase(target);
      if (kind === "python-v3") {
        assert.equal(
          target
            .prepare(
              "SELECT count(*) AS n FROM pages WHERE result_id IS NOT NULL",
            )
            .get()!["n"],
          1,
        );
        assert.equal(
          target.prepare("SELECT current_bytes FROM snapshots").get()![
            "current_bytes"
          ],
          700,
        );
      }
      target.close();
    } finally {
      try {
        db.close();
      } catch {}
      await fs.rm(f.dir, { recursive: true, force: true });
    }
  }
});

test("an empty migrated library publishes and recovers on storage without hard links", async (t) => {
  const f = await fixture();
  try {
    await fs.mkdir(f.sourceRoot);
    legacy(f.source);
    const db = new DatabaseSync(f.source);
    db.exec(
      "DELETE FROM converted_archives; DELETE FROM archive_results; DELETE FROM runs",
    );
    db.close();
    const before = await hashFile(f.source);
    const links = t.mock.method(fs, "link", async () => {
      throw Object.assign(new Error("No hard links"), { code: "EOPNOTSUPP" });
    });
    await assert.rejects(
      atPublication(f, async () => {
        throw new Error("interruption after rename");
      }),
      /interruption after rename/,
    );
    const report = JSON.parse(
      await fs.readFile(f.target + ".migration.json", "utf8"),
    );
    assert.equal(report.status, "prepared");
    const published = await hashFile(f.target);
    const retry = await migrate(f);
    assert.equal(retry.status, "completed");
    assert.equal(retry.counts.archives, 0);
    assert.equal(await hashFile(f.target), published);
    assert.equal(await hashFile(f.source), before);
    assert.equal(links.mock.callCount(), 0);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("a competing destination arriving after preparation is never replaced", async () => {
  const f = await fixture();
  legacy(f.source);
  const original = await hashFile(f.source);
  const receipt = join(await fs.realpath(f.dir), "new.db.migration.json");
  const rename = fs.rename;
  let arrived = false;
  try {
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (String(to) === receipt && !arrived) {
        await fs.writeFile(f.target, "another database", { flag: "wx" });
        arrived = true;
      }
    };
    syncBuiltinESMExports();
    await assert.rejects(migrate(f), /destination already exists/i);
    assert.ok(arrived);
    assert.equal(await hashFile(f.source), original);
    assert.equal(await fs.readFile(f.target, "utf8"), "another database");
    await fs.rename(f.target, f.target + ".saved");
    assert.equal((await migrate(f)).status, "completed");
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("unrecognized input, pending replacements and unrelated destinations never delete source", async () => {
  const f = await fixture();
  try {
    let db = new DatabaseSync(f.source);
    db.exec("CREATE TABLE unrelated(n INTEGER)");
    db.close();
    await assert.rejects(migrate(f), /Unrecognized/);
    await fs.stat(f.source);
    await fs.rm(f.source);
    legacy(f.source);
    db = new DatabaseSync(f.source);
    db.exec(
      "CREATE TABLE archive_commit_intents(path TEXT);INSERT INTO archive_commit_intents VALUES ('Book.cbz')",
    );
    db.close();
    await assert.rejects(migrate(f), /pending archive replacements/);
    await fs.stat(f.source);
    db = new DatabaseSync(f.source);
    db.exec("DROP TABLE archive_commit_intents");
    db.close();
    db = new DatabaseSync(f.target);
    db.exec("CREATE TABLE unrelated(n INTEGER)");
    db.close();
    const before = await hashFile(f.target);
    await assert.rejects(migrate(f), /unrelated/);
    assert.equal(await hashFile(f.target), before);
    await fs.stat(f.source);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

async function interruptedWalWriter(source: string): Promise<void> {
  const program =
    "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec(\"PRAGMA journal_mode=WAL;INSERT INTO converted_archives VALUES('Series/Wal.cbz',900,600,'processed','Lossless','open',NULL,'2026-01-02T00:00:00Z')\");process.stdout.write('ready');setInterval(()=>{},1000);";
  const child = spawn(process.execPath, ["-e", program, source], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await once(child.stdout!, "data");
    child.kill("SIGKILL");
    await once(child, "exit");
  } finally {
    child.kill("SIGKILL");
  }
  assert.ok((await fs.stat(source + "-wal")).size > 0);
}

test("migration snapshots committed WAL data left by an interrupted writer", async () => {
  const f = await fixture();
  legacy(f.source);
  try {
    await interruptedWalWriter(f.source);
    const dry = await migrate({ ...f, dryRun: true });
    assert.equal(dry.counts.archives, 2);
    const kept = await migrate(f);
    assert.equal(kept.sourceRemoved, false);
    assert.equal(kept.counts.archives, 2);
    await fs.stat(f.source);
    await fs.stat(f.source + "-wal");
    await fs.stat(f.source + "-shm");
    const target = new DatabaseSync(f.target, { readOnly: true });
    assert.equal(
      target.prepare("SELECT count(*) AS n FROM archives").get()!["n"],
      2,
    );
    verifyDatabase(target);
    target.close();
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

for (const kind of ["python", "rust"] as const)
  test(
    kind +
      " history preserves accepted lossy evidence and does not trust old reviews",
    async () => {
      const f = await fixture(),
        db = new DatabaseSync(f.source);
      const archiveTable =
        kind === "rust" ? "job_archive_outcomes" : "archive_results";
      const pageTable = kind === "rust" ? "page_outcomes" : "page_decisions";
      try {
        db.exec(
          "CREATE TABLE schema_migrations(version INTEGER);INSERT INTO schema_migrations VALUES(" +
            (kind === "rust" ? 3 : 15) +
            ");" +
            "CREATE TABLE libraries(id TEXT,name TEXT,root_path TEXT,enabled INTEGER);INSERT INTO libraries VALUES('lib','Comics','/old',1);" +
            "CREATE TABLE " +
            (kind === "rust" ? "policies" : "conversion_profiles") +
            "(id TEXT);" +
            "CREATE TABLE archives(id INTEGER,library_id TEXT,path TEXT," +
            (kind === "rust"
              ? "baseline_size INTEGER,current_size INTEGER"
              : "original_size INTEGER,final_size INTEGER") +
            ",review_status TEXT,status TEXT DEFAULT 'processed');" +
            "INSERT INTO archives VALUES(1,'lib','one.cbz',1000,800,'open','processed');INSERT INTO archives VALUES(2,'lib','two.cbz',1000,1000,'open','processed');" +
            "CREATE TABLE jobs(id TEXT,library_id TEXT,status TEXT,policy_json TEXT);INSERT INTO jobs VALUES('job','lib','succeeded','{}');" +
            "CREATE TABLE " +
            archiveTable +
            "(id INTEGER,job_id TEXT,archive_id INTEGER,path TEXT," +
            (kind === "rust" ? "outcome" : "status") +
            " TEXT);" +
            "INSERT INTO " +
            archiveTable +
            " VALUES(10,'job',1,'one.cbz','optimized');INSERT INTO " +
            archiveTable +
            " VALUES(11,'job',2,'two.cbz','retained');" +
            "CREATE TABLE " +
            pageTable +
            "(id INTEGER,job_outcome_id INTEGER,job_id TEXT,archive_id INTEGER,path TEXT,entry_path TEXT,outcome TEXT,mode TEXT,distance REAL,attempts_json TEXT);" +
            "INSERT INTO " +
            pageTable +
            " VALUES(20,10,'job',1,'one.cbz','page.jpg','converted','Lossy',0.5,'[]');" +
            "INSERT INTO " +
            pageTable +
            " VALUES(21,11,'job',2,'two.cbz','page.jpg','retained','Lossy',0.5,'[{\"mode\":\"Lossy\",\"reason\":\"larger\"}]');" +
            "CREATE TABLE review_actions(id INTEGER,archive_id INTEGER,action TEXT,note TEXT);INSERT INTO review_actions VALUES(30,1,'dismiss','Keep context');",
        );
        db.close();
        const report = await migrate(f);
        assert.equal(report.counts.pages, 2);
        const target = new DatabaseSync(f.target, { readOnly: true });
        assert.equal(
          target
            .prepare("SELECT lossy_state FROM archives WHERE id='1'")
            .get()!["lossy_state"],
          "lossy",
        );
        assert.equal(
          target
            .prepare("SELECT lossy_state FROM archives WHERE id='2'")
            .get()!["lossy_state"],
          "unknown",
        );
        assert.equal(
          target.prepare("SELECT count(*) AS n FROM issues").get()!["n"],
          1,
        );
        assert.equal(
          target.prepare("SELECT state FROM issues").get()!["state"],
          "needs_review",
        );
        assert.equal(
          target.prepare("SELECT root_path FROM libraries").get()!["root_path"],
          f.sourceRoot,
        );
        assert.equal(
          target
            .prepare(
              "SELECT count(*) AS n FROM pages WHERE result_id IS NOT NULL",
            )
            .get()!["n"],
          2,
        );
        target.close();
      } finally {
        try {
          db.close();
        } catch {}
        await fs.rm(f.dir, { recursive: true, force: true });
      }
    },
  );

test("unrelated, malformed, ambiguous and unsupported schemas never publish or remove data", async () => {
  const v3 = await fs.readFile(
    new URL("./fixtures/python-v3.sql", import.meta.url),
    "utf8",
  );
  const data =
    "CREATE TABLE source_data(important TEXT); INSERT INTO source_data VALUES('must survive');";
  const v2 =
    "CREATE TABLE converted_archives(path TEXT, original_size INTEGER, final_size INTEGER, status TEXT);";
  for (const ddl of [
    "CREATE TABLE converted_archives(unrelated TEXT);" + data,
    v2.replace("original_size INTEGER", "original_size BLOB"),
    v2 + data,
    v3 + v2,
    v3 + "INSERT INTO schema_migrations(version) VALUES(16);",
    v3 + "ALTER TABLE archives RENAME COLUMN path TO unrelated;",
    v3 + "ALTER TABLE archive_results RENAME COLUMN job_id TO unrelated;",
  ]) {
    const f = await fixture();
    try {
      const db = new DatabaseSync(f.source);
      try {
        db.exec(ddl);
      } finally {
        db.close();
      }
      const before = await hashFile(f.source);
      for (const flags of [{ dryRun: true }, {}]) {
        await assert.rejects(
          migrate({ ...f, ...flags }),
          /Unrecognized|Unsupported/,
        );
        assert.equal(await hashFile(f.source), before);
        await assert.rejects(fs.stat(f.target), { code: "ENOENT" });
      }
    } finally {
      await fs.rm(f.dir, { recursive: true, force: true });
    }
  }
});

test("the CLI and programmatic importer both reject source removal", async () => {
  const f = await fixture();
  try {
    legacy(f.source);
    const before = await hashFile(f.source);
    await assert.rejects(
      migrationMain([f.source, "--remove-source"]),
      /--remove-source/,
    );
    for (const dryRun of [true, false]) {
      const flags = { ...f, dryRun, removeSource: true };
      await assert.rejects(migrate(flags), /removal is unsupported/);
    }
    assert.equal(await hashFile(f.source), before);
    await assert.rejects(fs.stat(f.target), { code: "ENOENT" });
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("Rust v5 automatic review statuses create no issues while real decisions survive", async () => {
  const f = await fixture();
  try {
    const legacy = new DatabaseSync(f.source);
    try {
      legacy.exec(
        await fs.readFile(
          new URL("./fixtures/rust-v5.sql", import.meta.url),
          "utf8",
        ),
      );
      legacy.exec(`
        INSERT INTO schema_migrations VALUES(3,'2026-01-01');
        INSERT INTO libraries(id,name,root_path,created_at,updated_at)
          VALUES('lib','Library','/old','2026-01-01','2026-01-01');
        INSERT INTO archives(id,library_id,path,status,review_status,created_at,updated_at)
          VALUES (1,'lib','clean.cbz','processed','reviewed','2026-01-01','2026-01-01'),
                 (2,'lib','note.cbz','processed','reviewed','2026-01-01','2026-01-01'),
                 (3,'lib','action.cbz','processed','reviewed','2026-01-01','2026-01-01'),
                 (4,'lib','timestamp.cbz','processed','reviewed','2026-01-01','2026-01-01');
        UPDATE archives SET review_note='Check next scan' WHERE id=2;
        INSERT INTO review_actions(archive_id,action,note,created_at)
          VALUES (3,'dismiss','Operator note','2026-01-02');
        UPDATE archives SET reviewed_at='2026-01-02' WHERE id=4;
      `);
    } finally {
      legacy.close();
    }
    const report = await migrate(f);
    assert.equal(report.counts.issues, 3);
    const db = new DatabaseSync(f.target, { readOnly: true });
    try {
      assert.deepEqual(
        db
          .prepare(
            `
        SELECT archive_id, note FROM issues
        WHERE state='needs_review' AND kind='imported_review' ORDER BY archive_id
      `,
          )
          .all()
          .map((row) => [row.archive_id, row.note]),
        [
          ["2", "Check next scan"],
          ["3", "Operator note"],
          ["4", ""],
        ],
      );
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("indexed import preserves sparse Rust outcome links under a small V8 heap", async () => {
  const f = await fixture();
  try {
    const db = new DatabaseSync(f.source);
    try {
      db.exec(
        await fs.readFile(
          new URL("./fixtures/rust-v5.sql", import.meta.url),
          "utf8",
        ),
      );
      db.exec(`
        INSERT INTO schema_migrations VALUES(3,'2026-01-01');
        INSERT INTO libraries(id,name,root_path,created_at,updated_at)
          VALUES('lib','Library','/old','2026-01-01','2026-01-01');
        INSERT INTO jobs(id,source,library_id,status,policy_json,queued_at)
          VALUES('job','manual','lib','succeeded','{}','2026-01-01');
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<2048)
          INSERT INTO archives(id,library_id,path,status,created_at,updated_at)
          SELECT n,'lib','book-'||n||'.cbz','processed','2026-01-01','2026-01-01' FROM seq;
        INSERT INTO job_archive_outcomes(id,job_id,archive_id,path,outcome,created_at)
          SELECT id*2,'job',id,path,'optimized',created_at FROM archives;
        INSERT INTO page_outcomes(job_outcome_id,entry_path,outcome,created_at)
          SELECT id,'001.jpg','converted',created_at FROM job_archive_outcomes;
      `);
    } finally {
      db.close();
    }
    const report = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--max-old-space-size=32",
          fileURLToPath(new URL("../src/migration-cli.ts", import.meta.url)),
          f.source,
          "--target",
          f.target,
          "--source-root",
          f.sourceRoot,
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(report.counts.pages, 2048);
    assert.equal(report.sourceRemoved, false);
    const target = new DatabaseSync(f.target, { readOnly: true });
    try {
      const links = target
        .prepare(
          `
        SELECT count(*) AS matched FROM pages p JOIN results r ON r.id=p.result_id
        WHERE p.archive_id=r.archive_id AND r.id=2*r.archive_id
      `,
        )
        .get();
      assert.equal(links?.matched, 2048);
    } finally {
      target.close();
    }
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("Python page links fall back to normalized run paths without archive IDs", async () => {
  const f = await fixture();
  try {
    const db = new DatabaseSync(f.source);
    try {
      db.exec(
        await fs.readFile(
          new URL("./fixtures/python-v3.sql", import.meta.url),
          "utf8",
        ),
      );
      db.exec(`
        UPDATE archive_results SET path='/old-library/Series/Book.cbz',archive_id=NULL;
        UPDATE page_decisions SET path='/old-library/Series/Book.cbz',archive_id=NULL;
      `);
    } finally {
      db.close();
    }
    await migrate(f);
    const target = new DatabaseSync(f.target, { readOnly: true });
    try {
      const link = target
        .prepare(
          `
        SELECT p.archive_id FROM pages p JOIN results r ON p.result_id=r.id
        WHERE p.archive_id=r.archive_id AND r.path='Series/Book.cbz'
      `,
        )
        .get();
      assert.equal(link?.archive_id, "1");
    } finally {
      target.close();
    }
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("a visible target after interrupted rename requires durable file and ancestor sync", async () => {
  const f = await fixture();
  f.target = join(f.dir, "new", "nested", "target.db");
  legacy(f.source);
  const before = await hashFile(f.source);
  const open = fs.open;
  try {
    const options = f;
    await assert.rejects(
      atPublication(f, async () => {
        throw new Error("interrupted immediately after rename");
      }),
      /interrupted immediately after rename/,
    );
    const target = await fs.realpath(f.target);
    const directory = dirname(target);
    const parent = dirname(directory);
    for (const required of [target, directory, parent, dirname(parent)]) {
      let failed = false;
      fs.open = async (...args) => {
        const handle = await open(...args);
        if (args[0] === required && !failed) {
          handle.sync = async () => {
            failed = true;
            throw new Error("destination sync failed");
          };
        }
        return handle;
      };
      syncBuiltinESMExports();
      await assert.rejects(migrate(options), /destination sync failed/);
      assert.equal(failed, true, required);
      assert.equal(await hashFile(f.source), before);
      const report = JSON.parse(
        await fs.readFile(target + ".migration.json", "utf8"),
      );
      assert.equal(report.status, "prepared");
    }
    fs.open = open;
    syncBuiltinESMExports();
    assert.equal((await migrate(options)).sourceRemoved, false);
    assert.equal(await hashFile(f.source), before);
  } finally {
    fs.open = open;
    syncBuiltinESMExports();
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("a different database substituted immediately after opening cannot authorize migration", async () => {
  const f = await fixture();
  legacy(f.source);
  const original = await hashFile(f.source);
  const replacement = join(f.dir, "replacement.db");
  await fs.copyFile(f.source, replacement);
  const expected = (await fs.stat(replacement, { bigint: true })).ino;
  const lstat = fs.lstat;
  let replaced = false;
  try {
    fs.lstat = (async (...args: Parameters<typeof fs.lstat>) => {
      if (!replaced && String(args[0]) === f.source + "-wal") {
        await fs.rename(replacement, f.source);
        replaced = true;
      }
      return lstat(...args);
    }) as typeof fs.lstat;
    syncBuiltinESMExports();
    await assert.rejects(migrate(f), /Source changed while opening/);
    assert.equal(replaced, true);
    assert.equal((await fs.stat(f.source, { bigint: true })).ino, expected);
    assert.equal(await hashFile(f.source), original);
    await assert.rejects(fs.stat(f.target), { code: "ENOENT" });
  } finally {
    fs.lstat = lstat;
    syncBuiltinESMExports();
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("closing a rejected snapshot preserves replacement WAL and SHM files", async () => {
  const f = await fixture();
  try {
    legacy(f.source);
    await interruptedWalWriter(f.source);
    const before = await hashFile(f.source);
    const replacement = "replacement sidecar";
    await assert.rejects(
      atPublication(f, async () => {
        for (const suffix of ["-wal", "-shm"]) {
          await fs.rename(f.source + suffix, f.source + ".saved" + suffix);
          await fs.writeFile(f.source + suffix, replacement);
        }
      }),
      /Source changed during migration/,
    );
    assert.equal(await hashFile(f.source), before);
    for (const suffix of ["-wal", "-shm"])
      assert.equal(await fs.readFile(f.source + suffix, "utf8"), replacement);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("a WAL commit between snapshot pinning and sidecar sampling prevents publication", async () => {
  const f = await fixture();
  legacy(f.source);
  const writer = new DatabaseSync(f.source);
  writer.exec(
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE converted_archives SET status='processed2'",
  );
  const lstat = fs.lstat;
  let committed = false;
  try {
    fs.lstat = (async (...args: Parameters<typeof fs.lstat>) => {
      if (!committed && String(args[0]) === f.source + "-wal") {
        writer.exec(
          "INSERT INTO converted_archives(path,status) VALUES('late.cbz','processed')",
        );
        writer.close();
        committed = true;
      }
      return lstat(...args);
    }) as typeof fs.lstat;
    syncBuiltinESMExports();
    await assert.rejects(migrate(f), /Source changed during migration/);
    assert.ok(committed);
    await assert.rejects(fs.stat(f.target), { code: "ENOENT" });
    const original = new DatabaseSync(f.source, { readOnly: true });
    try {
      assert.equal(
        original.prepare("SELECT count(*) AS n FROM converted_archives").get()
          ?.n,
        2,
      );
    } finally {
      original.close();
    }
    const retry = await migrate(f);
    assert.equal(retry.counts.archives, 2);
    assert.equal(retry.sourceRemoved, false);
  } finally {
    fs.lstat = lstat;
    syncBuiltinESMExports();
    if (writer.isOpen) writer.close();
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});
