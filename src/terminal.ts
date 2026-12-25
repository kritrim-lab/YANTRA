import { Channel, invoke } from "@tauri-apps/api/core";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Metrics } from "./metrics";
import { h } from "./ui";

let sessions = 0;

export const MONO = '"JetBrains Mono", "JetBrainsMono Nerd Font", "Fira Code", ui-monospace, monospace';

/** One terminal view that runs one process at a time. */
export class Pane {
  el = h("div", { class: "term" });
  running = false;
  metrics: Metrics;
  private session = "";
  private focusOnOpen = false;
  private queue: Promise<unknown> = Promise.resolve();
  private fit = new FitAddon();
  private term = new Terminal({
    fontFamily: MONO,
    fontSize: 12.5,
    lineHeight: 1.25,
    scrollback: 50000,
    theme: {
      background: "#141413",
      foreground: "#ddd8cd",
      cursor: "#f3efe6",
      selectionBackground: "#4a4843",
      black: "#2a2927",
      red: "#ffffff",
      green: "#d2cdc1",
      yellow: "#e8e3d8",
      blue: "#b5b0a5",
      magenta: "#c4bfb3",
      cyan: "#a39e94",
      white: "#ddd8cd",
      brightBlack: "#8a867e",
      brightRed: "#ffffff",
      brightGreen: "#e2ddd2",
      brightYellow: "#f3efe6",
      brightBlue: "#c8c3b8",
      brightMagenta: "#d5d0c5",
      brightCyan: "#b9b4a9",
      brightWhite: "#ffffff",
    },
  });

  constructor(title: string) {
    this.metrics = new Metrics(title);
    this.term.loadAddon(this.fit);
    this.term.onData((data) => {
      if (this.running) this.send("pty_write", { data });
    });
    this.term.onResize(({ cols, rows }) => {
      if (this.running) this.send("pty_resize", { cols, rows });
    });
    this.term.attachCustomKeyEventHandler((e) => {
      if (!(e.ctrlKey && e.shiftKey)) return true;
      if (e.code === "KeyC" && e.type === "keydown") {
        e.preventDefault();
        navigator.clipboard.writeText(this.term.getSelection());
      }
      return e.code !== "KeyC" && e.code !== "KeyV";
    });
    new ResizeObserver(() => {
      if (!this.el.offsetHeight) return;
      if (!this.term.element) {
        this.term.open(this.el);
        if (this.focusOnOpen) this.term.focus();
      }
      this.fit.fit();
    }).observe(this.el);
  }

  // One at a time, so keystrokes can't overtake each other.
  private send(command: string, args: object) {
    const id = this.session;
    this.queue = this.queue.then(() => invoke(command, { id, ...args })).catch(() => {});
  }

  focus() {
    if (this.term.element) this.term.focus();
    else this.focusOnOpen = true;
  }

  clear() {
    this.term.reset();
  }

  print(line: string) {
    this.term.write(`\x1b[90m${line.replaceAll("\n", "\r\n")}\x1b[0m\r\n`);
  }

  /** Runs a command (or a shell, for an empty one) and resolves with its exit code. */
  async run(cwd: string, argv: string[]): Promise<number> {
    this.kill();
    const id = (this.session = `s${++sessions}`);
    this.running = true;
    let done!: (code: number) => void;
    const exit = new Promise<number>((r) => (done = r));
    this.metrics.begin();
    const decoder = new TextDecoder();
    const out = new Channel<ArrayBuffer | number>();
    out.onmessage = (m) => {
      if (typeof m === "number") done(m);
      else if (this.session === id) {
        const bytes = new Uint8Array(m);
        this.term.write(bytes);
        this.metrics.feed(decoder.decode(bytes, { stream: true }));
      }
    };
    try {
      await invoke("pty_open", { id, cwd, argv, cols: this.term.cols, rows: this.term.rows, out });
      return await exit;
    } finally {
      invoke("pty_kill", { id, force: false });
      if (this.session === id) this.running = false;
    }
  }

  interrupt() {
    this.send("pty_write", { data: "\x03" });
  }

  kill() {
    if (this.running) invoke("pty_kill", { id: this.session, force: true });
  }
}
