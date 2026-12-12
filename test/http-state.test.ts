import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { configFromEnv, prepareDirectories } from "../src/config.ts";
import { openDatabase } from "../src/database.ts";
import { applicationServer } from "../src/http.ts";
import { activeLibrary } from "../src/library.ts";
import { Worker } from "../src/worker.ts";

// Deliver an optional settings mutation between two request body chunks.
// Direct dispatch makes the race deterministic without opening a socket.
function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const db = openDatabase(":memory:");
  const source = mkdtempSync(join(tmpdir(), "cbzxl-http-source-"));
  const config = configFromEnv({ ...env, SOURCE_DIR: source });
  const library = activeLibrary(db, config.source);
  const worker = new Worker(db, config, {
    encoder: "unused", decoder: "unused", imagemagick: "unused",
  });
  t.after(async () => {
    await worker.close();
    db.close();
    await rm(source, { recursive: true, force: true });
  });
  const wake = t.mock.method(worker, "wake", () => {});
  const handler = applicationServer(db, config, worker).listeners("request")[0]!;
  async function request(
    method: string,
    url: string,
    body = {},
    betweenChunks?: () => Promise<void>,
    headers = {},
  ) {
    const input = JSON.stringify(body);
    const req = {
      method, url,
      headers: {
        host: "localhost:5000",
        "content-type": "application/json",
        "x-cbzxl-request": "1",
        ...headers,
      },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(input.slice(0, 1));
        await betweenChunks?.();
        yield Buffer.from(input.slice(1));
      },
    };
    let status = 0, data;
    const res = {
      setHeader() {},
      writeHead(value: number) { status = value; },
      end(message: string) { data = JSON.parse(message); },
    };
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return { status, data: data as unknown };
  }
  return { db, library, request, worker, wake, config };
}

test("a mid-request pause prevents enqueue and resume wakes pending work", async (t) => {
  const { db, request, wake } = fixture(t);
  const settings = { name: "Books", enabled: false, effort: 4 };
  let paused = 0;
  const run = await request("POST", "/api/runs", {}, async () => {
    paused = (await request("PATCH", "/api/settings", settings)).status;
  });
  assert.equal(paused, 200);
  assert.equal(run.status, 409);
  assert.equal(db.prepare("SELECT count(*) AS n FROM runs").get()!.n, 0);
  assert.equal(wake.mock.callCount(), 0);
  settings.enabled = true;
  assert.equal((await request("PATCH", "/api/settings", settings)).status, 200);
  assert.equal(wake.mock.callCount(), 1);
});

test("readiness distinguishes a stopped worker from a processing error", async (t) => {
  const { worker, request } = fixture(t);
  worker.error = "archive failed";
  assert.equal((await request("GET", "/health")).status, 200);
  worker.unavailable = true;
  assert.deepEqual(await request("GET", "/health"), {
    status: 503, data: { status: "unavailable" },
  });
  assert.equal((await request("GET", "/live")).status, 200);
});

test("review and reopen events preserve the previous decision with its timestamp", async (t) => {
  const { db, request } = fixture(t);
  db.exec(`
    INSERT INTO issues(id,kind,message,note,created_at,updated_at)
      VALUES(1,'imported_review','Please review','Prior note','2025','2025');
  `);
  for (const [state, note] of [
    ["reviewed", "Checked"], ["needs_review", "Investigate"], ["reviewed", "Done"],
  ]) {
    assert.equal((await request("PATCH", "/api/issues/1", { state, note })).status, 200);
  }
  const { issue, events } = (await request("GET", "/api/issues/1")).data as {
    issue: { note: string };
    events: { state: string; note: string; created_at: string }[];
  };
  assert.equal(issue.note, "Done");
  assert.deepEqual(events.map((e) => [e.state, e.note]), [
    ["reviewed", "Done"],
    ["needs_review", "Investigate"],
    ["reviewed", "Checked"],
    ["needs_review", "Prior note"],
  ]);
  assert.equal(events.at(-1)!.created_at, "2025");
  assert.ok(events.slice(0, 3).every((e) => Number.isFinite(Date.parse(e.created_at))));
  const page = await request("GET", "/api/issues/1?limit=2&offset=2");
  assert.deepEqual((page.data as { events: unknown[] }).events, events.slice(2));
  assert.equal((await request("GET", "/api/issues/2")).status, 404);
});

test("batch decisions share a note, preserve history and honor every filter across pages", async (t) => {
  const { db, library, request } = fixture(t);
  db.prepare(`
    INSERT INTO archives(id,library_id,path,status,lossy_state,created_at,updated_at)
      VALUES ('book',?,'book.cbz','failed','lossy','','')
  `).run(library.id);
  db.exec(`
    INSERT INTO libraries(id,name,root_path) VALUES ('other','Elsewhere','/elsewhere');
    INSERT INTO archives(id,library_id,path,created_at,updated_at)
      VALUES ('foreign','other','other.cbz','','');
    INSERT INTO issues(id,archive_id,kind,message,note,created_at,updated_at) VALUES
      (1,'book','bad_zip','first','Imported','2025','2025'),
      (2,'book','bad_zip','second','','2026','2026'),
      (3,'book','resource_limit','third','','2026','2026'),
      (4,'foreign','bad_zip','other library','','2026','2026'),
      (5,NULL,'bad_zip','ambiguous','','2026','2026');
  `);
  const list = async (state: string, offset = 0) => (await request(
    "GET", "/api/issues?state=" + state + "&kind=bad_zip&limit=1&offset=" + offset,
  )).data as { total: number; items: { id: number }[]; kinds: unknown[]; version: string };
  const first = await list("needs_review");
  const second = await list("needs_review", 1);
  assert.equal(first.version, second.version);
  assert.equal(first.total, 2);
  assert.deepEqual(first.kinds, [{ kind: "bad_zip", count: 2 }, { kind: "resource_limit", count: 1 }]);
  assert.equal(first.items[0]!.id, 2);
  assert.equal(second.items[0]!.id, 1);
  const body = {
    action: "review", state: "needs_review", kind: "bad_zip", version: first.version, note: "Checked",
  };
  const batch = (input: object) => request("POST", "/api/issues/batch", { ...body, ...input });
  for (const bad of [
    {}, { ids: [] }, { ids: ["1"] }, { ids: [-1] }, { ids: [1], all: true }, { ids: [], all: true },
    { ids: [1], version: "" }, { ids: [1], state: "all" }, { all: true, note: " " },
    { all: true, action: "reopen" }, { all: "true" },
  ]) assert.equal((await batch(bad)).status, 400, JSON.stringify(bad));
  for (const ids of [[1, 4], [1, 5], [2, 3], [1, 99]])
    assert.equal((await batch({ ids })).status, 409);
  assert.equal(db.prepare("SELECT count(*) n FROM review_events").get()!.n, 0);

  assert.deepEqual(await batch({ all: true }), {
    status: 200, data: { matched: 2, updated: 2, queued: 0, skipped: 0, id: null },
  });
  assert.equal((await list("needs_review")).total, 0);
  const reviewed = await list("reviewed");
  assert.equal(reviewed.total, 2);
  assert.equal((await batch({
    ids: [2, 1, 2], action: "reopen", state: "reviewed", note: "Check again", version: reviewed.version,
  })).status, 200);
  assert.deepEqual(db.prepare("SELECT issue_id,note FROM review_events ORDER BY id")
    .all().map((row) => [row.issue_id, row.note]), [
      [1, "Imported"], [1, "Checked"], [2, "Checked"], [1, "Check again"], [2, "Check again"],
    ]);
  assert.equal(db.prepare("SELECT lossy_state FROM archives WHERE id='book'").get()!.lossy_state, "lossy");
  assert.equal((await batch({ all: true })).status, 409);
  const open = await list("needs_review");
  assert.equal((await batch({ ids: [1], version: open.version })).status, 200);
  assert.equal((await list("needs_review")).total, 1);
});

test("batch selection catches mid-request changes before any decision is written", async (t) => {
  const { db, request } = fixture(t);
  db.exec(`
    INSERT INTO issues(id,kind,message,created_at,updated_at)
      VALUES(1,'failure','Please review','2025','2025'),(2,'failure','Problem','2025','2025');
  `);
  const list = async () => (await request("GET", "/api/issues")).data as { version: string };
  const choose = async (sql: string) => request("POST", "/api/issues/batch", {
    action: "review", state: "needs_review", all: true, note: "Done", version: (await list()).version,
  }, async () => db.exec(sql));
  assert.equal((await choose("UPDATE issues SET message='New error' WHERE id=1")).status, 409);
  assert.equal((await choose(`
    INSERT INTO issues(id,kind,message,created_at,updated_at) VALUES(3,'failure','new','2025','2025')
  `)).status, 409);
  assert.equal(db.prepare("SELECT count(*) n FROM issues WHERE state='reviewed'").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM review_events").get()!.n, 0);
});

test("disabled and offline converted storage prevent retries", async (t) => {
  const { db, library, request, config } = fixture(t);
  db.prepare(`
    INSERT INTO archives(id,library_id,path,location,status,created_at,updated_at)
      VALUES('book',?,'test.cbz','converted','optimized','','')
  `).run(library.id);
  db.exec(`
    INSERT INTO issues(id,archive_id,kind,message,created_at,updated_at)
      VALUES(1,'book','inspection','Please review','','');
    INSERT INTO results(archive_id,path,outcome,mode,created_at)
      VALUES('book','test.cbz','optimized','lossless','2025'),
            ('book','test.cbz','unchanged','lossless','2026');
  `);
  const { issue } = (await request("GET", "/api/issues/1")).data as { issue: { offline: boolean } };
  assert.equal(issue.offline, true);
  const { archive } = (await request("GET", "/api/archives/book?limit=1")).data as {
    archive: { offline: boolean; lastReplacement: unknown };
  };
  assert.equal(archive.offline, true);
  assert.deepEqual(archive.lastReplacement, { created_at: "2025", mode: "lossless" });
  const retry = () => request("POST", "/api/runs", { archiveId: "book" });
  assert.equal((await retry()).status, 409);
  config.converted = "/synthetic-converted";
  db.exec("UPDATE archives SET status='offline'");
  assert.equal((await retry()).status, 409);
  db.exec("UPDATE archives SET status='optimized'");
  assert.equal((await retry()).status, 202);
});

test("trends select the newest measurement by time, breaking ties by id", async (t) => {
  const { db, library, request } = fixture(t);
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const insert = db.prepare(
    "INSERT INTO snapshots(library_id,recorded_at,current_bytes) VALUES (?,?,?)",
  );
  insert.run(library.id, day + "T20:00:00.000Z", 200);
  insert.run(library.id, day + "T20:00:00.000Z", 201);
  insert.run(library.id, day + "T10:00:00.000Z", 100);
  insert.run(library.id, new Date(Date.now() + 86400000).toISOString(), 300);
  insert.run(library.id, new Date(Date.now() - 10 * 86400000).toISOString(), 50);
  const response = await request("GET", "/api/trends?days=7");
  assert.equal(response.status, 200);
  const { points } = response.data as { points: { recorded_at: string; current_bytes: number }[] };
  assert.deepEqual(points.map((p) => [p.recorded_at, p.current_bytes]), [
    [day + "T20:00:00.000Z", 201],
  ]);
});

test("container binds require an explicit public host and matching browser origin", async (t) => {
  const { request } = fixture(t, {
    HOST: "0.0.0.0",
    ALLOWED_HOSTS: "books.example.org, [2001:db8::1]",
  });
  const get = (host: string, origin?: string) =>
    request("GET", "/health", {}, undefined, { host, origin }).then((r) => r.status);
  assert.equal(await get("localhost:5000"), 200);
  assert.equal(await get("127.0.0.1"), 200);
  assert.equal(await get("[::1]:5000"), 200);
  assert.equal(await get("unknown.example.org"), 403);
  assert.equal(await get("books.example.org:8443", "https://books.example.org:8443"), 200);
  assert.equal(await get("books.example.org:8443", "https://books.example.org"), 403);
  assert.equal(await get("[2001:db8::1]:5000"), 200);
  assert.equal(await get("books.example.org/path"), 400);
  for (const value of ["*", "bad:5000", "https://books.example.org", "a,,b"])
    assert.throws(() => configFromEnv({ ALLOWED_HOSTS: value }), /ALLOWED_HOSTS/);
});

test("scratch preflight requires a writable directory and leaves no probe", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cbzxl-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = configFromEnv({
    SOURCE_DIR: join(dir, "source"),
    SCRATCH_DIR: join(dir, "scratch"),
  });
  await mkdir(config.source);
  await prepareDirectories(config);
  assert.deepEqual(await readdir(config.scratch), []);
  if (process.getuid?.() === 0 || process.platform === "win32") return;
  await chmod(config.scratch, 0o500);
  try {
    await assert.rejects(prepareDirectories(config), { code: "EACCES" });
  } finally {
    await chmod(config.scratch, 0o700);
  }
});

test("a previous thread limit can be retained when disabling a schedule after a CPU limit change", async (t) => {
  const { request, config } = fixture(t, { CPU_LIMIT: "4" });
  const schedule = {
    kind: "interval", hours: 6, enabled: true, scope: "changed",
    policy: { mode: "lossless", threads: 4 },
  };
  const put = (enabled: boolean) => request("PUT", "/api/schedule", { ...schedule, enabled });
  assert.equal((await put(true)).status, 200);
  config.threads = 2;
  assert.equal((await put(false)).status, 200);
  assert.equal((await put(true)).status, 400);
  const saved = (await request("GET", "/api/schedule")).data as { nextRun: string | null };
  assert.equal(saved.nextRun, null);
});

test("the schedule endpoint validates policies and saves one opt-in schedule per library", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-07-01T23:00:00Z") });
  const { request, db, wake } = fixture(t, {
    API_TOKEN: "test-token", ENCODER_EFFORT: "6", CPU_LIMIT: "2",
  });
  const auth = { authorization: "Bearer test-token" };
  const get = () => request("GET", "/api/schedule", {}, undefined, auth);
  const put = (body: object, extra = {}) =>
    request("PUT", "/api/schedule", body, undefined, { ...auth, ...extra });
  assert.equal((await request("GET", "/api/schedule")).status, 401);
  assert.deepEqual((await get()).data, { schedule: null, nextRun: null, error: null });
  const schedule = {
    kind: "weekly", enabled: true, days: [0, 5], time: "23:00", timeZone: "Europe/London",
    scope: "changed", policy: { mode: "lossless" },
  };
  assert.equal((await put(schedule, { "x-cbzxl-request": "" })).status, 415);
  assert.equal((await put(schedule, { origin: "https://other.example" })).status, 403);
  const saved = await put(schedule);
  assert.equal(saved.status, 200);
  const { nextRun } = saved.data as { nextRun: string };
  assert.equal(nextRun, "2026-07-03T22:00:00.000Z");
  assert.deepEqual(saved.data, {
    schedule: { ...schedule, policy: { mode: "lossless", effort: 6, distance: 0 } },
    nextRun, error: null,
  });
  for (const bad of [
    { kind: "unknown" }, { enabled: "true" }, { scope: "other" },
    { days: [] }, { days: [1, 1] }, { days: [-1, 7] }, { days: [1.5] }, { days: ["0"] },
    { time: "25:00" }, { time: "1:15" }, { timeZone: "+02:00" }, { timeZone: "Missing/Zone" },
    { kind: "interval", hours: 0 }, { kind: "interval", hours: 169 }, { kind: "interval", hours: 1.2 },
    { policy: { mode: "lossy", distance: 4 } }, { policy: { effort: 11 } },
    { policy: { threads: 3 } }, { policy: { threads: 0 } },
  ]) assert.equal((await put({ ...schedule, ...bad })).status, 400, JSON.stringify(bad));
  assert.deepEqual(await get(), saved);
  const interval = {
    kind: "interval", hours: 168, enabled: true, scope: "all",
    policy: { mode: "lossy", effort: 2, distance: 1, threads: 1 },
  };
  assert.equal((await put(interval)).status, 200);
  assert.deepEqual(((await get()).data as { schedule: unknown }).schedule, interval);
  assert.deepEqual((await put({ ...interval, enabled: false })).data, {
    schedule: { ...interval, enabled: false }, nextRun: null, error: null,
  });
  assert.equal(wake.mock.callCount(), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM runs").get()!.n, 0);
});
