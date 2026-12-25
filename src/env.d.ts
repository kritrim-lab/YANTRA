/// <reference types="vite/client" />
declare module "monaco-editor/base/browser/markdownRenderer.js" {
  export function renderMarkdown(markdown: { value: string; supportHtml?: boolean }): { element: HTMLElement; dispose(): void };
}
