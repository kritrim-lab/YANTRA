import { invoke } from "@tauri-apps/api/core";
import { Pane } from "./terminal";
import { attempt, basename, toast } from "./ui";

export type Meta = {
  id: string;
  title: string;
  code_file: string;
  machine_shape?: string;
  enable_gpu?: boolean | string;
  enable_tpu?: boolean | string;
  enable_internet?: boolean | string;
  dataset_sources?: string[];
  competition_sources?: string[];
  kernel_sources?: string[];
  model_sources?: string[];
  yantra_time_limit_minutes?: number;
  [key: string]: unknown;
};
export type Quota = { resource: string; used: string; remaining: string; total: string; refreshAt: string };
export type Notebook = { ref: string; title: string; lastRunTime: string };
type FileText = { text: string; mtime: number };

export const account = { user: "", missing: false, quota: [] as Quota[] };
export const log = new Pane("on Kaggle");
/** The Kaggle run being followed. `kernel` is owner/slug, plus /version when known. */
export const run = { kernel: "", root: "", status: "", files: [] as string[] };

let changed = () => {};
export const onChange = (f: () => void) => (changed = f);

const cli = (...args: string[]) => invoke<string>("kaggle", { args });
/** Skips anything the CLI prints before its JSON. An empty result prints no JSON at all. */
const parse = <T>(out: string): T[] => JSON.parse(out.match(/^\[[^]*/m)?.[0] ?? "[]");

export async function loadAccount() {
  account.missing = false;
  try {
    const user = (await cli("config", "view")).match(/username: (\S+)/)?.[1];
    account.user = user && user !== "None" ? user : "";
    if (account.user) account.quota = parse<Quota>(await cli("quota", "--format", "json"));
  } catch (e) {
    if (e === "KAGGLE_MISSING") Object.assign(account, { user: "", missing: true });
    else toast(String(e));
  }
  changed();
}

export const listNotebooks = async () =>
  parse<Notebook>(await cli("kernels", "list", "-m", "--sort-by", "dateRun", "--page-size", "50", "--format", "json"));

export const pull = (ref: string, dir: string) => cli("kernels", "pull", ref, "-p", dir, "-m");

// ---- Project settings, kept in Kaggle's own kernel-metadata.json ----

const slugify = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Kaggle needs titles of five characters or more, and derives the address from the title. */
export function named(name: string): Pick<Meta, "id" | "title"> {
  const title = name.length < 5 ? `${name} model` : name;
  return { title, id: `${account.user}/${slugify(title)}` };
}

const metaPath = (root: string) => `${root}/kernel-metadata.json`;

export async function readMeta(root: string): Promise<Meta> {
  const file = await invoke<FileText>("read_file", { path: metaPath(root) }).catch(() => null);
  if (file) return JSON.parse(file.text);
  return {
    ...named(basename(root)),
    code_file: "train.py",
    language: "python",
    kernel_type: "script",
    is_private: true,
    enable_gpu: false,
    enable_tpu: false,
    enable_internet: true,
    machine_shape: "",
    dataset_sources: [],
    competition_sources: [],
    kernel_sources: [],
    model_sources: [],
  };
}

export async function updateMeta(root: string, patch: Partial<Meta>): Promise<Meta> {
  const meta = { ...(await readMeta(root)), ...patch };
  await invoke("write_file", { path: metaPath(root), text: JSON.stringify(meta, null, 2) + "\n", expected: null });
  return meta;
}

// ---- Running ----

const PUSHED = "pushed";
const pushedBefore = (): string[] => JSON.parse(localStorage.getItem(PUSHED) ?? "[]");
export function rememberPushed(ref: string) {
  localStorage.setItem(PUSHED, JSON.stringify([...new Set([...pushedBefore(), ref])]));
}

/** True when a push would add a version to a notebook this app hasn't pushed to before. */
export async function wouldTouchExisting(ref: string): Promise<boolean> {
  if (pushedBefore().includes(ref)) return false;
  return cli("kernels", "status", ref).then(
    () => true,
    () => false,
  );
}

export async function push(root: string) {
  const { kernel, note } = await invoke<{ kernel: string; note: string | null }>("kaggle_push", { root });
  rememberPushed(kernel.split("/").slice(0, 2).join("/"));
  if (note) toast(note);
  follow(kernel, root);
}

const DONE = ["COMPLETE", "ERROR", "CANCEL_ACKNOWLEDGED"];
export const isLive = () => !!run.kernel && !DONE.includes(run.status) && run.status !== "LOST";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const STATUS: Record<string, string> = {
  "": "Checking",
  QUEUED: "Queued",
  NEW_SCRIPT: "Queued",
  RUNNING: "Running",
  COMPLETE: "Finished",
  ERROR: "Failed",
  CANCEL_REQUESTED: "Stopping",
  CANCEL_ACKNOWLEDGED: "Stopped",
  LOST: "Lost contact",
};
export const statusText = () => STATUS[run.status] ?? run.status;

let following = 0;

/** Waits for a run to start, streams its log until it ends, then lists its output files. */
export async function follow(kernel: string, root: string) {
  const mine = ++following;
  const current = () => mine === following;
  Object.assign(run, { kernel, root, status: "", files: [] });
  log.kill();
  log.clear();
  log.print(`Following ${kernel} on Kaggle`);
  changed();

  let failures = 0;
  let failure = "";
  const check = async () => {
    try {
      const out = await cli("kernels", "status", kernel);
      failures = 0;
      failure = out.match(/Failure message: "([^]*)"/)?.[1] ?? "";
      const status = out.match(/KernelWorkerStatus\.(\w+)/)?.[1] ?? "";
      if (current() && status !== run.status) {
        run.status = status;
        changed();
      }
    } catch (e) {
      // A new version can take a moment to appear, and connections drop.
      if (++failures >= 6 && current()) {
        run.status = "LOST";
        log.print(String(e));
        changed();
      }
    }
  };

  await check();
  while (current() && run.status !== "LOST") {
    if (["RUNNING", "CANCEL_REQUESTED", ...DONE].includes(run.status)) {
      const finished = DONE.includes(run.status);
      await log.run("/", ["kaggle", "--no-warn", "kernels", "logs", "--follow", kernel]).catch((e) => log.print(String(e)));
      if (!current() || finished) break;
      await check();
      if (DONE.includes(run.status)) break;
      // The stream replays from the start, so begin again on a clean screen.
      await sleep(3000);
      if (current()) log.clear();
    } else {
      await sleep(5000);
    }
    if (current()) await check();
  }
  if (!current() || run.status === "LOST") return;
  log.print(failure ? `${statusText()}: ${failure}` : `${statusText()}.`);
  const files = await attempt(async () =>
    parse<{ name: string }>(await cli("kernels", "files", kernel, "--page-size", "200", "--format", "json")),
  );
  if (!current()) return;
  run.files = files?.map((f) => f.name) ?? [];
  changed();
  loadAccount();
}

/** Downloads the run's files into the project, in a folder of their own per version. */
export async function download(): Promise<string> {
  const [, slug, version] = run.kernel.split("/");
  const dir = `${run.root}/kaggle-output/${slug}${version ? `/v${version}` : ""}`;
  await invoke("create_entry", { path: dir, dir: true });
  await cli("kernels", "output", run.kernel, "-p", dir);
  return dir;
}

export const openInBrowser = (kernel: string) =>
  attempt(() => invoke("open_kaggle", { path: `code/${kernel.split("/").slice(0, 2).join("/")}` }));
