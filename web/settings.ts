import { nextOccurrence, type Recurrence } from "../src/recurrence.ts";
import type { getSchedule, Schedule } from "../src/schedule.ts";

type ScheduleState = ReturnType<typeof getSchedule>;
interface Settings {
  library: { name: string; enabled: number };
  effort: number;
  paths: { source: string; converted: string | null; quarantine: string | null };
  limits: { threads: number; memoryMb: number };
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const field = (form: HTMLFormElement, name: string) =>
  form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
const library = byId<HTMLFormElement>("settings-form");
const once = byId<HTMLFormElement>("options-form");
const schedule = byId<HTMLFormElement>("schedule-form");
const enabled = (form: HTMLFormElement) =>
  form.elements.namedItem("enabled") as HTMLInputElement;
const days = Array.from(schedule.querySelectorAll<HTMLInputElement>('[name="days"]'));
const feedback = byId("settings-feedback");
const zones = field(schedule, "timeZone") as HTMLSelectElement;

function setupTabs() {
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>(".settings-tabs button"));
  function choose(tab: HTMLButtonElement) {
    feedback.textContent = "";
    for (const button of tabs) {
      const selected = tab === button;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      byId(button.getAttribute("aria-controls")!).hidden = !selected;
    }
    tab.focus({ preventScroll: true });
  }
  tabs.forEach((tab, index) => {
    tab.onclick = () => choose(tab);
    tab.onkeydown = (event) => {
      const n = tabs.length;
      const keys: Record<string, number> = {
        Home: 0, End: n - 1, ArrowLeft: (index + n - 1) % n, ArrowRight: (index + 1) % n,
      };
      const next = keys[event.key];
      if (next !== undefined) {
        event.preventDefault();
        choose(tabs[next]!);
      }
    };
  });
  return () => choose(tabs[0]!);
}

function updateOptions(form: HTMLFormElement) {
  const effort = field(form, "effort").value;
  form.querySelector(".effort-value")!.textContent = effort + " / 10";
  if (form === library) return;
  const lossy = field(form, "mode").value === "lossy";
  const distance = field(form, "distance");
  distance.disabled = !lossy;
  distance.setCustomValidity(lossy && Number(distance.value) <= 0
    ? "Choose a distance greater than zero and at most 3." : "");
  for (const item of form.querySelectorAll<HTMLElement>("[data-lossy]"))
    item.hidden = !lossy;
}

function loadOptions(form: HTMLFormElement, settings: Settings, saved?: Schedule | null) {
  form.reset();
  const limit = settings.limits.threads;
  const threads = field(form, "threads") as HTMLSelectElement;
  threads.replaceChildren(new Option("Use server limit (" + limit + ")", ""));
  for (let n = 1; n <= limit; n++)
    threads.add(new Option(n + (n === 1 ? " thread" : " threads"), String(n)));
  const policy = saved?.policy;
  if (policy?.threads) threads.value = String(Math.min(limit, policy.threads));
  else if (form === schedule && !saved) threads.value = "1";
  field(form, "scope").value = saved?.scope ?? "changed";
  field(form, "effort").value = String(policy?.effort ?? settings.effort);
  field(form, "mode").value = policy?.mode ?? "lossless";
  if (policy?.mode === "lossy") field(form, "distance").value = String(policy.distance);
  updateOptions(form);
}

function runOptions(form: HTMLFormElement) {
  const threads = Number(field(form, "threads").value);
  const mode = field(form, "mode").value;
  return {
    scope: field(form, "scope").value,
    policy: {
      mode, effort: Number(field(form, "effort").value),
      ...(threads ? { threads } : {}),
      ...(mode === "lossy" ? { distance: Number(field(form, "distance").value) } : {}),
    },
  };
}

function loadRecurrence(saved: Schedule | null) {
  enabled(schedule).checked = saved?.enabled ?? false;
  field(schedule, "kind").value = saved?.kind ?? "weekly";
  if (saved?.kind === "interval") field(schedule, "hours").value = String(saved.hours);
  const weekly = saved?.kind === "weekly" ? saved : null;
  if (weekly) {
    for (const box of days) box.checked = weekly.days.includes(Number(box.value));
    field(schedule, "time").value = weekly.time;
  }
  const zone = weekly?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const choices = new Set([zone, "UTC", ...Intl.supportedValuesOf("timeZone")]);
  zones.replaceChildren(...Array.from(choices, (id) => new Option(id.replaceAll("_", " "), id)));
  zones.value = zone;
}

function recurrence(): Recurrence {
  return field(schedule, "kind").value === "weekly" ? {
    kind: "weekly",
    days: days.filter((box) => box.checked).map((box) => Number(box.value)),
    time: field(schedule, "time").value,
    timeZone: zones.value,
  } : { kind: "interval", hours: Number(field(schedule, "hours").value) };
}

function preview(state: ScheduleState, allowed: boolean, edited: boolean) {
  const rule = recurrence();
  const weekly = rule.kind === "weekly";
  const on = enabled(schedule).checked;
  byId("schedule-weekly").hidden = byId("schedule-clock").hidden = !weekly;
  byId("schedule-interval").hidden = weekly;
  field(schedule, "time").disabled = zones.disabled = !weekly;
  field(schedule, "hours").disabled = weekly;
  byId("select-days").textContent = days.every((box) => box.checked) ? "Weekdays only" : "Every day";
  const noDays = weekly && !rule.days.length;
  days[0]!.setCustomValidity(noDays ? "Select at least one day." : "");
  byId("schedule-state").textContent = !on ? "Off" : !allowed || state.error ? "Paused" : "On";
  byId("schedule-error").hidden = !state.error;
  byId("schedule-error").textContent = state.error ?? "";

  const next = byId("schedule-next");
  if (noDays) next.textContent = "Select at least one day.";
  else if (weekly && !rule.time) next.textContent = "Choose a start time.";
  else if (!weekly && !field(schedule, "hours").validity.valid)
    next.textContent = "Enter a whole number of hours from 1 to 168.";
  else if (!allowed) next.textContent = "Runs are paused in Library settings.";
  else if (state.error && !edited) next.textContent = "Schedule paused.";
  else {
    const saved = !edited && on && state.nextRun;
    try {
      const time = saved ? Date.parse(saved) : nextOccurrence(rule, Date.now());
      const prefix = saved ? "Next run" : on ? "Next run if saved" : "First run if enabled";
      next.textContent = prefix + " · " + new Date(time).toLocaleString(undefined, {
        timeZone: weekly ? rule.timeZone : undefined, weekday: "short",
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
      });
    } catch {
      next.textContent = "This browser cannot preview the selected time zone.";
    }
  }
}

interface Actions {
  api: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  action: (fn: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
}

export function bindSettings({ api, action, refresh }: Actions) {
  const section = byId("settings");
  const toggle = byId<HTMLButtonElement>("settings-button");
  const selectLibrary = setupTabs();
  let allowed = false;
  let edited = false;
  let state: ScheduleState;
  let defaultEffort: number;
  const fields = byId<HTMLTemplateElement>("run-fields");
  for (const form of [once, schedule])
    form.querySelector(".settings-footer")!.before(fields.content.cloneNode(true));

  function availability(value: boolean) {
    allowed = value;
    once.querySelector<HTMLButtonElement>("button.primary")!.disabled = !allowed;
    byId("once-hint").textContent = allowed
      ? "These options won’t change your schedule."
      : "Enable new runs in Library first.";
    preview(state, allowed, edited);
  }

  function close() {
    section.hidden = true;
    byId("overview").hidden = false;
    toggle.textContent = "Settings";
    toggle.focus({ preventScroll: true });
  }

  toggle.onclick = () => void action(async () => {
    if (!section.hidden) return close();
    const [data, saved] = await Promise.all([
      api<Settings>("settings"), api<ScheduleState>("schedule"),
    ]);
    state = saved;
    edited = false;
    defaultEffort = data.effort;
    field(library, "name").value = data.library.name;
    field(library, "effort").value = String(defaultEffort);
    enabled(library).checked = !!data.library.enabled;
    updateOptions(library);
    byId("library-source").textContent = data.paths.source;
    byId("library-converted").textContent = data.paths.converted ?? "Replace in place";
    byId("library-quarantine").textContent = data.paths.quarantine ?? "Keep originals in source";
    byId("library-limits").textContent = data.limits.threads +
      (data.limits.threads === 1 ? " CPU thread · " : " CPU threads · ") +
      data.limits.memoryMb.toLocaleString() + " MB";
    loadOptions(once, data);
    loadOptions(schedule, data, state.schedule);
    loadRecurrence(state.schedule);
    availability(!!data.library.enabled);
    byId("overview").hidden = true;
    section.hidden = false;
    toggle.textContent = "Overview";
    selectLibrary();
  });

  function onEdit(form: HTMLFormElement) {
    feedback.textContent = "";
    updateOptions(form);
    if (form === schedule) {
      edited = true;
      preview(state, allowed, edited);
    }
  }
  byId("select-days").onclick = () => {
    const weekdaysOnly = days.every((box) => box.checked);
    for (const box of days) box.checked = !weekdaysOnly || !["0", "6"].includes(box.value);
    onEdit(schedule);
  };
  for (const form of [library, once, schedule]) {
    form.oninput = () => onEdit(form);
    form.onsubmit = (event) => {
      event.preventDefault();
      void action(async () => {
        feedback.textContent = "";
        if (form === once) {
          await api("runs", "POST", runOptions(once));
          close();
          await refresh();
        } else if (form === library) {
          const effort = Number(field(library, "effort").value);
          const allow = enabled(library).checked;
          await api("settings", "PATCH", { name: field(library, "name").value, effort, enabled: allow });
          if (Number(field(once, "effort").value) === defaultEffort) {
            field(once, "effort").value = String(effort);
            updateOptions(once);
          }
          defaultEffort = effort;
          state = await api<ScheduleState>("schedule");
          availability(allow);
          feedback.textContent = "Settings saved.";
          await refresh();
        } else {
          const input = { ...recurrence(), enabled: enabled(schedule).checked, ...runOptions(schedule) };
          state = await api<ScheduleState>("schedule", "PUT", input);
          edited = false;
          preview(state, allowed, edited);
          feedback.textContent = "Schedule saved.";
        }
      });
    };
  }

  // The scheduler advances its stored timestamp even if a busy slot was skipped.
  // Never reload form fields while the user is editing them.
  return async (libraryEnabled: boolean) => {
    if (section.hidden || !state) return;
    const previous = state;
    if (libraryEnabled !== allowed || (state.nextRun && Date.parse(state.nextRun) <= Date.now())) {
      const fresh = await api<ScheduleState>("schedule");
      if (section.hidden || previous !== state) return;
      state = fresh;
      availability(libraryEnabled);
    }
  };
}
