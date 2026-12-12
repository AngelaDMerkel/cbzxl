// Shared by the scheduler and the settings preview. Keep this module browser-safe.
interface Weekly {
  kind: "weekly";
  days: number[]; // Sunday is zero.
  time: string;
  timeZone: string;
}
export type Recurrence = Weekly | { kind: "interval"; hours: number };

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
