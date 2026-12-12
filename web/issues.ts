import { IssueSelection, type SelectableIssue } from "./issue-selection.ts";

export interface Issue {
  id: number;
  archive_id: string | null;
  path: string | null;
  kind: string;
  message: string;
  state: string;
  note: string | null;
  location: string | null;
  offline: boolean;
  status: string | null;
  lossy_state: string | null;
  created_at: string;
}

type Item = Issue & SelectableIssue & { pendingRetry: boolean; pendingTransfer: boolean };
type State = "needs_review" | "reviewed";
type Decision = "retry" | "review" | "reopen";
interface Page {
  items: Item[];
  version: string;
  total: number;
  retryable: number;
  counts: Record<State, number>;
  kinds: { kind: string; count: number }[];
}
interface Result {
  id: string | null;
  queued: number;
  updated: number;
  skipped: number;
}
interface QueueState {
  issueRevision: string;
  current: { id: string } | null;
  previous: { id: string } | null;
  queued: number;
}
interface Actions {
  api: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  action: (fn: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<void>;
  showDialog: (title: string, content: HTMLElement) => void;
  review: (id: string) => Promise<void>;
  summary: (issue: Issue) => string;
  date: (timestamp: string) => string;
  library: () => { name: string; enabled: number } | undefined;
}

const pageSize = 5;
const number = (n: number) => n.toLocaleString();
const plural = (n: number, noun: string) => number(n) + " " + noun + (n === 1 ? "" : "s");
const causes = new Map([
  ["processing_failed", "Conversion failed"], ["source_invalid", "Invalid archive"],
  ["source_changed", "Source changed"], ["verification_failed", "Verification failed"],
  ["unsupported", "Unsupported format"], ["resource_limit", "Resource limit"],
  ["lossy_protection", "Lossy protection"], ["transfer_conflict", "Transfer conflict"],
]);
function cause(kind: string) {
  return causes.get(kind) ?? (kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("_", " "));
}

function status(item: Item) {
  if (item.state === "reviewed") return "Reviewed";
  if (item.pendingTransfer) return "Transfer conflict";
  if (item.pendingRetry) return "Queued";
  if (item.location === "quarantine") return "Quarantined";
  if (item.offline) return "Offline";
  if (item.status === "missing") return "Missing";
  if (item.retryable) return "Can retry";
  if (["optimized", "retained", "unchanged"].includes(item.status ?? "")) return "Recovered";
  return "Review only";
}

function clone(id: string) {
  const template = document.getElementById(id) as HTMLTemplateElement;
  return template.content.firstElementChild!.cloneNode(true) as HTMLElement;
}

export function bindIssues(actions: Actions) {
  const panel = clone("issue-list-template");
  const get = <T extends HTMLElement = HTMLElement>(id: string) => panel.querySelector<T>("#" + id)!;
  const button = (id: string) => get<HTMLButtonElement>(id);
  const selectAll = get<HTMLInputElement>("issue-all");
  const filter = get<HTMLSelectElement>("issue-kind");
  const confirm = get<HTMLFormElement>("batch-confirm");
  const note = confirm.querySelector("textarea")!;
  const apply = button("batch-apply");
  const review = button("batch-review");
  const retry = button("batch-retry");
  const result = get("batch-result");
  const selection = new IssueSelection();
  let state: State = "needs_review";
  let kind = "";
  let offset = 0;
  let page: Page;
  let decision: { action: Decision; target: IssueSelection; origin: HTMLElement } | null = null;
  let queueKey = "";
  let refreshNeeded = false;

  function feedback(message: string, runId?: string | null) {
    result.textContent = message;
    result.hidden = !message;
    if (runId) {
      const link = document.createElement("button");
      link.className = "quiet";
      link.dataset.run = runId;
      link.textContent = "View run";
      result.append(" ", link);
    }
  }

  function updateSelection() {
    const { selected, retryable } = selection.counts(page);
    const all = selected === page.total;
    const reviewed = state === "reviewed";
    selectAll.indeterminate = selected > 0 && !all;
    selectAll.checked = all && selected > 0;
    selectAll.disabled = page.total === 0;
    for (const box of panel.querySelectorAll<HTMLInputElement>("[data-issue-id]"))
      box.checked = selection.has(Number(box.dataset.issueId));
    get("batch-selected").textContent = number(selected) + " selected";
    button("batch-toggle").textContent = all ? "Clear selection" : "Select all " + number(page.total) + " matching";
    review.disabled = !selected;
    review.textContent = reviewed ? "Reopen selected" : "Mark reviewed";
    review.classList.toggle("primary", reviewed);
    retry.hidden = reviewed;
    retry.disabled = !retryable || !actions.library()?.enabled;
    retry.querySelector("span")!.textContent = retryable
      ? "Retry " + number(retryable) + " losslessly" : "Retry losslessly";
    get("batch-actions").hidden = !page.total || !!decision;
  }

  function renderItem(item: Item, row = clone("issue-row-template")) {
    const path = item.path ?? "Imported history";
    const box = row.querySelector("input")!;
    box.dataset.issueId = String(item.id);
    box.setAttribute("aria-label", "Select " + path);
    box.onchange = () => {
      feedback("");
      selection.select(item, box.checked);
      updateSelection();
    };
    const expand = row.querySelector<HTMLButtonElement>(".issue-expand")!;
    expand.setAttribute("aria-label", path);
    row.querySelector("strong")!.textContent = path;
    const reason = row.querySelector<HTMLElement>(".issue-file span")!;
    reason.id = "issue-kind-" + item.id;
    reason.textContent = cause(item.kind);
    const tag = row.querySelector<HTMLElement>(".issue-tag")!;
    tag.id = "issue-status-" + item.id;
    tag.textContent = status(item);
    for (const control of [box, expand])
      control.setAttribute("aria-describedby", reason.id + " " + tag.id);
    tag.classList.toggle("can-retry", item.retryable);
    tag.classList.toggle("quarantined", item.location === "quarantine" && item.state === "needs_review");
    const detail = row.querySelector<HTMLElement>(".issue-detail")!;
    detail.id = "issue-detail-" + item.id;
    expand.setAttribute("aria-controls", detail.id);
    expand.onclick = () => {
      detail.hidden = !detail.hidden;
      expand.setAttribute("aria-expanded", String(!detail.hidden));
    };
    detail.querySelector(".issue-message")!.textContent = item.message;
    detail.querySelector(".meta")!.textContent = actions.date(item.created_at) + " · " + actions.summary(item);
    const previous = detail.querySelector<HTMLElement>(".issue-note")!;
    previous.hidden = !item.note;
    previous.textContent = item.note ? "Latest note · " + item.note : "";
    detail.querySelector("button")!.onclick = () => void actions.action(() => actions.review(String(item.id)));
    return row;
  }

  function render(previous?: Page) {
    get("issue-library").textContent = actions.library()?.name ?? "Library";
    for (const key of ["needs_review", "reviewed"] as const) {
      const tab = button(key === "needs_review" ? "issues-open" : "issues-reviewed");
      tab.setAttribute("aria-pressed", String(state === key));
      tab.querySelector("span")!.textContent = number(page.counts[key]);
    }
    if (!previous || JSON.stringify(previous.kinds) !== JSON.stringify(page.kinds)) {
      filter.replaceChildren(new Option("All causes", ""));
      for (const row of page.kinds)
        filter.add(new Option(cause(row.kind) + " (" + number(row.count) + ")", row.kind));
      if (kind && !page.kinds.some((row) => row.kind === kind))
        filter.add(new Option(cause(kind) + " (0)", kind));
      filter.value = kind;
    }
    panel.querySelector<HTMLElement>(".issue-picker")!.hidden = !page.total;
    get("issue-count").textContent = "Select all " + number(page.total);
    get("issue-eligible").textContent = state === "reviewed" ? "Review history" :
      !actions.library()?.enabled ? "Library paused" : number(page.retryable) + " eligible for retry";
    const rows = get("issue-rows");
    // A retry can change only the count, a tag or a message. Keep surviving
    // controls mounted so focus and expanded details stay on the same issue.
    const existing = new Map(previous?.items.map((item, i) =>
      [item.id, { item, row: rows.children[i] as HTMLElement }] as const));
    if (!existing.size) rows.replaceChildren();
    for (const [id, { row }] of existing)
      if (!page.items.some((item) => item.id === id)) row.remove();
    for (const [i, item] of page.items.entries()) {
      const old = existing.get(item.id);
      const row = old && JSON.stringify(item) === JSON.stringify(old.item)
        ? old.row : renderItem(item, old?.row);
      if (rows.children[i] !== row) rows.insertBefore(row, rows.children[i] ?? null);
    }
    if (!page.total) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = kind ? "No issues match this filter." :
        state === "reviewed" ? "No reviewed items." : "No items need review.";
      rows.append(empty);
    }
    get("issue-range").textContent = page.total
      ? number(offset + 1) + "–" + number(offset + page.items.length) + " of " + plural(page.total, "issue")
      : "";
    button("issue-prev").disabled = !offset;
    button("issue-next").disabled = offset + pageSize >= page.total;
    panel.querySelector<HTMLElement>(".issue-pages")!.hidden = !page.total;
    updateSelection();
  }

  async function readPage(nextState: State, nextKind: string, nextOffset: number) {
    const params = new URLSearchParams({
      state: nextState, limit: String(pageSize), offset: String(nextOffset),
    });
    if (nextKind) params.set("kind", nextKind);
    let data = await actions.api<Page>("issues?" + params);
    if (nextOffset && !data.items.length) {
      // The previous page may have disappeared after a review or a concurrent edit.
      nextOffset = 0;
      params.set("offset", "0");
      data = await actions.api<Page>("issues?" + params);
    }
    return { data, offset: nextOffset };
  }

  // Filters and selection live together. Never apply an old selection to
  // a different result set, even when the user is only changing pages.
  async function load(nextState = state, nextKind = kind, nextOffset = offset, reset = false) {
    const { data, offset: loadedOffset } = await readPage(nextState, nextKind, nextOffset);
    const stale = !reset && page && page.version !== data.version &&
      (!!decision || selection.counts(page).selected > 0);
    if (reset || page?.version !== data.version) selection.selectAll(false);
    page = data;
    state = nextState;
    kind = nextKind;
    offset = loadedOffset;
    endDecision();
    render();
    feedback(stale ? "The issue selection changed. Select the items again." : "");
    return stale;
  }

  function changeView(nextState: State, nextKind: string, nextOffset: number, focus: HTMLElement) {
    filter.value = kind;
    void actions.action(async () => {
      panel.inert = true;
      try {
        await load(nextState, nextKind, nextOffset, nextState !== state || nextKind !== kind);
      } finally {
        panel.inert = false;
      }
      const dialog = panel.closest("dialog");
      if (!dialog?.open) return;
      if (focus.matches(":disabled")) focus = selectAll;
      focus.focus({ preventScroll: true });
      if (result.hidden) dialog.scrollTop = 0;
      else result.scrollIntoView({ block: "nearest" });
    });
  }
  button("issues-open").onclick = () => changeView("needs_review", "", 0, button("issues-open"));
  button("issues-reviewed").onclick = () => changeView("reviewed", "", 0, button("issues-reviewed"));
  filter.onchange = () => changeView(state, filter.value, 0, filter);
  button("issue-prev").onclick = () => changeView(state, kind, offset - pageSize, button("issue-prev"));
  button("issue-next").onclick = () => changeView(state, kind, offset + pageSize, button("issue-next"));
  function setAll(value: boolean) {
    feedback("");
    selection.selectAll(value);
    updateSelection();
  }
  selectAll.onchange = () => setAll(selectAll.checked);
  button("batch-toggle").onclick = () => setAll(!selectAll.checked);

  function endDecision() {
    decision = null;
    confirm.hidden = true;
    note.value = "";
    get("issue-browse").inert = false;
  }

  function beginDecision(next: Decision, target = selection, origin: HTMLElement = next === "retry" ? retry : review) {
    const { selected, retryable } = target.counts(page);
    const retrying = next === "retry";
    const reopening = next === "reopen";
    const skipped = selected - retryable;
    decision = { action: next, target, origin };
    feedback("");
    get("issue-browse").inert = true;
    get("batch-actions").hidden = true;
    confirm.hidden = false;
    get("batch-title").textContent = retrying
      ? "Retry " + plural(retryable, "archive") + " losslessly?"
      : (reopening ? "Reopen " : "Mark ") + plural(selected, "issue") + (reopening ? "?" : " reviewed?");
    get("batch-description").textContent = retrying
      ? "One run will check only eligible files. " +
        (skipped ? plural(skipped, "duplicate or ineligible selection") + " will be skipped. " : "") +
        "Review items stay open."
      : "The same note will be recorded on each issue. Files and conversion protections stay unchanged.";
    note.closest("label")!.hidden = note.disabled = retrying;
    note.placeholder = reopening ? "Reason for reopening" : "Reason for marking reviewed";
    apply.disabled = !retrying;
    apply.textContent = retrying ? "Queue one run" : (reopening ? "Reopen " : "Mark ") +
      number(selected) + (reopening ? "" : " reviewed");
    (retrying ? button("batch-cancel") : note).focus();
    confirm.scrollIntoView({ block: "nearest" });
  }
  retry.onclick = () => beginDecision("retry");
  review.onclick = () => beginDecision(state === "reviewed" ? "reopen" : "review");
  note.oninput = () => { apply.disabled = !note.value.trim(); };
  button("batch-cancel").onclick = () => {
    const previous = decision?.origin;
    endDecision();
    updateSelection();
    previous?.focus();
  };

  confirm.onsubmit = (event) => {
    event.preventDefault();
    if (!decision) return;
    const { action, target } = decision;
    if (action !== "retry" && !note.value.trim()) return;
    void actions.action(async () => {
      const body = {
        action, state, version: page.version, ...target.payload(),
        ...(kind ? { kind } : {}),
        ...(action === "retry" ? {} : { note: note.value.trim() }),
      };
      panel.inert = true;
      try {
        let response: Result;
        try {
          response = await actions.api<Result>("issues/batch", "POST", body);
        } catch (error) {
          if (error instanceof Error && "status" in error) {
            if (error.status === 409 && await load()) return;
            if (error.status === 413)
              throw new Error("Too many individual changes. Filter by cause or select a smaller batch.");
          }
          throw error;
        }
        if (response.id) refreshNeeded = true;
        const message = action === "retry"
          ? plural(response.queued, "archive") + " queued for lossless retry. " +
            (response.skipped ? number(response.skipped) + " skipped. " : "") + "Review items remain open."
          : plural(response.updated, "issue") + (action === "review" ? " marked reviewed." : " reopened.");
        endDecision();
        selection.selectAll(false);
        updateSelection();
        try {
          await load();
        } finally {
          // A failed refresh must not hide the fact that the write succeeded.
          feedback(message, response.id);
        }
        await actions.refresh();
      } finally {
        panel.inert = false;
        if (panel.closest("dialog")?.open && !result.hidden) {
          const target = result.querySelector("button") ?? (page.total ? selectAll : filter);
          target.focus({ preventScroll: true });
          result.scrollIntoView({ block: "nearest" });
        }
      }
    });
  };

  // Never replace a user's selection or shared note during a background poll.
  function canRefresh() {
    return panel.closest("dialog")?.open && !panel.inert && !decision &&
      !selection.counts(page).selected;
  }
  return {
    async open(reset = false) {
      if (reset) await load("needs_review", "", 0, true);
      else await load();
      actions.showDialog("Needs attention", panel);
    },
    async refreshQueue({ current, previous, queued, issueRevision }: QueueState) {
      // The eligible total and version cover other pages too. The last
      // finished run catches retries that start and finish between polls.
      const key = JSON.stringify([current?.id, previous?.id, queued, issueRevision, actions.library()?.enabled]);
      if (key !== queueKey) {
        queueKey = key;
        refreshNeeded = !!panel.closest("dialog")?.open;
      }
      if (!refreshNeeded || !canRefresh()) return;
      const before = page;
      const fresh = await readPage(state, kind, offset);
      if (before !== page || !canRefresh()) return;
      refreshNeeded = false;
      page = fresh.data;
      offset = fresh.offset;
      render(before);
    },
    canRetry(issue: Issue) {
      return issue.state === "needs_review" && actions.library()?.enabled &&
        page.items.some((item) => item.id === issue.id && item.retryable);
    },
    retryOne(id: number) {
      const item = page.items.find((row) => row.id === id);
      if (!item?.retryable || !actions.library()?.enabled) return;
      const single = new IssueSelection();
      single.select(item, true);
      actions.showDialog("Needs attention", panel);
      beginDecision("retry", single, get("issue-detail-" + id).querySelector("button")!);
    },
  };
}
