import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/database.ts";
import {
  activeLibrary,
  enqueue,
  remapSource,
  updateSettings,
} from "../src/library.ts";
import { configFromEnv, parsePolicy } from "../src/config.ts";
import { Worker } from "../src/worker.ts";

test("lossy jobs stay bound to their library and a paused queue does not drain", async () => {
  const db = openDatabase(":memory:");
  const library = activeLibrary(db, "/first");
  const id = enqueue(db, library, parsePolicy({ mode: "lossy" }), "all");
  const worker = new Worker(db, configFromEnv({ SOURCE_DIR: "/first" }), {
    encoder: "unused",
    decoder: "unused",
    imagemagick: "unused",
  });
  try {
    assert.throws(() => activeLibrary(db, "/second"), /SOURCE_DIR/);
    assert.throws(() => remapSource(db, "/first", "/second"), /pending/);
    updateSettings(db, library, library.name, false, 1);
    assert.throws(
      () => enqueue(db, library, parsePolicy({}), "all"),
      /disabled/,
    );
    worker.wake();
    await worker.idle();
    const row = db.prepare("SELECT * FROM runs WHERE id=?").get(id)!;
    assert.equal(row["library_root"], "/first");
    assert.equal(row["status"], "queued");
    assert.equal(worker.unavailable, false);
    worker.cancel(id);
    remapSource(db, "/first", "/second");
    assert.equal(activeLibrary(db, "/second").id, library.id);
    assert.throws(() => activeLibrary(db, "/first"), /SOURCE_DIR/);
  } finally {
    await worker.close();
    db.close();
  }
});
