export interface Point {
  recorded_at: string;
  current_bytes: number | null;
  saved_bytes: number | null;
  formats: Record<string, number> | null;
}
export interface Series {
  name: string;
  color: string;
  value: (point: Point) => number | null;
}
const namespace = "http://www.w3.org/2000/svg";
function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(namespace, tag);
  for (const [key, value] of Object.entries(attrs))
    element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}
const date = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
export function chart(
  container: HTMLElement,
  points: Point[],
  series: Series[],
  unit: string,
  since: string,
  until: string,
): void {
  const previous = container.querySelector<SVGSVGElement>('[role="slider"]');
  const focused = !!previous && document.activeElement === previous;
  const oldTable = container.querySelector("details");
  const summaryFocused = oldTable?.querySelector("summary") === document.activeElement;
  const oldScroll = oldTable?.querySelector(".chart-scroll");
  const tableFocused = oldScroll === document.activeElement;
  const scrollTop = oldScroll?.scrollTop ?? 0;
  container.replaceChildren();
  const valid = points.filter((point) =>
    Number.isFinite(Date.parse(point.recorded_at)),
  );
  const values = valid
    .flatMap((point) => series.map((line) => line.value(point)))
    .filter(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value),
    );
  if (!values.length) {
    const empty = document.createElement("p");
    empty.className = "chart-empty";
    empty.textContent =
      unit === "GB"
        ? "Library history will appear after a scan."
        : "Format history will appear after a complete inventory.";
    container.append(empty);
    return;
  }
  const plot = svg("svg", {
    viewBox: "0 0 405 216",
    role: "slider",
    tabindex: 0,
    "aria-valuemin": 1,
    "aria-valuemax": valid.length,
    "aria-label":
      unit === "GB"
        ? "Library size and cumulative savings in gigabytes"
        : "Image counts by format over time",
  });
  const low = Math.min(0, ...values),
    high = Math.max(0, ...values),
    span = high - low || 1;
  const min = low < 0 ? low - span * 0.08 : 0,
    max = high > 0 ? high + span * 0.08 : low < 0 ? 0 : 1;
  const end = Date.parse(until),
    start = Math.max(
      Date.parse(since),
      Math.min(
        end - 86400000,
        ...valid.map((point) => Date.parse(point.recorded_at)),
      ),
    );
  const x = (time: string) =>
      44 + (346 * (Date.parse(time) - start)) / (end - start),
    y = (value: number) => 177 - (150 * (value - min)) / (max - min);
  plot.append(svg("text", { x: 44, y: 13 }, unit));
  for (let i = 0; i <= 3; i++) {
    const value = min + ((max - min) * i) / 3,
      py = y(value);
    plot.append(
      svg("line", { x1: 44, x2: 390, y1: py, y2: py, class: "tick" }),
      svg(
        "text",
        { x: 36, y: py + 4, "text-anchor": "end" },
        value.toLocaleString(undefined, {
          notation: "compact",
          maximumSignificantDigits: 3,
        }),
      ),
    );
  }
  plot.append(
    svg("text", { x: 44, y: 202 }, date(new Date(start).toISOString())),
    svg("text", { x: 390, y: 202, "text-anchor": "end" }, date(until)),
  );
  const detail = document.createElement("p");
  detail.className = "chart-detail";
  const numbers = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: unit === "GB" ? 4 : 0,
  });
  const dates = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short",
  });
  const cells = (point: Point) => series.map((line) => {
    const value = line.value(point);
    return value !== null && Number.isFinite(value) ? numbers.format(value) : "Unavailable";
  });
  for (const line of series) {
    let path = "",
      pen = false;
    for (const point of valid) {
      const value = line.value(point);
      if (value === null || !Number.isFinite(value)) {
        pen = false;
        continue;
      }
      path +=
        (pen ? " L " : " M ") +
        x(point.recorded_at).toFixed(2) +
        " " +
        y(value).toFixed(2) + (pen ? "" : " l 0 0");
      pen = true;
    }
    plot.append(
      svg("path", {
        d: path,
        fill: "none",
        stroke: line.color,
        "stroke-width": 2,
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
      }),
    );
  }

  // One date slider navigates all series. Only the selected measurement
  // needs markers, even for a decade of daily history.
  const marker = svg("g");
  plot.append(marker);
  const positions = valid.map((point) => x(point.recorded_at));
  let selected = -1;
  function select(index: number) {
    const next = Math.max(0, Math.min(index, valid.length - 1));
    if (next === selected) return;
    selected = next;
    const point = valid[next]!, cx = positions[next]!;
    marker.replaceChildren(
      svg("line", { x1: cx, x2: cx, y1: 27, y2: 177, class: "cursor" }),
    );
    for (const line of series) {
      const value = line.value(point);
      if (value !== null && Number.isFinite(value))
        marker.append(svg("circle", { cx, cy: y(value), r: 3, fill: line.color }));
    }
    const label = [
      dates.format(Date.parse(point.recorded_at)),
      ...cells(point).map((value, i) => series[i]!.name + " " + value),
    ].join(" · ");
    plot.dataset.measurement = point.recorded_at;
    plot.setAttribute("aria-valuenow", String(next + 1));
    plot.setAttribute("aria-valuetext", label);
    detail.textContent = label;
  }
  plot.addEventListener("keydown", (event) => {
    switch (event.key) {
      case "ArrowRight": case "ArrowUp": select(selected + 1); break;
      case "ArrowLeft": case "ArrowDown": select(selected - 1); break;
      case "Home": select(0); break;
      case "End": select(valid.length - 1); break;
      default: return;
    }
    event.preventDefault();
  });
  function inspect(event: PointerEvent) {
    const rect = plot.getBoundingClientRect();
    const target = ((event.clientX - rect.left) * 405) / rect.width;
    let left = 0, right = positions.length - 1;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if ((positions[mid]! + positions[mid + 1]!) / 2 < target) left = mid + 1;
      else right = mid;
    }
    select(left);
  }
  plot.addEventListener("pointermove", inspect);
  plot.addEventListener("pointerdown", inspect);
  const prior = focused ? valid.findIndex((p) => p.recorded_at === previous.dataset.measurement) : -1;
  select(prior < 0 ? valid.length - 1 : prior);
  const legend = document.createElement("div");
  legend.className = "legend";
  for (const line of series) {
    const item = document.createElement("span"),
      mark = svg("svg", { viewBox: "0 0 13 4", "aria-hidden": "true" });
    mark.append(
      svg("line", {
        x1: 0,
        x2: 13,
        y1: 2,
        y2: 2,
        stroke: line.color,
        "stroke-width": 3,
      }),
    );
    item.append(mark, document.createTextNode(line.name));
    legend.append(item);
  }
  const tableView = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = unit === "GB" ? "Size data table" : "Format data table";
  tableView.append(summary);
  const scroll = document.createElement("div");
  scroll.className = "chart-scroll";
  scroll.tabIndex = 0;
  function showTable() {
    if (!tableView.open || scroll.childElementCount) return;
    const table = document.createElement("table");
    table.createCaption().textContent = plot.getAttribute("aria-label");
    const header = table.createTHead().insertRow();
    for (const name of ["Recorded", ...series.map((line) => line.name)]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = name;
      header.append(th);
    }
    const body = table.createTBody();
    for (const point of valid) {
      const row = body.insertRow();
      row.insertCell().textContent = dates.format(Date.parse(point.recorded_at));
      for (const value of cells(point)) row.insertCell().textContent = value;
    }
    scroll.append(table);
    tableView.append(scroll);
  }
  tableView.addEventListener("toggle", showTable);
  container.append(plot, legend, detail, tableView);
  if (oldTable?.open) {
    tableView.open = true;
    showTable();
    scroll.scrollTop = scrollTop;
  }
  if (focused) plot.focus({ preventScroll: true });
  else if (summaryFocused) summary.focus({ preventScroll: true });
  else if (tableFocused) scroll.focus({ preventScroll: true });
}
