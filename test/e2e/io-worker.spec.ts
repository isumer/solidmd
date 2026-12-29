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

interface MainStartupTimingsSnapshot {
  timeOrigin: number;
  milestones: Record<string, number>;
}

interface RendererNavSnapshot {
  timeOrigin: number;
  fetchStart: number | undefined;
  responseStart: number | undefined;
  responseEnd: number | undefined;
  domInteractive: number | undefined;
  domContentLoadedEventStart: number | undefined;
  domContentLoadedEventEnd: number | undefined;
  loadEventStart: number | undefined;
  loadEventEnd: number | undefined;
  startupMarks: ReadonlyArray<readonly [string, number]>;
}

test("an argv file is editable within the cold-start budget", {
  tag: "@AC-PERF-03",
  annotation: { type: "AC-PERF-03" },
}, async () => {
  const loadBefore = os.loadavg();
  const launchTimings: LaunchEditorTimings = {};
  let launchReturnedAt: number | undefined;
  let fixtureTextObservedAt: number | undefined;
  let clickProbeSetupMs: number | undefined;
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
    if (process.platform === "darwin") {
      const setupStarted = performance.now();
      await launched.page.evaluate(() => {
        const samples: Array<{ type: string; eventMs: number; handledMs: number }> = [];
        Object.assign(window, { __solidmdClickSamples: samples });
        for (const type of ["pointerdown", "click"]) {
          document.addEventListener(type, (event) => {
            if (!(event.target instanceof Element) || !event.target.closest(".cm-content")) {
              return;
            }
            samples.push({
              type,
              eventMs: event.timeStamp,
              handledMs: performance.now(),
            });
          }, { capture: true, passive: true, once: true });
        }
      }).catch(() => undefined);
      clickProbeSetupMs = performance.now() - setupStarted;
    }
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
    console.log(
      `[AC-PERF-03] platform=${process.platform} cores=${String(os.cpus().length)} `
      + `loadBefore=${formatLoad(loadBefore)} `
      + `loadAfter=${formatLoad(afterLoad)} `
      + `profileReadyMs=${formatOffsetMs(launchTimings.profileReadyAt, startedAt)} `
      + `electronLaunchedMs=${formatOffsetMs(launchTimings.electronLaunchedAt, startedAt)} `
      + `firstWindowMs=${formatOffsetMs(launchTimings.firstWindowAt, startedAt)} `
      + `argvTitleStartMs=${formatOffsetMs(launchTimings.argvTitleStartAt, startedAt)} `
      + `argvTitleDoneMs=${formatOffsetMs(launchTimings.argvTitleDoneAt, startedAt)} `
      + `launchReturnedMs=${formatOffsetMs(launchReturnedAt, startedAt)} `
      + `fixtureTextObservedMs=${formatOffsetMs(fixtureTextObservedAt, startedAt)} `
      + `clickProbeSetupMs=${formatMs(clickProbeSetupMs)} `
      + `clickRequestedMs=${formatOffsetMs(editorClickRequestedAt, startedAt)} `
      + `clickMs=${formatOffsetMs(editorClickedAt, startedAt)} `
      + `keyMs=${formatOffsetMs(documentEndPressedAt, startedAt)} `
      + `typeMs=${formatOffsetMs(typedAt, startedAt)} `
      + `writtenTextObservedMs=${formatOffsetMs(writtenTextObservedAt, startedAt)}`,
    );
    if (launched) {
      if (process.platform === "darwin") {
        try {
          const click = await launched.page.evaluate(() => ({
            timeOrigin: performance.timeOrigin,
            samples: (window as Window & { __solidmdClickSamples?: unknown })
              .__solidmdClickSamples ?? [],
          }));
          console.log(`[AC-PERF-03-CLICK] rendererOriginDeltaMs=${formatMs(click.timeOrigin - startedEpochMs)} samples=${JSON.stringify(click.samples)}`);
        } catch {
          // The page may already have closed.
        }
      }
      try {
        const mainTimings = await launched.application.evaluate(() =>
          (globalThis as typeof globalThis & {
            __solidmdMainTimings?: MainStartupTimingsSnapshot;
          }).__solidmdMainTimings ?? null);
        if (mainTimings) {
          const m = mainTimings.milestones;
          const mainOriginDelta = mainTimings.timeOrigin - startedEpochMs;
          const keys = [
            "mainEntry",
            "initStart",
            "dataDirDone",
            "lockAcquired",
            "whenReady",
            "appReadyDone",
            "readyStoresCreated",
            "readyIpcRegistered",
            "readyAppProtocolRegistered",
            "windowSetupStart",
            "windowConstructorStart",
            "windowConstructorEnd",
            "windowSecurityWired",
            "openPrepareGrantStart",
            "openPrepareGrantEnd",
            "openDeliveryStart",
            "openDeliveryGrantReady",
            "openRequestSent",
            "rendererReadyIpcStart",
            "rendererReadyIpcEnd",
            "loadUrlStart",
            "loadUrlCalled",
            "windowCreated",
            "ioWorkerStarted",
            "menuCreated",
            "webDomReady",
            "webDidFinishLoad",
            "windowReadyToShow",
          ] as const;
          const parts = keys.map((key) => `${key}=${formatMs(m[key])}`);
          const entryToWhenReady = m["mainEntry"] !== undefined && m["whenReady"] !== undefined
            ? m["whenReady"] - m["mainEntry"]
            : undefined;
          const whenReadyToLoadUrl = m["whenReady"] !== undefined && m["loadUrlCalled"] !== undefined
            ? m["loadUrlCalled"] - m["whenReady"]
            : undefined;
          const loadUrlToDomReady = m["loadUrlCalled"] !== undefined && m["webDomReady"] !== undefined
            ? m["webDomReady"] - m["loadUrlCalled"]
            : undefined;
          console.log(
            `[AC-PERF-03-MAIN] mainOriginDeltaMs=${mainOriginDelta.toFixed(3)} `
            + `entryToWhenReadyMs=${formatMs(entryToWhenReady)} `
            + `whenReadyToLoadUrlMs=${formatMs(whenReadyToLoadUrl)} `
            + `loadUrlToDomReadyMs=${formatMs(loadUrlToDomReady)} `
            + parts.join(" "),
          );
        }
      } catch {
        // Keep shutdown clean if the main process already exited.
      }
      try {
        const rendererNav: RendererNavSnapshot = await launched.page.evaluate(() => {
          const entry = performance.getEntriesByType("navigation")[0] as
            PerformanceNavigationTiming | undefined;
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
            startupMarks: performance.getEntriesByType("mark")
              .filter((mark) => mark.name.startsWith("startup-"))
              .map((mark) => [mark.name, mark.startTime] as const),
          };
        });
        const rendererOriginDelta = rendererNav.timeOrigin - startedEpochMs;
        const responseToDcl = rendererNav.responseEnd !== undefined &&
          rendererNav.domContentLoadedEventEnd !== undefined
          ? rendererNav.domContentLoadedEventEnd - rendererNav.responseEnd
          : undefined;
        console.log(
          `[AC-PERF-03-RENDERER] rendererOriginDeltaMs=${rendererOriginDelta.toFixed(3)} `
          + `fetchStart=${formatMs(rendererNav.fetchStart)} `
          + `responseStart=${formatMs(rendererNav.responseStart)} `
          + `responseEnd=${formatMs(rendererNav.responseEnd)} `
          + `domInteractive=${formatMs(rendererNav.domInteractive)} `
          + `dclStart=${formatMs(rendererNav.domContentLoadedEventStart)} `
          + `dclEnd=${formatMs(rendererNav.domContentLoadedEventEnd)} `
          + `responseToDclMs=${formatMs(responseToDcl)} `
          + `loadStart=${formatMs(rendererNav.loadEventStart)} `
          + `loadEnd=${formatMs(rendererNav.loadEventEnd)} `
          + `startupMarks=${JSON.stringify(rendererNav.startupMarks)}`,
        );
      } catch {
        // Keep shutdown clean if the page already closed.
      }
      await closeEditor(launched.application, launched.page);
    }
  }
});
