import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test, type JSHandle } from "@playwright/test";

import { closeEditor, launchEditor, repositoryRoot } from "./helpers";
import { startResizeTrace } from "./resizeTrace";

const syncFixture = path.join(repositoryRoot, "test/fixtures/views/sync-scroll.md");
const run = promisify(execFile);
const TWENTY_MEGABYTES = "20971520";
let temporaryDirectory = "";
let large20 = "";
let finalPageFixture = "";

function sourceLineForText(
  source: readonly string[],
  visible: readonly string[],
): number {
  const index = source.findIndex((line, candidate) =>
    line === visible[0] && visible.every((text, offset) => source[candidate + offset] === text));
  if (index < 0) throw new Error("Visible editor lines are missing from the source");
  return index + 1;
}

test.beforeAll(async () => {
  temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "mdeditor-sync-"));
  large20 = path.join(temporaryDirectory, "large-20mb.md");
  finalPageFixture = path.join(temporaryDirectory, "final-page.md");
  await run("node", [
    path.join(repositoryRoot, "test/fixtures/big/generate.mjs"),
    TWENTY_MEGABYTES,
    large20,
  ], { cwd: repositoryRoot });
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
    element.scrollTop = (value - 1) * lineHeight;
    element.dispatchEvent(new Event("scroll"));
  }, line);
}

test("AC-R3-01: editor scrolling brings the matching heading into preview", async () => {
  const { application, page } = await launchEditor(syncFixture);
  try {
    await expect(page.getByTestId("preview").getByRole("heading", { name: "Heading 40" }))
      .toBeAttached();
    await expect.poll(() => page.evaluate(() => {
      const workspace = document.querySelector<HTMLElement>("#workspace");
      return workspace !== null && workspace.dataset["stablePaneWidths"] === "true" &&
        !workspace.hasAttribute("data-resize-epoch");
    }), { timeout: 2_000 }).toBe(true);
    await scrollEditorToLine(page, 96);

    await expect.poll(() => page.getByTestId("preview").evaluate((preview) => {
      const top = preview.getBoundingClientRect().top;
      const headings = [...preview.querySelectorAll("h2")];
      return headings.find((heading) => heading.getBoundingClientRect().bottom > top)?.textContent;
    })).toMatch(/Heading (19|20|21)/);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R3-02: preview scrolling brings the matching line into the editor", async () => {
  const { application, page } = await launchEditor(syncFixture);
  try {
    const heading = page.getByTestId("preview").getByRole("heading", { name: "Heading 20" });
    await expect(heading).toBeAttached();
    await expect.poll(() => page.evaluate(() => {
      const workspace = document.querySelector<HTMLElement>("#workspace");
      return workspace !== null && workspace.dataset["stablePaneWidths"] === "true" &&
        !workspace.hasAttribute("data-resize-epoch");
    }), { timeout: 2_000 }).toBe(true);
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
    await expect(workspace).toHaveAttribute("data-stable-pane-widths", "true");
    const initialEditorWidth = await workspace.evaluate((element) =>
      element.style.getPropertyValue("--editor-resize-width"));
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(900, 300);
    });
    // Wait for viewport setup before driving programmatic scrolls in either pane.
    await expect.poll(() => workspace.evaluate((element, initialWidth) =>
      window.innerHeight < 300 &&
      element.style.getPropertyValue("--editor-resize-width") !== initialWidth &&
      !element.hasAttribute("data-resize-epoch"), initialEditorWidth)).toBe(true);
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
    await expect.poll(() => page.evaluate(() => {
      const workspace = document.querySelector<HTMLElement>("#workspace");
      return workspace !== null && workspace.dataset["stablePaneWidths"] === "true" &&
        !workspace.hasAttribute("data-resize-epoch");
    }), { timeout: 2_000 }).toBe(true);
    trace = await page.evaluateHandle(startResizeTrace, { limit: 128, watchScroll: true });
    await scrollEditorToLine(page, 110);
    let firstPositivePoll = { editor: -1, preview: -1, at: 0 };
    await expect.poll(async () => {
      firstPositivePoll = await page.getByTestId("preview").evaluate((element) => ({
        editor: document.querySelector<HTMLElement>(".cm-scroller")?.scrollTop ?? -1,
        preview: element.scrollTop,
        at: performance.now(),
      }));
      return firstPositivePoll.preview;
    }).toBeGreaterThan(0);
    const positions = await page.evaluate(() => ({
      editor: document.querySelector<HTMLElement>(".cm-scroller")?.scrollTop ?? -1,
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
          editor: document.querySelector<HTMLElement>(".cm-scroller")?.scrollTop ?? -1,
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
      const firstSyncWrite = scrollTrace.entries.findIndex(([event]) => event === "editor-to-preview-write");
      if (firstSyncWrite !== -1) {
        firstFeedbackWrite = scrollTrace.entries.slice(firstSyncWrite + 1).find(([event, , detail]) =>
          event === "preview-to-editor-write" && typeof detail === "object" && detail.target !== detail.editorTop);
      }
      // A position poll can start after the first feedback write.
      const diagnostic = JSON.stringify({
        firstPositivePoll, positions, firstChangedPoll, firstFeedbackWrite, scrollTrace,
      });
      console.log("R3-03 diagnostic", diagnostic);
      await test.info().attach("sync-scroll-stability", {
        body: diagnostic, contentType: "application/json",
      });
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

test("AC-R3-04: the View menu disables sync scroll", async () => {
  const { application, page } = await launchEditor(syncFixture);
  try {
    await expect(page.getByTestId("preview").getByRole("heading", { name: "Heading 40" }))
      .toBeAttached();
    await application.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()?.getMenuItemById("view-sync-scroll")?.click());
    const before = await page.getByTestId("preview").evaluate((element) => element.scrollTop);
    await scrollEditorToLine(page, 150);
    await expect.poll(() => page.getByTestId("preview").evaluate((element) => element.scrollTop))
      .toBe(before);
    await page.reload();
    expect(await page.evaluate(() => localStorage.getItem("syncScroll.enabled"))).toBe("false");
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R3-05: sync scroll keeps both panes within the frame budget", {
  tag: "@AC-PERF-20MB",
  annotation: { type: "AC-R3-05" },
}, async () => {
  test.setTimeout(420_000);
  const { application, page } = await launchEditor(large20);
  try {
    const preview = page.getByTestId("preview");
    await expect.poll(() => preview.evaluate((element) => element.dataset["renderComplete"]), {
      timeout: 300_000,
    }).toBe("true");
    await page.evaluate(() => localStorage.setItem("syncScroll.enabled", "true"));
    await page.reload();
    await expect.poll(() => preview.evaluate((element) => element.dataset["renderComplete"]), {
      timeout: 300_000,
    }).toBe("true");
    const measurements = await page.getByTestId("editor").locator(".cm-scroller")
      .evaluate(async (editor) => {
        const preview = document.querySelector<HTMLElement>("#preview");
        if (preview === null) throw new Error("Preview is missing");
        const editorFrames: number[] = [];
        const previewFrames: number[] = [];
        const dispatchStart: number[] = [];
        const dispatchEnd: number[] = [];
        const scrollWrite: number[] = [];
        const editorFrameWait: number[] = [];
        const maximum = editor.scrollHeight - editor.clientHeight;
        for (let index = 0; index < 30; index += 1) {
          const editorStart = performance.now();
          editor.scrollTop = maximum * ((index + 1) / 30);
          const startedDispatchAt = performance.now();
          editor.dispatchEvent(new Event("scroll"));
          const dispatchedAt = performance.now();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const editorFrameAt = performance.now();
          editorFrames.push(editorFrameAt - editorStart);
          scrollWrite.push(startedDispatchAt - editorStart);
          dispatchStart.push(startedDispatchAt);
          dispatchEnd.push(dispatchedAt);
          editorFrameWait.push(editorFrameAt - dispatchedAt);
          const previewStart = performance.now();
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          previewFrames.push(performance.now() - previewStart);
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const editorTop = editor.getBoundingClientRect().top;
        const editorLines = [...editor.querySelectorAll<HTMLElement>(".cm-line")];
        const firstEditorLine = editorLines.findIndex((line) =>
          line.getBoundingClientRect().bottom > editorTop);
        const editorText = editorLines.slice(firstEditorLine, firstEditorLine + 3)
          .map((line) => line.textContent ?? "");
        const previewTop = preview.getBoundingClientRect().top;
        const previewLine = Number([...preview.querySelectorAll<HTMLElement>(".preview-block")]
          .find((block) => block.getBoundingClientRect().bottom > previewTop)
          ?.dataset["line"] ?? -1) + 1;
        return { editorFrames, previewFrames, dispatchStart, dispatchEnd, scrollWrite,
          editorFrameWait, editorText, previewLine };
      });
    const editorLine = sourceLineForText(
      (await fs.readFile(large20, "utf8")).split("\n"),
      measurements.editorText,
    );
    console.log(
      `AC-R3-05 frames: editor max ${Math.max(...measurements.editorFrames).toFixed(2)} ms, ` +
      `preview max ${Math.max(...measurements.previewFrames).toFixed(2)} ms`,
    );
    const largest = measurements.editorFrames.indexOf(Math.max(...measurements.editorFrames));
    console.log("R3 diagnostic", JSON.stringify({
      sample: largest + 1, scrollWrite: measurements.scrollWrite[largest],
      dispatchStart: measurements.dispatchStart[largest], dispatchEnd: measurements.dispatchEnd[largest],
      editorFrameWait: measurements.editorFrameWait[largest],
      followingPreviewFrame: measurements.previewFrames[largest],
    }));
    expect(Math.max(...measurements.editorFrames)).toBeLessThanOrEqual(32);
    expect(Math.max(...measurements.previewFrames)).toBeLessThanOrEqual(32);
    expect(Math.abs(measurements.previewLine - editorLine)).toBeLessThanOrEqual(2);
  } finally {
    await closeEditor(application, page);
  }
});
