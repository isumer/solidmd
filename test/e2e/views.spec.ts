import path from "node:path";

import { expect, test } from "@playwright/test";

import { expectWithinBudget } from "./budget";
import { startResizeTrace } from "./resizeTrace";
import {
  clickMenuItem,
  closeEditor,
  DOCUMENT_END,
  DOCUMENT_START,
  fixturePath,
  launchEditor,
  PRIMARY_MODIFIER,
  removeProfileDirectory,
  repositoryRoot,
} from "./helpers";

const largeFixturePath = path.join(repositoryRoot, "test/fixtures/big/large-50kb.md");
const resizeFixturePath = path.join(repositoryRoot, "test/fixtures/big/large-500kb.md");

interface PreviewPosition {
  readonly blockId: string;
  readonly line: string;
}

async function previewPosition(
  preview: import("@playwright/test").Locator,
): Promise<PreviewPosition> {
  return preview.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const findVisibleBlock = (): HTMLElement | null => {
      const sections = element.querySelectorAll<HTMLElement>(".preview-section");
      if (sections.length > 0) {
        for (const section of sections) {
          if (section.getBoundingClientRect().bottom <= top) continue;
          for (const page of section.querySelectorAll<HTMLElement>(".preview-page")) {
            if (page.getBoundingClientRect().bottom <= top) continue;
            for (const block of page.querySelectorAll<HTMLElement>(".preview-block")) {
              if (block.getBoundingClientRect().bottom > top) return block;
            }
          }
        }
        return null;
      }
      return [...element.querySelectorAll<HTMLElement>(".preview-block")]
        .find((candidate) => candidate.getBoundingClientRect().bottom > top) ?? null;
    };
    const block = findVisibleBlock();
    return { blockId: block?.dataset["blockId"] ?? "", line: block?.dataset["line"] ?? "" };
  });
}

async function positionDuringResizeSettle(
  preview: import("@playwright/test").Locator,
  expected: PreviewPosition,
) {
  return preview.evaluate(async (element, expectedPosition) => {
    const read = () => {
      const bounds = element.getBoundingClientRect();
      const top = bounds.top;
      const findVisibleBlock = (): HTMLElement | null => {
        const sections = element.querySelectorAll<HTMLElement>(".preview-section");
        if (sections.length > 0) {
          for (const section of sections) {
            if (section.getBoundingClientRect().bottom <= top) continue;
            for (const page of section.querySelectorAll<HTMLElement>(".preview-page")) {
              if (page.getBoundingClientRect().bottom <= top) continue;
              for (const block of page.querySelectorAll<HTMLElement>(".preview-block")) {
                if (block.getBoundingClientRect().bottom > top) return block;
              }
            }
          }
          return null;
        }
        return [...element.querySelectorAll<HTMLElement>(".preview-block")]
          .find((candidate) => candidate.getBoundingClientRect().bottom > top) ?? null;
      };
      const block = findVisibleBlock();
      return {
        blockId: block?.dataset["blockId"] ?? "",
        line: block?.dataset["line"] ?? "",
        width: bounds.width,
      };
    };
    const startedAt = performance.now();
    let changed = false;
    const initial = read();
    let final = initial;
    let firstDeviation: { elapsedMs: number; sample: typeof initial } | null = null;
    while (performance.now() - startedAt < 750) {
      const frameAt = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      final = read();
      if (!changed && (final.blockId !== expectedPosition.blockId ||
        final.line !== expectedPosition.line)) {
        changed = true;
        firstDeviation = { elapsedMs: frameAt - startedAt, sample: final };
      }
    }
    const { width: finalWidth, ...finalPosition } = final;
    return { changed, final: finalPosition, initial, firstDeviation, finalWidth };
  }, expected);
}

async function nativeFullScreen(
  application: import("@playwright/test").ElectronApplication,
): Promise<boolean> {
  return application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? false);
}

async function visibleEditorLines(
  editor: import("@playwright/test").Locator,
): Promise<string[]> {
  return editor.evaluate((element) => {
    const scroller = element.querySelector(".cm-scroller");
    const viewport = scroller?.getBoundingClientRect();
    if (viewport === undefined) return [];
    return [...element.querySelectorAll(".cm-line")]
      .filter((line) => {
        const bounds = line.getBoundingClientRect();
        return bounds.height > 0 &&
          bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      })
      .map((line) => line.textContent ?? "");
  });
}

async function measureInputAfterTransition(
  page: import("@playwright/test").Page,
  transition: string,
): Promise<string | null> {
  const editor = page.getByTestId("editor").locator(".cm-content");
  const heading = page.getByTestId("preview").locator("h1").first();
  await editor.click();
  await page.keyboard.press(DOCUMENT_START);
  await page.keyboard.press("End");
  for (let index = 0; index < 5; index += 1) {
    const before = await heading.textContent();
    await page.keyboard.type("w");
    await expect.poll(() => heading.textContent()).not.toBe(before);
  }
  const samples: number[] = [];
  for (let index = 0; index < 30; index += 1) {
    const before = await heading.textContent();
    await page.evaluate(() => performance.clearMeasures("preview-latency"));
    await page.keyboard.type(String.fromCharCode(97 + (index % 26)));
    await expect.poll(() => heading.textContent(), { timeout: 10_000 }).not.toBe(before);
    const durations = await page.evaluate(() =>
      performance.getEntriesByName("preview-latency", "measure").map((entry) => entry.duration));
    samples.push(durations.at(-1) ?? Infinity);
  }
  samples.sort((left, right) => left - right);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1] ?? Infinity;
  console.log(`${transition} input distribution: p95 ${p95.toFixed(2)} ms`);
  return p95 < 100 ? null : `${transition} p95 ${p95.toFixed(1)} ms`;
}

test("AC-R2-01: the View menu switches all pane modes", async () => {
  const { application, page } = await launchEditor(largeFixturePath);
  try {
    const editor = page.getByTestId("editor");
    const preview = page.getByTestId("preview");
    const firstLine = await editor.locator(".cm-line").first().textContent();
    await editor.locator(".cm-content").click();
    await page.keyboard.press(DOCUMENT_END);
    await expect.poll(() => editor.locator(".cm-scroller")
      .evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    const activeEditorLine = editor.locator(".cm-activeLine");
    await expect(activeEditorLine).toBeInViewport();
    await preview.evaluate((element) => { element.scrollTop = 120; });
    // CodeMirror virtualises off-screen lines, so compare the visible viewport
    // lines rather than the off-screen buffer around .cm-content.
    const visibleLines = await visibleEditorLines(editor);
    expect(visibleLines.length).toBeGreaterThan(0);
    const activeLine = await editor.locator(".cm-activeLine").textContent();
    const editorScroll = await editor.locator(".cm-scroller")
      .evaluate((element) => element.scrollTop);
    const previewScroll = await preview.evaluate((element) => element.scrollTop);

    await clickMenuItem(application, "view-editor");
    await expect(editor).toBeVisible();
    await expect(preview).toBeHidden();
    await clickMenuItem(application, "view-preview");
    await expect(editor).toBeHidden();
    await expect(preview).toBeVisible();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+1" : "Control+1");

    await expect(editor).toBeVisible();
    await expect(preview).toBeVisible();
    await expect.poll(() => visibleEditorLines(editor)).toEqual(visibleLines);
    await expect(editor.locator(".cm-activeLine")).toHaveText(activeLine ?? "");
    expect(await editor.locator(".cm-scroller").evaluate((element) => element.scrollTop))
      .toBe(editorScroll);
    expect(await preview.evaluate((element) => element.scrollTop)).toBe(previewScroll);
    await page.keyboard.press(DOCUMENT_START);
    await expect(editor.locator(".cm-content")).toContainText(firstLine ?? "");
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R2-02: the divider persists and resets", async () => {
  const first = await launchEditor(fixturePath);
  let restarted: Awaited<ReturnType<typeof launchEditor>> | null = null;
  try {
    const workspace = first.page.locator("#workspace");
    const divider = first.page.getByTestId("divider");
    const bounds = await workspace.boundingBox();
    const sidebar = await first.page.locator("#workspace-sidebar").boundingBox();
    if (bounds === null || sidebar === null) throw new Error("Workspace has no bounds");
    const target = sidebar.x + sidebar.width + (bounds.width - sidebar.width) * 0.3;
    await divider.hover();
    await first.page.mouse.down();
    await first.page.mouse.move(target, bounds.y + 100);
    await first.page.mouse.up();

    await expect.poll(() => workspace.evaluate((element) =>
      element.style.getPropertyValue("--editor-share"))).toBe("30%");
    const placed = await divider.boundingBox();
    if (placed === null) throw new Error("Divider has no bounds");
    expect(Math.abs(placed.x + placed.width / 2 - target)).toBeLessThan(5);
    const pane = bounds.width - sidebar.width;
    const dragged = await first.page.getByTestId("editor").boundingBox();
    if (dragged === null) throw new Error("Editor has no bounds");
    expect(Math.abs(dragged.width - pane * 0.3)).toBeLessThan(8);
    await first.application.close();
    restarted = await launchEditor(fixturePath, first.userDataDir);
    const restoredWorkspace = restarted.page.locator("#workspace");
    const restoredDivider = restarted.page.getByTestId("divider");
    await expect.poll(() => restoredWorkspace.evaluate((element) =>
      element.style.getPropertyValue("--editor-share"))).toBe("30%");
    await restoredDivider.dblclick();
    await expect.poll(() => restoredWorkspace.evaluate((element) =>
      element.style.getPropertyValue("--editor-share"))).toBe("50%");
  } finally {
    if (restarted === null) {
      await first.application.close().catch(() => undefined);
      await removeProfileDirectory(first.userDataDir);
    } else {
      await closeEditor(restarted.application, restarted.page);
    }
  }
});

test("AC-R2-03: Full Screen uses the operating system state", async () => {
  const { application, page } = await launchEditor(fixturePath);
  try {
    await clickMenuItem(application, "view-full-screen");
    await expect.poll(() => application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? false)).toBe(true);
    await clickMenuItem(application, "view-full-screen");
    await expect.poll(() => application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.isFullScreen() ?? true)).toBe(false);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R2-04: focus mode hides chrome and Escape restores each view mode", async () => {
  const { application, page } = await launchEditor(fixturePath);
  try {
    const modes = ["view-split", "view-editor", "view-preview"] as const;
    for (const mode of modes) {
      await clickMenuItem(application, mode);
      const priorMode = await page.locator("#workspace").getAttribute("data-view-mode");
      await page.locator("#workspace").click({ position: { x: 500, y: 100 } });
      await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+F`);
      await expect(page.getByTestId("tabs")).toBeHidden();
      await expect(page.getByRole("complementary", { name: "Workspace" })).toBeHidden();
      await expect(page.getByTestId("status")).toBeHidden();
      await expect.poll(() => nativeFullScreen(application)).toBe(true);

      await page.keyboard.press("Escape");

      await expect.poll(() => nativeFullScreen(application)).toBe(false);
      await expect(page.getByTestId("tabs")).toBeVisible();
      await expect(page.getByRole("complementary", { name: "Workspace" })).toBeVisible();
      await expect(page.getByTestId("status")).toBeVisible();
      await expect(page.locator("#workspace")).toHaveAttribute("data-view-mode", priorMode ?? "");
    }
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R2-05: continuous resize preserves the preview block and frame budget", async () => {
  test.setTimeout(120_000);
  await expectWithinBudget("AC-R2-05 resize", async () => {
    const { application, page } = await launchEditor(resizeFixturePath);
    let stopTrace: (() => Promise<void>) | undefined;
    try {
      const preview = page.getByTestId("preview");
      await expect.poll(() => preview.getAttribute("data-render-complete"), {
        timeout: 30_000,
      }).toBe("true");
      await preview.evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
      const topBlock = await previewPosition(preview);
      const trace = await page.evaluateHandle(startResizeTrace, 512);
      stopTrace = async () => {
        try {
          await trace.evaluate(({ stop }) => stop());
        } finally {
          await trace.dispose();
        }
      };
      const [measurements, nativeResize] = await Promise.all([
        page.evaluate(async () => {
          const frames: number[] = [];
          const longTaskStarts: number[] = [];
          const observer = new PerformanceObserver((list) => {
            longTaskStarts.push(...list.getEntries().map((entry) => entry.startTime));
          });
          observer.observe({ type: "longtask" });
          const windowStart = performance.now();
          let previous = windowStart;
          for (let index = 0; index < 120; index += 1) {
            await new Promise<void>((resolve) => requestAnimationFrame((now) => {
              frames.push(now - previous);
              previous = now;
              resolve();
            }));
          }
          const windowEnd = performance.now();
          longTaskStarts.push(...observer.takeRecords().map((entry) => entry.startTime));
          observer.disconnect();
          return {
            frames: frames.sort((left, right) => left - right),
            longTasks: longTaskStarts.filter((start) =>
              start >= windowStart && start <= windowEnd).length,
          };
        }),
        application.evaluate(async ({ BrowserWindow }) => {
          const editorWindow = BrowserWindow.getAllWindows()[0];
          const { performance } = process.getBuiltinModule("node:perf_hooks");
          const requests: number[] = [];
          await new Promise<void>((resolve) => {
            let count = 0;
            const timer = setInterval(() => {
              requests.push(performance.now());
              editorWindow?.setSize(count % 2 === 0 ? 1_100 : 1_200, 800);
              count += 1;
              if (count === 120) {
                clearInterval(timer);
                resolve();
              }
            }, 16);
          });
          return { timeOrigin: performance.timeOrigin, requests };
        }),
      ]);
      const p95 = measurements.frames[Math.ceil(measurements.frames.length * 0.95) - 1] ?? Infinity;
      console.log(`resize frame distribution: p95 ${p95.toFixed(2)} ms`);
      const settled = await positionDuringResizeSettle(preview, topBlock);
      const probe = await trace.evaluate(({ read }) => read());
      // Compare main timeOrigin + request with renderer timeOrigin + startedAt + elapsedMs.
      console.log("R2 diagnostic", JSON.stringify({ settled, probe, nativeResize }));
      const failed = settled.changed || settled.final.blockId !== topBlock.blockId ||
        settled.final.line !== topBlock.line;
      const details = failed
        ? `Resize settle samples: ${JSON.stringify({ expected: topBlock, ...settled })}`
        : undefined;
      expect(settled.changed, details).toBe(false);
      expect(settled.final, details).toEqual(topBlock);
      return p95 <= 32 && measurements.longTasks === 0
        ? null
        : `frame p95 ${p95.toFixed(1)} ms, long tasks ${String(measurements.longTasks)}`;
    } finally {
      try {
        await stopTrace?.();
      } finally {
        await closeEditor(application, page);
      }
    }
  });
});

test("AC-R2-06: full screen and focus transitions keep input below 100 milliseconds", async () => {
  test.setTimeout(120_000);
  await expectWithinBudget("AC-R2-06 input after transitions", async () => {
    const { application, page } = await launchEditor(resizeFixturePath);
    try {
      await clickMenuItem(application, "view-full-screen");
      await expect.poll(() => nativeFullScreen(application)).toBe(true);
      const overruns = [await measureInputAfterTransition(page, "enter full screen")];
      await clickMenuItem(application, "view-full-screen");
      await expect.poll(() => nativeFullScreen(application)).toBe(false);
      overruns.push(await measureInputAfterTransition(page, "leave full screen"));
      await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+F`);
      await expect.poll(() => nativeFullScreen(application)).toBe(true);
      overruns.push(await measureInputAfterTransition(page, "enter focus mode"));
      await page.keyboard.press("Escape");
      await expect.poll(() => nativeFullScreen(application)).toBe(false);
      overruns.push(await measureInputAfterTransition(page, "leave focus mode"));
      return overruns.filter((overrun) => overrun !== null).join("; ") || null;
    } finally {
      await closeEditor(application, page);
    }
  });
});

test("AC-R2-07: a wide preview keeps a 900 pixel text column", async () => {
  const { application, page } = await launchEditor(fixturePath);
  try {
    await clickMenuItem(application, "view-preview");
    await application.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.setSize(1_400, 800));

    await expect.poll(() => page.locator(".preview-document").evaluate((element) =>
      Math.round(element.getBoundingClientRect().width))).toBe(900);
  } finally {
    await closeEditor(application, page);
  }
});

test("AC-R2-08: view modes add no toolbar row", async () => {
  const { application, page } = await launchEditor(fixturePath);
  try {
    await expect.poll(() => application.evaluate(({ Menu }) =>
      Boolean(Menu.getApplicationMenu()?.getMenuItemById("view-editor")))).toBe(true);
    await expect(page.locator("body > #tabs + #workspace")).toHaveCount(1);
    await expect(page.locator("[role=toolbar]")).toHaveCount(0);
  } finally {
    await closeEditor(application, page);
  }
});
