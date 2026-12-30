import { expect, test } from "@playwright/test";

import { expectWithinBudget } from "./budget";
import { closeEditor, fixturePath, launchEditor } from "./helpers";

// Playwright runs files by name, so this one follows preview-perf.spec.ts. The
// first starts on a new CI machine take up to several times longer than all
// later ones, for any build, until the system has settled.
test("an argv file is editable within the cold-start budget", {
  tag: "@AC-PERF-03",
  annotation: { type: "AC-PERF-03" },
}, async () => {
  test.setTimeout(60_000);
  await expectWithinBudget("AC-PERF-03 cold start", async () => {
    const startedAt = performance.now();
    const { application, page } = await launchEditor(fixturePath);
    try {
      const editor = page.getByTestId("editor").locator(".cm-content");
      await expect(editor).toContainText("Sample document");
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type(" cold-start-ready");
      await expect(editor).toContainText("cold-start-ready");

      const readyAfter = performance.now() - startedAt;
      console.log(`AC-PERF-03 cold start: ${readyAfter.toFixed(0)} ms`);
      return readyAfter < 2_000 ? null : `editable after ${readyAfter.toFixed(0)} ms`;
    } finally {
      await closeEditor(application, page);
    }
  });
});
