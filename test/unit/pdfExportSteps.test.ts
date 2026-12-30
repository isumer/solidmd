import { expect, it, vi } from "vitest";

import { finishPdfExport, runPdfExportSteps } from "../e2e/pdfExportSteps";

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
