import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import { expectWithinBudget } from "./budget";
import {
  clickMenuItem,
  closeCrashedEditor,
  closeEditor,
  dialogCallCount,
  evaluateInWindow,
  fixturePath,
  launchEditor,
  readTextOrNull,
  stubOpenDialog,
  stubSaveDialog,
} from "./helpers";

const DOCUMENT_END = process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End";

const STARTUP_MARKS = [
  "app-ready",
  "app-ready-done",
  "browser-window-constructed",
  "window-created",
  "menu-created",
  "renderer-script-start",
  "renderer-main-start",
  "editor-mounted",
  "file-text-shown",
  "editor-editable",
  "first-edit-start",
  "first-edit-painted",
] as const;

interface TimelineMark {
  readonly name: string;
  readonly startTime: number;
}

interface StartupFrame {
  readonly blockingDuration: number;
  readonly duration: number;
  readonly scripts: readonly {
    readonly duration: number;
    readonly forcedStyleAndLayoutDuration: number;
    readonly invoker: string;
    readonly sourceFunctionName: string;
    readonly sourceURL: string;
  }[];
  readonly startTime: number;
}

interface ProcessTimeline {
  readonly origin: number;
  readonly marks: readonly TimelineMark[];
}

function loafDiagnostics(
  frames: readonly StartupFrame[],
  origin: number,
  startedEpoch: number,
): readonly object[] {
  return frames.map((frame) => ({
    at: Math.round(origin + frame.startTime - startedEpoch),
    blocking: Math.round(frame.blockingDuration),
    duration: Math.round(frame.duration),
    scripts: frame.scripts.map((script) => ({
      duration: Math.round(script.duration),
      forcedStyle: Math.round(script.forcedStyleAndLayoutDuration),
      function: script.sourceFunctionName || script.invoker || "anonymous",
      source: script.sourceURL.split("/").at(-1) ?? script.sourceURL,
    })),
  }));
}

async function startupDiagnostics(
  application: ElectronApplication,
  page: Page,
  startedEpoch: number,
): Promise<readonly string[]> {
  const main = await application.evaluate((): ProcessTimeline => ({
    origin: performance.timeOrigin,
    marks: performance.getEntriesByType("mark").map(({ name, startTime }) => ({
      name,
      startTime,
    })),
  }));
  const renderer = await page.evaluate((): ProcessTimeline & {
    frames: readonly StartupFrame[];
  } => ({
    origin: performance.timeOrigin,
    marks: performance.getEntriesByType("mark").map(({ name, startTime }) => ({
      name,
      startTime,
    })),
    frames: (window as typeof window & {
      __startupLongAnimationFrames?: readonly StartupFrame[];
    }).__startupLongAnimationFrames ?? [],
  }));
  const names = new Set<string>(STARTUP_MARKS);
  const marks = [main, renderer].flatMap((processTimeline) =>
    processTimeline.marks
      .filter((mark) => names.has(mark.name))
      .map((mark) => ({
        at: Math.round(processTimeline.origin + mark.startTime - startedEpoch),
        name: mark.name,
      })))
    .sort((left, right) => left.at - right.at);
  const timeline = marks.map((mark, index) => ({
    ...mark,
    delta: index === 0 ? 0 : mark.at - (marks[index - 1]?.at ?? mark.at),
  }));
  const frames = loafDiagnostics(renderer.frames, renderer.origin, startedEpoch);
  console.log(`AC-PERF-03 timeline: ${JSON.stringify(timeline)}`);
  console.log(`AC-PERF-03 LoAF: ${JSON.stringify(frames)}`);
  return marks.map((mark) => mark.name);
}

async function ioWorkerPid(application: ElectronApplication): Promise<number | null> {
  return application.evaluate(({ app }) => {
    const worker = app.getAppMetrics().find((metric) =>
      metric.type === "Utility" &&
      (metric.name === "io-worker" || metric.serviceName === "io-worker"));
    return worker?.pid ?? null;
  });
}

async function appendEditorText(page: Page, text: string): Promise<void> {
  const editor = page.getByTestId("editor").locator(".cm-content");
  await editor.click();
  await page.keyboard.press(DOCUMENT_END);
  await page.keyboard.type(text);
}

test("an edit before a delayed mirror attach survives a renderer crash", {
  tag: "@AC-R4-07",
  annotation: { type: "AC-R4-07" },
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-attach-"));
  const currentPath = path.join(temporaryDirectory, "large.md");
  const originalText = `# Large\n${"a".repeat(2 * 1024 * 1024)}`;
  await fs.writeFile(currentPath, originalText, "utf8");
  const { application, page } = await launchEditor();
  try {
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1_000);
    await stubOpenDialog(application, currentPath);
    await clickMenuItem(application, "file-open");
    await expect(page).toHaveTitle(/large\.md/);

    const edit = "EDIT-BEFORE-ATTACH";
    await appendEditorText(page, edit);
    await page.clock.runFor(2_100);
    await expect.poll(async () => {
      const listed = await page.evaluate(() => window.api.listDrafts());
      return listed.ok && listed.value.drafts.some((draft) => draft.text.endsWith(edit));
    }).toBe(true);
    await page.clock.resume();

    await application.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer();
    });

    await expect.poll(
      () => evaluateInWindow<boolean>(application,
        "[...document.querySelectorAll('[data-testid=\"tab-dirty\"]')].some((marker) => !marker.hidden)"),
      { timeout: 10_000 },
    ).toBe(true);
    await clickMenuItem(application, "file-save");
    await expect.poll(() => readTextOrNull(currentPath)).toBe(originalText + edit);
  } finally {
    await closeCrashedEditor(application);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("saving succeeds after the io-worker restarts", {
  tag: "@AC-R5-17",
  annotation: { type: "AC-R5-17" },
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-restart-"));
  const currentPath = path.join(temporaryDirectory, "current.md");
  const originalText = await fs.readFile(fixturePath, "utf8");
  await fs.writeFile(currentPath, originalText, "utf8");
  const { application, page } = await launchEditor(currentPath);
  try {
    await expect(page.getByTestId("editor")).toContainText("Sample document");
    const edit = "\n\nsaved after worker restart";
    await appendEditorText(page, edit);
    const previousPid = await ioWorkerPid(application);
    expect(previousPid).not.toBeNull();

    process.kill(previousPid as number, "SIGKILL");
    let stableObservations = 0;
    let observedPid: number | null = null;
    await expect.poll(async () => {
      const pid = await ioWorkerPid(application);
      stableObservations = pid !== null && pid !== previousPid && pid === observedPid
        ? stableObservations + 1
        : 1;
      observedPid = pid;
      return stableObservations >= 2 && pid !== previousPid ? pid : null;
    }).not.toBeNull();
    await stubSaveDialog(application, null);
    await clickMenuItem(application, "file-save");

    await expect.poll(() => readTextOrNull(currentPath)).toBe(originalText + edit);
    await expect(page).not.toHaveTitle(/•/);
    expect(await dialogCallCount(application, "save")).toBe(0);
  } finally {
    await closeEditor(application, page);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

// SIGSTOP holds the write in the port so the crash lands while the save is in flight.
if (process.platform !== "win32") {
  test("a save in flight when the io-worker dies fails retryably and stays unsaved", {
    tag: "@AC-R5-17",
    annotation: { type: "AC-R5-17" },
  }, async () => {
    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-in-flight-"));
    const currentPath = path.join(temporaryDirectory, "current.md");
    await fs.writeFile(currentPath, "# Current\n", "utf8");
    const { application, page } = await launchEditor(currentPath);
    try {
      await expect(page.getByTestId("editor")).toContainText("Current");
      await appendEditorText(page, "\nlost in flight");
      const pid = await ioWorkerPid(application);
      expect(pid).not.toBeNull();

      process.kill(pid as number, "SIGSTOP");
      await clickMenuItem(application, "file-save");
      // Menu commands reach the renderer in order: once Open's dialog runs, Save has posted its write.
      await stubOpenDialog(application, null);
      await clickMenuItem(application, "file-open");
      await expect.poll(() => dialogCallCount(application, "open")).toBe(1);
      process.kill(pid as number, "SIGKILL");

      await expect(page.getByTestId("status"))
        .toHaveText("Could not save “current.md”: the file service restarted. Try again.");
      await expect(page).toHaveTitle(/^• current\.md/);
      expect(await fs.readFile(currentPath, "utf8")).toBe("# Current\n");
    } finally {
      await closeEditor(application, page);
      await fs.rm(temporaryDirectory, { recursive: true, force: true });
    }
  });
}

test("an argv file is editable within the cold-start budget", {
  tag: "@AC-PERF-03",
  annotation: { type: "AC-PERF-03" },
}, async () => {
  test.setTimeout(60_000);
  await expectWithinBudget("AC-PERF-03 cold start", async () => {
    const startedAt = performance.now();
    const startedEpoch = Date.now();
    const { application, page } = await launchEditor(fixturePath);
    try {
      const editor = page.getByTestId("editor").locator(".cm-content");
      await expect(editor).toContainText("Sample document");
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type(" cold-start-ready");
      await expect(editor).toContainText("cold-start-ready");
      const readyAfter = performance.now() - startedAt;

      await expect.poll(() => page.evaluate(() =>
        performance.getEntriesByName("first-edit-painted").length)).toBe(1);
      const markNames = await startupDiagnostics(application, page, startedEpoch);
      expect([...markNames].sort()).toEqual([...STARTUP_MARKS].sort());
      return readyAfter < 2_000 ? null : `editable after ${readyAfter.toFixed(0)} ms`;
    } finally {
      await closeEditor(application, page);
    }
  });
});
