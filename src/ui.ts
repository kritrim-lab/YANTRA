type Child = Node | string | null | false | undefined;
type Props = Record<string, unknown>;

/** Creates an element. Text always goes in as text nodes, so remote strings can't inject markup. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v as EventListener);
    else if (k in el && k !== "list") (el as unknown as Props)[k] = v;
    else if (v !== false && v != null) el.setAttribute(k, String(v));
  }
  el.append(...children.filter((c): c is Node | string => !!c));
  return el;
}

const PATHS = {
  plus: "M12 5v14M5 12h14",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4",
  cloud: "M7 18a4.5 4.5 0 0 1-.5-9A6 6 0 0 1 18 10.500a3.800 3.800 0 0 1-.5 7.500z",
  play: "M7 5l12 7-12 7z",
  stop: "M7 7h10v10H7z",
  sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M9 4v16",
  panel: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M15 4v16",
  terminal: "M5 7l5 5-5 5M12 18h7",
  file: "M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2M14 3v5h5",
  chevron: "M9 6l6 6-6 6",
  up: "M12 19V5M6 11l6-6 6 6",
  down: "M12 5v14M6 13l6 6 6-6",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  filter: "M4 7h16M7 12h10M10 17h4",
  close: "M6 6l12 12M18 6L6 18",
  arrow: "M5 12h14M13 6l6 6-6 6",
};

export function icon(name: keyof typeof PATHS): SVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

export function iconButton(name: keyof typeof PATHS, label: string, onclick: () => void, props: Props = {}) {
  return h("button", { class: "icon", title: label, "aria-label": label, onclick, ...props }, icon(name));
}

/** Shows a dialog and resolves with the clicked label, or null when dismissed. */
export function choose(title: string, body: string, labels: string[]): Promise<string | null> {
  return dialog(title, [h("p", {}, body)], labels, () => null).then((r) => r?.label ?? null);
}

export async function promptText(title: string, value: string, label: string): Promise<string | null> {
  const input = h("input", { value, "aria-label": title, spellcheck: false });
  const r = await dialog(title, [input], [label], () => input.select());
  return input.value.trim() && r ? input.value.trim() : null;
}

function dialog(title: string, body: Node[], labels: string[], ready: () => void) {
  return new Promise<{ label: string } | null>((resolve) => {
    const buttons = labels.map((l, i) => h("button", { value: l, class: i ? "" : "primary" }, l));
    const cancel = h("button", { type: "button", onclick: () => el.close() }, "Cancel");
    const el = h(
      "dialog",
      { "aria-label": title },
      h("form", { method: "dialog" }, h("h2", {}, title), ...body, h("footer", {}, cancel, ...buttons.reverse())),
    );
    // Enter submits with the first submit button in the form, which must be the main action.
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
      e.preventDefault();
      el.close(labels[0]);
    });
    el.addEventListener("close", () => {
      el.remove();
      resolve(el.returnValue ? { label: el.returnValue } : null);
    });
    document.body.append(el);
    el.showModal();
    buttons.at(-1)?.focus();
    ready();
  });
}

export function toast(message: string) {
  const el = h("div", { class: "toast" }, message);
  document.querySelector("#toasts")!.append(el);
  setTimeout(() => el.remove(), Math.max(5000, message.length * 70));
}

/** Runs an action and shows its error, if any. */
export async function attempt<T>(action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e));
  }
}

export function menu(at: MouseEvent, items: [string, () => void][]) {
  at.preventDefault();
  document.querySelector(".menu")?.remove();
  const el = h(
    "div",
    { class: "menu", popover: "auto", role: "menu" },
    ...items.map(([label, run]) =>
      h("button", { role: "menuitem", onclick: () => (el.hidePopover(), run()) }, label),
    ),
  );
  el.addEventListener("toggle", (e) => (e as ToggleEvent).newState === "closed" && el.remove());
  document.body.append(el);
  el.showPopover();
  // The keyboard's menu key reports no pointer position, so anchor to the focused row instead.
  const row = (at.target as HTMLElement).getBoundingClientRect();
  const x = at.clientX || row.left + 24;
  const y = at.clientY || row.bottom;
  el.style.left = `${Math.min(x, innerWidth - el.offsetWidth - 8)}px`;
  el.style.top = `${Math.min(y, innerHeight - el.offsetHeight - 8)}px`;
  el.querySelector("button")?.focus();
}

export const basename = (path: string) => path.split("/").pop()!;
export const dirname = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/** What a terminal would show: no colour codes, and progress bars drawn over themselves. */
export function plain(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => line.split("\r").findLast((part) => part) ?? "")
    .join("\n");
}
