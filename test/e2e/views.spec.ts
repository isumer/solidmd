import path from "node:path";

import { expect, test } from "@playwright/test";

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

interface ResizeTraceWindow extends Window {
  resizeTrace?: {
    sample: (frame: number | null) => void;
    finish: () => unknown;
  };
}

async function startResizeTrace(
  preview: import("@playwright/test").Locator,
): Promise<PreviewPosition> {
  return preview.evaluate((element) => {
    const blocks = [...element.querySelectorAll<HTMLElement>(".preview-block")];
    const top = element.getBoundingClientRect().top;
    const anchorIndex = blocks.findIndex((block) => block.getBoundingClientRect().bottom > top);
    const positionOf = (block: HTMLElement | undefined): PreviewPosition => ({
      blockId: block?.dataset["blockId"] ?? "",
      line: block?.dataset["line"] ?? "",
    });
    const expected = positionOf(blocks[anchorIndex]);
    let mutations = 0;
    let scrolls = 0;
    let lastMutation: number | null = null;
    let lastScroll: number | null = null;
    let firstResize: number | null = null;
    const recordMutations = (records: MutationRecord[]): void => {
      if (records.length === 0) return;
      mutations += records.length;
      lastMutation = performance.now();
    };
    const observer = new MutationObserver(recordMutations);
    observer.observe(element, { childList: true, subtree: true, characterData: true });
    const onScroll = (): void => {
      scrolls += 1;
      lastScroll = performance.now();
    };
    const onResize = (): void => { firstResize = performance.now(); };
    element.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize, { once: true });
    const snapshot = (index: number, frame: number | null, viewport: DOMRect) => {
      const block = blocks[index];
      const rect = block?.getBoundingClientRect();
      recordMutations(observer.takeRecords());
      return {
        frame,
        observedAt: performance.now(),
        position: positionOf(block),
        scrollTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        hostWidth: viewport.width,
        offset: rect === undefined ? null : rect.top - viewport.top,
        anchorHeight: rect?.height ?? null,
        mutations,
        lastMutation,
        scrolls,
        lastScroll,
      };
    };
    const baseline = snapshot(anchorIndex, null, element.getBoundingClientRect());
    let previous = baseline;
    let transition: unknown = null;
    (window as ResizeTraceWindow).resizeTrace = {
      sample(frame) {
        if (transition !== null || anchorIndex < 0) return;
        const viewport = element.getBoundingClientRect();
        let index = anchorIndex;
        // Check the original anchor and a bounded neighborhood using the
        // existing block list. Avoid rescanning the document on resize frames.
        const limit = 12;
        while (index > 0 && anchorIndex - index < limit &&
          blocks[index - 1]!.getBoundingClientRect().bottom > viewport.top) {
          index -= 1;
        }
        while (index < blocks.length && index - anchorIndex < limit &&
          blocks[index]!.getBoundingClientRect().bottom <= viewport.top) {
          index += 1;
        }
        const current = snapshot(index, frame, viewport);
        if (index !== anchorIndex || current.position.blockId !== expected.blockId ||
          current.position.line !== expected.line) {
          transition = { previous, current, neighborhoodLimitReached: Math.abs(index - anchorIndex) >= limit };
        }
        previous = current;
      },
      finish() {
        observer.disconnect();
        element.removeEventListener("scroll", onScroll);
        window.removeEventListener("resize", onResize);
        const events = performance.getEntriesByType("mark")
          .filter(({ name }) => name.startsWith("resize-trace-"))
          .map(({ name, startTime }) => ({ name, startTime }));
        const controller = (globalThis as { __viewResizeDebug?: unknown }).__viewResizeDebug ?? null;
        return { expected, baseline, firstResize, transition, events, controller };
      },
    };
    return expected;
  });
}

async function positionDuringResizeSettle(
  preview: import("@playwright/test").Locator,
  expected: PreviewPosition,
): Promise<{ readonly changed: boolean; readonly final: PreviewPosition }> {
  return preview.evaluate(async (element, expectedPosition) => {
    const trace = (window as ResizeTraceWindow).resizeTrace;
    const read = (): PreviewPosition => {
      const top = element.getBoundingClientRect().top;
      const block = [...element.querySelectorAll<HTMLElement>(".preview-block")]
        .find((candidate) => candidate.getBoundingClientRect().bottom > top);
      return { blockId: block?.dataset["blockId"] ?? "", line: block?.dataset["line"] ?? "" };
    };
    const startedAt = performance.now();
    let changed = false;
    let final = read();
    trace?.sample(null);
    while (performance.now() - startedAt < 750) {
      const frame = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      final = read();
      trace?.sample(frame);
      changed ||= final.blockId !== expectedPosition.blockId || final.line !== expectedPosition.line;
    }
    return { changed, final };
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
): Promise<void> {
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
  expect(p95).toBeLessThan(100);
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
  test.setTimeout(60_000);
  const { application, page } = await launchEditor(resizeFixturePath);
  try {
    const preview = page.getByTestId("preview");
    await expect.poll(() => preview.getAttribute("data-render-complete"), {
      timeout: 30_000,
    }).toBe("true");
    await preview.evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
    const topBlock = await startResizeTrace(preview);
    const [measurements] = await Promise.all([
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
            (window as ResizeTraceWindow).resizeTrace?.sample(now);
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
        await new Promise<void>((resolve) => {
          let count = 0;
          const timer = setInterval(() => {
            editorWindow?.setSize(count % 2 === 0 ? 1_100 : 1_200, 800);
            count += 1;
            if (count === 120) {
              clearInterval(timer);
              resolve();
            }
          }, 16);
        });
      }),
    ]);
    const p95 = measurements.frames[Math.ceil(measurements.frames.length * 0.95) - 1] ?? Infinity;
    console.log(`resize frame distribution: p95 ${p95.toFixed(2)} ms`);
    expect(p95).toBeLessThanOrEqual(32);
    expect(measurements.longTasks).toBe(0);
    const settled = await positionDuringResizeSettle(preview, topBlock);
    console.log(`AC-R2-05 settled: ${JSON.stringify(settled)}`);
    expect(settled.changed).toBe(false);
    expect(settled.final).toEqual(topBlock);
  } finally {
    const trace: unknown = await page.evaluate(() =>
      (window as ResizeTraceWindow).resizeTrace?.finish()).catch(() => undefined);
    console.log(`AC-R2-05 resize trace: ${JSON.stringify(trace)}`);
    await closeEditor(application, page);
  }
});

test("AC-R2-06: full screen and focus transitions keep input below 100 milliseconds", async () => {
  test.setTimeout(60_000);
  const { application, page } = await launchEditor(resizeFixturePath);
  try {
    await clickMenuItem(application, "view-full-screen");
    await expect.poll(() => nativeFullScreen(application)).toBe(true);
    await measureInputAfterTransition(page, "enter full screen");
    await clickMenuItem(application, "view-full-screen");
    await expect.poll(() => nativeFullScreen(application)).toBe(false);
    await measureInputAfterTransition(page, "leave full screen");
    await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+F`);
    await expect.poll(() => nativeFullScreen(application)).toBe(true);
    await measureInputAfterTransition(page, "enter focus mode");
    await page.keyboard.press("Escape");
    await expect.poll(() => nativeFullScreen(application)).toBe(false);
    await measureInputAfterTransition(page, "leave focus mode");
  } finally {
    await closeEditor(application, page);
  }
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
