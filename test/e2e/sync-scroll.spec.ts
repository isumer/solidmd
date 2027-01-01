import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type JSHandle } from "@playwright/test";

import {
  clickMenuItem,
  closeEditor,
  launchEditor,
  removeProfileDirectory,
  repositoryRoot,
  runWithCleanup,
  type LaunchedEditor,
} from "./helpers";
import { startResizeTrace } from "./resizeTrace";

const syncFixture = path.join(repositoryRoot, "test/fixtures/views/sync-scroll.md");
let temporaryDirectory = "";
let finalPageFixture = "";

test.beforeAll(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "mdeditor-sync-"));
  finalPageFixture = path.join(temporaryDirectory, "final-page.md");
  const sections = Array.from({ length: 10 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return `## Final Heading ${number}\n\nBody ${number}.\nBody ${number}, continued.\n`;
  });
  await fs.writeFile(finalPageFixture, sections.join("\n"), "utf8");
});

test.afterAll(async () => {
  if (temporaryDirectory) {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

async function scrollEditorToLine(page: import("@playwright/test").Page, line: number) {
  await page.getByTestId("editor").locator(".cm-scroller").evaluate((element, value) => {
    const line = element.querySelector<HTMLElement>(".cm-line");
    if (line === null) throw new Error("Editor has no visible line");
    const lineHeight = line.getBoundingClientRect().height;
    const content = element.querySelector(".cm-content");
    if (content === null) throw new Error("Missing editor content");
    element.scrollTop = (value - 1) * lineHeight + parseFloat(getComputedStyle(content).paddingTop);
    element.dispatchEvent(new Event("scroll"));
  }, line);
}

test("AC-R3-01: editor scrolling brings the matching heading into preview", async () => {
  const { application, page } = await launchEditor(syncFixture);
  try {
    await expect(page.getByTestId("preview").getByRole("heading", { name: "Heading 40" }))
      .toBeAttached();
    await expect(page.locator("#workspace")).not.toHaveAttribute("data-resize-epoch", /.+/);
    await scrollEditorToLine(page, 96);
    // CodeMirror virtualizes lines. The first jump only brings the target into the DOM.
    const editor = page.getByTestId("editor").locator(".cm-scroller");
    const number = editor.locator(".cm-lineNumbers").getByText("96", { exact: true });
    await number.evaluate((label) => {
      const scroller = label.closest(".cm-scroller");
      if (scroller === null) throw new Error("Missing editor scroller");
      scroller.scrollTop += label.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 1;
    });
    await expect.poll(() => number.evaluate((label) => {
      const top = label.closest(".cm-scroller")!.getBoundingClientRect().top;
      const bounds = label.getBoundingClientRect();
      return bounds.top <= top && bounds.bottom > top;
    })).toBe(true);

    await expect.poll(() => page.getByTestId("preview").evaluate((preview) => {
      const { top, bottom } = preview.getBoundingClientRect();
      const blocks = [...preview.querySelectorAll(".preview-block")];
      const target = blocks.findIndex((block) => block.querySelector("h2")?.textContent === "Heading 20");
      const visible = blocks.findIndex((block) => {
        const bounds = block.getBoundingClientRect();
        return bounds.height > 0 && bounds.bottom > top && bounds.top < bottom;
      });
      return target < 0 || visible < 0 ? Infinity : Math.abs(visible - target);
    })).toBeLessThanOrEqual(1);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R3-02: preview scrolling brings the matching line into the editor", async () => {
  const { application, page } = await launchEditor(syncFixture);
  try {
    const heading = page.getByTestId("preview").getByRole("heading", { name: "Heading 20" });
    await expect(heading).toBeAttached();
    await expect(page.locator("#workspace")).not.toHaveAttribute("data-resize-epoch", /.+/);
    await heading.evaluate((element) => element.parentElement?.scrollIntoView());

    await expect.poll(() => page.getByTestId("editor").locator(".cm-scroller").evaluate((scroller) => {
      const top = scroller.getBoundingClientRect().top;
      const lines = [...scroller.querySelectorAll(".cm-line")];
      return lines.find((line) => line.getBoundingClientRect().bottom > top &&
        line.textContent?.startsWith("## "))?.textContent ?? "";
    }))
      .toMatch(/Heading (19|20|21)/);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R3-01 AC-R3-02: final-page headings synchronize in both directions", async () => {
  const { application, page } = await launchEditor(finalPageFixture);
  try {
    const workspace = page.locator("#workspace");
    await expect(workspace).toHaveAttribute("data-view-mode", "split");
    const initialEditorWidth = await workspace.evaluate((element) =>
      element.querySelector<HTMLElement>("#editor .cm-scroller")?.clientWidth);
    const resized = await page.evaluateHandle(() => {
      const state = { seen: false };
      window.addEventListener("resize", () => { state.seen = true; }, { once: true });
      return state;
    });
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(900, 300);
    });
    // A width read can force layout before the resize event starts the input gate.
    try {
      await expect.poll(() => workspace.evaluate((element, { state, initialWidth }) =>
        state.seen && window.innerHeight < 300 &&
        element.querySelector<HTMLElement>("#editor .cm-scroller")?.clientWidth !== initialWidth &&
        !element.hasAttribute("data-resize-epoch"), { state: resized, initialWidth: initialEditorWidth })).toBe(true);
    } finally {
      await resized.dispose();
    }
    const preview = page.getByTestId("preview");
    const finalPage = preview.locator(".preview-page").last();
    await expect(preview.getByRole("heading", { name: "Final Heading 08" })).toBeAttached();
    await expect(finalPage.getByRole("heading", { name: "Final Heading 10" })).toBeAttached();
    await scrollEditorToLine(page, 36);
    await expect.poll(() => preview.evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      return [...element.querySelectorAll("h2")]
        .find((heading) => heading.getBoundingClientRect().bottom > top)?.textContent;
    })).toMatch(/Final Heading (07|08|09)/);

    const heading = finalPage.getByRole("heading", { name: "Final Heading 09" });
    await heading.evaluate((element) => element.parentElement?.scrollIntoView());
    await expect.poll(() => page.getByTestId("editor").locator(".cm-scroller")
      .evaluate((scroller) => {
        const top = scroller.getBoundingClientRect().top;
        return [...scroller.querySelectorAll(".cm-line")]
          .find((line) => line.getBoundingClientRect().bottom > top &&
            line.textContent?.startsWith("## "))?.textContent ?? "";
      })).toMatch(/Final Heading (08|09|10)/);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R3-03: synchronized scrolling does not feed back", async () => {
  const { application, page } = await launchEditor(syncFixture);
  let trace: JSHandle<ReturnType<typeof startResizeTrace>> | undefined;
  try {
    await expect(page.getByTestId("preview").getByRole("heading", { name: "Heading 40" }))
      .toBeAttached();
    await expect(page.locator("#workspace")).not.toHaveAttribute("data-resize-epoch", /.+/);
    trace = await page.evaluateHandle(startResizeTrace, { limit: 128, watchScroll: true, sync: true });
    await scrollEditorToLine(page, 110);
    let firstPositivePoll = { editor: -1, preview: -1, at: 0 };
    await expect.poll(async () => {
      firstPositivePoll = await page.getByTestId("preview").evaluate((element) => ({
        editor: document.querySelector<HTMLElement>("#editor .cm-scroller")?.scrollTop ?? -1,
        preview: element.scrollTop,
        at: performance.now(),
      }));
      return firstPositivePoll.preview;
    }).toBeGreaterThan(0);
    const positions = await page.evaluate(() => ({
      editor: document.querySelector<HTMLElement>("#editor .cm-scroller")?.scrollTop ?? -1,
      preview: document.querySelector<HTMLElement>("#preview")?.scrollTop ?? -1,
      at: performance.now(),
    }));
    const stabilityStart = Date.now();
    let mismatch = false;
    let firstFeedbackWrite: ReturnType<ReturnType<typeof startResizeTrace>["read"]>["entries"][number] | undefined;
    let firstChangedPoll: (typeof positions & { panel: string }) | undefined;
    try {
      await expect.poll(async () => {
        const current = await page.evaluate(() => ({
          editor: document.querySelector<HTMLElement>("#editor .cm-scroller")?.scrollTop ?? -1,
          preview: document.querySelector<HTMLElement>("#preview")?.scrollTop ?? -1,
          at: performance.now(),
        }));
        const editorChanged = current.editor !== positions.editor;
        const previewChanged = current.preview !== positions.preview;
        if (firstChangedPoll === undefined && (editorChanged || previewChanged)) {
          firstChangedPoll = { ...current, panel: editorChanged && previewChanged ? "both" :
            editorChanged ? "editor" : "preview" };
        }
        mismatch ||= editorChanged || previewChanged;
        return { mismatch, stable: Date.now() - stabilityStart >= 1_000 };
      }, { intervals: [100], timeout: 2_000 }).toEqual({ mismatch: false, stable: true });
    } finally {
      const scrollTrace = await trace.evaluate(({ read }) => read());
      const firstSyncWrite = scrollTrace.entries.findIndex(([event]) => event === "preview-change");
      firstFeedbackWrite = scrollTrace.entries.slice(firstSyncWrite + 1).find(([event]) =>
        event === "editor-change");
      // A position poll can start after the first feedback write.
      const diagnostic = JSON.stringify({
        firstPositivePoll, positions, firstChangedPoll, firstFeedbackWrite, scrollTrace,
      });
      console.log("R3-03 diagnostic", diagnostic);
      await test.info().attach("sync-scroll-stability", {
        body: diagnostic, contentType: "application/json",
      });
      expect(scrollTrace.entries.filter(([event]) => event === "preview-change")).toHaveLength(1);
      expect(scrollTrace.dropped).toBe(0);
      expect(firstSyncWrite).toBeGreaterThanOrEqual(0);
    }
    expect(firstFeedbackWrite, "preview wrote back to the editor after the first sync write").toBeUndefined();
  } finally {
    try {
      await trace?.evaluate(({ stop }) => stop());
    } finally {
      await trace?.dispose();
      await closeEditor(application, page);
    }
  }
});

async function expectIndependentScroll({ page }: LaunchedEditor) {
  const preview = page.getByTestId("preview");
  await expect(preview.getByRole("heading", { name: "Heading 40" })).toBeAttached();
  await expect(page.locator("#workspace")).not.toHaveAttribute("data-resize-epoch", /.+/);
  const before = await preview.evaluate((element) => element.scrollTop);
  const editor = page.getByTestId("editor").locator(".cm-scroller");
  const start = await editor.evaluate((element) => element.scrollTop);
  await scrollEditorToLine(page, start > 500 ? 20 : 150);
  await expect.poll(() => editor.evaluate((element) => element.scrollTop)).not.toBe(start);
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await preview.evaluate((element) => element.scrollTop)).toBe(before);
  expect(await page.evaluate(() => localStorage.getItem("syncScroll.enabled"))).toBe("false");
}

test("AC-R3-04: disabling sync scroll survives an application restart", async () => {
  const first = await launchEditor(syncFixture);
  let restarted: LaunchedEditor | null = null;
  await runWithCleanup(async () => {
    await clickMenuItem(first.application, "view-sync-scroll");
    await expectIndependentScroll(first);
    await first.application.close();
    restarted = await launchEditor(syncFixture, first.userDataDir);
    await expectIndependentScroll(restarted);
  }, [
    () => restarted === null
      ? first.application.close().catch(() => undefined)
      : closeEditor(restarted.application, restarted.page),
    () => restarted === null ? removeProfileDirectory(first.userDataDir) : Promise.resolve(),
  ]);
});
