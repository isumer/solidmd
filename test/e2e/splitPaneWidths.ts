import { expect, type Page } from "@playwright/test";

export interface SplitPaneWidths {
  readonly editor: number;
  readonly preview: number;
}

export function readSettledSplitPaneWidths(page: Page) {
  return page.evaluate(async () => {
    const workspace = document.querySelector("#workspace");
    const editor = document.querySelector("#editor");
    const preview = document.querySelector("#preview");
    if (!workspace || !editor || !preview) return null;

    const read = (): (SplitPaneWidths & { height: number }) | null => {
      if (workspace.getAttribute("data-view-mode") !== "split" ||
        workspace.hasAttribute("data-resize-epoch")) return null;
      const editorWidth = editor.getBoundingClientRect().width;
      const previewWidth = preview.getBoundingClientRect().width;
      return editorWidth > 0 && previewWidth > 0
        ? { editor: editorWidth, preview: previewWidth, height: window.innerHeight }
        : null;
    };
    const before = read();
    if (before === null) return null;
    await new Promise<void>((resolve) => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve())));
    const after = read();
    return after !== null && after.editor === before.editor && after.preview === before.preview &&
      after.height === before.height ? after : null;
  });
}

export async function waitForSettledSplitPaneWidths(page: Page, timeout = 2_000): Promise<SplitPaneWidths> {
  let widths: SplitPaneWidths | null = null;
  await expect.poll(async () => {
    widths = await readSettledSplitPaneWidths(page);
    return widths !== null;
  }, { timeout }).toBe(true);
  if (widths === null) throw new Error("Split panes did not settle");
  return widths;
}
