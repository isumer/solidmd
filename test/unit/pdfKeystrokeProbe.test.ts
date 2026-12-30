// @vitest-environment jsdom
import type { Page } from "@playwright/test";
import { afterEach, expect, it, vi } from "vitest";

import { runPdfExportSteps } from "../e2e/pdfExportSteps";
import { installKeystrokePaintProbe, readPdfKeyTimeline } from "../e2e/pdfKeystrokeProbe";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "readPdfKeyPhases");
});

it("retains typed entries in start order when PDF activity validation fails", async () => {
  let deliver!: PerformanceObserverCallback;
  const disconnect = vi.fn();
  class DelayedObserver {
    static supportedEntryTypes = ["mark", "longtask"];
    constructor(callback: PerformanceObserverCallback) {
      deliver = callback;
    }
    observe(): void {}
    takeRecords(): Array<Partial<PerformanceEntry>> {
      return [{ name: "self", entryType: "longtask", startTime: 5, duration: 60 }];
    }
    disconnect = disconnect;
  }
  vi.stubGlobal("PerformanceObserver", DelayedObserver);
  // The probe uses a separate MutationObserver for the editor content.
  document.body.innerHTML = '<div data-testid="editor"><div class="cm-content"></div></div>';
  const page = { evaluate: (callback: (arg?: unknown) => unknown, arg?: unknown) => callback(arg) } as unknown as Page;
  await installKeystrokePaintProbe(page, true);
  deliver({
    getEntries: () => [{ name: "editor-update-start", entryType: "mark", startTime: 100, duration: 0 }],
  } as PerformanceObserverEntryList, {} as PerformanceObserver);

  const failure = new Error("PDF window is no longer active");
  const report = vi.fn();
  await expect(runPdfExportSteps(
    async () => { throw failure; },
    async () => { report(await readPdfKeyTimeline(page)); },
    async () => { throw new Error("print check failed"); },
  )).rejects.toBe(failure);
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    dropped: 0,
    entries: [
      expect.objectContaining({ entryType: "longtask", start: 5 }),
      expect.objectContaining({ entryType: "mark", start: 100 }),
    ],
  }));
  expect(disconnect).toHaveBeenCalledOnce();
});
