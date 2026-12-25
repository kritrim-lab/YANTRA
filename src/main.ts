import "@fontsource-variable/source-serif-4";
import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import { chartsEl, hasCharts, onMetrics } from "./charts";
import { createModel, editor, filesChanged, onOpenFile, startPython, type Model } from "./editor";
import * as kaggle from "./kaggle";
import { Notebook } from "./notebook";
import { Pane } from "./terminal";
import { attempt, basename, choose, dirname, h, icon, iconButton, menu, promptText, toast } from "./ui";

type Entry = { name: string; path: string; dir: boolean };
type FileText = { text: string; mtime: number };
/** What a tab holds: plain text, or a notebook. */
type Doc = { version(): number; text(): string; reload(text: string): void; dispose(): void };
type Env = { uv: boolean; python: string; ready: boolean; packages: string[]; setup: string };
type Tab = {
  path: string;
  doc: Doc;
  /** One of these, matching the doc. */
  model?: Model;
  notebook?: Notebook;
  savedVersion: number;
  mtime: number;
  view: ReturnType<typeof editor.saveViewState>;
};

const $ = (id: string) => document.getElementById(id)!;
const local = new Pane("on this computer");
const shell = new Pane("in the terminal");

let root = "";
let home = "";
let view: "home" | "project" | "kaggle" = "home";
let tabs: Tab[] = [];
let active: Tab | undefined;
let target: "local" | "kaggle" = "local";
let output: "run" | "kaggle" | "shell" = "run";
let meta: kaggle.Meta | undefined;
let searching = false;
const openFolders = new Set<string>();

const recents = (): string[] => JSON.parse(localStorage.getItem("recents") ?? "[]");
const setRecents = (paths: string[]) => localStorage.setItem("recents", JSON.stringify(paths));
const unfolded = new Set<string>(JSON.parse(localStorage.getItem("unfolded") ?? "[]"));
function setUnfolded(project: string, open: boolean) {
  if (open) unfolded.add(project);
  else unfolded.delete(project);
  localStorage.setItem("unfolded", JSON.stringify([...unfolded]));
}
let pythonOnly = localStorage.getItem("pythonOnly") === "true";
let localRoot = "";
const tilde = (path: string) => (path.startsWith(home + "/") ? "~" + path.slice(home.length) : path);
const isDirty = (t: Tab) => t.doc.version() !== t.savedVersion;
const busyNotebooks = (list: Tab[]) => list.filter((t) => t.notebook?.busy);
const relative = (path: string) => path.slice(root.length + 1);

// ---- Sidebar ----

function navButton(name: Parameters<typeof icon>[0], label: string, onclick: () => void, current = false) {
  return h("button", { class: "row", onclick, "aria-current": current && "page" }, icon(name), h("span", {}, label));
}

let sidebarRender = 0;
async function renderSidebar() {
  const mine = ++sidebarRender;
  const nav = h(
    "nav",
    {},
    navButton("plus", "New", () => show("home"), view === "home"),
    navButton("folder", "Open folder", openFolder),
    navButton("cloud", "Kaggle notebooks", () => show("kaggle"), view === "kaggle"),
    root && navButton("search", "Search", toggleSearch, searching),
  );
  const scroll = h("div", { class: "scroll" });
  if (root && searching) scroll.append(searchBox());
  else scroll.append(...(await Promise.all(recents().map(projectGroup))));
  if (mine !== sidebarRender) return;
  const top = document.querySelector("#sidebar .scroll")?.scrollTop ?? 0;
  const typing = document.activeElement?.matches("#sidebar input");
  $("sidebar").replaceChildren(nav, scroll, accountFooter());
  scroll.scrollTop = top;
  if (typing) document.querySelector<HTMLInputElement>("#sidebar input")?.focus();
}

/** A project's name, which folds and unfolds its files. */
async function projectGroup(project: string) {
  const name = h("span", {}, basename(project));
  const toggle = h("button", { class: "name", title: tilde(project), "aria-expanded": String(unfolded.has(project)) }, name, icon("chevron"));
  const running = (local.running && localRoot === project) || (project === root && busyNotebooks(tabs).length > 0) || (kaggle.isLive() && kaggle.run.root === project);
  const filter = iconButton("filter", "Choose which files to show", () => {});
  filter.addEventListener("click", (e) => filterMenu(e));
  const add = iconButton("plus", "New file or folder", () => {});
  add.addEventListener("click", (e) => fileMenu(e, project));
  const heading = h(
    "div",
    { class: "heading", "aria-current": project === root && "true", oncontextmenu: (e: MouseEvent) => projectMenu(e, project) },
    toggle,
    running && h("span", { class: "dot", role: "img", "aria-label": "Running" }),
    filter,
    add,
  );
  const group = h("section", { class: "group" }, heading);
  if (unfolded.has(project)) group.append(await tree(project, project));
  toggle.addEventListener("click", async () => {
    const open = !unfolded.has(project);
    setUnfolded(project, open);
    toggle.setAttribute("aria-expanded", String(open));
    group.querySelector(".tree")?.remove();
    if (!open) return;
    const files = await tree(project, project);
    // Folded again, or already filled by a second click, while the files were loading.
    if (unfolded.has(project) && !group.querySelector(".tree")) group.append(files);
  });
  return group;
}

function projectMenu(at: MouseEvent, project: string) {
  const items: [string, () => void][] = newItems(project, project);
  if (project !== root) {
    items.unshift(["Open project", () => openProject(project)]);
    items.push(["Remove from this list", () => (setRecents(recents().filter((r) => r !== project)), renderSidebar())]);
  }
  menu(at, items);
}

function filterMenu(at: MouseEvent) {
  const item = (label: string, value: boolean): [string, () => void] => [
    `${pythonOnly === value ? "✓" : "\u2003"} ${label}`,
    () => {
      pythonOnly = value;
      localStorage.setItem("pythonOnly", String(value));
      renderSidebar();
    },
  ];
  menu(at, [item("All files", false), item("Python files and notebooks", true)]);
}

async function tree(dir: string, project: string): Promise<HTMLElement> {
  const all = await invoke<Entry[]>("list_dir", { path: dir }).catch(() => null);
  if (!all) return h("div", { class: "tree" }, h("p", { class: "hint" }, "This folder can't be opened. It may have been moved."));
  const entries = pythonOnly ? all.filter((e) => (e.dir ? !e.name.startsWith(".") : /\.(py|ipynb)$/.test(e.name))) : all;
  if (!entries.length) return h("div", { class: "tree" }, h("p", { class: "hint" }, "No files to show"));
  const items = entries.map(async (e) => {
    const oncontextmenu = (ev: MouseEvent) => (ev.stopPropagation(), fileMenu(ev, project, e));
    if (!e.dir) {
      const current = view === "project" && active?.path === e.path;
      const props = { class: "row", onclick: () => openIn(project, e.path), oncontextmenu, "aria-current": current && "true" };
      return h("button", props, h("span", {}, e.name));
    }
    const open = openFolders.has(e.path);
    const summary = h("summary", { class: "row", oncontextmenu }, h("span", {}, e.name), icon("chevron"));
    const details = h("details", { open }, summary, open && (await tree(e.path, project)));
    details.addEventListener("toggle", async () => {
      if (details.open === openFolders.has(e.path)) return;
      if (!details.open) return void openFolders.delete(e.path);
      openFolders.add(e.path);
      if (details.children.length === 1) details.append(await tree(e.path, project));
    });
    return details;
  });
  return h("div", { class: "tree" }, ...(await Promise.all(items)));
}

/** Opens a file, switching to its project first when needed. */
const openIn = (project: string, path: string) => (project === root ? openFile(path) : openProject(project, path));

function newItems(project: string, dir: string): [string, () => void][] {
  const create = (folder: boolean, suggested = "untitled.py") => async () => {
    const name = await promptText(folder ? "New folder" : "New file", folder ? "" : suggested, "Create");
    if (!name) return;
    await attempt(async () => {
      await invoke("create_entry", { path: `${dir}/${name}`, dir: folder });
      filesChanged(`${dir}/${name}`);
      setUnfolded(project, true);
      if (dir !== project) openFolders.add(dir);
      if (!folder) await openIn(project, `${dir}/${name}`);
    });
    renderSidebar();
  };
  return [
    ["New file", create(false)],
    ["New notebook", create(false, "notebook.ipynb")],
    ["New folder", create(true)],
  ];
}

function fileMenu(at: MouseEvent, project: string, entry?: Entry) {
  const items = newItems(project, !entry ? project : entry.dir ? entry.path : dirname(entry.path));
  if (entry) {
    items.push(["Rename", () => rename(entry)], ["Move to trash", () => trash(entry)]);
  }
  menu(at, items);
}

const tabsUnder = (path: string) => tabs.filter((t) => t.path === path || t.path.startsWith(path + "/"));

async function rename(entry: Entry) {
  const name = await promptText(`Rename ${entry.name}`, entry.name, "Rename");
  if (!name || name === entry.name) return;
  // A renamed file gets a new tab, so its edits have to be on disk first.
  const affected = tabsUnder(entry.path);
  if (busyNotebooks(affected).length) return toast("Stop the notebook before renaming it.");
  if (!(await saveTabs(affected))) return;
  const to = `${dirname(entry.path)}/${name}`;
  await attempt(async () => {
    await invoke("rename_entry", { from: entry.path, to });
    filesChanged(entry.path, to);
    affected.forEach(dropTab);
    for (const t of affected) await openFile(to + t.path.slice(entry.path.length));
  });
  renderSidebar();
}

async function trash(entry: Entry) {
  const affected = tabsUnder(entry.path);
  const unsaved = affected.some(isDirty) ? " Unsaved edits in it will be lost." : "";
  const body = `You can restore it from the trash.${unsaved}`;
  if (!(await choose(`Move ${entry.name} to the trash?`, body, ["Move to trash"]))) return;
  await attempt(async () => {
    await invoke("trash_entry", { path: entry.path });
    filesChanged(entry.path);
    affected.forEach(dropTab);
  });
  render();
}

function toggleSearch() {
  searching = !searching;
  renderSidebar().then(() => document.querySelector<HTMLInputElement>("#sidebar input")?.focus());
}

let query = "";
function searchBox() {
  const results = h("div", { class: "results" });
  let latest = 0;
  const go = async () => {
    const mine = ++latest;
    type Hit = { path: string; line: number; text: string };
    const hits = query ? ((await attempt(() => invoke<Hit[]>("search", { root, query }))) ?? []) : [];
    if (mine !== latest) return;
    results.replaceChildren(
      ...hits.map((hit) =>
        h(
          "button",
          { class: "hit", onclick: () => openFile(hit.path, hit.line || undefined) },
          h("span", {}, relative(hit.path) + (hit.line ? `:${hit.line}` : "")),
          hit.text && h("code", {}, hit.text),
        ),
      ),
      ...(query && !hits.length ? [h("p", { class: "hint" }, "No matches in this project.")] : []),
    );
  };
  let timer = 0;
  const input = h("input", {
    type: "search",
    value: query,
    placeholder: "File names and contents",
    "aria-label": "Search project",
    spellcheck: false,
    oninput: () => {
      query = input.value.trim();
      clearTimeout(timer);
      timer = window.setTimeout(go, 150);
    },
    onkeydown: (e: KeyboardEvent) => e.key === "Escape" && toggleSearch(),
  });
  go();
  return h("div", { class: "search" }, input, results);
}

function accountFooter() {
  const { user, quota } = kaggle.account;
  if (!user) return h("footer", {}, h("button", { class: "row", onclick: connect }, icon("cloud"), h("span", {}, "Connect Kaggle")));
  const gpu = quota.find((q) => q.resource === "GPU");
  const used = gpu ? parseFloat(gpu.used) / parseFloat(gpu.total) : 0;
  const detail = quota
    .map((q) => `${q.resource}: ${q.remaining} of ${q.total} left`)
    .concat(gpu ? [`Resets ${new Date(gpu.refreshAt).toLocaleString()}`] : [])
    .join("\n");
  return h(
    "footer",
    { title: detail },
    h("div", { class: "account" }, h("strong", {}, user), h("small", {}, gpu ? `${gpu.remaining} GPU left` : "Kaggle connected")),
    gpu && h("div", { class: "ring", style: `--used:${used}`, role: "img", "aria-label": `${gpu.used} of ${gpu.total} GPU quota used` }),
  );
}

async function connect() {
  const install = kaggle.account.missing;
  const body = install
    ? "This installs Kaggle's official command-line tool, then opens your browser to sign in."
    : "This opens your browser to sign in with Kaggle's official command-line tool.";
  if (!(await choose("Connect Kaggle", body, [install ? "Install and sign in" : "Sign in"]))) return;
  const get = "command -v kaggle >/dev/null || uv tool install kaggle";
  showOutput("run");
  await attempt(() => local.run(root || home, ["sh", "-c", `${get}; kaggle auth login`]));
  await kaggle.loadAccount();
}

// ---- Top bar and tabs ----

function renderTopbar() {
  const strip = h("div", { class: "tabs" });
  if (view === "project") {
    strip.append(
      ...tabs.map((t) =>
        h(
          "div",
          { class: "tab", "aria-current": t === active && "page" },
          h("button", { onclick: () => activate(t), onauxclick: () => closeTab(t), title: relative(t.path) }, basename(t.path)),
          h(
            "button",
            {
              class: isDirty(t) ? "icon dirty" : "icon",
              "aria-label": `Close ${basename(t.path)}${isDirty(t) ? ", unsaved" : ""}`,
              onclick: () => closeTab(t),
            },
            icon("close"),
          ),
        ),
      ),
    );
  } else strip.append(h("span", { class: "title" }, view === "home" ? "New project" : "Kaggle notebooks"));

  const busy = target === "local" ? local.running || !!active?.notebook?.busy : kaggle.isLive();
  $("topbar").replaceChildren(
    iconButton("sidebar", "Toggle sidebar (Ctrl+B)", toggleSidebar),
    strip,
    ...(root && view === "project"
      ? [
          h(
            "div",
            { class: "segmented", role: "group", "aria-label": "Where to run" },
            ...(["local", "kaggle"] as const).map((t) =>
              h("button", { "aria-pressed": target === t, onclick: () => setTarget(t) }, t === "local" ? "This computer" : "Kaggle"),
            ),
          ),
          busy
            ? h("button", { class: "run", onclick: stop }, icon("stop"), target === "local" ? "Stop" : "Stop on Kaggle")
            : h("button", { class: "run primary", title: "Run (F5)", onclick: start }, icon("play"), `Run ${basename(mainFile())}`),
        ]
      : []),
    iconButton("terminal", "Toggle output (Ctrl+J)", toggleConsole),
    iconButton("panel", "Toggle Kaggle settings", togglePanel, { disabled: view !== "project" || !root }),
  );
  strip.querySelector("[aria-current]")?.scrollIntoView({ inline: "nearest", block: "nearest" });
}

function setTarget(t: typeof target) {
  target = t;
  document.body.classList.toggle("with-panel", t === "kaggle");
  if (t === "kaggle" && !kaggle.account.user) connect();
  render();
}

function mainFile() {
  if (target === "local" && active && /\.(py|ipynb)$/.test(active.path)) return relative(active.path);
  return meta?.code_file ?? "train.py";
}

const toggleSidebar = () => document.body.classList.toggle("no-sidebar");
const toggleConsole = () => document.body.classList.toggle("with-console");
const togglePanel = () => document.body.classList.toggle("with-panel");

async function openFile(path: string, line?: number) {
  let tab = tabs.find((t) => t.path === path);
  if (!tab) {
    const file = await attempt(() => invoke<FileText>("read_file", { path }));
    if (!file) return;
    // Opened twice in quick succession: the first call has already added the tab.
    tab = tabs.find((t) => t.path === path);
    if (!tab) {
      tab = { path, mtime: file.mtime, view: null, savedVersion: 0, ...openDoc(path, file.text) };
      tab.savedVersion = tab.doc.version();
      const added = tab;
      let wasDirty = false;
      tab.model?.onDidChangeContent(() => {
        if (wasDirty !== isDirty(added)) renderTopbar();
        wasDirty = isDirty(added);
      });
      tabs.push(tab);
    }
  }
  activate(tab);
  if (line && tab.model) {
    editor.revealLineInCenter(line);
    editor.setPosition({ lineNumber: line, column: 1 });
  }
}

function openDoc(path: string, text: string): Pick<Tab, "doc" | "model" | "notebook"> {
  if (path.endsWith(".ipynb")) {
    try {
      // Drawing waits a moment, so a burst of edits or a run's start and end redraw once.
      let pending = 0;
      const changed = () => {
        pending ||= window.setTimeout(() => {
          pending = 0;
          renderTopbar();
          if (!$("sidebar").contains(document.activeElement)) renderSidebar();
        }, 100);
      };
      const notebook = new Notebook(path, text, { python: notebookPython, changed });
      return { doc: notebook, notebook };
    } catch (e) {
      toast(e instanceof SyntaxError ? "This notebook isn't valid, so it opened as text." : String((e as Error).message));
    }
  }
  const model = createModel(path, text);
  const doc = {
    version: () => model.getAlternativeVersionId(),
    text: () => model.getValue(),
    reload: (text: string) => void model.pushEditOperations([], [{ range: model.getFullModelRange(), text }], () => null),
    dispose: () => model.dispose(),
  };
  return { doc, model };
}

function activate(tab: Tab | undefined) {
  if (active?.model) active.view = editor.saveViewState();
  active = tab;
  view = "project";
  editor.setModel(tab?.model ?? null);
  if (tab?.view) editor.restoreViewState(tab.view);
  render();
  if (tab?.model) editor.focus();
  tab?.notebook?.shown();
  tab?.notebook?.focus();
}

function dropTab(tab: Tab) {
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  if (tab === active) {
    active = undefined;
    activate(tabs[Math.min(i, tabs.length - 1)]);
  }
  tab.doc.dispose();
  renderTopbar();
}

async function closeTab(tab: Tab) {
  if (await settle([tab])) dropTab(tab);
}

/** Offers to stop running cells and save unsaved edits. False means the user backed out. */
async function settle(list: Tab[]): Promise<boolean> {
  const busy = busyNotebooks(list).map((t) => basename(t.path)).join(", ");
  if (busy && !(await choose("Stop the notebook?", `${busy} is still running. Closing it stops the run and clears its variables.`, ["Stop and close"]))) return false;
  const dirty = list.filter(isDirty);
  if (!dirty.length) return true;
  const names = dirty.map((t) => basename(t.path)).join(", ");
  const answer = await choose("Save your changes?", `${names} has edits that aren't saved.`, ["Save", "Don't save"]);
  return answer === "Save" ? saveTabs(dirty) : answer === "Don't save";
}

async function saveTabs(list: Tab[]): Promise<boolean> {
  for (const t of list.filter(isDirty)) {
    const version = t.doc.version();
    const write = (expected: number | null) => invoke<number>("write_file", { path: t.path, text: t.doc.text(), expected });
    try {
      t.mtime = await write(t.mtime).catch(async (e) => {
        if (e !== "CHANGED_ON_DISK") throw e;
        const body = "Another program changed this file after you opened it. Saving replaces that version with yours.";
        if (await choose(`Replace ${basename(t.path)}?`, body, ["Replace"])) return write(null);
        throw `${basename(t.path)} was not saved.`;
      });
    } catch (e) {
      toast(String(e));
      return false;
    }
    t.savedVersion = version;
    filesChanged(t.path);
    if (basename(t.path) === "kernel-metadata.json") await loadMeta();
  }
  renderTopbar();
  return true;
}

/** Picks up changes made by other programs, or by this one's own runs. */
async function refresh() {
  if (!root) return;
  for (const t of tabs.filter((t) => !isDirty(t))) {
    const file = await invoke<FileText>("read_file", { path: t.path }).catch(() => null);
    if (!file || file.mtime === t.mtime || isDirty(t)) continue;
    if (busyNotebooks([t]).length) continue;
    t.mtime = file.mtime;
    if (file.text !== t.doc.text()) await attempt(async () => t.doc.reload(file.text));
    t.savedVersion = t.doc.version();
  }
  await loadMeta();
  renderTopbar();
  // Rebuilding the sidebar would take the focus from someone typing in it.
  if (!$("sidebar").contains(document.activeElement)) renderSidebar();
}

// ---- Projects ----

async function openFolder() {
  const path = await attempt(() => pickFolder({ directory: true, defaultPath: root || home }));
  if (path) openProject(path);
}

async function openProject(path: string, file?: string) {
  if (path === root) return activate(active ?? tabs[0]);
  if (!(await settle(tabs))) return;
  const entries = await attempt(() => invoke<Entry[]>("list_dir", { path }));
  if (!entries) return;
  [...tabs].forEach(dropTab);
  root = path;
  searching = false;
  // Projects keep their place in the list, so it doesn't shuffle under the pointer.
  if (!recents().includes(path)) setRecents([path, ...recents()]);
  setUnfolded(path, true);
  await loadMeta();
  view = "project";
  const first = entries.find((e) => e.name === meta?.code_file) ?? entries.find((e) => e.name.endsWith(".py"));
  if (file ?? first) await openFile(file ?? first!.path);
  else render();
  shell.kill();
  if (output === "shell") showOutput("shell");
  attempt(() => startPython(path));
}

async function loadMeta() {
  meta = await attempt(() => kaggle.readMeta(root));
  renderPanel();
}

// ---- Running ----

function showOutput(which: typeof output) {
  output = which;
  document.body.classList.add("with-console");
  renderConsole();
  if (which !== "shell") return;
  if (!shell.running) {
    shell.clear();
    attempt(() => shell.run(root || home, []));
  }
  requestAnimationFrame(() => shell.focus());
}

async function runLocal(argv: string[]): Promise<number | undefined> {
  showOutput("run");
  local.clear();
  localRoot = root;
  const done = attempt(() => local.run(root, argv));
  render();
  const code = await done;
  if (code !== undefined) local.print(code ? `\nStopped with exit code ${code}.` : "\nFinished.");
  render();
  refresh();
  return code;
}

async function setUpEnvironment(env: Env) {
  if ((await runLocal(["sh", "-c", env.setup])) !== 0) return false;
  attempt(() => startPython(root));
  return true;
}

let starting = false;
async function start() {
  if (starting || !root || (target === "local" ? local.running && !active?.notebook : kaggle.isLive())) return;
  if (target === "local" && active?.notebook) return void active.notebook.runAll();
  starting = true;
  try {
    if (await saveTabs(tabs)) await (target === "local" ? startLocal() : startKaggle());
  } finally {
    starting = false;
  }
}

async function pythonEnv(notebook: boolean): Promise<Env | undefined> {
  const env = await invoke<Env>("python_env", { root, notebook });
  if (env.uv) return env;
  toast("Yantra runs Python with uv, which isn't installed. Get it from docs.astral.sh/uv, then try again.");
}

async function startLocal() {
  const file = mainFile();
  const env = await pythonEnv(false);
  if (!env) return;
  if (!env.ready && env.packages.length) {
    const torch = env.packages.some((p) => p.startsWith("torch")) ? " PyTorch is a large download." : "";
    const body = `This project needs ${env.packages.join(", ")}. uv can install them into a .venv folder inside the project.${torch}`;
    if (!(await choose("Install this project's packages?", body, ["Install and run"]))) return;
    if (!(await setUpEnvironment(env))) return;
  }
  // uv run also installs anything added to pyproject.toml since the last run.
  runLocal(["uv", "run", file]);
}

/** The project's Python with Jupyter's kernel in it, installed first if the user agrees. */
async function notebookPython(): Promise<string | undefined> {
  const env = await pythonEnv(true);
  if (!env || env.ready) return env?.python;
  if (local.running) return void toast("Wait for the current run to finish, then run the notebook again.");
  const packages = env.packages.length ? `, along with ${env.packages.join(", ")},` : "";
  const body = `Running cells needs Jupyter's Python kernel. uv can install it${packages} into a .venv folder inside the project.`;
  if (!(await choose("Set up this project for notebooks?", body, ["Install and run"]))) return;
  return (await setUpEnvironment(env)) ? env.python : undefined;
}

async function startKaggle() {
  if (!kaggle.account.user) return connect();
  await attempt(async () => {
    meta = await kaggle.updateMeta(root, {});
    if (await kaggle.wouldTouchExisting(meta.id)) {
      const body = `${meta.id} is already on Kaggle. Running adds a new version with this project's code. Earlier versions stay in its history.`;
      if (!(await choose("Add a version to this notebook?", body, ["Add version and run"]))) return;
    }
    showOutput("kaggle");
    kaggle.log.clear();
    kaggle.log.print("Sending the project to Kaggle…");
    await kaggle.push(root);
  });
  refresh();
}

async function stop() {
  if (target === "local") {
    if (active?.notebook?.busy) return active.notebook.interrupt();
    if (interrupted) local.kill();
    else local.interrupt();
    interrupted = true;
    setTimeout(() => (interrupted = false), 5000);
    return;
  }
  // The public API only cancels by session id, and no call returns that id.
  const body = "Kaggle doesn't let other apps stop a run. Open the notebook in your browser and cancel it there.";
  if (await choose("Stop this run on Kaggle", body, ["Open notebook"])) kaggle.openInBrowser(kaggle.run.kernel);
}
let interrupted = false;

let showCharts = true;
onMetrics((first) => {
  if (!first) return;
  document.body.classList.add("with-console");
  renderConsole();
});

function renderConsole() {
  const { run } = kaggle;
  const tab = (id: typeof output, label: string) =>
    h("button", { "aria-pressed": output === id, onclick: () => showOutput(id) }, label);
  const actions = output === "kaggle" && run.kernel
    ? [
        h("span", { class: kaggle.isLive() ? "status live" : "status" }, `${run.kernel} · ${kaggle.statusText()}`),
        h("button", { class: "link", onclick: () => kaggle.openInBrowser(run.kernel) }, "Open on Kaggle"),
      ]
    : [];
  const pane = { run: local, kaggle: kaggle.log, shell }[output];
  const charts = hasCharts() && h("button", { class: "link charts-toggle", "aria-pressed": String(showCharts), onclick: () => ((showCharts = !showCharts), renderConsole()) }, "Charts");
  $("console").classList.toggle("with-charts", hasCharts() && showCharts);
  const body = $("console").querySelector(".body") ?? h("div", { class: "body" });
  if (body.firstChild !== pane.el) body.replaceChildren(pane.el);
  const bar = h(
    "header",
    {},
    h("div", { class: "segmented", role: "group", "aria-label": "Output" }, tab("run", "This computer"), tab("kaggle", "Kaggle"), tab("shell", "Terminal")),
    ...actions,
    charts,
    iconButton("close", "Hide output (Ctrl+J)", toggleConsole),
  );
  const old = $("console").querySelector("header");
  if (old) old.replaceWith(bar);
  else $("console").append(resizer(), bar, h("div", { class: "split" }, body, chartsEl));
}

function resizer() {
  const set = (height: number) =>
    document.body.style.setProperty("--console", `${Math.max(120, Math.min(innerHeight - 200, height))}px`);
  const el = h("div", { class: "resizer", role: "separator", tabIndex: 0, "aria-label": "Resize output", "aria-orientation": "horizontal" });
  el.addEventListener("pointerdown", (e) => el.setPointerCapture(e.pointerId));
  el.addEventListener("pointermove", (e) => el.hasPointerCapture(e.pointerId) && set(innerHeight - e.clientY));
  el.addEventListener("keydown", (e) => {
    const step = { ArrowUp: 24, ArrowDown: -24 }[e.key];
    if (step) set($("console").offsetHeight + step);
  });
  return el;
}

// ---- Kaggle settings panel ----

const ACCELERATORS: [string, string][] = [
  ["", "None (CPU)"],
  ["NvidiaTeslaT4", "GPU T4 ×2"],
  ["TpuV5E8", "TPU v5e-8"],
];

let panelStale = false;
$("panel").addEventListener("focusout", () =>
  setTimeout(() => panelStale && !$("panel").contains(document.activeElement) && renderPanel()),
);

async function renderPanel() {
  // Redrawing would wipe a half-typed field, so wait until the focus leaves the panel.
  panelStale = $("panel").contains(document.activeElement);
  if (panelStale) return;
  if (!root || !meta) return $("panel").replaceChildren();
  const m = meta;
  const set = (patch: Partial<kaggle.Meta>) =>
    attempt(async () => {
      meta = await kaggle.updateMeta(root, patch);
      await refresh();
    });
  const field = (label: string, control: HTMLElement, hint?: string) =>
    h("label", {}, h("span", {}, label), control, hint && h("small", {}, hint));
  const list = (label: string, key: "dataset_sources" | "competition_sources" | "model_sources" | "kernel_sources", placeholder: string) => {
    const input = h("textarea", { rows: 2, placeholder, spellcheck: false, value: (m[key] ?? []).join("\n") });
    input.addEventListener("change", () => set({ [key]: input.value.split(/[\s,]+/).filter(Boolean) }));
    return field(label, input);
  };

  const title = h("input", { value: m.title ?? "", spellcheck: false });
  title.addEventListener("change", () => {
    const name = title.value.trim();
    // id_no would tie the new name to the old notebook.
    if (!name) return;
    const next = kaggle.named(name);
    title.value = next.title;
    title.nextElementSibling!.textContent = nameHint(next.id);
    set({ ...next, id_no: undefined });
  });
  const nameHint = (id: string) => `${id}. A new name makes a new notebook.`;

  const entries = await invoke<Entry[]>("list_dir", { path: root }).catch(() => []);
  const names = entries.filter((e) => !e.dir && /\.(py|ipynb)$/.test(e.name)).map((e) => e.name);
  const main = h("select", {}, ...[...new Set([m.code_file, ...names])].map((n) => h("option", { value: n, selected: n === m.code_file }, n)));
  main.addEventListener("change", () => set({ code_file: main.value }));

  // Older metadata only has the enable_* flags, and Kaggle writes them as booleans or strings.
  const on = (v: unknown) => String(v) === "true";
  // Notebooks downloaded from Kaggle spell out "None".
  const shape = (m.machine_shape !== "None" && m.machine_shape) || (on(m.enable_tpu) ? "TpuV5E8" : on(m.enable_gpu) ? "NvidiaTeslaT4" : "");
  const shapes = ACCELERATORS.some(([v]) => v === shape) ? ACCELERATORS : [...ACCELERATORS, [shape, shape] as [string, string]];
  const accelerator = h("select", {}, ...shapes.map(([v, l]) => h("option", { value: v, selected: v === shape }, l)));
  accelerator.addEventListener("change", () => {
    const v = accelerator.value;
    set({ machine_shape: v, enable_gpu: v.startsWith("Nvidia"), enable_tpu: v.startsWith("Tpu") });
  });

  const internet = h("input", { type: "checkbox", checked: on(m.enable_internet ?? true) });
  internet.addEventListener("change", () => set({ enable_internet: internet.checked }));

  const limit = h("input", { type: "number", min: 0, step: 10, placeholder: "Kaggle's maximum", value: String(m.yantra_time_limit_minutes ?? "") });
  limit.addEventListener("change", () => set({ yantra_time_limit_minutes: Math.max(0, Math.round(+limit.value)) || undefined }));

  const { run } = kaggle;
  const outputs = run.root === root && run.files.length > 0 && h(
    "section",
    {},
    h("h2", {}, "Files from the last run"),
    h("ul", {}, ...run.files.slice(0, 50).map((f) => h("li", {}, f))),
    h("button", { onclick: downloadOutputs }, "Download to project"),
  );

  $("panel").replaceChildren(
    h("h2", {}, "Kaggle run"),
    field("Notebook name", title, nameHint(m.id)),
    field("Main file", main),
    field("Accelerator", accelerator),
    h("label", { class: "check" }, internet, h("span", {}, "Allow internet access")),
    field("Time limit in minutes", limit),
    list("Datasets", "dataset_sources", "owner/dataset"),
    list("Models", "model_sources", "owner/model/framework/variation/version"),
    list("Competitions", "competition_sources", "competition-name"),
    list("Notebook outputs", "kernel_sources", "owner/notebook"),
    ...(outputs ? [outputs] : []),
  );
}

async function downloadOutputs() {
  toast("Downloading files from Kaggle…");
  const dir = await attempt(kaggle.download);
  if (dir) toast(`Saved to ${tilde(dir)}`);
  refresh();
}

// ---- Pages ----

const STARTERS = [
  ["tiny-gpt", "Language model", "A small GPT you train from scratch"],
  ["neural-net", "Neural network", "A PyTorch image classifier"],
  ["classic-ml", "Classic machine learning", "Forests, SVMs and regression compared"],
  ["blank", "Empty project", "One Python file"],
];

function homePage() {
  let parent = localStorage.getItem("parent") ?? `${home}/Yantra`;
  const name = h("input", { placeholder: "Name your model", "aria-label": "Project name", spellcheck: false, autocomplete: "off" });
  const folder = h("span", {}, tilde(parent));
  const choice = () => page.querySelector<HTMLInputElement>("[name=starter]:checked")!.value;
  const page = h(
    "form",
    {
      class: "home",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        if (!name.value.trim()) return name.focus();
        const path = await attempt(() => invoke<string>("create_project", { parent, name: name.value, template: choice() }));
        if (path) openProject(path);
      },
    },
    h("h1", {}, "What will you train?"),
    h(
      "div",
      { class: "composer" },
      name,
      h(
        "div",
        {},
        h(
          "button",
          {
            type: "button",
            class: "quiet",
            title: "Choose where projects are saved",
            onclick: async () => {
              const picked = await attempt(() => pickFolder({ directory: true, defaultPath: home }));
              if (!picked) return;
              localStorage.setItem("parent", (parent = picked));
              folder.textContent = tilde(picked);
            },
          },
          icon("folder"),
          folder,
        ),
        h("button", { class: "primary" }, "Create project"),
      ),
    ),
    h(
      "fieldset",
      {},
      h("legend", {}, "Start from"),
      ...STARTERS.map(([value, label, about], i) =>
        h("label", {}, h("input", { type: "radio", name: "starter", value, checked: !i }), h("strong", {}, label), h("span", {}, about)),
      ),
    ),
  );
  const dot = () => `radial-gradient(1px 1px at ${Math.random() * 100}% ${Math.random() * 100}%, #8a867e, transparent)`;
  page.style.background = Array.from({ length: 140 }, dot).join();
  requestAnimationFrame(() => name.focus());
  return page;
}

function kagglePage() {
  const body = h("div", {}, h("p", { class: "hint" }, "Loading your notebooks…"));
  const load = async () => {
    if (!kaggle.account.user) {
      body.replaceChildren(
        h("p", { class: "hint" }, "Connect Kaggle to see your notebooks and run models on its GPUs."),
        h("button", { class: "primary", onclick: connect }, "Connect Kaggle"),
      );
      return;
    }
    const books = await attempt(kaggle.listNotebooks);
    if (!books?.length) {
      const text = books ? "No notebooks yet. Run a project on Kaggle and it will show up here." : "Couldn't load your notebooks.";
      return body.replaceChildren(h("p", { class: "hint" }, text));
    }
    body.replaceChildren(
      h(
        "ul",
        { class: "books" },
        ...books.map((b) =>
          h(
            "li",
            {},
            h("div", {}, h("strong", {}, b.title), h("small", {}, `Last run ${new Date(b.lastRunTime + "Z").toLocaleString()}`)),
            h("button", { onclick: () => watch(b.ref) }, "View log"),
            h("button", { onclick: () => pullNotebook(b.ref) }, "Open as project"),
            h("button", { onclick: () => kaggle.openInBrowser(b.ref) }, "Open on Kaggle"),
          ),
        ),
      ),
    );
  };
  load();
  return h("div", { class: "kaggle" }, h("h1", {}, "Kaggle notebooks"), body);
}

function watch(ref: string) {
  showOutput("kaggle");
  kaggle.follow(ref, root);
}

async function pullNotebook(ref: string) {
  const parent = await attempt(() => pickFolder({ directory: true, title: "Choose where to save it", defaultPath: home }));
  if (!parent) return;
  const path = `${parent}/${basename(ref)}`;
  await attempt(async () => {
    const exists = await invoke("list_dir", { path }).then(() => true, () => false);
    if (exists) throw `${tilde(path)} already exists. Choose another folder.`;
    toast("Downloading the notebook…");
    await kaggle.pull(ref, path);
    kaggle.rememberPushed(ref);
    await openProject(path);
  });
}

function show(page: typeof view) {
  view = page;
  render();
  if (page === "home") document.querySelector<HTMLInputElement>(".composer input")?.focus();
}

let shownPage = "";
function render() {
  document.body.dataset.view = view;
  const empty = view === "project" && !active;
  const notebook = view === "project" ? active?.notebook : undefined;
  const key = notebook ? `notebook:${active!.path}` : empty ? "empty" : view === "kaggle" ? `kaggle:${kaggle.account.user}` : view;
  if (key !== shownPage) {
    shownPage = key;
    $("page").replaceChildren(
      ...(notebook ? [notebook.el] : view === "home" ? [homePage()] : view === "kaggle" ? [kagglePage()] : empty ? [h("p", { class: "hint" }, "Choose a file from the sidebar.")] : []),
    );
  }
  document.body.classList.toggle("no-file", empty || !!notebook);
  renderTopbar();
  renderSidebar();
  renderConsole();
}

// ---- Keyboard and window ----

addEventListener(
  "keydown",
  (e) => {
    const inShell = (e.target as Element).closest?.(".term");
    const key = (e.ctrlKey ? "ctrl+" : "") + (e.shiftKey ? "shift+" : "") + e.key.toLowerCase();
    const actions: Record<string, () => void> = {
      f5: start,
      "ctrl+j": toggleConsole,
      "ctrl+shift+f": () => root && toggleSearch(),
    };
    // The shell needs these keys for itself.
    if (!inShell) {
      Object.assign(actions, {
        "ctrl+s": () => active && saveTabs([active]),
        "ctrl+shift+s": () => saveTabs(tabs),
        "ctrl+b": toggleSidebar,
        "ctrl+p": () => root && toggleSearch(),
        "ctrl+w": () => active && closeTab(active),
      });
    }
    if (!actions[key] || document.querySelector("dialog")) return;
    e.preventDefault();
    e.stopPropagation();
    actions[key]();
  },
  true,
);

const appWindow = getCurrentWindow();
appWindow.onCloseRequested(async (e) => {
  e.preventDefault();
  if (document.querySelector("dialog")) return;
  if (!(await settle(tabs))) return;
  const warning = "Closing Yantra stops the program running on this computer.";
  if (local.running && !(await choose("Stop the run and close?", warning, ["Stop and close"]))) return;
  [local, shell, kaggle.log].forEach((p) => p.kill());
  appWindow.destroy();
});
appWindow.onFocusChanged(({ payload }) => payload && refresh());

kaggle.onChange(() => {
  render();
  renderPanel();
});
onOpenFile(openFile);
home = await homeDir();
render();
kaggle.loadAccount();
