import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { closeEditor, launchEditor, repositoryRoot } from "./helpers";

const source = path.join(repositoryRoot, "test/fixtures/views/sync-scroll.md");

function readPositions(page: Page) {
  return page.evaluate(() => ({
    editor: document.querySelector<HTMLElement>("#editor .cm-scroller")!.scrollTop,
    preview: document.querySelector<HTMLElement>("#preview")!.scrollTop,
  }));
}

for (const delta of [469, -469]) {
  test(`editor sync keeps both panes stable when preview content above grows or shrinks (${delta}px)`, async () => {
    const { application, page } = await launchEditor(source);
    try {
      const preview = page.getByTestId("preview");
      await expect(preview.getByRole("heading", { name: "Heading 40" })).toBeAttached();
      const earlierPage = preview.getByRole("heading", { name: "Heading 20", exact: true });
      await earlierPage.evaluate((heading, height) => {
        const container = heading.closest(".preview-page");
        if (!container) throw new Error("The earlier heading has no preview page");
        const spacer = document.createElement("div");
        spacer.id = "sync-geometry-spacer";
        spacer.style.height = `${height}px`;
        container.before(spacer);
      }, Math.max(0, -delta));

      await expect.poll(() => page.evaluate(() => {
        const workspace = document.querySelector<HTMLElement>("#workspace");
        return workspace !== null && workspace.dataset["stablePaneWidths"] === "true" &&
          !workspace.hasAttribute("data-resize-epoch");
      }), { timeout: 2_000 }).toBe(true);
      await page.getByTestId("editor").locator(".cm-scroller").evaluate((editor) => {
        const line = editor.querySelector(".cm-line");
        if (!line) throw new Error("The editor has no visible line");
        editor.scrollTop = 109 * line.getBoundingClientRect().height;
        editor.dispatchEvent(new Event("scroll"));
      });
      await expect.poll(async () => (await readPositions(page)).preview).toBeGreaterThan(0);
      const before = await readPositions(page);
      expect(before.editor).toBeGreaterThan(0);
      await expect.soft(preview).toHaveCSS("overflow-anchor", "none");

      // Change geometry only after both panes have reported their positions.
      const heightChange = await earlierPage.evaluate(async (heading, height) => {
        const spacer = heading.ownerDocument.querySelector<HTMLElement>("#sync-geometry-spacer");
        if (!spacer) throw new Error("The preview spacer is missing");
        const before = spacer.getBoundingClientRect().height;
        spacer.style.height = `${height}px`;
        await new Promise<void>((resolve) => requestAnimationFrame(() =>
          requestAnimationFrame(() => resolve())));
        return spacer.getBoundingClientRect().height - before;
      }, Math.max(0, delta));
      expect(heightChange).toBe(delta);
      expect(await readPositions(page)).toEqual(before);

      await preview.hover();
      await page.mouse.wheel(0, 400);
      await expect(preview).toHaveCSS("overflow-anchor", "auto");
      await expect.poll(async () => (await readPositions(page)).preview).toBeGreaterThan(before.preview);
      await expect.poll(async () => (await readPositions(page)).editor).not.toBe(before.editor);
    } finally {
      await closeEditor(application, page);
    }
  });
}
