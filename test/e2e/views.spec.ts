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

interface SyncedClock {
  readonly mainOrigin: number;
  readonly pingRttMs: number;
  readonly rendererOffset: number;
}

interface TimelineEvent {
  readonly detail: string;
  readonly src: string;
  readonly t: number;
}

interface PaneSnapshot {
  readonly blockBottomOffset: number | null;
  readonly blockId: string;
  readonly blockOffset: number | null;
  readonly cssEditorWidth: string;
  readonly cssPreviewWidth: string;
  readonly editorWidth: number;
  readonly innerWidth: number;
  readonly line: string;
  readonly previewWidth: number;
  readonly scrollTop: number;
  readonly stablePaneWidths: string;
}

interface SettleTraceResult {
  readonly changed: boolean;
  readonly changedCount: number;
  readonly final: PreviewPosition;
  readonly finalFrame: { readonly frame: number; readonly snapshot: PaneSnapshot; readonly t: number } | null;
  readonly firstChangedFrame: { readonly frame: number; readonly snapshot: PaneSnapshot; readonly t: number } | null;
  readonly firstFrame: { readonly frame: number; readonly snapshot: PaneSnapshot; readonly t: number } | null;
}

async function syncMonotonicClock(
  application: import("@playwright/test").ElectronApplication,
  page: import("@playwright/test").Page,
): Promise<SyncedClock> {
  const mainBefore = await application.evaluate(() => performance.now());
  const rendererNow = await page.evaluate(() => performance.now());
  const mainAfter = await application.evaluate(() => performance.now());
  const mainMid = (mainBefore + mainAfter) / 2;
  return {
    mainOrigin: mainMid,
    pingRttMs: mainAfter - mainBefore,
    rendererOffset: mainMid - rendererNow,
  };
}

function formatSnapshot(snapshot: PaneSnapshot): string {
  const offset = snapshot.blockOffset === null ? "null" : snapshot.blockOffset.toFixed(2);
  const bottom = snapshot.blockBottomOffset === null ? "null" : snapshot.blockBottomOffset.toFixed(2);
  return `innerW=${String(snapshot.innerWidth)} edW=${snapshot.editorWidth.toFixed(2)} ` +
    `pvW=${snapshot.previewWidth.toFixed(2)} stable=${snapshot.stablePaneWidths || "none"} ` +
    `cssEd=${snapshot.cssEditorWidth || "none"} cssPv=${snapshot.cssPreviewWidth || "none"} ` +
    `scrollTop=${snapshot.scrollTop.toFixed(2)} block=${snapshot.blockId}@L${snapshot.line} ` +
    `off=${offset} bot=${bottom}`;
}

async function previewPosition(
  preview: import("@playwright/test").Locator,
): Promise<PreviewPosition> {
  return preview.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const block = [...element.querySelectorAll<HTMLElement>(".preview-block")]
      .find((candidate) => candidate.getBoundingClientRect().bottom > top);
    return { blockId: block?.dataset["blockId"] ?? "", line: block?.dataset["line"] ?? "" };
  });
}

async function positionDuringResizeSettle(
  preview: import("@playwright/test").Locator,
  expected: PreviewPosition,
  clock: SyncedClock,
): Promise<SettleTraceResult> {
  return preview.evaluate(async (element, args) => {
    const traceState = window as unknown as { __r205SettleStarted?: boolean };
    traceState.__r205SettleStarted = true;
    const relNow = (): number => (performance.now() + args.clock.rendererOffset) - args.clock.mainOrigin;
    const read = (): PreviewPosition => {
      const top = element.getBoundingClientRect().top;
      const block = [...element.querySelectorAll<HTMLElement>(".preview-block")]
        .find((candidate) => candidate.getBoundingClientRect().bottom > top);
      return { blockId: block?.dataset["blockId"] ?? "", line: block?.dataset["line"] ?? "" };
    };
    const readSnapshot = (): PaneSnapshot => {
      const workspace = document.querySelector<HTMLElement>("#workspace");
      const editor = document.querySelector<HTMLElement>("#editor");
      const previewRect = element.getBoundingClientRect();
      const block = [...element.querySelectorAll<HTMLElement>(".preview-block")]
        .find((candidate) => candidate.getBoundingClientRect().bottom > previewRect.top);
      const blockRect = block?.getBoundingClientRect();
      return {
        blockBottomOffset: blockRect === undefined ? null : blockRect.bottom - previewRect.top,
        blockId: block?.dataset["blockId"] ?? "",
        blockOffset: blockRect === undefined ? null : blockRect.top - previewRect.top,
        cssEditorWidth: workspace?.style.getPropertyValue("--editor-resize-width") ?? "",
        cssPreviewWidth: workspace?.style.getPropertyValue("--preview-resize-width") ?? "",
        editorWidth: editor?.getBoundingClientRect().width ?? 0,
        innerWidth: window.innerWidth,
        line: block?.dataset["line"] ?? "",
        previewWidth: previewRect.width,
        scrollTop: element.scrollTop,
        stablePaneWidths: workspace?.dataset["stablePaneWidths"] ?? "",
      };
    };
    const startedAt = performance.now();
    let changed = false;
    let changedCount = 0;
    let final = read();
    let frameIndex = 0;
    let firstFrame: SettleTraceResult["firstFrame"] = null;
    let firstChangedFrame: SettleTraceResult["firstChangedFrame"] = null;
    let finalFrame: SettleTraceResult["finalFrame"] = null;
    while (performance.now() - startedAt < 750) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const frameT = relNow();
      final = read();
      const frameChanged = final.blockId !== args.expected.blockId ||
        final.line !== args.expected.line;
      if (frameIndex === 0) {
        firstFrame = { frame: frameIndex, snapshot: readSnapshot(), t: frameT };
      }
      if (frameChanged) {
        changedCount += 1;
        if (firstChangedFrame === null) {
          firstChangedFrame = { frame: frameIndex, snapshot: readSnapshot(), t: frameT };
        }
      }
      changed ||= frameChanged;
      frameIndex += 1;
    }
    finalFrame = { frame: Math.max(0, frameIndex - 1), snapshot: readSnapshot(), t: relNow() };
    return { changed, changedCount, final, finalFrame, firstChangedFrame, firstFrame };
  }, { clock, expected });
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
  const r201Log: string[] = [];
  const captureFocusState = async (label: string): Promise<void> => {
    const info = await page.evaluate(() => {
      const active = document.activeElement;
      const activeDesc = active === null
        ? "null"
        : `${active.tagName}#${active.id}.${typeof active.className === "string" ? active.className : ""}`;
      const scroller = document.querySelector<HTMLElement>("#editor .cm-scroller");
      const previewElement = document.querySelector<HTMLElement>("#preview");
      const viewport = scroller?.getBoundingClientRect();
      const firstVis = viewport === undefined
        ? ""
        : ([...document.querySelectorAll("#editor .cm-line")]
          .find((line) => {
            const bounds = line.getBoundingClientRect();
            return bounds.height > 0 && bounds.bottom > viewport.top && bounds.top < viewport.bottom;
          })?.textContent ?? "").slice(0, 48);
      return {
        activeDesc,
        editorScrollTop: scroller?.scrollTop ?? -1,
        firstVis,
        previewScrollTop: previewElement?.scrollTop ?? -1,
        t: Number(performance.now().toFixed(2)),
      };
    });
    r201Log.push(
      `t=${String(info.t)}ms ${label}: active=${info.activeDesc} ` +
      `edScroll=${String(info.editorScrollTop)} pvScroll=${String(info.previewScrollTop)} ` +
      `firstVis=${JSON.stringify(info.firstVis)}`,
    );
  };
  try {
    await page.evaluate(() => {
      const events: string[] = [];
      (window as unknown as { __r201Events?: string[] }).__r201Events = events;
      const describe = (node: EventTarget | null): string => {
        if (!(node instanceof Element)) return String(node);
        return `${node.tagName}#${node.id}.${typeof node.className === "string" ? node.className : ""}`;
      };
      document.addEventListener("keydown", (event) => {
        if (event.key === "Home" || event.key === "ArrowUp" || event.key === "1") {
          const scroller = document.querySelector<HTMLElement>("#editor .cm-scroller");
          events.push(
            `t=${performance.now().toFixed(2)}ms doc:keydown key=${event.key} ` +
            `ctrl=${String(event.ctrlKey)} meta=${String(event.metaKey)} ` +
            `target=${describe(event.target)} active=${describe(document.activeElement)} ` +
            `edScroll=${String(scroller?.scrollTop ?? -1)}`,
          );
        }
      }, true);
      const scroller = document.querySelector<HTMLElement>("#editor .cm-scroller");
      scroller?.addEventListener("scroll", () => {
        if (events.length < 40) {
          events.push(
            `t=${performance.now().toFixed(2)}ms cm:scroll edScroll=${String(scroller.scrollTop)} ` +
            `active=${describe(document.activeElement)}`,
          );
        }
      }, { passive: true });
    });
    const editor = page.getByTestId("editor");
    const preview = page.getByTestId("preview");
    const firstLine = await editor.locator(".cm-line").first().textContent();
    await editor.locator(".cm-content").click();
    await page.keyboard.press(DOCUMENT_END);
    await preview.evaluate((element) => { element.scrollTop = 120; });
    await captureFocusState("after-doc-end");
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
    await captureFocusState("after-view-editor");
    await clickMenuItem(application, "view-preview");
    await expect(editor).toBeHidden();
    await expect(preview).toBeVisible();
    await captureFocusState("after-view-preview");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+1" : "Control+1");

    await expect(editor).toBeVisible();
    await expect(preview).toBeVisible();
    await captureFocusState("after-mod-1");
    await expect.poll(() => visibleEditorLines(editor)).toEqual(visibleLines);
    await expect(editor.locator(".cm-activeLine")).toHaveText(activeLine ?? "");
    expect(await editor.locator(".cm-scroller").evaluate((element) => element.scrollTop))
      .toBe(editorScroll);
    expect(await preview.evaluate((element) => element.scrollTop)).toBe(previewScroll);
    await captureFocusState("before-doc-start");
    await page.keyboard.press(DOCUMENT_START);
    await expect(editor.locator(".cm-content")).toContainText(firstLine ?? "");
  } finally {
    await captureFocusState("finally").catch(() => undefined);
    const domEvents = await page.evaluate(() =>
      (window as unknown as { __r201Events?: string[] }).__r201Events ?? [])
      .catch(() => [] as string[]);
    console.log(`[AC-R2-01 diag] snapshots:\n  ${r201Log.join("\n  ")}`);
    console.log(`[AC-R2-01 diag] events (${String(domEvents.length)}):\n  ${domEvents.join("\n  ")}`);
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
  const clock = await syncMonotonicClock(application, page);
  const testEvents: TimelineEvent[] = [];
  const pushTestEvent = async (detail: string): Promise<void> => {
    const t = await application.evaluate((_, origin) => performance.now() - origin, clock.mainOrigin)
      .catch(() => -1);
    testEvents.push({ detail, src: "test", t });
  };
  try {
    await application.evaluate(({ BrowserWindow }, origin) => {
      const store = globalThis as typeof globalThis & { __r204MainEvents?: TimelineEvent[] };
      const events: TimelineEvent[] = [];
      store.__r204MainEvents = events;
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return;
      const origSetFullScreen = win.setFullScreen.bind(win);
      win.setFullScreen = ((flag: boolean) => {
        events.push({
          detail: `arg=${String(flag)} isFullScreenBefore=${String(win.isFullScreen())}`,
          src: "main:setFullScreen",
          t: performance.now() - origin,
        });
        origSetFullScreen(flag);
      }) as typeof win.setFullScreen;
      win.on("enter-full-screen", () => {
        events.push({
          detail: `isFullScreen=${String(win.isFullScreen())}`,
          src: "main:enter-full-screen",
          t: performance.now() - origin,
        });
      });
      win.on("leave-full-screen", () => {
        events.push({
          detail: `isFullScreen=${String(win.isFullScreen())}`,
          src: "main:leave-full-screen",
          t: performance.now() - origin,
        });
      });
    }, clock.mainOrigin);
    await page.evaluate((syncedClock) => {
      const store = window as unknown as { __r204RendererEvents?: TimelineEvent[] };
      const events: TimelineEvent[] = [];
      store.__r204RendererEvents = events;
      const relNow = (): number =>
        (performance.now() + syncedClock.rendererOffset) - syncedClock.mainOrigin;
      const observer = new MutationObserver(() => {
        events.push({
          detail: `focusMode=${String(document.body.classList.contains("focus-mode"))}`,
          src: "renderer:body-class",
          t: relNow(),
        });
      });
      observer.observe(document.body, { attributeFilter: ["class"], attributes: true });
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" || event.key.toLowerCase() === "f") {
          events.push({
            detail: `key=${event.key} focusMode=${String(document.body.classList.contains("focus-mode"))}`,
            src: "renderer:keydown",
            t: relNow(),
          });
        }
      }, true);
    }, clock);
    const modes = ["view-split", "view-editor", "view-preview"] as const;
    for (const mode of modes) {
      await pushTestEvent(`start mode=${mode}`);
      await clickMenuItem(application, mode);
      const priorMode = await page.locator("#workspace").getAttribute("data-view-mode");
      await page.locator("#workspace").click({ position: { x: 500, y: 100 } });
      await pushTestEvent(`press focus shortcut mode=${mode}`);
      await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+F`);
      await expect(page.getByTestId("tabs")).toBeHidden();
      await expect(page.getByRole("complementary", { name: "Workspace" })).toBeHidden();
      await expect(page.getByTestId("status")).toBeHidden();
      await expect.poll(() => nativeFullScreen(application)).toBe(true);
      await pushTestEvent(`nativeFullScreen=true press Escape mode=${mode}`);

      await page.keyboard.press("Escape");

      await expect.poll(() => nativeFullScreen(application)).toBe(false);
      await pushTestEvent(`nativeFullScreen=false mode=${mode}`);
      await expect(page.getByTestId("tabs")).toBeVisible();
      await expect(page.getByRole("complementary", { name: "Workspace" })).toBeVisible();
      await expect(page.getByTestId("status")).toBeVisible();
      await expect(page.locator("#workspace")).toHaveAttribute("data-view-mode", priorMode ?? "");
    }
  } finally {
    const mainEvents = await application.evaluate(() =>
      (globalThis as typeof globalThis & { __r204MainEvents?: TimelineEvent[] })
        .__r204MainEvents ?? [])
      .catch(() => [] as TimelineEvent[]);
    const rendererEvents = await page.evaluate(() =>
      (window as unknown as { __r204RendererEvents?: TimelineEvent[] })
        .__r204RendererEvents ?? [])
      .catch(() => [] as TimelineEvent[]);
    const combined = [...testEvents, ...mainEvents, ...rendererEvents]
      .sort((left, right) => left.t - right.t);
    const lines = combined.map((entry) =>
      `t=${entry.t.toFixed(2)}ms [${entry.src}] ${entry.detail}`);
    console.log(
      `[AC-R2-04 timeline] pingRtt=${clock.pingRttMs.toFixed(2)}ms events=${String(lines.length)}\n` +
      `  ${lines.join("\n  ")}`,
    );
    await closeEditor(application, page);
  }
});

test("AC-R2-05: continuous resize preserves the preview block and frame budget", async () => {
  test.setTimeout(60_000);
  const { application, page } = await launchEditor(resizeFixturePath);
  let clock: SyncedClock | null = null;
  let initialSnapshot: PaneSnapshot | null = null;
  let settleTrace: SettleTraceResult | null = null;
  try {
    const preview = page.getByTestId("preview");
    await expect.poll(() => preview.getAttribute("data-render-complete"), {
      timeout: 30_000,
    }).toBe("true");
    await preview.evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
    const topBlock = await previewPosition(preview);
    clock = await syncMonotonicClock(application, page);
    initialSnapshot = await preview.evaluate((element) => {
      const workspace = document.querySelector<HTMLElement>("#workspace");
      const editor = document.querySelector<HTMLElement>("#editor");
      const previewRect = element.getBoundingClientRect();
      const block = [...element.querySelectorAll<HTMLElement>(".preview-block")]
        .find((candidate) => candidate.getBoundingClientRect().bottom > previewRect.top);
      const blockRect = block?.getBoundingClientRect();
      return {
        blockBottomOffset: blockRect === undefined ? null : blockRect.bottom - previewRect.top,
        blockId: block?.dataset["blockId"] ?? "",
        blockOffset: blockRect === undefined ? null : blockRect.top - previewRect.top,
        cssEditorWidth: workspace?.style.getPropertyValue("--editor-resize-width") ?? "",
        cssPreviewWidth: workspace?.style.getPropertyValue("--preview-resize-width") ?? "",
        editorWidth: editor?.getBoundingClientRect().width ?? 0,
        innerWidth: window.innerWidth,
        line: block?.dataset["line"] ?? "",
        previewWidth: previewRect.width,
        scrollTop: element.scrollTop,
        stablePaneWidths: workspace?.dataset["stablePaneWidths"] ?? "",
      };
    });
    await application.evaluate(({ BrowserWindow }, origin) => {
      const store = globalThis as typeof globalThis & {
        __r205Count?: number;
        __r205MainEvents?: TimelineEvent[];
      };
      const events: TimelineEvent[] = [];
      store.__r205MainEvents = events;
      store.__r205Count = 0;
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return;
      win.on("resize", () => {
        if ((store.__r205Count ?? 0) >= 112) {
          events.push({
            detail: `count=${String(store.__r205Count ?? 0)} size=${JSON.stringify(win.getSize())} ` +
              `content=${JSON.stringify(win.getContentSize())}`,
            src: "main:resize",
            t: performance.now() - origin,
          });
        }
      });
    }, clock.mainOrigin);
    await page.evaluate((syncedClock) => {
      const store = window as unknown as {
        __r205FinishEvents?: TimelineEvent[];
        __r205ResizeTail?: TimelineEvent[];
        __r205SettleStarted?: boolean;
      };
      const resizeTail: TimelineEvent[] = [];
      const finishEvents: TimelineEvent[] = [];
      store.__r205ResizeTail = resizeTail;
      store.__r205FinishEvents = finishEvents;
      store.__r205SettleStarted = false;
      const relNow = (): number =>
        (performance.now() + syncedClock.rendererOffset) - syncedClock.mainOrigin;
      const readSnapshotText = (): string => {
        const workspace = document.querySelector<HTMLElement>("#workspace");
        const editor = document.querySelector<HTMLElement>("#editor");
        const previewEl = document.querySelector<HTMLElement>("#preview");
        if (!previewEl) return "no-preview";
        const previewRect = previewEl.getBoundingClientRect();
        const block = [...previewEl.querySelectorAll<HTMLElement>(".preview-block")]
          .find((candidate) => candidate.getBoundingClientRect().bottom > previewRect.top);
        const blockRect = block?.getBoundingClientRect();
        const off = blockRect === undefined ? "null" : (blockRect.top - previewRect.top).toFixed(2);
        const bot = blockRect === undefined ? "null" : (blockRect.bottom - previewRect.top).toFixed(2);
        return `innerW=${String(window.innerWidth)} edW=${(editor?.getBoundingClientRect().width ?? 0).toFixed(2)} ` +
          `pvW=${previewRect.width.toFixed(2)} stable=${workspace?.dataset["stablePaneWidths"] ?? "none"} ` +
          `cssEd=${workspace?.style.getPropertyValue("--editor-resize-width") ?? "none"} ` +
          `cssPv=${workspace?.style.getPropertyValue("--preview-resize-width") ?? "none"} ` +
          `scrollTop=${previewEl.scrollTop.toFixed(2)} block=${block?.dataset["blockId"] ?? ""}@L${block?.dataset["line"] ?? ""} ` +
          `off=${off} bot=${bot}`;
      };
      window.addEventListener("resize", () => {
        const detail = store.__r205SettleStarted === true
          ? `settle=true ${readSnapshotText()}`
          : `settle=false innerW=${String(window.innerWidth)} innerH=${String(window.innerHeight)}`;
        resizeTail.push({ detail, src: "renderer:resize", t: relNow() });
        if (resizeTail.length > 24) {
          resizeTail.shift();
        }
      });
      const nativeSetTimeout = window.setTimeout;
      window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === 500 && typeof handler === "function") {
          const wrapped = (): void => {
            finishEvents.push({
              detail: readSnapshotText(),
              src: "renderer:finishResize:before",
              t: relNow(),
            });
            (handler as (...cbArgs: unknown[]) => void)(...args);
            finishEvents.push({
              detail: readSnapshotText(),
              src: "renderer:finishResize:after",
              t: relNow(),
            });
          };
          return Reflect.apply(nativeSetTimeout, window, [wrapped, timeout]) as number;
        }
        return Reflect.apply(nativeSetTimeout, window, [handler, timeout, ...args]) as number;
      }) as typeof window.setTimeout;
    }, clock);
    const mainOrigin = clock.mainOrigin;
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
      application.evaluate(async ({ BrowserWindow }, origin) => {
        const store = globalThis as typeof globalThis & {
          __r205Count?: number;
          __r205MainEvents?: TimelineEvent[];
        };
        const editorWindow = BrowserWindow.getAllWindows()[0];
        await new Promise<void>((resolve) => {
          let count = 0;
          const timer = setInterval(() => {
            store.__r205Count = count;
            const width = count % 2 === 0 ? 1_100 : 1_200;
            if (count >= 112) {
              store.__r205MainEvents?.push({
                detail: `count=${String(count)} req=[${String(width)},800] ` +
                  `beforeSize=${JSON.stringify(editorWindow?.getSize() ?? [])}`,
                src: "main:setSize",
                t: performance.now() - origin,
              });
            }
            editorWindow?.setSize(width, 800);
            if (count >= 112) {
              store.__r205MainEvents?.push({
                detail: `count=${String(count)} req=[${String(width)},800] ` +
                  `afterSize=${JSON.stringify(editorWindow?.getSize() ?? [])} ` +
                  `afterContent=${JSON.stringify(editorWindow?.getContentSize() ?? [])}`,
                src: "main:setSize:after",
                t: performance.now() - origin,
              });
            }
            count += 1;
            if (count === 120) {
              clearInterval(timer);
              resolve();
            }
          }, 16);
        });
      }, mainOrigin),
    ]);
    const p95 = measurements.frames[Math.ceil(measurements.frames.length * 0.95) - 1] ?? Infinity;
    console.log(`resize frame distribution: p95 ${p95.toFixed(2)} ms`);
    expect(p95).toBeLessThanOrEqual(32);
    expect(measurements.longTasks).toBe(0);
    const settled = await positionDuringResizeSettle(preview, topBlock, clock);
    settleTrace = settled;
    expect(settled.changed).toBe(false);
    expect(settled.final).toEqual(topBlock);
  } finally {
    const mainEvents = await application.evaluate(() =>
      (globalThis as typeof globalThis & { __r205MainEvents?: TimelineEvent[] })
        .__r205MainEvents ?? [])
      .catch(() => [] as TimelineEvent[]);
    const rendererEvents = await page.evaluate(() => {
      const store = window as unknown as {
        __r205FinishEvents?: TimelineEvent[];
        __r205ResizeTail?: TimelineEvent[];
      };
      return [...(store.__r205ResizeTail ?? []), ...(store.__r205FinishEvents ?? [])];
    }).catch(() => [] as TimelineEvent[]);
    const frameEvents: TimelineEvent[] = [];
    if (settleTrace?.firstFrame !== null && settleTrace?.firstFrame !== undefined) {
      frameEvents.push({
        detail: `frame=${String(settleTrace.firstFrame.frame)} ${formatSnapshot(settleTrace.firstFrame.snapshot)}`,
        src: "settle:first-rAF",
        t: settleTrace.firstFrame.t,
      });
    }
    if (settleTrace?.firstChangedFrame !== null && settleTrace?.firstChangedFrame !== undefined) {
      frameEvents.push({
        detail: `frame=${String(settleTrace.firstChangedFrame.frame)} changedCount=${String(settleTrace.changedCount)} ` +
          formatSnapshot(settleTrace.firstChangedFrame.snapshot),
        src: "settle:first-changed-rAF",
        t: settleTrace.firstChangedFrame.t,
      });
    }
    if (settleTrace?.finalFrame !== null && settleTrace?.finalFrame !== undefined) {
      frameEvents.push({
        detail: `frame=${String(settleTrace.finalFrame.frame)} ${formatSnapshot(settleTrace.finalFrame.snapshot)}`,
        src: "settle:final-rAF",
        t: settleTrace.finalFrame.t,
      });
    }
    const combined = [...mainEvents, ...rendererEvents, ...frameEvents]
      .sort((left, right) => left.t - right.t);
    const lines = combined.map((entry) =>
      `t=${entry.t.toFixed(2)}ms [${entry.src}] ${entry.detail}`);
    console.log(
      `[AC-R2-05 timeline] pingRtt=${(clock?.pingRttMs ?? -1).toFixed(2)}ms ` +
      `initial=(${initialSnapshot === null ? "none" : formatSnapshot(initialSnapshot)})\n` +
      `  ${lines.join("\n  ")}`,
    );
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
