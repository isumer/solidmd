import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import {
  clickMenuItem,
  closeEditor,
  dialogCallCount,
  DOCUMENT_START,
  launchEditor,
  removeProfileDirectory,
  repositoryRoot,
  stubSaveDialog,
} from "./helpers";

import { finishPdfExport, runPdfExportSteps, stopPdfTestProcess } from "./pdfExportSteps";

const pdfTimingTest = test.extend<{ registerPdfCleanup: (cleanup: () => Promise<void>) => void }>({
  registerPdfCleanup: async ({}, use) => {
    let cleanup: (() => Promise<void>) | undefined;
    try {
      await use((callback) => { cleanup = callback; });
    } finally {
      await cleanup?.();
    }
  },
});

const KEYSTROKE_SAMPLES = 30;
const WARMUP_SAMPLES = 5;
const CONTROLLED_STALL_SAMPLES = 5;
const CONTROLLED_STALL_MS = 22;

interface PdfFrameSample {
  keydown: number;
  dom: number;
  earlyFrame: [timestamp: number, entry: number] | null;
  domFrame: [timestamp: number, entry: number];
  measure: [start: number, end: number][];
  dropped: number;
  hooked: 0 | 1;
  restored: 0 | 1;
}

interface KeystrokeSample {
  readonly pdfFrame?: PdfFrameSample;
  readonly domMs: number;
  readonly paintMs: number;
}

interface PdfWindowState {
  created: number;
  active: number;
  closed: number;
}

function percentile95(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
}

function reportLatency(paintValues: readonly number[], domValues: readonly number[]): void {
  console.log(
    `AC-R6-05 keystroke-to-paint: n=${String(paintValues.length)} ` +
    `p95=${percentile95(paintValues).toFixed(1)} ms ` +
    `distribution=[${paintValues.map((value) => value.toFixed(1)).join(", ")}]`,
  );
  console.log(
    `AC-R6-05 keystroke-to-dom: n=${String(domValues.length)} ` +
    `p95=${percentile95(domValues).toFixed(1)} ms ` +
    `distribution=[${domValues.map((value) => value.toFixed(1)).join(", ")}]`,
  );
}

async function readStatusText(page: Page): Promise<string> {
  return (await page.getByTestId("status").textContent())?.trim() ?? "";
}

async function installPdfWindowObserver(application: ElectronApplication): Promise<void> {
  await application.evaluate(({ app }) => {
    const state: PdfWindowState = { created: 0, active: 0, closed: 0 };
    (globalThis as unknown as { __pdfWindowState?: PdfWindowState }).__pdfWindowState = state;
    app.on("browser-window-created", (_event, win) => {
      const createdAt = performance.now();
      state.created += 1;
      state.active += 1;
      win.once("closed", () => {
        state.active -= 1;
        state.closed += 1;
        console.log("AC-R6-05 PDF window lifetime ms:", performance.now() - createdAt);
      });
    });
  });
}

async function readPdfWindowState(application: ElectronApplication): Promise<PdfWindowState> {
  return application.evaluate(() => {
    const state = (globalThis as unknown as { __pdfWindowState?: PdfWindowState }).__pdfWindowState;
    return state === undefined
      ? { created: 0, active: 0, closed: 0 }
      : { created: state.created, active: state.active, closed: state.closed };
  });
}

async function readExportInFlight(
  application: ElectronApplication,
  page: Page,
  exportPath: string,
): Promise<{ pdfWindow: PdfWindowState; pdfExists: boolean; statusText: string }> {
  const [pdfWindow, statusText, pdfExists] = await Promise.all([
    readPdfWindowState(application),
    readStatusText(page),
    fs.stat(exportPath).then(() => true, () => false),
  ]);
  return { pdfWindow, pdfExists, statusText };
}

async function installKeystrokePaintProbe(page: Page, pdfSampleLimit = 0): Promise<void> {
  await page.evaluate((pdfSampleLimit) => {
    const content = document.querySelector<HTMLElement>("[data-testid=editor] .cm-content");
    if (!content) {
      throw new Error("The editor content is missing");
    }
    type Measure = (this: unknown, ...args: unknown[]) => unknown;
    type MeasureSpan = [start: number, end: number];
    interface ActiveKey {
      earlyFrame: PdfFrameSample["earlyFrame"];
      measure: MeasureSpan[];
      dropped: number;
    }
    let active: ActiveKey | null = null;
    let completed = 0;
    const measureLimit = 64;

    function installMeasure(): (() => void) | undefined {
      // Matches CodeMirror 6.43.15 EditorView.findFromDOM for .cm-content.
      const view = (content as (HTMLElement & {
        cmTile?: { root?: { view?: { measure?: Measure } } };
      }) | null)?.cmTile?.root?.view;
      const original = view?.measure;
      if (!view || typeof original !== "function") return;
      const descriptor = Object.getOwnPropertyDescriptor(view, "measure");
      const wrapped: Measure = function (...args) {
        const key = active;
        if (key === null) return Reflect.apply(original, this, args);
        const start = performance.now();
        try {
          return Reflect.apply(original, this, args);
        } finally {
          const end = performance.now();
          if (key.measure.length < measureLimit) key.measure.push([start, end]);
          else key.dropped++;
        }
      };
      try {
        Object.defineProperty(view, "measure", descriptor && "value" in descriptor
          ? { ...descriptor, value: wrapped }
          : { configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false, value: wrapped });
      } catch {
        return;
      }
      return () => {
        if (descriptor) Object.defineProperty(view, "measure", descriptor);
        else Reflect.deleteProperty(view, "measure");
      };
    }

    const restoreMeasure = pdfSampleLimit > 0 ? installMeasure() : undefined;
    if (restoreMeasure) window.addEventListener("pagehide", restoreMeasure, { once: true });

    let targetPrefix = "";
    let startedAt = 0;
    let pendingResult: KeystrokeSample | null = null;
    let pendingResolve: ((value: KeystrokeSample) => void) | null = null;
    const finish = (result: KeystrokeSample): void => {
      if (pendingResolve !== null) {
        const resolve = pendingResolve;
        pendingResolve = null;
        resolve(result);
      } else {
        pendingResult = result;
      }
    };
    const check = (): void => {
      if (targetPrefix === "") return;
      const firstLine = content.querySelector(".cm-line")?.textContent ?? "";
      if (!firstLine.startsWith(targetPrefix)) return;
      targetPrefix = "";
      const dom = startedAt > 0 ? performance.now() : -1;
      const domMs = dom < 0 ? -1 : dom - startedAt;
      requestAnimationFrame((timestamp) => {
        const entry = startedAt > 0 ? performance.now() : -1;
        const paintMs = entry < 0 ? -1 : entry - startedAt;
        const key = active;
        active = null;
        if (pdfSampleLimit === 0) {
          finish({ domMs, paintMs });
          return;
        }
        completed++;
        const shouldRestore = completed === pdfSampleLimit && restoreMeasure !== undefined;
        if (shouldRestore) {
          restoreMeasure();
          window.removeEventListener("pagehide", restoreMeasure);
        }
        finish({ domMs, paintMs, pdfFrame: {
          keydown: startedAt,
          dom,
          earlyFrame: key?.earlyFrame ?? null,
          domFrame: [timestamp, entry],
          measure: key?.measure ?? [],
          dropped: key?.dropped ?? 0,
          hooked: restoreMeasure ? 1 : 0,
          restored: shouldRestore ? 1 : 0,
        } });
      });
    };
    document.addEventListener("keydown", (event) => {
      if (targetPrefix !== "" && event.key.length === 1 && startedAt === 0) {
        startedAt = performance.now();
        if (completed < pdfSampleLimit) {
          const key: ActiveKey = { earlyFrame: null, measure: [], dropped: 0 };
          active = key;
          requestAnimationFrame((timestamp) => {
            key.earlyFrame = [timestamp, performance.now()];
          });
        }
      }
    }, true);
    new MutationObserver(check).observe(content, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    (window as unknown as {
      __keystrokePaintProbe?: {
        arm: (prefix: string) => void;
        wait: () => Promise<KeystrokeSample>;
      };
    }).__keystrokePaintProbe = {
      arm(prefix: string) {
        targetPrefix = prefix;
        startedAt = 0;
        pendingResult = null;
        pendingResolve = null;
      },
      wait() {
        if (pendingResult !== null) {
          const result = pendingResult;
          pendingResult = null;
          return Promise.resolve(result);
        }
        check();
        if (pendingResult !== null) {
          const result = pendingResult;
          pendingResult = null;
          return Promise.resolve(result);
        }
        return new Promise<KeystrokeSample>((resolve) => {
          pendingResolve = resolve;
        });
      },
    };
  }, pdfSampleLimit);
}

function reportPdfFrame(sample: KeystrokeSample): void {
  if (sample.pdfFrame) console.log("AC-R6-05 PDF_FRAME " + JSON.stringify(sample.pdfFrame));
}

async function measureKeystroke(
  page: Page,
  expectedPrefix: string,
  ch: string,
): Promise<KeystrokeSample> {
  await page.evaluate((prefix) => {
    (window as unknown as {
      __keystrokePaintProbe?: { arm: (nextPrefix: string) => void };
    }).__keystrokePaintProbe?.arm(prefix);
  }, expectedPrefix);
  await page.keyboard.type(ch);
  return page.evaluate(() => {
    const probe = (window as unknown as {
      __keystrokePaintProbe?: { wait: () => Promise<KeystrokeSample> };
    }).__keystrokePaintProbe;
    if (!probe) throw new Error("The keystroke paint probe is missing");
    return probe.wait();
  });
}

test("HTML export writes the rendered preview with inline light CSS", {
  tag: ["@AC-R6-01", "@AC-R6-02"],
  annotation: [{ type: "AC-R6-01" }, { type: "AC-R6-02" }],
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-export-html-"));
  const sourcePath = path.join(repositoryRoot, "test/fixtures/export/complete.md");
  const exportPath = path.join(temporaryDirectory, "export.html");
  const { application, page } = await launchEditor(sourcePath);
  try {
    await expect.poll(
      () => page.getByTestId("preview").getAttribute("data-render-complete"),
      { timeout: 10_000 },
    ).toBe("true");
    await stubSaveDialog(application, exportPath);
    await clickMenuItem(application, "file-export-html");
    await page.getByTestId("export-always-light").check();
    await page.getByTestId("export-dialog").getByRole("button", { name: "Export" }).click();

    await expect.poll(() => fs.readFile(exportPath, "utf8").catch(() => ""))
      .toContain("<!doctype html>");
    const html = await fs.readFile(exportPath, "utf8");
    expect(html).toContain("hljs-");
    expect(html).toContain("<h1");
    expect(html).toContain('src="assets/diagram.png"');
    expect(html).not.toContain("doc-asset:");
    expect(html).toContain("<style>");
    expect(html).toContain("color-scheme: light");
    expect(html).not.toMatch(/<link\b[^>]*stylesheet/i);
  } finally {
    await closeEditor(application, page);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("PDF export applies options and writes the file", {
  tag: ["@AC-R6-03", "@AC-R6-04"],
  annotation: [
    { type: "AC-R6-03" },
    { type: "AC-R6-04" },
  ],
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-export-pdf-"));
  const sourcePath = path.join(repositoryRoot, "test/fixtures/export/long-document.md");
  const exportPath = path.join(temporaryDirectory, "export.pdf");
  const { application, page } = await launchEditor(sourcePath);
  try {
    await expect.poll(
      () => page.getByTestId("preview").getAttribute("data-render-complete"),
      { timeout: 10_000 },
    ).toBe("true");
    await stubSaveDialog(application, exportPath);
    await clickMenuItem(application, "file-export-pdf");
    await page.getByTestId("export-dialog").locator("select").selectOption("Letter");
    await page.getByTestId("export-dialog").locator('input[type="number"]').fill("1");
    await page.getByTestId("export-dialog").getByLabel("Print background").uncheck();
    await page.getByTestId("export-dialog").getByRole("button", { name: "Export" }).click();
    const editor = page.getByTestId("editor").locator(".cm-content");
    await editor.click();
    await page.keyboard.type("responsive export");
    await expect(editor).toContainText("responsive export");

    await expect.poll(async () =>
      (await fs.readFile(exportPath).catch(() => Buffer.alloc(0)))
        .subarray(0, 5).toString(),
    ).toBe("%PDF-");
    const text = (await fs.readFile(exportPath)).toString("latin1");
    expect(text.match(/\/Type\s*\/Page\b/g)?.length ?? 0).toBeGreaterThan(1);
  } finally {
    await closeEditor(application, page);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

pdfTimingTest("a 500 KB PDF export keeps keystroke-to-paint latency below one frame", {
  tag: ["@AC-R6-05", "@AC-PERF"],
  annotation: { type: "AC-R6-05" },
}, async ({ registerPdfCleanup }) => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-export-responsive-"));
  const sourcePath = path.join(repositoryRoot, "test/fixtures/big/large-500kb.md");
  const exportPath = path.join(temporaryDirectory, "export.pdf");
  expect((await fs.stat(sourcePath)).size).toBeGreaterThanOrEqual(500 * 1024);
  let editor: Awaited<ReturnType<typeof launchEditor>> | undefined;
  let exportRequested = false;
  let pdfWindowClosed = false;
  registerPdfCleanup(async () => {
    try {
      if (editor) {
        const { application, page, userDataDir } = editor;
        const child = application.process();
        await finishPdfExport(
          test.info().errors.length === 0 && (!exportRequested || pdfWindowClosed),
          () => closeEditor(application, page),
          () => stopPdfTestProcess(child),
          async () => {
            await removeProfileDirectory(userDataDir);
            await expect(fs.stat(userDataDir)).rejects.toMatchObject({ code: "ENOENT" });
            console.log("AC-R6-05 cleanup: process exited and profile removed");
          },
        );
      }
    } finally {
      await fs.rm(temporaryDirectory, { recursive: true, force: true });
      await expect(fs.stat(temporaryDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
  editor = await launchEditor(sourcePath);
  const { application, page } = editor;
  application.on("console", (message) => {
    if (message.text().startsWith("AC-R6-05 PDF window lifetime ms:")) console.log(message.text());
  });
  await runPdfExportSteps(async () => {
    await page.evaluate(() => {
      const preview = document.querySelector('[data-testid="preview"]');
      if (!preview || preview.getAttribute("data-render-complete") === "true") return;
      const observer = new MutationObserver(() => {
        if (preview.getAttribute("data-render-complete") !== "true") return;
        performance.mark("pdf-test-preview-ready");
        observer.disconnect();
      });
      observer.observe(preview, { attributeFilter: ["data-render-complete"] });
    });
    const pollStarted = performance.now();
    await expect.poll(
      () => page.getByTestId("preview").getAttribute("data-render-complete"),
      { timeout: 10_000 },
    ).toBe("true");
    const previewPollMs = performance.now() - pollStarted;
    const readyToReadMs = await page.evaluate(() => {
      const mark = performance.getEntriesByName("pdf-test-preview-ready")[0];
      return mark ? performance.now() - mark.startTime : null;
    });
    console.log("AC-R6-05 preview:", { previewPollMs, readyToReadMs });
    await installPdfWindowObserver(application);
    await installKeystrokePaintProbe(page, WARMUP_SAMPLES + KEYSTROKE_SAMPLES);
    await stubSaveDialog(application, exportPath);
    await clickMenuItem(application, "file-export-pdf");
    exportRequested = true;
    await page.getByTestId("export-dialog").getByRole("button", { name: "Export" }).click();

    await expect.poll(async () => {
      const statusText = await readStatusText(page);
      if (statusText !== "") {
        throw new Error(`Export failed before measurement: ${statusText}`);
      }
      const [calls, pdfWindow] = await Promise.all([
        dialogCallCount(application, "save"),
        readPdfWindowState(application),
      ]);
      return calls === 1 && pdfWindow.created === 1;
    }).toBe(true);

    const beforeState = await readExportInFlight(application, page, exportPath);
    expect(beforeState.statusText).toBe("");
    expect(beforeState.pdfWindow).toEqual({ created: 1, active: 1, closed: 0 });
    expect(beforeState.pdfExists).toBe(false);

    const editor = page.getByTestId("editor").locator(".cm-content");
    await editor.click();
    await page.keyboard.press(DOCUMENT_START);

    let typedPrefix = "";
    for (let index = 0; index < WARMUP_SAMPLES; index += 1) {
      const ch = String(index);
      typedPrefix += ch;
      reportPdfFrame(await measureKeystroke(page, typedPrefix, ch));
    }

    const paintSamples: number[] = [];
    const domSamples: number[] = [];
    for (let index = 0; index < KEYSTROKE_SAMPLES; index += 1) {
      const ch = String(index % 10);
      typedPrefix += ch;
      const sample = await measureKeystroke(page, typedPrefix, ch);
      reportPdfFrame(sample);
      expect(sample.domMs).toBeGreaterThanOrEqual(0);
      expect(sample.paintMs).toBeGreaterThan(0);
      domSamples.push(sample.domMs);
      paintSamples.push(sample.paintMs);
    }

    const afterState = await readExportInFlight(application, page, exportPath);
    expect(afterState.statusText).toBe("");
    expect(afterState.pdfWindow).toEqual({ created: 1, active: 1, closed: 0 });
    expect(afterState.pdfExists).toBe(false);

    reportLatency(paintSamples, domSamples);
    expect(paintSamples).toHaveLength(KEYSTROKE_SAMPLES);
    // Record the latency failure before waiting for print or editor close.
    expect.soft(percentile95(paintSamples)).toBeLessThan(16);
  }, async () => {
    if (!exportRequested) return;
    await expect.poll(async () => {
      const statusText = await readStatusText(page);
      if (statusText !== "") {
        throw new Error(`Export failed with status: ${statusText}`);
      }
      return (await fs.readFile(exportPath).catch(() => Buffer.alloc(0)))
        .subarray(0, 5).toString();
    }, { timeout: 10_000 }).toBe("%PDF-");
  }, async () => {
    if (!exportRequested) return;
    await expect.poll(() => readPdfWindowState(application)).toEqual({
      created: 1,
      active: 0,
      closed: 1,
    });
    pdfWindowClosed = true;
  });
});

test("the keystroke-to-paint probe catches a controlled main-thread stall above 16 ms", async () => {
  const { application, page } = await launchEditor(path.join(repositoryRoot, "test/fixtures/sample.md"));
  try {
    const editor = page.getByTestId("editor").locator(".cm-content");
    await expect(editor).toBeVisible();
    await installKeystrokePaintProbe(page);
    await page.evaluate((stallMs) => {
      document.addEventListener("keydown", (event) => {
        if (event.key.length !== 1) return;
        const until = performance.now() + stallMs;
        while (performance.now() < until) {
          // Controlled main-thread stall to prove the <16 ms gate rejects slow frames.
        }
      }, true);
    }, CONTROLLED_STALL_MS);

    await editor.click();
    await page.keyboard.press(DOCUMENT_START);

    let typedPrefix = "";
    const paintSamples: number[] = [];
    for (let index = 0; index < CONTROLLED_STALL_SAMPLES; index += 1) {
      const ch = String(index);
      typedPrefix += ch;
      const sample = await measureKeystroke(page, typedPrefix, ch);
      expect(sample.domMs).toBeGreaterThanOrEqual(16);
      expect(sample.paintMs).toBeGreaterThanOrEqual(16);
      paintSamples.push(sample.paintMs);
    }
    console.log(
      `AC-R6-05 controlled stall (>${String(CONTROLLED_STALL_MS)} ms): ` +
      `n=${String(paintSamples.length)} p95=${percentile95(paintSamples).toFixed(1)} ms`,
    );
    expect(percentile95(paintSamples)).toBeGreaterThanOrEqual(16);
  } finally {
    await closeEditor(application, page);
  }
});

test("PDF export returns a valid multi-page document", {
  tag: "@AC-R6-03",
  annotation: { type: "AC-R6-03" },
}, async () => {
  const { application, page } = await launchEditor();
  try {
    await expect(page.getByTestId("editor")).toBeVisible();
    const modulePath = path.join(repositoryRoot, "dist/main/export/pdf.js");
    const result = await application.evaluate(async (_, pdfModulePath) => {
      const createRequire = process.getBuiltinModule("node:module").createRequire;
      const load = createRequire(pdfModulePath);
      const pdfModule = load(pdfModulePath) as {
        createPdfBytes(request: unknown): Promise<Uint8Array>;
      };
      const pages = Array.from({ length: 3 }, (_, index) =>
        `<section style="break-after: page"><h1>Page ${String(index + 1)}</h1>` +
        `<p>${"export content ".repeat(200)}</p></section>`).join("");
      const bytes = await pdfModule.createPdfBytes({
        html: `<!doctype html><html><head></head><body>${pages}</body></html>`,
        pageSize: "A4",
        margins: { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 },
        printBackground: true,
      });
      const text = Buffer.from(bytes).toString("latin1");
      return {
        header: text.slice(0, 5),
        pageCount: text.match(/\/Type\s*\/Page\b/g)?.length ?? 0,
      };
    }, modulePath);

    expect(result.header).toBe("%PDF-");
    expect(result.pageCount).toBeGreaterThan(1);
  } finally {
    await application.close();
  }
});

test("PDF export handles HTML larger than a data URL may carry", {
  tag: "@AC-R6-03",
  annotation: { type: "AC-R6-03" },
}, async () => {
  const { application, page } = await launchEditor();
  try {
    await expect(page.getByTestId("editor")).toBeVisible();
    const modulePath = path.join(repositoryRoot, "dist/main/export/pdf.js");
    const result = await application.evaluate(async (_, pdfModulePath) => {
      const createRequire = process.getBuiltinModule("node:module").createRequire;
      const load = createRequire(pdfModulePath);
      const pdfModule = load(pdfModulePath) as {
        createPdfBytes(request: unknown): Promise<Uint8Array>;
      };
      const comment = "章".repeat(300_000);
      const bytes = await pdfModule.createPdfBytes({
        html: `<!doctype html><html><head></head><body><!--${comment}--><p>Large</p></body></html>`,
        pageSize: "A4",
        margins: { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 },
        printBackground: true,
      });
      const text = Buffer.from(bytes).toString("latin1");
      return {
        header: text.slice(0, 5),
        pageCount: text.match(/\/Type\s*\/Page\b/g)?.length ?? 0,
      };
    }, modulePath);

    expect(result.header).toBe("%PDF-");
    expect(result.pageCount).toBeGreaterThan(0);
  } finally {
    await application.close();
  }
});
