/** Reads the numbers that Python's `yantra.log` prints. Kept apart from the page so it can be tested alone. */

export type Point = [step: number, value: number];
export type Chart = { name: string; series: Map<string, Point[]> };

type Place = { key: string; kind: string };

const LINE = /\[yantra\] (step=\S+(?: \S+=\S+)+)/;
const SPLIT = /^(train|training|val|valid|validation|test|eval)[_/.-](.+)$|^(.+)[_/.-](train|training|val|valid|validation|test|eval)$/i;
/** Colour belongs to the split, so validation looks the same in every chart. */
export const SPLITS = ["train", "val", "test"];
const KEEP = 20_000;

/** The numbers one source has logged: a local run, a Kaggle run, a notebook or the terminal. */
export class Metrics {
  static arrived = (_metrics: Metrics) => {};
  charts = new Map<string, Chart>();
  private rest = "";
  private places = new Map<string, Place>();
  private last = new Map<string, number>();
  private fresh = false;

  readonly title: string;

  constructor(title: string) {
    this.title = title;
  }

  /** A new run is starting. Its first number replaces the charts of the one before. */
  begin() {
    this.fresh = true;
    this.rest = "";
  }

  feed(text: string) {
    const lines = (this.rest + text).split(/[\r\n]+/);
    // A line can arrive in pieces; one this long isn't ours.
    this.rest = lines.pop()!.slice(-10_000);
    let found = false;
    for (const line of lines) {
      const match = LINE.exec(line);
      if (!match) continue;
      found = true;
      const [step, ...values] = match[1].split(" ").map((p) => {
        const at = p.lastIndexOf("=");
        return [p.slice(0, at), number(p.slice(at + 1))] as const;
      });
      // Steps going backwards mean a new run, such as one started again in the terminal.
      if (this.fresh || values.some(([name]) => step[1] < (this.last.get(name) ?? -Infinity))) this.clear();
      // Plain names first: "loss" keeps the shared chart when "train_loss" is logged with it.
      values.sort((a, b) => Number(SPLIT.test(a[0])) - Number(SPLIT.test(b[0])));
      for (const [name, value] of values) this.add(name, step[1], value);
    }
    if (found) Metrics.arrived(this);
  }

  private clear() {
    this.fresh = false;
    this.charts.clear();
    this.last.clear();
    this.places.clear();
  }

  /** Where a name is drawn. Decided once, so two names never write to the same line. */
  private place(name: string): Place {
    const known = this.places.get(name);
    if (known) return known;
    const [, before, a, b, after] = SPLIT.exec(name) ?? [];
    const split = (before ?? after)?.toLowerCase().slice(0, 2);
    const kind = split === "va" || split === "ev" ? "val" : split === "te" ? "test" : "train";
    const taken = (key: string) => [...this.places.values()].some((p) => p.key === key && p.kind === kind);
    const key = [a ?? b ?? name, name, `${name} (2)`].find((k) => !taken(k))!;
    const place = { key, kind };
    this.places.set(name, place);
    return place;
  }

  private add(name: string, step: number, value: number) {
    this.last.set(name, step);
    const { key, kind } = this.place(name);
    let chart = this.charts.get(key);
    if (!chart) this.charts.set(key, (chart = { name: key, series: new Map() }));
    let points = chart.series.get(kind);
    if (!points) chart.series.set(kind, (points = []));
    if (points.at(-1)?.[0] === step) points.pop();
    points.push([step, value]);
    // shortcut: beyond this many points every other old one is dropped; store to disk if full history matters.
    if (points.length > KEEP) chart.series.set(kind, points.filter((_, i) => i % 2 || i > KEEP - 1000));
  }
}

const number = (text: string) => (/^-?inf$/.test(text) ? (text[0] === "-" ? -Infinity : Infinity) : Number(text));

export const format = (v: number) => {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? "NaN" : v > 0 ? "∞" : "-∞";
  const size = Math.abs(v);
  if (size && (size < 0.001 || size >= 1e7)) return v.toExponential(2);
  return v.toLocaleString("en", { maximumFractionDigits: size >= 100 ? 1 : 4 });
};

/** Round numbers covering a range. */
export function ticks(low: number, high: number, count: number): number[] {
  const rough = (high - low) / count;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = unit * ([1, 2, 5, 10].find((m) => m * unit >= rough) ?? 10);
  const first = Math.ceil(low / step - 1e-9);
  return Array.from({ length: Math.floor(high / step + 1e-9) - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}

/** Keeps each slice's lowest and highest point, so spikes survive when there are more points than pixels. */
export function thin(points: Point[], slices: number): Point[] {
  if (points.length <= slices * 2) return points;
  const size = points.length / slices;
  return Array.from({ length: slices }, (_, i) => {
    const part = points.slice(Math.floor(i * size), Math.floor((i + 1) * size));
    const low = part.reduce((a, b) => (b[1] < a[1] ? b : a));
    const high = part.reduce((a, b) => (b[1] > a[1] ? b : a));
    return low[0] <= high[0] ? [low, high] : [high, low];
  }).flat();
}
