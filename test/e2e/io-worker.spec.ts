import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import {
  clickMenuItem,
  closeEditor,
  dialogCallCount,
  fixturePath,
  launchEditor,
  type LaunchEditorTimings,
  readTextOrNull,
  stubOpenDialog,
  stubSaveDialog,
} from "./helpers";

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
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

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

function formatLoad(values: number[]): string {
  return values.map((value) => value.toFixed(2)).join(",");
}

function formatOffsetMs(at: number | undefined, origin: number): string {
  return at === undefined ? "n/a" : (at - origin).toFixed(3);
}

function formatMs(value: number | undefined): string {
  return value === undefined ? "n/a" : value.toFixed(3);
}

interface TitleTransition {
  at: number;
  title: string;
}

interface ClickSample {
  type: string;
  eventMs: number;
  handledMs: number;
}

interface ColdStartRendererSnapshot {
  timeOrigin: number;
  fetchStart: number | undefined;
  responseStart: number | undefined;
  responseEnd: number | undefined;
  domInteractive: number | undefined;
  domContentLoadedEventStart: number | undefined;
  domContentLoadedEventEnd: number | undefined;
  loadEventStart: number | undefined;
  loadEventEnd: number | undefined;
  firstPaint: number | undefined;
  firstContentfulPaint: number | undefined;
  firstPollAt: number | undefined;
  titleMatchedAt: number | undefined;
  cmMountedAt: number | undefined;
  cmFixtureTextAt: number | undefined;
  titleTransitions: TitleTransition[];
  clickSamples: ClickSample[];
}

test("an argv file is editable within the cold-start budget", {
  tag: "@AC-PERF-03",
  annotation: { type: "AC-PERF-03" },
}, async () => {
  const loadBefore = os.loadavg();
  const launchTimings: LaunchEditorTimings = { observeColdStart: true };
  let launchReturnedAt: number | undefined;
  let fixtureTextObservedAt: number | undefined;
  let editorClickRequestedAt: number | undefined;
  let editorClickedAt: number | undefined;
  let documentEndPressedAt: number | undefined;
  let typedAt: number | undefined;
  let writtenTextObservedAt: number | undefined;
  let loadAfter: number[] | undefined;

  const startedAt = performance.now();
  const startedEpochMs = performance.timeOrigin + startedAt;
  let launched: Awaited<ReturnType<typeof launchEditor>> | undefined;
  try {
    launched = await launchEditor(fixturePath, { timings: launchTimings });
    launchReturnedAt = performance.now();
    const editor = launched.page.getByTestId("editor").locator(".cm-content");
    await expect(editor).toContainText("Sample document");
    fixtureTextObservedAt = performance.now();
    editorClickRequestedAt = performance.now();
    await editor.click();
    editorClickedAt = performance.now();
    await launched.page.keyboard.press("Control+End");
    documentEndPressedAt = performance.now();
    await launched.page.keyboard.type(" cold-start-ready");
    typedAt = performance.now();
    await expect(editor).toContainText("cold-start-ready");
    writtenTextObservedAt = performance.now();
    const totalMs = writtenTextObservedAt - startedAt;
    loadAfter = os.loadavg();

    expect(totalMs).toBeLessThan(2_000);
  } finally {
    const afterLoad = loadAfter ?? os.loadavg();
    const imageOs = process.env["ImageOS"] ?? "n/a";
    const imageVersion = process.env["ImageVersion"] ?? "n/a";
    console.log(
      `[AC-PERF-03] platform=${process.platform} release=${os.release()} arch=${os.arch()} `
      + `cores=${String(os.cpus().length)} imageOS=${imageOs} imageVersion=${imageVersion} `
      + `loadBefore=${formatLoad(loadBefore)} `
      + `loadAfter=${formatLoad(afterLoad)} `
      + `profileReadyMs=${formatOffsetMs(launchTimings.profileReadyAt, startedAt)} `
      + `electronLaunchedMs=${formatOffsetMs(launchTimings.electronLaunchedAt, startedAt)} `
      + `firstWindowMs=${formatOffsetMs(launchTimings.firstWindowAt, startedAt)} `
      + `argvTitleStartMs=${formatOffsetMs(launchTimings.argvTitleStartAt, startedAt)} `
      + `argvTitleDoneMs=${formatOffsetMs(launchTimings.argvTitleDoneAt, startedAt)} `
      + `launchReturnedMs=${formatOffsetMs(launchReturnedAt, startedAt)} `
      + `fixtureTextObservedMs=${formatOffsetMs(fixtureTextObservedAt, startedAt)} `
      + `clickRequestedMs=${formatOffsetMs(editorClickRequestedAt, startedAt)} `
      + `clickMs=${formatOffsetMs(editorClickedAt, startedAt)} `
      + `keyMs=${formatOffsetMs(documentEndPressedAt, startedAt)} `
      + `typeMs=${formatOffsetMs(typedAt, startedAt)} `
      + `writtenTextObservedMs=${formatOffsetMs(writtenTextObservedAt, startedAt)}`,
    );
    if (launched) {
      try {
        const mainInfo = await launched.application.evaluate(() => ({
          timeOrigin: performance.timeOrigin,
          now: performance.now(),
          uptimeMs: process.uptime() * 1000,
        }));
        const mainOriginDelta = mainInfo.timeOrigin - startedEpochMs;
        console.log(
          `[AC-PERF-03-MAIN] mainOriginDeltaMs=${mainOriginDelta.toFixed(3)} `
          + `mainNowMs=${mainInfo.now.toFixed(3)} `
          + `mainUptimeMs=${mainInfo.uptimeMs.toFixed(3)}`,
        );
      } catch {
        // Keep shutdown clean if the main process already exited.
      }
      try {
        const snapshot: ColdStartRendererSnapshot = await launched.page.evaluate(() => {
          interface ColdStartProbe {
            firstPollAt?: number;
            titleTransitions?: Array<{ at: number; title: string }>;
            cmMountedAt?: number;
            cmFixtureTextAt?: number;
            titleMatchedAt?: number;
            clickSamples?: Array<{ type: string; eventMs: number; handledMs: number }>;
          }
          const entry = performance.getEntriesByType("navigation")[0] as
            PerformanceNavigationTiming | undefined;
          let firstPaint: number | undefined;
          let firstContentfulPaint: number | undefined;
          for (const paint of performance.getEntriesByType("paint")) {
            if (paint.name === "first-paint") {
              firstPaint = paint.startTime;
            } else if (paint.name === "first-contentful-paint") {
              firstContentfulPaint = paint.startTime;
            }
          }
          const probe = (window as Window & { __solidmdColdStartProbe?: ColdStartProbe })
            .__solidmdColdStartProbe;
          return {
            timeOrigin: performance.timeOrigin,
            fetchStart: entry?.fetchStart,
            responseStart: entry?.responseStart,
            responseEnd: entry?.responseEnd,
            domInteractive: entry?.domInteractive,
            domContentLoadedEventStart: entry?.domContentLoadedEventStart,
            domContentLoadedEventEnd: entry?.domContentLoadedEventEnd,
            loadEventStart: entry?.loadEventStart,
            loadEventEnd: entry?.loadEventEnd,
            firstPaint,
            firstContentfulPaint,
            firstPollAt: probe?.firstPollAt,
            titleMatchedAt: probe?.titleMatchedAt,
            cmMountedAt: probe?.cmMountedAt,
            cmFixtureTextAt: probe?.cmFixtureTextAt,
            titleTransitions: probe?.titleTransitions ?? [],
            clickSamples: probe?.clickSamples ?? [],
          };
        });
        const rendererOriginDelta = snapshot.timeOrigin - startedEpochMs;
        const responseToDcl = snapshot.responseEnd !== undefined &&
          snapshot.domContentLoadedEventEnd !== undefined
          ? snapshot.domContentLoadedEventEnd - snapshot.responseEnd
          : undefined;
        console.log(
          `[AC-PERF-03-RENDERER] rendererOriginDeltaMs=${rendererOriginDelta.toFixed(3)} `
          + `fetchStart=${formatMs(snapshot.fetchStart)} `
          + `responseStart=${formatMs(snapshot.responseStart)} `
          + `responseEnd=${formatMs(snapshot.responseEnd)} `
          + `domInteractive=${formatMs(snapshot.domInteractive)} `
          + `dclStart=${formatMs(snapshot.domContentLoadedEventStart)} `
          + `dclEnd=${formatMs(snapshot.domContentLoadedEventEnd)} `
          + `responseToDclMs=${formatMs(responseToDcl)} `
          + `loadStart=${formatMs(snapshot.loadEventStart)} `
          + `loadEnd=${formatMs(snapshot.loadEventEnd)} `
          + `firstPaint=${formatMs(snapshot.firstPaint)} `
          + `firstContentfulPaint=${formatMs(snapshot.firstContentfulPaint)}`,
        );
        console.log(
          `[AC-PERF-03-PHASES] firstPollMs=${formatMs(snapshot.firstPollAt)} `
          + `cmMountedMs=${formatMs(snapshot.cmMountedAt)} `
          + `cmFixtureTextMs=${formatMs(snapshot.cmFixtureTextAt)} `
          + `titleMatchedMs=${formatMs(snapshot.titleMatchedAt)} `
          + `titleTransitions=${JSON.stringify(snapshot.titleTransitions)} `
          + `clickSamples=${JSON.stringify(snapshot.clickSamples)}`,
        );
      } catch {
        // Keep shutdown clean if the page already closed.
      }
      await closeEditor(launched.application, launched.page);
    }
  }
});
