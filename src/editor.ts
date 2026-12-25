import { Channel, invoke } from "@tauri-apps/api/core";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import { MONO } from "./terminal";

self.MonacoEnvironment = {
  getWorker: (_, label) => (label === "json" ? new JsonWorker() : new EditorWorker()),
};

const SYMBOLS = (
  "array boolean class constant constructor enumerator enumeratorMember event field file folder function interface " +
  "key keyword method module namespace null number object operator package property reference snippet string struct " +
  "text typeParameter unit variable"
).split(" ");

// The app is monochrome; code is the one place that gets colour.
monaco.editor.defineTheme("yantra", {
  base: "vs-dark",
  inherit: false,
  rules: [
    { token: "", foreground: "d9d4c9" },
    { token: "comment", foreground: "858178", fontStyle: "italic" },
    { token: "keyword", foreground: "c99bf0" },
    { token: "string", foreground: "a8c98a" },
    { token: "string.escape", foreground: "8fd0cf" },
    { token: "string.key.json", foreground: "82b4f5" },
    { token: "number", foreground: "e6a872" },
    { token: "builtinConstant", foreground: "e6a872" },
    { token: "function", foreground: "82b4f5" },
    { token: "method", foreground: "82b4f5" },
    { token: "class", foreground: "ebc978" },
    { token: "type", foreground: "ebc978" },
    { token: "typeParameter", foreground: "ebc978", fontStyle: "italic" },
    { token: "namespace", foreground: "8fd0cf" },
    { token: "property", foreground: "b9cde6" },
    { token: "tag", foreground: "ee93b4" },
    { token: "decorator", foreground: "ee93b4" },
    { token: "parameter", foreground: "eaa99b" },
    { token: "selfParameter", foreground: "ee8f8f", fontStyle: "italic" },
    { token: "clsParameter", foreground: "ee8f8f", fontStyle: "italic" },
  ],
  colors: {
    "editor.background": "#191918",
    "editor.foreground": "#d9d4c9",
    "editorLineNumber.foreground": "#5f5c56",
    "editorLineNumber.activeForeground": "#d9d4c9",
    "editorCursor.foreground": "#f3efe6",
    "editor.selectionBackground": "#45433e",
    "editor.inactiveSelectionBackground": "#33322f",
    "editor.lineHighlightBackground": "#201f1e",
    "editor.findMatchBackground": "#6b675f",
    "editor.findMatchHighlightBackground": "#46443f",
    "editorIndentGuide.background1": "#2a2927",
    "editorIndentGuide.activeBackground1": "#504d47",
    "editorRuler.foreground": "#262523",
    ...Object.fromEntries(SYMBOLS.map((n) => [`symbolIcon.${n}Foreground`, "#b8b3a8"])),
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`editorBracketHighlight.foreground${n}`, "#b8b3a8"])),
    "editorBracketHighlight.unexpectedBracket.foreground": "#ffffff",
    "editorBracketMatch.background": "#3d3b37",
    "editorBracketMatch.border": "#8a867e",
    "editorError.foreground": "#f07a7a",
    "editorWarning.foreground": "#e6b566",
    "editorInfo.foreground": "#7f7b73",
    "editorWidget.background": "#232321",
    "editorWidget.border": "#3a3936",
    "editor.hoverHighlightBackground": "#f3efe614",
    "editorHoverWidget.background": "#232321",
    "editorSuggestWidget.background": "#232321",
    "editorSuggestWidget.selectedBackground": "#3d3b37",
    "editorSuggestWidget.highlightForeground": "#ffffff",
    "editorStickyScroll.background": "#1d1d1b",
    "list.hoverBackground": "#2d2c2a",
    "list.focusBackground": "#3d3b37",
    "list.highlightForeground": "#ffffff",
    "list.activeSelectionBackground": "#3d3b37",
    "list.activeSelectionForeground": "#ffffff",
    "list.inactiveSelectionBackground": "#33322f",
    "quickInput.background": "#232321",
    "quickInputList.focusBackground": "#3d3b37",
    "quickInputList.focusForeground": "#ffffff",
    "pickerGroup.foreground": "#a8a49b",
    "peekViewEditor.background": "#1d1d1b",
    "peekViewResult.background": "#1d1d1b",
    "peekViewTitle.background": "#232321",
    "peekView.border": "#5f5c56",
    "peekViewResult.selectionBackground": "#3d3b37",
    "editorLightBulb.foreground": "#f3efe6",
    "input.background": "#191918",
    "input.border": "#3a3936",
    "focusBorder": "#8a867e",
    "minimap.errorHighlight": "#f07a7a",
    "minimap.warningHighlight": "#e6b566",
    "minimap.findMatchHighlight": "#a8a49b",
    "editorOverviewRuler.border": "#00000000",
    "editorOverviewRuler.errorForeground": "#f07a7a",
    "editorOverviewRuler.warningForeground": "#e6b566",
    "editorOverviewRuler.infoForeground": "#7f7b73",
    "minimap.background": "#191918",
    "scrollbarSlider.background": "#f3efe618",
    "scrollbarSlider.hoverBackground": "#f3efe630",
    "textLink.foreground": "#f3efe6",
  },
});

const OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  theme: "yantra",
  automaticLayout: true,
  fontFamily: MONO,
  fontSize: 13.5,
  lineHeight: 1.6,
  tabSize: 4,
  rulers: [88],
  guides: { bracketPairs: "active", indentation: true },
  "semanticHighlighting.enabled": true,
  inlayHints: { enabled: "offUnlessPressed" },
  smoothScrolling: true,
  scrollBeyondLastLine: false,
  fixedOverflowWidgets: true,
  padding: { top: 12, bottom: 12 },
};

export const editor = monaco.editor.create(document.querySelector<HTMLElement>("#editor")!, { ...OPTIONS, model: null });
export type CodeEditor = monaco.editor.IStandaloneCodeEditor;

/** An editor for one notebook cell, as tall as its text. */
export function createCellEditor(
  el: HTMLElement,
  model: Model,
  lineHeight: number,
  on: { run(): void; runNext(): void; leave(): void },
): CodeEditor {
  const cell = monaco.editor.create(el, {
    ...OPTIONS,
    model,
    lineHeight,
    lineNumbers: "off",
    folding: false,
    glyphMargin: false,
    lineDecorationsWidth: 12,
    minimap: { enabled: false },
    rulers: [],
    overviewRulerLanes: 0,
    renderLineHighlight: "none",
    stickyScroll: { enabled: false },
    wordWrap: "on",
    padding: { top: 10, bottom: 10 },
    // The page scrolls, not the cell.
    scrollbar: { vertical: "hidden", handleMouseWheel: false, alwaysConsumeMouseWheel: false },
  });
  // Handled per editor, because Monaco's addCommand would send every cell's keys to the newest one.
  cell.onKeyDown((e) => {
    if (e.keyCode !== monaco.KeyCode.Enter || !(e.shiftKey || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) on.runNext();
    else on.run();
  });
  cell.onDidBlurEditorWidget(on.leave);
  return cell;
}

export type Model = monaco.editor.ITextModel;

export function createModel(path: string, text: string): Model {
  const uri = monaco.Uri.file(path);
  addresses.set(uri.toString(true).toLowerCase(), uri.toString());
  return monaco.editor.createModel(text, path.endsWith(".ipynb") ? "json" : undefined, uri);
}

let cells = 0;
export function createCellModel(notebook: string, text: string, language: string): Model {
  const uri = monaco.Uri.from({ scheme: CELL, path: notebook, fragment: `c${++cells}` });
  addresses.set(uri.toString(true).toLowerCase(), uri.toString());
  return monaco.editor.createModel(text, language, uri);
}

monaco.languages.registerDocumentFormattingEditProvider("python", {
  provideDocumentFormattingEdits: async (model) => {
    const text = await invoke<string>("format_python", { text: model.getValue() });
    // A file ends with a line break; a cell doesn't.
    return [{ range: model.getFullModelRange(), text: model.uri.scheme === CELL ? text.trimEnd() : text }];
  },
});

/** Lets "Go to definition" leave the current file. */
export function onOpenFile(open: (path: string, line: number) => void) {
  monaco.editor.registerEditorOpener({
    openCodeEditor: (_, uri, at) => {
      const line = at && ("lineNumber" in at ? at.lineNumber : at.startLineNumber);
      open(uri.fsPath, line ?? 1);
      return true;
    },
  });
}

// ---- Python language server ----

// Monaco's client lowercases document addresses, which breaks on Linux. This maps them back.
// shortcut: two open files whose paths differ only by case share an entry; drop once Monaco fixes it.
const addresses = new Map<string, string>();
let send = (_message: object) => {};

const CELL = "vscode-notebook-cell";
/** Open notebooks and their code cells, in order. */
const notebooks = new Map<string, Model[]>();
let revision = 0;

/** Tells the language server which code cells make up a notebook. Null closes it. */
export function syncNotebook(path: string, models: Model[] | null) {
  const uri = monaco.Uri.file(path).toString();
  const notify = (method: string, params: object) => send({ jsonrpc: "2.0", method: `notebookDocument/${method}`, params });
  const previous = notebooks.get(path);
  if (previous) {
    // The old cells may be disposed by now, but the server only needs the notebook's own address.
    notify("didClose", { notebookDocument: { uri }, cellTextDocuments: [] });
  }
  notebooks.delete(path);
  if (!models) return;
  notebooks.set(path, models);
  const documents = models.map((m) => ({ uri: m.uri.toString(), languageId: "python", version: m.getVersionId(), text: m.getValue() }));
  notify("didOpen", {
    notebookDocument: {
      uri,
      notebookType: "jupyter-notebook",
      version: ++revision,
      cells: documents.map((d) => ({ kind: 2, document: d.uri })),
    },
    cellTextDocuments: documents,
  });
}

class PythonClient extends monaco.lsp.MonacoLspClient {
  declare features: monaco.IDisposable;
  protected createFeatures() {
    return (this.features = super.createFeatures());
  }
}
let client: PythonClient | undefined;

export async function startPython(root: string) {
  client?.features.dispose();
  send = () => {};
  const out = new Channel<any>();
  await invoke("lsp_start", { root, out });

  let receive = (_event: { data: unknown }) => {};
  let queue: Promise<unknown> = Promise.resolve();
  const sendHere = (message: object) => {
    if (send !== sendHere) return;
    queue = queue.then(() => invoke("lsp_send", { message: JSON.stringify(message) })).catch(() => {});
  };
  send = sendHere;
  // Monaco's client would insert a suggestion after the half-typed word, so say which word it replaces.
  const completions = new Map<number, object>();
  out.onmessage = (data) => {
    if (send !== sendHere) return;
    // The client looks documents up by this spelling, which only escapes a few characters.
    if (data.params?.uri) data.params.uri = monaco.Uri.parse(data.params.uri).toString(true);
    const word = completions.get(data.id);
    if (word && completions.delete(data.id)) {
      for (const item of data.result?.items ?? data.result ?? []) {
        item.textEdit ??= { range: word, newText: item.insertText ?? item.label };
      }
    }
    receive({ data });
  };

  // The client talks to anything shaped like a Worker.
  const port = {
    addEventListener: (_: string, listener: typeof receive) => (receive = listener),
    removeEventListener() {},
    postMessage(message: any) {
      const doc = message.params?.textDocument;
      if (doc) {
        const cell = doc.uri.startsWith(CELL) && addresses.get(doc.uri.toLowerCase());
        if (cell && message.method.startsWith("textDocument/did")) {
          // Cells open and close with their notebook, through syncNotebook.
          if (message.method !== "textDocument/didChange") return;
          const model = monaco.editor.getModel(monaco.Uri.parse(cell));
          if (model?.getLanguageId() !== "python") return;
          const document = { uri: cell, version: doc.version };
          return sendHere({
            jsonrpc: "2.0",
            method: "notebookDocument/didChange",
            params: {
              notebookDocument: { uri: monaco.Uri.file(model.uri.path).toString(), version: ++revision },
              change: { cells: { textContent: [{ document, changes: message.params.contentChanges }] } },
            },
          });
        }
        const known = cell && monaco.editor.getModel(monaco.Uri.parse(cell))?.getLanguageId() === "python";
        if (!known && !/\.pyi?$/i.test(doc.uri)) {
          if (message.id !== undefined) queueMicrotask(() => receive({ data: { jsonrpc: "2.0", id: message.id, result: null } }));
          return;
        }
        doc.uri = addresses.get(doc.uri.toLowerCase()) ?? doc.uri;
        if (message.method === "textDocument/completion") {
          const { line, character } = message.params.position;
          const model = monaco.editor.getModel(monaco.Uri.parse(doc.uri));
          const word = model?.getWordUntilPosition({ lineNumber: line + 1, column: character + 1 });
          const start = word ? word.startColumn - 1 : character;
          completions.set(message.id, { start: { line, character: start }, end: { line, character } });
        }
      }
      if (message.method === "initialize") {
        const uri = monaco.Uri.file(root).toString();
        message.params.capabilities.notebookDocument = { synchronization: { dynamicRegistration: false } };
        Object.assign(message.params, {
          rootUri: uri,
          workspaceFolders: [{ uri, name: root }],
          initializationOptions: {
            configuration: {
              // Matches Kaggle. Without an environment to inspect, ty would assume a much older Python.
              environment: { "python-version": "3.12" },
              // Kaggle has packages this machine may not, so a missing import isn't an error here.
              rules: { "import-not-found": "ignore" },
            },
          },
        });
      }
      sendHere(message);
      if (message.method === "initialized") for (const [path, models] of [...notebooks]) syncNotebook(path, models);
    },
  };
  client = new PythonClient(monaco.lsp.createTransportToWorker(port as unknown as Worker));
}

/** Tells the language server about files that were added, changed or removed. */
export function filesChanged(...paths: string[]) {
  const changes = paths.map((p) => ({ uri: monaco.Uri.file(p).toString(), type: 2 }));
  send({ jsonrpc: "2.0", method: "workspace/didChangeWatchedFiles", params: { changes } });
}
