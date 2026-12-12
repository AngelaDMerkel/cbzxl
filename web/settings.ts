import { nextOccurrence, type Recurrence } from "../src/recurrence.ts";
import type { getSchedule, Schedule } from "../src/schedule.ts";

type ScheduleState = ReturnType<typeof getSchedule>;
interface Settings {
  version: string;
  scheduleState: ScheduleState;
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

type Draft = { baseVersion: string | null };

function renderLibrary(data: Settings) {
  field(library, "name").value = data.library.name;
  field(library, "effort").value = String(data.effort);
  enabled(library).checked = !!data.library.enabled;
  updateOptions(library);
  byId("library-source").textContent = data.paths.source;
  byId("library-converted").textContent = data.paths.converted ?? "Replace in place";
  byId("library-quarantine").textContent = data.paths.quarantine ?? "Keep originals in source";
  byId("library-limits").textContent = data.limits.threads +
    (data.limits.threads === 1 ? " CPU thread · " : " CPU threads · ") +
    data.limits.memoryMb.toLocaleString() + " MB";
}

function versionOf(form: HTMLFormElement, data: Settings) {
  return form === library ? data.version : data.scheduleState.version;
}

export function bindSettings({ api, action, refresh }: Actions) {
  const section = byId("settings");
  const toggle = byId<HTMLButtonElement>("settings-button");
  const selectLibrary = setupTabs();
  const fields = byId<HTMLTemplateElement>("run-fields");
  for (const form of [once, schedule])
    form.querySelector(".settings-footer")!.before(fields.content.cloneNode(true));

  // The forms hold the editable values. Each edit receives a new identity,
  // while its base version stays fixed until the server accepts the write.
  const drafts = new Map<HTMLFormElement, Draft>();
  let saved: Settings | null = null;
  let saving: HTMLFormElement | null = null;

  function renderState(data: Settings) {
    const allowed = !!data.library.enabled;
    const state = data.scheduleState;
    const conflict = (form: HTMLFormElement) =>
      drafts.has(form) && drafts.get(form)!.baseVersion !== versionOf(form, data);
    for (const form of [library, schedule])
      form.querySelector<HTMLButtonElement>("button.primary")!.disabled = saving === form || conflict(form);

    const libraryHint = library.querySelector<HTMLElement>(".settings-footer span")!;
    libraryHint.textContent = conflict(library)
      ? "The library changed elsewhere. Reopen Settings before saving."
      : drafts.has(library) ? "Unsaved changes." : "New runs use lossless conversion by default.";
    once.querySelector<HTMLButtonElement>("button.primary")!.disabled = !allowed;
    byId("once-hint").textContent = allowed
      ? "These options won’t change your schedule."
      : "Enable new runs in Library first.";

    const dirty = drafts.has(schedule);
    const status = !state.schedule?.enabled ? "Off" : !allowed || state.error ? "Paused" : "On";
    byId("schedule-state").textContent = saving === schedule ? "Saving…"
      : dirty ? "Unsaved changes · currently " + status.toLowerCase() : status;
    const error = conflict(schedule)
      ? "The schedule changed elsewhere. Your draft is unsaved. Reopen Settings to load the saved schedule."
      : state.error;
    byId("schedule-error").hidden = !error;
    byId("schedule-error").textContent = error ?? "";
    preview(state, allowed, dirty);
    if (conflict(schedule)) byId("schedule-next").textContent = "This draft can’t replace the newer schedule.";
  }

  function reconcile(next: Settings) {
    const previous = saved;
    saved = next;
    if (!previous) loadOptions(once, next);
    else if (previous.effort !== next.effort && Number(field(once, "effort").value) === previous.effort) {
      field(once, "effort").value = String(next.effort);
      updateOptions(once);
    }
    for (const form of [library, schedule]) {
      if (previous && versionOf(form, previous) === versionOf(form, next)) continue;
      if (!form.hidden) feedback.textContent = "";
      if (drafts.has(form)) continue;
      if (form === library) renderLibrary(next);
      else {
        loadOptions(schedule, next, next.scheduleState.schedule);
        loadRecurrence(next.scheduleState.schedule);
      }
    }
    renderState(next);
  }

  function close() {
    saved = null;
    drafts.clear();
    section.hidden = true;
    byId("overview").hidden = false;
    toggle.textContent = "Settings";
    toggle.focus({ preventScroll: true });
  }

  toggle.onclick = () => void action(async () => {
    if (saved) return close();
    reconcile(await api<Settings>("settings"));
    byId("overview").hidden = true;
    section.hidden = false;
    toggle.textContent = "Overview";
    selectLibrary();
  });

  function onEdit(form: HTMLFormElement) {
    if (!saved) return;
    feedback.textContent = "";
    updateOptions(form);
    if (form === once) return;
    const existing = drafts.get(form);
    drafts.set(form, { baseVersion: existing ? existing.baseVersion : versionOf(form, saved) });
    renderState(saved);
  }

  byId("select-days").onclick = () => {
    const weekdaysOnly = days.every((box) => box.checked);
    for (const box of days) box.checked = !weekdaysOnly || !["0", "6"].includes(box.value);
    onEdit(schedule);
  };

  async function save(form: HTMLFormElement) {
    if (!saved || form.querySelector<HTMLButtonElement>("button.primary")!.disabled) return;
    const submitted = drafts.get(form);
    const version = versionOf(form, saved);
    saving = form;
    renderState(saved);
    try {
      const next = form === library
        ? await api<Settings>("settings", "PATCH", {
            version, name: field(library, "name").value,
            effort: Number(field(library, "effort").value), enabled: enabled(library).checked,
          })
        : { ...saved, scheduleState: await api<ScheduleState>("schedule", "PUT", {
            version, ...recurrence(), enabled: enabled(schedule).checked, ...runOptions(schedule),
          }) };
      const unchanged = submitted === drafts.get(form);
      if (unchanged) drafts.delete(form);
      else drafts.set(form, { baseVersion: versionOf(form, next) });
      reconcile(next);
      if (unchanged && !form.hidden)
        feedback.textContent = form === library ? "Settings saved." : "Schedule saved.";
    } catch (error) {
      if (!(error instanceof Error && "status" in error && error.status === 409)) throw error;
      reconcile(await api<Settings>("settings"));
      if (!drafts.has(form) && !form.hidden)
        feedback.textContent = "The settings changed elsewhere. The saved values have been reloaded.";
    } finally {
      saving = null;
      if (saved) renderState(saved);
    }
    if (form === library) await refresh();
  }

  for (const form of [library, once, schedule]) {
    form.oninput = () => onEdit(form);
    form.onsubmit = (event) => {
      event.preventDefault();
      void action(async () => {
        feedback.textContent = "";
        if (form !== once) return save(form);
        await api("runs", "POST", runOptions(once));
        close();
        await refresh();
      });
    };
  }

  // Ignore responses from a prior session, a concurrent save or an older read.
  return async () => {
    if (!saved || saving) return;
    const before = saved;
    const next = await api<Settings>("settings");
    if (saving || before !== saved) return;
    if (before.version !== next.version || before.scheduleState.version !== next.scheduleState.version ||
        before.scheduleState.nextRun !== next.scheduleState.nextRun)
      reconcile(next);
  };
}
