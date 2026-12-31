import { expect, it, vi } from "vitest";

import { finishPdfExport, mayClosePdfNormally, runPdfExportSteps } from "../e2e/pdfExportSteps";

it("preserves the failed measurement, waits for print and checks closure before cleanup", async () => {
  const latencyFailure = new Error("latency budget exceeded");
  const steps: string[] = [];
  const operation = runPdfExportSteps(
    async () => { steps.push("measure"); throw latencyFailure; },
    async () => { steps.push("print"); throw new Error("print wait failed"); },
    async () => { steps.push("window closed"); },
    async () => { steps.push("editor close"); throw new Error("cleanup failed"); },
    async () => { steps.push("remove profile"); },
  );
  await expect(operation).rejects.toBe(latencyFailure);
  expect(steps).toEqual(["measure", "print", "window closed", "editor close", "remove profile"]);
});

it("awaits the normal PDF and window checks before editor cleanup", async () => {
  let finishPrint!: () => void;
  const print = new Promise<void>((resolve) => { finishPrint = resolve; });
  const windowClosed = vi.fn(async () => undefined);
  const closeEditor = vi.fn(async () => undefined);
  const operation = runPdfExportSteps(async () => undefined, () => print, windowClosed, closeEditor);
  await Promise.resolve();
  expect(windowClosed).not.toHaveBeenCalled();
  expect(closeEditor).not.toHaveBeenCalled();
  finishPrint();
  await operation;
  expect(windowClosed).toHaveBeenCalledBefore(closeEditor);
});

it("stops the process before removing its profile when print and closure checks fail", async () => {
  const printFailure = new Error("print never completed");
  const closeNormally = vi.fn(async () => undefined);
  const stopProcess = vi.fn(async () => undefined);
  const removeProfile = vi.fn(async () => undefined);
  await expect(runPdfExportSteps(
    async () => { throw printFailure; },
    async () => { throw new Error("PDF window remains active"); },
    () => finishPdfExport(false, closeNormally, stopProcess, removeProfile),
  )).rejects.toBe(printFailure);
  expect(closeNormally).not.toHaveBeenCalled();
  expect(stopProcess).toHaveBeenCalledBefore(removeProfile);
});

it("keeps the bounded normal close when the soft latency check is the only error and the print closed", async () => {
  const closeNormally = vi.fn(async () => undefined);
  const stopProcess = vi.fn(async () => undefined);
  const removeProfile = vi.fn(async () => undefined);
  const mayClose = mayClosePdfNormally({
    errorCountBeforeLatencyCheck: 0,
    latencySoftFailure: true,
    errorCount: 1,
    exportRequested: true,
    pdfWindowClosed: true,
  });
  await finishPdfExport(mayClose, closeNormally, stopProcess, removeProfile);
  expect(closeNormally).toHaveBeenCalledBefore(stopProcess);
  expect(stopProcess).toHaveBeenCalledBefore(removeProfile);
});

it("stops the process without a normal close when another error accompanies the soft latency failure", () => {
  expect(mayClosePdfNormally({
    errorCountBeforeLatencyCheck: 1,
    latencySoftFailure: true,
    errorCount: 2,
    exportRequested: true,
    pdfWindowClosed: true,
  })).toBe(false);
});

it("stops the process without a normal close when a second error follows the soft latency failure", () => {
  expect(mayClosePdfNormally({
    errorCountBeforeLatencyCheck: 0,
    latencySoftFailure: true,
    errorCount: 2,
    exportRequested: true,
    pdfWindowClosed: true,
  })).toBe(false);
});

it("stops the process without a normal close when the PDF window was not proven closed after a soft latency failure", () => {
  expect(mayClosePdfNormally({
    errorCountBeforeLatencyCheck: 0,
    latencySoftFailure: true,
    errorCount: 1,
    exportRequested: true,
    pdfWindowClosed: false,
  })).toBe(false);
});

it("keeps the bounded normal close when the export never started and no error was recorded", () => {
  expect(mayClosePdfNormally({
    errorCountBeforeLatencyCheck: 0,
    latencySoftFailure: false,
    errorCount: 0,
    exportRequested: false,
    pdfWindowClosed: false,
  })).toBe(true);
});

it("stops the process without a normal close when an error was recorded without a soft latency failure", () => {
  expect(mayClosePdfNormally({
    errorCountBeforeLatencyCheck: 0,
    latencySoftFailure: false,
    errorCount: 1,
    exportRequested: true,
    pdfWindowClosed: true,
  })).toBe(false);
});
