import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  clickMenuItem, closeEditor, dialogCallCount, DOCUMENT_START, launchEditor,
  removeProfileDirectory, repositoryRoot, stubSaveDialog,
} from "./helpers";
import {
  finishPdfExport, installPdfWindowObserver, readPdfWindowState, runPdfExportSteps, stopPdfTestProcess,
} from "./pdfExportSteps";
import {
  installKeystrokePaintProbe, measureKeystroke, percentile95, readPdfKeyTimeline, type KeystrokeSample,
} from "./pdfKeystrokeProbe";

function hostLoad() {
  const cpus = os.cpus();
  const times = cpus.flatMap(({ times }) => Object.values(times));
  return {
    loadAverage: os.loadavg(), cpuCount: cpus.length, freeMemory: os.freemem(),
    cpuIdleMs: cpus.reduce((sum, { times }) => sum + times.idle, 0),
    cpuTotalMs: times.reduce((sum, value) => sum + value, 0),
  };
}

type Editor = Awaited<ReturnType<typeof launchEditor>>;

async function verifyPrintState(
  { application, page }: Editor, file: string, printing: boolean, arm: number, phase: "before" | "after",
) {
  const [status, window, fileExists] = await Promise.all([
    page.getByTestId("status").textContent(),
    readPdfWindowState(application),
    fs.stat(file).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    }),
  ]);
  console.log("PDF ABAB activity", JSON.stringify({ arm, phase, status, window, fileExists }));
  expect(status?.trim()).toBe("");
  expect(window).toEqual({
    created: printing ? 1 : 0, active: printing ? 1 : 0, closed: 0,
  });
  expect(fileExists).toBe(false);
}

async function collectKeys({ page }: Editor, samples: KeystrokeSample[]) {
  await page.getByTestId("editor").locator(".cm-content").click();
  await page.keyboard.press(DOCUMENT_START);
  let prefix = "";
  for (let index = 0; index < 35; index += 1) {
    const key = String(index < 5 ? index : (index - 5) % 10);
    prefix += key;
    const sample = await measureKeystroke(page, prefix, key);
    if (index >= 5) samples.push(sample);
  }
}

const diagnostic = test.extend<{
  arm: { instance: Editor; file: string; print: { requested: boolean; closed: boolean } };
}>({
  arm: [async ({}, use, info) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-pdf-abab-"));
    const file = path.join(dir, "export.pdf");
    const source = path.join(repositoryRoot, "test/fixtures/big/large-500kb.md");
    const print = { requested: false, closed: false };
    let editor: Editor | undefined;
    try {
      expect((await fs.stat(source)).size).toBeGreaterThanOrEqual(500 * 1024);
      const instance = await launchEditor(source);
      editor = instance;
      await expect.poll(() => instance.page.getByTestId("preview").getAttribute("data-render-complete"),
        { timeout: 30_000 }).toBe("true");
      await use({ instance, file, print });
    } finally {
      const instance = editor;
      try {
        if (instance) {
          // Playwright disconnects the application client during normal close.
          const child = instance.application.process();
          const normalClose = info.errors.length === 0 && (!print.requested || print.closed);
          await finishPdfExport(
            normalClose,
            () => closeEditor(instance.application, instance.page),
            () => stopPdfTestProcess(child),
            async () => {
              await removeProfileDirectory(instance.userDataDir);
              await expect(fs.stat(instance.userDataDir)).rejects.toMatchObject({ code: "ENOENT" });
              expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
              console.log("PDF ABAB cleanup", JSON.stringify({
                title: info.title, normalClose, exitCode: child.exitCode, signal: child.signalCode,
                profileRemoved: true,
              }));
            },
          );
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
        await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }
  }, { timeout: 40_000 }],
});

// Separate tests let a failed arm report its own threshold without skipping the next arm.
if (process.platform === "darwin" || process.env.SOLIDMD_PDF_ABAB === "1") {
  for (const [index, printing] of [false, true, false, true].entries()) {
    diagnostic(`PDF frame phase diagnostic ${index + 1}: ${printing ? "active print" : "no print"}`,
      async ({ arm: { instance, file, print } }) => {
        const { application, page } = instance;
        await installPdfWindowObserver(application);
        await installKeystrokePaintProbe(page, true, true);
        await stubSaveDialog(application, file);
        const samples: KeystrokeSample[] = [];
        let startLoad = hostLoad();
        await runPdfExportSteps(async () => {
          if (printing) {
            await clickMenuItem(application, "file-export-pdf");
            print.requested = true;
            await page.getByTestId("export-dialog").getByRole("button", { name: "Export" }).click();
            await expect.poll(async () => (await dialogCallCount(application, "save")) === 1 &&
              (await readPdfWindowState(application)).created === 1).toBe(true);
          }
          await verifyPrintState(instance, file, printing, index + 1, "before");
          startLoad = hostLoad();
          await collectKeys(instance, samples);
        }, async () => {
          const endLoad = hostLoad();
          const paintP95 = percentile95(samples.map(({ paintMs }) => paintMs));
          const domP95 = percentile95(samples.map(({ domMs }) => domMs));
          console.log("PDF ABAB samples", JSON.stringify({
            arm: index + 1, printing, samples, paintP95, domP95, startLoad, endLoad,
            platform: process.platform, release: os.release(), image: process.env.ImageVersion,
          }));
          expect(samples).toHaveLength(30);
          expect.soft(paintP95).toBeLessThan(16);
        }, async () => {
          await verifyPrintState(instance, file, printing, index + 1, "after");
        }, async () => {
          const timeline = await readPdfKeyTimeline(page);
          console.log("PDF ABAB timeline", JSON.stringify({ arm: index + 1, timeline }));
          expect(timeline.dropped).toBe(0);
          for (const { phase, domMs, paintMs } of samples) {
            expect(domMs).toBeGreaterThanOrEqual(0);
            expect(paintMs).toBeGreaterThan(0);
            expect(phase?.previousFrame).not.toBeNull();
            expect(phase?.keydown).toBeGreaterThanOrEqual(phase?.previousFrame ?? Infinity);
            expect(phase?.beforeinput).toBeGreaterThanOrEqual(phase?.keydown ?? Infinity);
            expect(phase?.dom).toBeGreaterThanOrEqual(phase?.beforeinput ?? Infinity);
            expect(phase?.raf).toBeGreaterThanOrEqual(phase?.dom ?? Infinity);
          }
        }, async () => {
          if (!print.requested) return;
          await expect.poll(async () => (await fs.readFile(file).catch(() => Buffer.alloc(0)))
            .subarray(0, 5).toString(), { timeout: 10_000 }).toBe("%PDF-");
          await expect.poll(() => readPdfWindowState(application)).toEqual({ created: 1, active: 0, closed: 1 });
          print.closed = true;
        });
      });
  }
}
