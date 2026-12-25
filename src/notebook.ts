import { Channel, invoke } from "@tauri-apps/api/core";
import { renderMarkdown } from "monaco-editor/base/browser/markdownRenderer.js";
import { Metrics } from "./metrics";
import { createCellEditor, createCellModel, syncNotebook, type CodeEditor, type Model } from "./editor";
import { attempt, basename, choose, dirname, h, iconButton, plain, toast } from "./ui";

type Text = string | string[];
type Output = {
  output_type: "stream" | "display_data" | "execute_result" | "error";
  name?: string;
  text?: Text;
  data?: Record<string, unknown>;
  metadata?: object;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
};
type RawCell = {
  cell_type: "code" | "markdown" | "raw";
  id?: string;
  metadata: object;
  source: Text;
  outputs?: Output[];
  execution_count?: number | null;
  [key: string]: unknown;
};
type File = { cells: RawCell[]; metadata: object; nbformat: number; nbformat_minor: number };
type Cell = {
  raw: RawCell;
  model: Model;
  el: HTMLElement;
  code: HTMLElement;
  prompt: HTMLElement;
  outputs: HTMLElement;
  editor?: CodeEditor;
  /** Set while the cell waits for, or is in, its turn. */
  state?: "waiting" | "running";
};
type Message = { type: string; cell: string; content: any; text?: string };

export type Host = {
  /** The Python to run cells with, set up if needed. Undefined when the user backs out. */
  python(): Promise<string | undefined>;
  /** An edit, or a run starting or ending. */
  changed(): void;
};

const LINE = 21;
const MAX_SHOWN = 200_000;
const join = (t: unknown): string => (Array.isArray(t) ? t.join("") : String(t ?? ""));
/** Notebooks store text as a list of lines, which keeps their diffs readable. */
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function parseNotebook(text: string): File {
  if (!text.trim()) {
    const kernelspec = { display_name: "Python 3", language: "python", name: "python3" };
    return { cells: [newCell("code")], metadata: { kernelspec, language_info: { name: "python" } }, nbformat: 4, nbformat_minor: 5 };
  }
  const file = JSON.parse(text) as File;
  if (file.nbformat !== 4 || !Array.isArray(file.cells)) throw new Error("This notebook uses an older format, so it opened as text.");
  return file;
}

function newCell(cell_type: RawCell["cell_type"]): RawCell {
  const cell: RawCell = { cell_type, id: crypto.randomUUID().slice(0, 8), metadata: {}, source: [] };
  return cell_type === "code" ? { ...cell, execution_count: null, outputs: [] } : cell;
}

let kernels = 0;

export class Notebook {
  el = h("div", { class: "notebook" });
  private list = h("div", { class: "cells" });
  private status = h("span", { class: "status" });
  private cells: Cell[] = [];
  private file!: File;
  private edits = 0;
  private scroll = 0;
  private loading = false;

  private metrics: Metrics;
  private kernel = "";
  private starting?: Promise<boolean>;
  private running?: { cell: Cell; done: (ok: boolean) => void; failed: boolean };
  /** Outputs that code can update later by id, as progress displays do. */
  private displays = new Map<string, { cell: Cell; output: Output }>();
  private clearNext = false;
  private drawn = new WeakMap<Output, HTMLElement>();
  private stale = new Map<Output, Cell>();

  // Editors are only made for cells near the screen: a hundred at once is slow.
  // shortcut: they are kept once made; dispose far-away ones if huge notebooks use too much memory.
  private near = new IntersectionObserver(
    (entries) => entries.forEach((e) => e.isIntersecting && this.mount(this.cells.find((c) => c.code === e.target))),
    { root: this.el, rootMargin: "600px" },
  );

  constructor(
    private path: string,
    text: string,
    private host: Host,
  ) {
    this.metrics = new Metrics(`in ${basename(path)}`);
    const button = (label: string, title: string, onclick: () => void) => h("button", { class: "link", title, onclick }, label);
    this.el.append(
      h(
        "div",
        { class: "tools" },
        button("Run all", "Run every cell (F5)", () => this.runAll()),
        button("Interrupt", "Stop the running cell and keep its variables", () => this.interrupt()),
        button("Restart", "Clear every variable and start again", () => this.restart()),
        button("Clear outputs", "Remove the results of every cell", () => this.clearOutputs()),
        this.status,
      ),
      this.list,
    );
    this.el.addEventListener("scroll", () => (this.scroll = this.el.scrollTop));
    this.load(parseNotebook(text));
    this.showStatus();
  }

  get busy() {
    return this.cells.some((c) => c.state);
  }
  version() {
    return this.edits;
  }

  /** Puts back the scroll position, which is lost while another tab is showing. */
  shown() {
    this.el.scrollTop = this.scroll;
  }

  /** Starts typing in a new notebook. A longer one keeps its place instead of jumping to a cell. */
  focus() {
    if (this.cells.length !== 1 || this.cells[0].code.hidden) return;
    this.mount(this.cells[0]);
    this.cells[0].editor!.focus();
  }

  text(): string {
    const cells = this.cells.map((c) => ({ ...c.raw, source: lines(c.model.getValue()) }));
    return JSON.stringify({ ...this.file, cells }, null, 1) + "\n";
  }

  /** Shows a version that another program saved. */
  reload(text: string) {
    this.load(parseNotebook(text));
  }

  dispose() {
    this.stopKernel();
    this.near.disconnect();
    this.cells.forEach((c) => this.discard(c));
    syncNotebook(this.path, null);
  }

  private load(file: File) {
    this.loading = true;
    this.cells.forEach((c) => this.discard(c));
    this.file = file;
    this.cells = file.cells.map((raw) => this.make(raw));
    this.list.replaceChildren(this.adder(undefined), ...this.cells.map((c) => c.el));
    this.loading = false;
    this.sync();
  }

  private discard(cell: Cell) {
    this.near.unobserve(cell.code);
    cell.editor?.dispose();
    cell.model.dispose();
    cell.el.remove();
  }

  private edited() {
    if (this.loading) return;
    this.edits++;
    this.host.changed();
  }

  private sync() {
    syncNotebook(this.path, this.cells.filter((c) => c.raw.cell_type === "code").map((c) => c.model));
  }

  // ---- Cells ----

  private make(raw: RawCell): Cell {
    const isCode = raw.cell_type === "code";
    const code = h("div", { class: "code" });
    const prompt = h("span", { class: "count" });
    const outputs = h("div", { class: "outputs" });
    const model = createCellModel(this.path, join(raw.source), isCode ? "python" : raw.cell_type === "markdown" ? "markdown" : "plaintext");
    const cell = { raw, model, code, prompt, outputs } as unknown as Cell;
    const actions = h(
      "div",
      { class: "actions" },
      iconButton("up", "Move cell up", () => this.move(cell, -1)),
      iconButton("down", "Move cell down", () => this.move(cell, 1)),
      h("button", { class: "link", onclick: () => this.convert(cell) }, isCode ? "Make text" : "Make code"),
      iconButton("trash", "Delete cell", () => this.remove(cell)),
    );
    const run = isCode && iconButton("play", "Run cell (Shift+Enter)", () => this.run([cell]));
    const box = h("div", { class: "box" }, code);
    cell.el = h("article", { class: `cell ${raw.cell_type}` }, h("div", { class: "gutter" }, run, prompt), h("div", {}, box, outputs), actions, this.adder(cell));
    model.onDidChangeContent(() => {
      this.size(cell);
      this.edited();
    });
    this.size(cell);
    this.showCount(cell);
    if (raw.cell_type === "markdown" && model.getValue().trim()) this.preview(cell);
    else this.near.observe(code);
    outputs.append(...(raw.outputs ?? []).map((o) => this.draw(o)));
    return cell;
  }

  private size(cell: Cell) {
    cell.code.style.height = `${cell.model.getLineCount() * LINE + 20}px`;
  }

  private mount(cell?: Cell) {
    if (!cell || cell.editor) return;
    this.near.unobserve(cell.code);
    cell.editor = createCellEditor(cell.code, cell.model, LINE, {
      run: () => this.run([cell]),
      runNext: () => this.runAndAdvance(cell),
      leave: () => cell.raw.cell_type === "markdown" && this.preview(cell),
    });
    // Long lines wrap, so the height depends on more than the number of lines.
    cell.editor.onDidContentSizeChange((e) => (cell.code.style.height = `${e.contentHeight}px`));
  }

  /** Shows a text cell as formatted text. Double-click or Enter edits it. */
  private preview(cell: Cell) {
    if (!cell.model.getValue().trim() || cell.el.querySelector(".prose")) return;
    // Monaco sanitizes the result, and the page's security policy blocks scripts and remote images.
    const { element } = renderMarkdown({ value: cell.model.getValue(), supportHtml: true });
    const edit = () => {
      prose.remove();
      cell.code.hidden = false;
      this.mount(cell);
      cell.editor!.focus();
    };
    const onkeydown = (e: KeyboardEvent) => e.key === "Enter" && e.target === prose && (e.preventDefault(), edit());
    const prose = h("div", { class: "prose", tabIndex: 0, title: "Double-click to edit", ondblclick: edit, onkeydown }, element);
    cell.code.hidden = true;
    cell.code.after(prose);
  }

  private adder(after: Cell | undefined) {
    const add = (type: "code" | "markdown") => () => {
      const cell = this.make(this.withId(newCell(type)));
      this.insert(cell, after ? this.cells.indexOf(after) + 1 : 0);
      this.mount(cell);
      cell.editor!.focus();
    };
    return h("div", { class: "adder" }, h("button", { onclick: add("code") }, "+ Code"), h("button", { onclick: add("markdown") }, "+ Text"));
  }

  /** Cell ids arrived in format 4.5; older notebooks are invalid with them. */
  private withId(raw: RawCell): RawCell {
    if (this.file.nbformat_minor < 5) delete raw.id;
    return raw;
  }

  private insert(cell: Cell, at: number) {
    this.cells.splice(at, 0, cell);
    (this.cells[at - 1]?.el ?? this.list.firstElementChild!).after(cell.el);
    this.sync();
    this.edited();
  }

  private move(cell: Cell, by: number) {
    const from = this.cells.indexOf(cell);
    if (!this.cells[from + by]) return;
    this.cells.splice(from, 1);
    this.insert(cell, from + by);
    cell.el.scrollIntoView({ block: "nearest" });
  }

  private convert(cell: Cell) {
    if (cell.state) return toast("Wait for this cell to finish first.");
    const { id, metadata } = cell.raw;
    const to = cell.raw.cell_type === "code" ? "markdown" : "code";
    const next = this.make({ ...newCell(to), ...(id ? { id } : {}), metadata, source: cell.model.getValue() });
    if (!id) delete next.raw.id;
    const at = this.cells.indexOf(cell);
    this.cells.splice(at, 1);
    this.discard(cell);
    this.insert(next, at);
  }

  private async remove(cell: Cell) {
    if (cell.state) return toast("Wait for this cell to finish first.");
    if (cell.model.getValue().trim() && !(await choose("Delete this cell?", "Its text and results can't be brought back.", ["Delete cell"]))) return;
    this.cells = this.cells.filter((c) => c !== cell);
    this.discard(cell);
    this.sync();
    this.edited();
  }

  // ---- Running ----

  runAll() {
    return this.run(this.cells.filter((c) => c.raw.cell_type === "code"));
  }

  private runAndAdvance(cell: Cell) {
    if (cell.raw.cell_type === "code") this.run([cell]);
    else this.preview(cell);
    const next = this.cells[this.cells.indexOf(cell) + 1];
    if (!next) {
      const added = this.make(this.withId(newCell("code")));
      this.insert(added, this.cells.length);
      this.mount(added);
      return added.editor!.focus();
    }
    const prose = next.el.querySelector<HTMLElement>(".prose");
    if (prose) return prose.focus();
    this.mount(next);
    next.editor!.focus();
  }

  private queue: Cell[] = [];

  /** Runs cells one after another, stopping at the first that fails. */
  private async run(cells: Cell[]) {
    const fresh = cells.filter((c) => !c.state && c.model.getValue().trim());
    if (!fresh.length) return;
    fresh.forEach((c) => (c.state = "waiting"));
    const wasIdle = !this.queue.length && !this.running;
    this.queue.push(...fresh);
    this.queue.forEach((c) => this.showCount(c));
    this.showStatus();
    if (!wasIdle) return;
    if (await this.ensureKernel()) {
      for (let cell = this.queue.shift(); cell; cell = this.queue.shift()) {
        if (!(await this.runOne(cell))) break;
      }
    }
    this.drain();
  }

  /** Forgets cells still waiting for their turn. */
  private drain() {
    for (const c of this.queue.splice(0)) {
      c.state = undefined;
      this.showCount(c);
    }
    this.showStatus();
  }

  private async runOne(cell: Cell): Promise<boolean> {
    cell.state = "running";
    cell.raw.outputs = [];
    cell.outputs.replaceChildren();
    this.clearNext = false;
    this.showCount(cell);
    this.edited();
    const ok = await new Promise<boolean>((done) => {
      this.running = { cell, done, failed: false };
      this.showStatus();
      const message = { type: "run", cell: "current", code: cell.model.getValue() };
      invoke("kernel_send", { id: this.kernel, message }).catch((e) => (toast(String(e)), done(false)));
    });
    this.running = undefined;
    cell.state = undefined;
    this.showCount(cell);
    this.edited();
    return ok;
  }

  private ensureKernel(): Promise<boolean> {
    if (this.kernel) return Promise.resolve(true);
    this.starting ??= this.startKernel().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async startKernel(): Promise<boolean> {
    const python = await this.host.python();
    if (!python) return false;
    const id = (this.kernel = `k${++kernels}`);
    this.showStatus("Starting Python");
    this.metrics.begin();
    const out = new Channel<Message>();
    const ready = new Promise<boolean>((resolve) => {
      out.onmessage = (m) => {
        if (this.kernel !== id) return resolve(false);
        if (m.type === "ready") resolve(true);
        else if (m.type === "dead" || m.type === "ended") {
          this.lost(m.type === "dead" ? "Python stopped unexpectedly. It may have run out of memory." : m.text!.trim().split("\n").at(-1)!);
          resolve(false);
        } else this.receive(m);
      };
    });
    const started = await attempt(() => invoke("kernel_start", { id, python, cwd: dirname(this.path), out }).then(() => true));
    if (!started) this.kernel = "";
    return !!started && (await ready);
  }

  private lost(reason: string) {
    toast(reason || "Python stopped.");
    this.stopKernel();
  }

  private stopKernel() {
    if (this.kernel) invoke("kernel_stop", { id: this.kernel });
    this.kernel = "";
    this.displays.clear();
    this.running?.done(false);
    this.drain();
  }

  interrupt() {
    this.drain();
    if (this.running) attempt(() => invoke("kernel_send", { id: this.kernel, message: { type: "interrupt" } }));
  }

  private async restart() {
    if (this.busy && !(await choose("Restart Python?", "This stops the running cell and clears every variable.", ["Restart"]))) return;
    this.stopKernel();
    await this.ensureKernel();
    this.showStatus();
  }

  private clearOutputs() {
    if (this.busy) return toast("Wait for the notebook to finish first.");
    for (const c of this.cells.filter((c) => c.raw.cell_type === "code")) {
      c.raw.outputs = [];
      c.raw.execution_count = null;
      c.outputs.replaceChildren();
      this.showCount(c);
    }
    this.edited();
  }

  private receive({ type, content }: Message) {
    const run = this.running;
    if (type === "update_display_data") {
      const shown = this.displays.get(content.transient?.display_id);
      if (shown) {
        shown.output.data = content.data;
        this.redraw(shown.cell, shown.output);
      }
      return;
    }
    if (!run) return;
    const { cell } = run;
    if (type === "status") {
      if (content.execution_state === "idle") run.done(!run.failed);
    } else if (type === "execute_input") {
      cell.raw.execution_count = content.execution_count;
      this.showCount(cell);
    } else if (type === "clear_output") {
      if (content.wait) this.clearNext = true;
      else this.clear(cell);
    } else {
      if (this.clearNext) this.clear(cell);
      const { transient, ...rest } = content;
      if (type === "stream") this.metrics.feed(rest.text);
      const last = cell.raw.outputs!.at(-1);
      if (type === "stream" && last?.output_type === "stream" && last.name === rest.name) {
        last.text = join(last.text) + rest.text;
        this.redraw(cell, last);
        return;
      }
      run.failed ||= type === "error";
      const output: Output = { output_type: type as Output["output_type"], ...rest };
      cell.raw.outputs!.push(output);
      cell.outputs.append(this.draw(output));
      if (transient?.display_id) this.displays.set(transient.display_id, { cell, output });
    }
  }

  private clear(cell: Cell) {
    this.clearNext = false;
    cell.raw.outputs = [];
    cell.outputs.replaceChildren();
  }

  // ---- Showing results ----

  /** Redraws at most once a frame, since training loops print faster than that. */
  private redraw(cell: Cell, output: Output) {
    if (!this.stale.size) {
      requestAnimationFrame(() => {
        const stale = [...this.stale];
        this.stale.clear();
        for (const [o] of stale) {
          const old = this.drawn.get(o);
          if (!old?.isConnected) continue;
          const atEnd = old.scrollHeight - old.scrollTop - old.clientHeight < 30;
          const top = old.scrollTop;
          const fresh = this.draw(o);
          old.replaceWith(fresh);
          fresh.scrollTop = atEnd ? fresh.scrollHeight : top;
        }
      });
    }
    this.stale.set(output, cell);
  }

  private draw(output: Output): HTMLElement {
    const el = drawOutput(output);
    this.drawn.set(output, el);
    return el;
  }

  private showCount(cell: Cell) {
    const { state, raw } = cell;
    cell.el.dataset.state = state ?? "";
    if (raw.cell_type === "code") cell.prompt.textContent = state ? "[*]" : `[${raw.execution_count ?? " "}]`;
  }

  private wasBusy = false;
  private showStatus(text = this.running ? "Running" : this.busy ? "Starting" : this.kernel ? "Python is ready" : "Python isn't started") {
    this.status.textContent = text;
    this.status.classList.toggle("live", this.busy);
    if (this.busy !== this.wasBusy) this.host.changed();
    this.wasBusy = this.busy;
  }
}

function drawOutput(o: Output): HTMLElement {
  const pre = (text: string, kind = "") => {
    const shown = text.length > MAX_SHOWN ? `… earlier output hidden …\n${text.slice(-MAX_SHOWN)}` : text;
    return h("pre", { class: `output ${kind}`, tabIndex: 0 }, plain(shown).replace(/\n$/, ""));
  };
  if (o.output_type === "stream") return pre(join(o.text), o.name === "stderr" ? "stderr" : "");
  if (o.output_type === "error") return pre(o.traceback?.length ? o.traceback.join("\n") : `${o.ename}: ${o.evalue}`, "error");

  const data = o.data ?? {};
  for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
    if (data[type]) return image(`data:${type};base64,${join(data[type]).replace(/\s/g, "")}`, join(data["text/plain"]));
  }
  if (data["image/svg+xml"]) return image(`data:image/svg+xml,${encodeURIComponent(join(data["image/svg+xml"]))}`, "Chart");
  if (data["text/html"]) return frame(join(data["text/html"]));
  if (data["text/markdown"]) {
    return h("div", { class: "output prose" }, renderMarkdown({ value: join(data["text/markdown"]), supportHtml: true }).element);
  }
  return pre(join(data["text/plain"]));
}

const image = (src: string, alt: string) => h("div", { class: "output" }, h("img", { src, alt }));

const FRAME_STYLE = `
  :root { color-scheme: dark } body { margin: 0; font: 13px system-ui, sans-serif; color: #d9d4c9; background: transparent }
  table { border-collapse: collapse; border: 0 } th, td { border: 0; padding: 5px 10px; text-align: right; border-bottom: 1px solid #31302d }
  th { color: #f3efe6; font-weight: 500 } a { color: #f3efe6 } img { max-width: 100% }`;

/**
 * Shows HTML from a notebook, which may come from a stranger. Without allow-scripts nothing in it can
 * run; allow-same-origin only lets this page measure its height.
 */
function frame(html: string): HTMLElement {
  const el = h("iframe", { sandbox: "allow-same-origin", title: "Cell output", srcdoc: `<!doctype html><style>${FRAME_STYLE}</style>${html}` });
  el.addEventListener("load", () => {
    const body = el.contentDocument?.documentElement;
    if (!body) return;
    const fit = () => (el.style.height = `${Math.min(body.scrollHeight, 640)}px`);
    fit();
    new ResizeObserver(fit).observe(el.contentDocument!.body);
  });
  return h("div", { class: "output" }, el);
}
