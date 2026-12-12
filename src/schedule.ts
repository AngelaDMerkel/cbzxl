import type { DatabaseSync } from "node:sqlite";
import type { Policy } from "./config.ts";
import { setting, setSetting, transaction } from "./database.ts";
import { activeLibrary, directoryIdentity, enqueue } from "./library.ts";
import type { Library } from "./library.ts";

interface Weekly {
  kind: "weekly";
  days: number[]; // Sunday is zero.
  time: string;
  timeZone: string;
}
type Recurrence = Weekly | { kind: "interval"; hours: number };
type Schedule = Recurrence & {
  enabled: boolean;
  scope: "changed" | "all";
  policy: Policy;
};
interface Stored {
  schedule: Schedule;
  root: string;
  identity: string | null;
  next: number | null;
  error: string | null;
}

function recurrence(input: Record<string, unknown>): Recurrence {
  const { kind, hours, days, time, timeZone } = input;
  if (kind === "interval") {
    if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168)
      throw new Error("hours must be an integer between 1 and 168");
    return { kind, hours };
  }
  if (kind !== "weekly") throw new Error("kind must be weekly or interval");
  if (
    !Array.isArray(days) || !days.length || days.length > 7 ||
    days.some((day) => !Number.isInteger(day) || day < 0 || day > 6) ||
    new Set(days).size !== days.length
  ) throw new Error("days must be distinct weekday numbers from 0 to 6");
  if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new Error("time must be HH:MM in 24-hour time");
  if (typeof timeZone !== "string" || !/^[A-Za-z][A-Za-z0-9_+/-]{0,99}$/.test(timeZone))
    throw new Error("timeZone must be an IANA time zone");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new Error("timeZone must be an IANA time zone");
  }
  return { kind, days, time, timeZone };
}

const day = 86_400_000;
export function nextOccurrence(schedule: Recurrence, after: number, anchor = after): number {
  if (schedule.kind === "interval") {
    const period = schedule.hours * 3_600_000;
    return anchor + (Math.floor((after - anchor) / period) + 1) * period;
  }
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone: schedule.timeZone, year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hourCycle: "h23",
  });
  // Treat the local calendar fields as UTC solely for calendar arithmetic.
  function wall(ms: number): number {
    const p = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
  }
  const today = Math.floor(wall(after) / day) * day;
  const minutes = Number(schedule.time.slice(0, 2)) * 60 + Number(schedule.time.slice(3));
  for (let i = 0; i <= 14; i++) {
    const target = today + i * day + minutes * 60_000;
    if (!schedule.days.includes(new Date(target).getUTCDay())) continue;
    // Try the offsets on both sides of a clock change. Round-trip the time
    // to skip nonexistent minutes and use only the first repeated minute.
    const candidates = [target - day, target + day]
      .map((probe) => target - (wall(probe) - probe))
      .filter((instant) => wall(instant) === target);
    const first = Math.min(...candidates);
    if (Number.isFinite(first) && first > after) return first;
  }
  throw new Error("Could not find the next scheduled time");
}

const key = (library: Library) => "schedule:" + library.id;

export function getSchedule(db: DatabaseSync, library: Library) {
  const stored = setting<Stored | null>(db, key(library), null);
  return {
    schedule: stored?.schedule ?? null,
    nextRun: library.enabled && stored?.next != null ? new Date(stored.next).toISOString() : null,
    error: stored?.error ?? null,
  };
}

export function saveSchedule(
  db: DatabaseSync,
  library: Library,
  input: Record<string, unknown>,
  policy: Policy,
  at = Date.now(),
): void {
  const { enabled, scope } = input;
  if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
  if (scope !== "changed" && scope !== "all") throw new Error("scope must be changed or all");
  const schedule: Schedule = { ...recurrence(input), enabled, scope, policy };
  const stored: Stored = {
    schedule,
    root: library.root_path,
    identity: enabled ? directoryIdentity(library.root_path) : null,
    next: enabled ? nextOccurrence(schedule, at) : null,
    error: null,
  };
  setSetting(db, key(library), stored);
}

// Called on startup and every 15 seconds. Consume each slot once, even if
// paused or busy. Never replay a backlog after sleep or an offline period.
export function checkSchedule(db: DatabaseSync, root: string, at = Date.now()): boolean {
  const library = activeLibrary(db, root);
  const stored = setting<Stored | null>(db, key(library), null);
  if (!stored || !stored.schedule.enabled || stored.next === null || at < stored.next)
    return false;
  const { schedule, identity } = stored;
  // The app may return during a valid slot after missing earlier ones.
  const due = at - stored.next < 60_000 ? stored.next
    : nextOccurrence(schedule, at - 60_000, stored.next);
  stored.next = due > at ? due : nextOccurrence(schedule, at, due);
  if (
    !library.enabled || due > at ||
    db.prepare("SELECT 1 FROM runs WHERE library_id=? AND status IN ('queued','running','stopping') LIMIT 1").get(library.id)
  ) {
    setSetting(db, key(library), stored);
    return false;
  }
  let current: string | undefined;
  try {
    current = directoryIdentity(library.root_path);
  } catch {
    // Unavailable or no longer a canonical directory.
  }
  if (stored.root !== library.root_path || !identity || identity !== current) {
    stored.next = null;
    stored.error = "Source directory changed or is unavailable. Verify the library and save the schedule again.";
    setSetting(db, key(library), stored);
    return false;
  }
  // Queue insertion and cursor advancement must survive a restart together.
  // nextRun checks this same saved identity again when claiming the job.
  transaction(db, () => {
    enqueue(db, library, schedule.policy, schedule.scope, null, identity);
    setSetting(db, key(library), stored);
  });
  return true;
}

export function startScheduler(db: DatabaseSync, root: string, wake: () => void) {
  function poll(startup = false) {
    let enqueued = false;
    try {
      enqueued = checkSchedule(db, root);
    } catch (error) {
      // A schedule error must not take down the server or block manual work.
      console.error("Could not check the run schedule", error);
    }
    if (startup || enqueued) wake();
  }
  // Drain the pre-existing durable queue even without an enabled schedule.
  poll(true);
  return setInterval(poll, 15_000).unref();
}
