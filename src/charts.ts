import { format, Metrics, SPLITS, thin, ticks, type Chart } from "./metrics";
import { h } from "./ui";

let shown: Metrics | undefined;
let drawing = 0;
let asTable = false;
let arrived = (_first: boolean) => {};
/** Called when numbers arrive; `first` when they belong to a source that wasn't showing. */
export const onMetrics = (f: typeof arrived) => (arrived = f);

export const chartsEl = h("div", { class: "charts" });
new ResizeObserver(() => draw()).observe(chartsEl);

export const hasCharts = () => !!shown;

Metrics.arrived = show;
function show(metrics: Metrics) {
  const first = shown !== metrics;
  shown = metrics;
  arrived(first);
  // A fast loop can log hundreds of times a second.
  drawing ||= window.setTimeout(draw, 200);
}

function draw() {
  clearTimeout(drawing);
  drawing = 0;
  if (!shown || !chartsEl.offsetWidth) return;
  // Redrawing would pull the chart out from under the pointer or keyboard.
  if (chartsEl.querySelector(".chart:hover, .chart:focus-within")) {
    drawing = window.setTimeout(draw, 500);
    return;
  }
  const charts = [...shown.charts.values()];
  const toggle = h("button", { class: "link", "aria-pressed": String(asTable), onclick: () => ((asTable = !asTable), draw()) }, asTable ? "Show charts" : "Show table");
  const top = chartsEl.scrollTop;
  const gap = 12;
  const columns = Math.max(1, Math.min(charts.length, Math.floor((chartsEl.clientWidth - 24 + gap) / (250 + gap))));
  const width = Math.floor((chartsEl.clientWidth - 24 - gap * (columns - 1)) / columns);
  chartsEl.replaceChildren(
    h("header", {}, h("h2", {}, `Training, ${shown.title}`), toggle),
    asTable ? table(charts) : h("div", { class: "grid", style: `grid-template-columns: repeat(${columns}, minmax(0, 1fr))` }, ...charts.map((c) => card(c, width))),
  );
  chartsEl.scrollTop = top;
}

const sorted = (chart: Chart) => SPLITS.filter((s) => chart.series.has(s)).map((s) => [s, chart.series.get(s)!] as const);
const key = (split: string) => h("i", { class: `key ${split}` });

function table(charts: Chart[]) {
  const columns = charts.flatMap((c) => sorted(c).map(([s, points]) => ({ name: c.series.size > 1 ? `${c.name} (${s})` : c.name, at: new Map(points) })));
  const steps = [...new Set(columns.flatMap((c) => [...c.at.keys()]))].sort((a, b) => b - a);
  return h(
    "table",
    {},
    h("thead", {}, h("tr", {}, h("th", {}, "step"), ...columns.map((c) => h("th", {}, c.name)))),
    // The newest steps come first; the log has every one.
    h("tbody", {}, ...steps.slice(0, 500).map((s) => h("tr", {}, h("th", {}, format(s)), ...columns.map((c) => h("td", {}, c.at.has(s) ? format(c.at.get(s)!) : ""))))),
  );
}

const NS = "http://www.w3.org/2000/svg";
function svg(tag: string, props: Record<string, string | number>, text?: string) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(props)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}

function card(chart: Chart, width: number) {
  const series = sorted(chart).map(([split, points]) => ({ split, points, drawn: points.filter((p) => Number.isFinite(p[1])) }));
  const several = series.length > 1;
  const latest = h(
    "div",
    { class: "latest" },
    ...series.map((s) => h("span", {}, several && key(s.split), h("strong", {}, format(s.points.at(-1)![1])), several && ` ${s.split}`)),
  );
  const root = h("figure", { class: "chart" }, h("figcaption", {}, h("span", {}, chart.name), latest));
  const all = series.flatMap((s) => s.drawn);
  if (!all.length) {
    root.append(h("p", { class: "hint" }, "No finite values yet. Training may have diverged."));
    return root;
  }

  const height = 132;
  const [x0, x1] = [all.reduce((m, p) => Math.min(m, p[0]), Infinity), all.reduce((m, p) => Math.max(m, p[0]), -Infinity)];
  let [low, high] = [all.reduce((m, p) => Math.min(m, p[1]), Infinity), all.reduce((m, p) => Math.max(m, p[1]), -Infinity)];
  if (low === high) [low, high] = [low - (Math.abs(low) || 1) * 0.1, high + (Math.abs(high) || 1) * 0.1];
  const yTicks = ticks(low, high, 4);
  const labels = yTicks.map(format);
  const left = Math.max(...labels.map((l) => l.length)) * 6.6 + 10;
  const [right, top, bottom] = [10, 8, 20];
  const x = (v: number) => (x1 === x0 ? (left + width - right) / 2 : left + ((v - x0) / (x1 - x0)) * (width - left - right));
  const y = (v: number) => top + (1 - (v - low) / (high - low)) * (height - top - bottom);

  const summary = series.map((s) => `${several ? `${s.split} ` : ""}${format(s.points.at(-1)![1])}`).join(", ");
  const plot = svg("svg", { width, height, role: "img", tabindex: 0, "aria-label": `${chart.name} at step ${format(x1)}: ${summary}` }) as SVGSVGElement;
  yTicks.forEach((t, i) => {
    plot.append(svg("line", { class: "grid-line", x1: left, x2: width - right, y1: y(t), y2: y(t) }));
    plot.append(svg("text", { x: left - 6, y: y(t) + 4, "text-anchor": "end" }, labels[i]));
  });
  const xTicks = x1 === x0 ? [x0] : ticks(x0, x1, Math.max(2, Math.floor(width / 90)));
  xTicks.forEach((t) => plot.append(svg("text", { x: x(t), y: height - 4, "text-anchor": t === x1 ? "end" : "middle" }, format(t))));
  for (const s of series) {
    const path = thin(s.drawn, Math.floor(width / 2)).map((p) => `${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`);
    if (path.length > 1) plot.append(svg("path", { class: `line ${s.split}`, d: `M${path.join("L")}` }));
    const end = s.drawn.at(-1);
    if (end) plot.append(svg("circle", { class: `dot-end ${s.split}`, cx: x(end[0]), cy: y(end[1]), r: 4 }));
  }

  // One readout for the nearest step, by pointer or arrow keys.
  const steps = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => a - b);
  const byStep = series.map((s) => new Map(s.points));
  const hair = svg("line", { class: "hair", y1: top, y2: height - bottom, visibility: "hidden" });
  plot.append(hair);
  const tip = h("div", { class: "tip", hidden: true });
  let at = steps.length - 1;
  const point = (index: number) => {
    at = Math.max(0, Math.min(steps.length - 1, index));
    const px = x(steps[at]);
    hair.setAttribute("x1", String(px));
    hair.setAttribute("x2", String(px));
    hair.setAttribute("visibility", "visible");
    const rows = series.flatMap((s, i) => {
      const value = byStep[i].get(steps[at]);
      return value === undefined ? [] : [h("div", {}, several && key(s.split), h("strong", {}, format(value)), several && ` ${s.split}`)];
    });
    tip.replaceChildren(h("small", {}, `step ${format(steps[at])}`), ...rows);
    tip.hidden = false;
    tip.style.left = `${Math.max(0, px > width / 2 ? px - tip.offsetWidth - 10 : px + 10)}px`;
  };
  const leave = () => {
    tip.hidden = true;
    hair.setAttribute("visibility", "hidden");
  };
  plot.addEventListener("pointermove", (e) => {
    const target = x0 + ((e.offsetX - left) / (width - left - right)) * (x1 - x0);
    let [a, b] = [0, steps.length - 1];
    while (b - a > 1) {
      const middle = (a + b) >> 1;
      if (steps[middle] < target) a = middle;
      else b = middle;
    }
    point(target - steps[a] < steps[b] - target ? a : b);
  });
  plot.addEventListener("pointerleave", leave);
  plot.addEventListener("focus", () => point(at));
  plot.addEventListener("blur", leave);
  plot.addEventListener("keydown", (e) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (by) e.preventDefault(), point(at + by);
  });
  root.append(h("div", { class: "plot" }, plot, tip));
  return root;
}
