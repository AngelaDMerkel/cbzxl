import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { parsePolicy } from "../src/config.ts";
import { openDatabase } from "../src/database.ts";
import { activeLibrary, enqueue, nextRun, updateSettings } from "../src/library.ts";
import { nextOccurrence } from "../src/recurrence.ts";
import { checkSchedule, getSchedule, saveSchedule, startScheduler } from "../src/schedule.ts";

const started = Date.parse("2026-01-01T10:12:13.000Z");
const hour = 3_600_000;
const every = { kind: "interval", hours: 2, scope: "all", enabled: true };
const policy = parsePolicy({ mode: "lossy", distance: 0.7, effort: 4, threads: 1 });
const weekly = {
  kind: "weekly" as const, days: [0], time: "02:30", timeZone: "America/New_York",
};

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cbzxl-schedule-")));
  const root = join(dir, "books");
  mkdirSync(root);
  const database = join(dir, "state.sqlite3");
  const db = openDatabase(database);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, root, library: activeLibrary(db, root), database };
}

test("weekday times use the library's requested zone and skip missing or repeated minutes", () => {
  const next = (after: string, overrides = {}) =>
    new Date(nextOccurrence({ ...weekly, ...overrides }, Date.parse(after))).toISOString();
  // The clocks jump from 01:59 to 03:00 on March 8.
  assert.equal(next("2026-03-01T07:30:00Z"), "2026-03-15T06:30:00.000Z");
  assert.equal(next("2026-03-07T23:00:00Z", { days: [0, 1] }), "2026-03-09T06:30:00.000Z");
  assert.equal(next("2026-11-01T05:00:00Z", { time: "01:30" }), "2026-11-01T05:30:00.000Z");
  assert.equal(next("2026-11-01T05:30:00Z", { time: "01:30" }), "2026-11-08T06:30:00.000Z");
  assert.equal(next("2026-01-03T18:00:00Z", { time: "00:00", timeZone: "Asia/Kathmandu" }),
    "2026-01-03T18:15:00.000Z");
});

test("schedule and queue cursor survive restarts without duplicates or cadence drift", (t) => {
  const { db, root, library, database } = fixture(t);
  assert.deepEqual(getSchedule(db, library), { version: null, schedule: null, nextRun: null, error: null });
  saveSchedule(db, library, every, policy, started);
  const { version } = getSchedule(db, library);
  assert.ok(version);
  assert.equal(checkSchedule(db, root, started + hour), false);
  db.close();

  const reopened = openDatabase(database);
  try {
    const due = started + 2 * hour;
    assert.equal(checkSchedule(reopened, root, due + 10_000), true);
    assert.deepEqual(getSchedule(reopened, library), {
      version, schedule: { ...every, policy }, nextRun: new Date(due + 2 * hour).toISOString(), error: null,
    });
    const run = nextRun(reopened, root)!;
    assert.deepEqual(JSON.parse(run.policy_json), policy);
    assert.equal(run.scope, "all");
    assert.equal(reopened.prepare("SELECT source FROM runs").get()!.source, "scheduled");
    reopened.exec("UPDATE runs SET status='succeeded'");
  } finally {
    reopened.close();
  }
  const again = openDatabase(database);
  try {
    assert.equal(checkSchedule(again, root, started + 2 * hour + 20_000), false);
    assert.equal(checkSchedule(again, root, started + 101 * hour), false);
    assert.equal(getSchedule(again, library).nextRun, new Date(started + 102 * hour).toISOString());
    assert.equal(checkSchedule(again, root, started + 102 * hour), true);
    assert.equal(again.prepare("SELECT count(*) n FROM runs").get()!.n, 2);
  } finally {
    again.close();
  }
});

test("returning during a valid slot still fires just that slot", (t) => {
  const { db, root, library } = fixture(t);
  saveSchedule(db, library, { ...weekly, enabled: true, scope: "changed" }, policy, started);
  const due = Date.parse("2026-01-18T07:30:00Z");
  assert.equal(checkSchedule(db, root, due + 11_000), true);
  assert.equal(getSchedule(db, library).nextRun, "2026-01-25T07:30:00.000Z");
  assert.equal(db.prepare("SELECT count(*) n FROM runs").get()!.n, 1);
});

test("queued, active, paused, and disabled schedules never stack jobs", (t) => {
  const { db, root, library } = fixture(t);
  saveSchedule(db, library, every, policy, started);
  enqueue(db, library, parsePolicy({}), "changed");
  assert.equal(checkSchedule(db, root, started + 2 * hour), false);
  nextRun(db, root);
  assert.equal(checkSchedule(db, root, started + 4 * hour), false);
  db.exec("UPDATE runs SET status='succeeded'");
  updateSettings(db, library, "Books", false, 7);
  assert.equal(getSchedule(db, activeLibrary(db, root)).nextRun, null);
  assert.equal(checkSchedule(db, root, started + 6 * hour), false);
  updateSettings(db, library, "Books", true, 7);
  assert.equal(checkSchedule(db, root, started + 6 * hour + 20_000), false);
  saveSchedule(db, library, { ...every, enabled: false }, policy, started + 7 * hour);
  assert.equal(getSchedule(db, library).nextRun, null);
  assert.equal(checkSchedule(db, root, started + 8 * hour), false);
  assert.equal(db.prepare("SELECT count(*) n FROM runs").get()!.n, 1);
});

for (const condition of ["paused", "running", "queued"] as const) {
  test(`a slot that was ${condition} is skipped even if free by the next poll`, (t) => {
    const { db, root, library } = fixture(t);
    const due = started + 2 * hour;
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: due - 5000 });
    saveSchedule(db, library, every, policy, started);
    let id: string | undefined;
    if (condition === "paused") updateSettings(db, library, library.name, false, 7);
    else {
      id = enqueue(db, library, parsePolicy({}), "changed");
      if (condition === "running") nextRun(db, root);
    }
    const wake = t.mock.fn();
    const timer = startScheduler(db, root, wake);
    try {
      t.mock.timers.tick(10_000); // Resume or finish five seconds after the due time.
      if (condition === "paused") updateSettings(db, library, library.name, true, 7);
      else db.prepare("UPDATE runs SET status=?,finished_at=? WHERE id=?").run(
        condition === "running" ? "succeeded" : "cancelled", new Date().toISOString(), id!,
      );
      t.mock.timers.tick(5000);
      assert.equal(wake.mock.callCount(), 1); // Startup only.
      assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE source='scheduled'").get()?.n, 0);
      assert.equal(getSchedule(db, library).nextRun, new Date(due + 2 * hour).toISOString());
      assert.equal(checkSchedule(db, root, due + 2 * hour), true);
    } finally {
      clearInterval(timer);
    }
  });
}

test("a moved library blocks a schedule until explicitly saved again", (t) => {
  const { db, library, root } = fixture(t);
  saveSchedule(db, library, every, policy, started);
  renameSync(root, root + "-old");
  mkdirSync(root);
  assert.equal(checkSchedule(db, root, started + 2 * hour), false);
  assert.equal(getSchedule(db, library).nextRun, null);
  assert.match(getSchedule(db, library).error!, /Source directory changed/);
  assert.equal(nextRun(db, root), undefined);
  saveSchedule(db, library, every, policy, started + 2 * hour);
  assert.equal(getSchedule(db, library).error, null);
  assert.equal(checkSchedule(db, root, started + 4 * hour), true);
  renameSync(root, root + "-second");
  mkdirSync(root);
  assert.equal(nextRun(db, root), undefined);
  assert.equal(db.prepare("SELECT status FROM runs").get()!.status, "interrupted");
});

test("a failed cursor update rolls back the scheduled enqueue", (t) => {
  const { db, root, library } = fixture(t);
  saveSchedule(db, library, every, policy, started);
  db.exec("CREATE TRIGGER stop_write BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT,'write failure'); END");
  assert.throws(() => checkSchedule(db, root, started + 2 * hour), /write failure/);
  assert.equal(nextRun(db, root), undefined);
  db.exec("DROP TRIGGER stop_write");
  assert.equal(checkSchedule(db, root, started + 2 * hour), true);
});

test("the scheduler wakes the worker on startup and once per scheduled slot", (t) => {
  const { db, root, library } = fixture(t);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: started + 2 * hour - 15_000 });
  const wake = t.mock.fn();
  const timer = startScheduler(db, root, wake);
  try {
    assert.equal(wake.mock.callCount(), 1);
    saveSchedule(db, library, every, policy, started);
    t.mock.timers.tick(15_000);
    assert.equal(wake.mock.callCount(), 2);
    assert.equal(nextRun(db, root)!.scope, "all");
    t.mock.timers.tick(15_000);
    assert.equal(wake.mock.callCount(), 2);
  } finally {
    clearInterval(timer);
  }
});
