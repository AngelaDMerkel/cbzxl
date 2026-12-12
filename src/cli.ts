import { parseArgs } from "node:util";
import { configFromEnv, prepareDirectories } from "./config.ts";
import { lockDatabasePath, openDatabase, verifyDatabase } from "./database.ts";
import { activeLibrary, remapSource } from "./library.ts";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { exists } from "./files.ts";
import { SCHEMA_ID } from "./database.ts";
import { findTools } from "./codec.ts";
import { Worker } from "./worker.ts";
import { applicationServer } from "./http.ts";
import { startScheduler } from "./schedule.ts";

async function main() {
  const { positionals } = parseArgs({ allowPositionals: true });
  const command = positionals[0] ?? "run";
  if (
    command === "remap-source"
      ? positionals.length !== 2
      : positionals.length > 1 || !["run", "check"].includes(command)
  )
    throw new Error("Usage: node src/cli.ts [run|check|remap-source OLD_ROOT]");
  const config = await prepareDirectories(configFromEnv());
  if (command === "check") {
    // Never initialize, upgrade or reassign an existing library in preflight.
    await mkdir(dirname(config.database), { recursive: true });
    await access(dirname(config.database), constants.W_OK);
    if (await exists(config.database)) {
      await access(config.database, constants.R_OK | constants.W_OK);
      const existing = new DatabaseSync(config.database, { readOnly: true });
      try {
        if (
          existing.prepare("PRAGMA application_id").get()?.application_id !==
            SCHEMA_ID ||
          existing.prepare("PRAGMA user_version").get()?.user_version !== 1
        )
          throw new Error("Unsupported database. Check the migration guide.");
        verifyDatabase(existing);
        if (existing.prepare("SELECT 1 FROM libraries LIMIT 1").get())
          activeLibrary(existing, config.source);
      } finally {
        existing.close();
      }
    }
    await findTools(config);
    console.log("Database, directories, and codecs are ready");
    return;
  }
  if (command === "remap-source" && !(await exists(config.database)))
    throw new Error("Cannot remap a missing database");
  const unlock = lockDatabasePath(config.database);
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase(config.database);
    verifyDatabase(db);
    if (command === "remap-source") {
      remapSource(db, resolve(positionals[1]!), config.source);
      console.log("Library root updated to " + config.source);
      db.close();
      unlock();
      return;
    }
    activeLibrary(db, config.source);
    const tools = await findTools(config);
    const worker = new Worker(db, config, tools);
    await worker.initialize();
    const server = applicationServer(db, config, worker);
    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    console.log("CBZXL is ready at http://" + config.host + ":" + config.port);
    const scheduler = startScheduler(db, config.source, () => worker.wake());
    let closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      clearInterval(scheduler);
      server.close();
      server.closeIdleConnections();
      await worker.close();
      db!.close();
      unlock();
    };
    process.once("SIGINT", () => void close());
    process.once("SIGTERM", () => void close());
  } catch (error) {
    db?.close();
    unlock();
    throw error;
  }
}
if (import.meta.main)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
