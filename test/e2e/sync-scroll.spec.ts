import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test, type JSHandle } from "@playwright/test";

import { closeEditor, launchEditor, repositoryRoot } from "./helpers";
import { readSettledSplitPaneWidths, waitForSettledSplitPaneWidths } from "./splitPaneWidths";
import { r3FrameProbeFailureReasons } from "./r3FrameProbe";
import { visibleEditorSourceLine } from "./r3EditorLine";
import { initialR3ScrollState, runR3ScrollMeasurement } from "./r3ScrollMeasurement";
import { startResizeTrace } from "./resizeTrace";

const syncFixture = path.join(repositoryRoot, "test/fixtures/views/sync-scroll.md");
const run = promisify(execFile);
const TWENTY_MEGABYTES = "20971520";
let temporaryDirectory = "";
let large20 = "";
let finalPageFixture = "";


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
    await waitForSettledSplitPaneWidths(page);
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
    await waitForSettledSplitPaneWidths(page);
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
    const initial = await waitForSettledSplitPaneWidths(page, 5_000);
    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(900, 300);
    });
    // Wait for both grid tracks to shrink and the resize epoch to close.
    await expect.poll(async () => {
      const current = await readSettledSplitPaneWidths(page);
      return current !== null && current.height < 300 &&
        current.editor < initial.editor && current.preview < initial.preview;
    }).toBe(true);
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

type ScrollTrace = ReturnType<ReturnType<typeof startResizeTrace>["read"]>;

function summarizeScrollTrace(trace: ScrollTrace, expectedEditor: number) {
  let editorSeen = false;
  let previewSeen = false;
  let currentPreview: number | undefined;
  let pending = false;
  let moves = 0;
  let previousTime = -Infinity;
  for (const [event, time, detail] of trace.entries) {
    if (!Number.isFinite(time) || time < previousTime) throw new Error("Scroll trace is out of order");
    previousTime = time;
    const value = typeof detail === "object" ? detail : undefined;
    if (value?.previewTop !== undefined && (!Number.isFinite(value.previewTop) ||
        (!editorSeen && event !== "editor-scroll-event"))) {
      throw new Error("Preview position is invalid or out of order");
    }
    if (value?.editorTop !== undefined && value.editorTop !== expectedEditor) {
      throw new Error("Editor moved during synchronized scrolling");
    }
    if (event === "editor-scroll-event") {
      if (value?.editorTop === undefined || value.previewTop === undefined) {
        throw new Error("Editor scroll position is missing");
      }
      editorSeen = true;
      currentPreview ??= value.previewTop;
    }
    if (event === "editor-to-preview-write") {
      if (!editorSeen || pending || value?.editorTop === undefined ||
          value.previewTop === undefined || value.target === undefined) {
        throw new Error("Forward write is missing or out of order");
      }
      pending = true;
    }
    if (event === "editor-to-preview-applied") {
      if (!pending || value?.previewTop === undefined || currentPreview === undefined) {
        throw new Error("Applied preview position is missing or out of order");
      }
      if (value.previewTop !== currentPreview) moves += 1;
      currentPreview = value.previewTop;
      pending = false;
      continue;
    }
    if (value?.previewTop !== undefined && currentPreview !== undefined &&
        value.previewTop !== currentPreview) {
      throw new Error("Preview moved outside the forward write");
    }
    if (event === "preview-scroll-event") {
      if (pending || moves === 0 || value?.previewTop === undefined || value.editorTop === undefined) {
        throw new Error("Preview scroll is missing or out of order");
      }
      previewSeen = true;
    }
    if (event === "preview-to-editor-write" &&
        (value?.target === undefined || value.editorTop === undefined || value.target !== value.editorTop)) {
      throw new Error("Preview wrote back to the editor");
    }
  }
  if (trace.dropped !== 0 || !editorSeen || !previewSeen || pending || moves !== 1) {
    throw new Error("Incomplete or incorrect synchronized scrolling trace");
  }
  return { previewTop: currentPreview };
}

test("AC-R3-03: synchronized scrolling does not feed back", async () => {
  const { application, page } = await launchEditor(syncFixture);
  let trace: JSHandle<ReturnType<typeof startResizeTrace>> | undefined;
  try {
    await expect(page.getByTestId("preview").getByRole("heading", { name: "Heading 40" }))
      .toBeAttached();
    await waitForSettledSplitPaneWidths(page);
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
      // A position poll can start after the first feedback write.
      const diagnostic = JSON.stringify({
        firstPositivePoll, positions, firstChangedPoll, scrollTrace,
      });
      console.log("R3-03 diagnostic", diagnostic);
      await test.info().attach("sync-scroll-stability", {
        body: diagnostic, contentType: "application/json",
      });
      const summary = summarizeScrollTrace(scrollTrace, positions.editor);
      expect(summary.previewTop).toBe(positions.preview);
    }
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
    await expect(page).toHaveTitle("large-20mb.md — SolidMD");
    const source = (await fs.readFile(large20, "utf8")).split("\n");
    await expect(page.getByTestId("editor").locator(".cm-line").first()).toHaveText(source[0] ?? "");
    const initial = await page.getByTestId("editor").locator(".cm-scroller")
      .evaluate(initialR3ScrollState);
    expect(initial.blocks).toBeGreaterThan(0);
    expect(initial.editorRange).toBeGreaterThan(0);
    expect(initial.previewRange).toBeGreaterThan(0);
    const measurements = await runR3ScrollMeasurement(page);
    console.log("R3 preparation trace", JSON.stringify(measurements.preparation));
    console.log("R3 visible inner line (zero-based)", measurements.previewInnerLine);
    expect.soft(r3FrameProbeFailureReasons(measurements)).toEqual([]);
    expect(measurements.editorTop).not.toBe(initial.editorTop);
    expect(measurements.previewTop).not.toBe(initial.previewTop);
    expect(measurements.previewText.trim().length).toBeGreaterThan(0);
    expect(measurements.previewSourceLine).toMatch(/^\d+$/);
    const previewLine = Number(measurements.previewSourceLine) + 1;
    const editorLine = visibleEditorSourceLine(
      source, measurements.editorViewport, measurements.editorLines, measurements.gutterLines,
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
    console.log("R3 final source lines", JSON.stringify({
      editorLine, previewLine, sourceLineDelta: Math.abs(previewLine - editorLine),
    }));
    expect(Math.max(...measurements.editorFrames)).toBeLessThanOrEqual(32);
    expect(Math.max(...measurements.previewFrames)).toBeLessThanOrEqual(32);
    expect(Math.abs(previewLine - editorLine)).toBeLessThanOrEqual(2);
  } finally {
    await closeEditor(application, page);
  }
});
