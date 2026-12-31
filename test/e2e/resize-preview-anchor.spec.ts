import path from "node:path";

import { expect, test } from "@playwright/test";

import { closeEditor, launchEditor, repositoryRoot } from "./helpers";
import { probeResizePosition } from "./resizePosition";
import { startResizeTrace } from "./resizeTrace";

for (const scenario of ["narrow", "return", "grow", "shrink", "before-resize", "repeat-late", "return-before-finish", "return-after-finish", "return-after-no-drift"] as const) {
  test(`resize preserves the settled preview block (${scenario})`, async () => {
    test.setTimeout(120_000);
    const repeated = scenario === "repeat-late";
    const returning = scenario.startsWith("return-");
    const { application, page } = await launchEditor(
      path.join(repositoryRoot, "test/fixtures/big/large-50kb.md"),
    );
    try {
      const preview = page.getByTestId("preview");
      await expect.poll(() => preview.getAttribute("data-render-complete"), { timeout: 30_000 }).toBe("true");
      if (returning && scenario !== "return-after-no-drift") {
        // Isolate the preview restore from a separate CodeMirror scroll after the resize epoch.
        await application.evaluate(({ Menu }) =>
          Menu.getApplicationMenu()?.getMenuItemById("view-sync-scroll")?.click());
        await expect.poll(() => page.evaluate(() => localStorage.getItem("syncScroll.enabled"))).toBe("false");
      }
      const { startWidth, height } = await application.evaluate(({ BrowserWindow, screen }) => {
        const editorWindow = BrowserWindow.getAllWindows()[0];
        if (!editorWindow) throw new Error("Missing editor window");
        const bounds = editorWindow.getBounds();
        const { width, height } = editorWindow.getContentBounds();
        const { workArea } = screen.getDisplayMatching(bounds);
        const availableWidth = workArea.width - (bounds.width - width);
        const startWidth = availableWidth >= 1200 ? 1200 : Math.min(width, availableWidth);
        if (startWidth !== width) editorWindow.setContentSize(startWidth, height);
        return { startWidth, height };
      });
      const narrowWidth = startWidth - 100;
      expect(narrowWidth).toBeGreaterThan(0);
      await expect.poll(() => page.evaluate(async (target) => {
        const isReady = () => innerWidth === target &&
          document.querySelector("#workspace")?.hasAttribute("data-resize-epoch") === false;
        if (!isReady()) return false;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (!isReady()) return false;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        return isReady();
      }, startWidth)).toBe(true);
      const trace = await page.evaluateHandle(startResizeTrace, { limit: 768, watchScroll: true });
      await preview.evaluate(async (pane, mode) => {
        // Isolate layout drift from Chromium's own scroll anchoring.
        pane.style.overflowAnchor = "none";
        const block = pane.querySelector<HTMLElement>('[data-block-id="block-88"]');
        const precedingPage = block?.closest(".preview-page")?.previousElementSibling;
        if (!block || !(precedingPage instanceof HTMLElement)) throw new Error("Missing resize fixture block");
        if (mode === "shrink") {
          precedingPage.dataset["shrinkFixture"] = "true";
          precedingPage.style.paddingBottom = "434px";
        }
        if (mode.startsWith("return-")) precedingPage.style.paddingBottom = "112px";
        const seed = pane.querySelector('[data-block-id="block-90"]');
        if (!seed) throw new Error("Missing scroll seed block");
        await new Promise<void>((resolve) => {
          pane.addEventListener("scrollend", () => resolve(), { once: true });
          seed.scrollIntoView({ block: "start" });
        });
      }, scenario);
      const baseline = await preview.evaluate(probeResizePosition, null);
      if (baseline.phase !== "baseline") throw new Error("Missing resize baseline");
      let expected = baseline.position;
      if (scenario === "before-resize") {
        await preview.evaluate(async (pane, blockId) => {
          const block = pane.querySelector(`[data-block-id="${blockId}"]`);
          const earlierPage = block?.closest(".preview-page")?.previousElementSibling;
          if (!(earlierPage instanceof HTMLElement)) throw new Error("Missing earlier page");
          earlierPage.style.paddingBottom = "434px";
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        }, baseline.position.blockId);
        const current = await preview.evaluate(probeResizePosition, null);
        if (current.phase !== "baseline") throw new Error("Missing pre-resize position after layout");
        expect(current.geometry.scrollTop).toBe(baseline.geometry.scrollTop);
        expect(current.position).not.toEqual(baseline.position);
        expected = current.position;
      }
      const control = await preview.evaluateHandle((pane, { blockId, mode, startWidth, narrowWidth }) => {
        const block = pane.querySelector<HTMLElement>(`[data-block-id="${blockId}"]`);
        const previewPage = block?.closest<HTMLElement>(".preview-page");
        const precedingPage = previewPage?.previousElementSibling;
        const workspace = document.querySelector<HTMLElement>("#workspace");
        if (!block || !previewPage || !(precedingPage instanceof HTMLElement) || !workspace) throw new Error("Missing resize geometry");
        const read = () => {
          const viewport = pane.getBoundingClientRect();
          const bounds = block.getBoundingClientRect();
          return {
            at: performance.now(), width: innerWidth, top: pane.scrollTop,
            offset: bounds.top - viewport.top, remaining: bounds.bottom - viewport.top,
            epoch: workspace.dataset["resizeEpoch"],
          };
        };
        const before = read();
        let first: ReturnType<typeof read> | undefined;
        let late: ReturnType<typeof read> | undefined;
        let moved: ReturnType<typeof read> | undefined;
        let after: ReturnType<typeof read> | undefined;
        let beforeReturn: ReturnType<typeof read> | undefined;
        let unchanged: ReturnType<typeof read> | undefined;
        let initialPageHeight = 0;
        let firstPageGrowth = 0;
        let notice: ResizeObserver | undefined;
        let interrupted = false;
        const returnGeometry = () => {
          beforeReturn = read();
          precedingPage.style.paddingBottom = "112px";
          after = read();
        };
        const record = window.recordResizeTrace;
        window.recordResizeTrace = (name, detail) => {
          record?.(name, detail);
          if (name !== "restore-write" || !mode.startsWith("return-after-") ||
              innerWidth !== startWidth || late === undefined || interrupted) return;
          interrupted = true;
          requestAnimationFrame(() => {
            if (mode !== "return-after-no-drift") {
              returnGeometry();
              return;
            }
            const beforeNotice = read();
            initialPageHeight = previewPage.getBoundingClientRect().height;
            notice = new ResizeObserver(([entry]) => {
              const height = entry?.borderBoxSize[0]?.blockSize ?? initialPageHeight;
              if (height <= initialPageHeight) return;
              notice?.disconnect();
              firstPageGrowth = height - initialPageHeight;
              unchanged = read();
              if (unchanged.offset !== beforeNotice.offset || unchanged.top !== beforeNotice.top) return;
              requestAnimationFrame(returnGeometry);
            });
            notice.observe(previewPage, { box: "border-box" });
            previewPage.style.paddingBottom = "6px";
          });
        };
        const onResize = () => {
          if (innerWidth === narrowWidth && first === undefined) {
            first = read();
            if (mode.startsWith("return-")) precedingPage.style.paddingBottom = "";
          }
          if (innerWidth !== startWidth || first === undefined || moved !== undefined) return;
          late = read();
          if (mode === "grow" || mode === "repeat-late") precedingPage.style.paddingBottom = "434px";
          if (mode === "shrink") {
            const shrinkPage = pane.querySelector<HTMLElement>('[data-shrink-fixture="true"]');
            if (!shrinkPage || shrinkPage.style.paddingBottom !== "434px") throw new Error("Missing shrink fixture padding");
            shrinkPage.style.paddingBottom = "";
          }
          if (mode === "return-before-finish") precedingPage.style.paddingBottom = "112px";
          moved = read();
        };
        window.addEventListener("resize", onResize);
        return {
          read: () => ({ before, first, late, moved, beforeReturn, after, unchanged, firstPageGrowth, final: read() }),
          stop: () => {
            notice?.disconnect();
            window.recordResizeTrace = record;
            window.removeEventListener("resize", onResize);
          },
        };
      }, { blockId: baseline.position.blockId, mode: scenario, startWidth, narrowWidth });
      try {
        const resize = (width: number, contentHeight: number) => application.evaluate(({ BrowserWindow }, target) => {
          const editorWindow = BrowserWindow.getAllWindows()[0];
          if (!editorWindow) throw new Error("Missing editor window");
          editorWindow.setContentSize(target.width, target.height);
        }, { width, height: contentHeight });
        if (repeated) {
          await resize(startWidth, height - 20);
          await page.waitForFunction(() => document.querySelector("#workspace")?.hasAttribute("data-resize-epoch"));
          await page.waitForFunction((observer) =>
            observer.read().entries.some(([event]) => event === "restore-write"), trace);
          await expect.poll(() => page.locator("#workspace").getAttribute("data-resize-epoch")).toBeNull();
        }
        await resize(narrowWidth, height);
        await page.waitForFunction((target) => innerWidth === target &&
          document.querySelector("#workspace")?.hasAttribute("data-resize-epoch"), narrowWidth);
        if (returning) {
          await expect.poll(() => page.locator("#workspace").getAttribute("data-resize-epoch")).toBeNull();
          const intermediate = await control.evaluate(({ read }) => read());
          expect(intermediate.final.offset).toBeCloseTo(intermediate.before.offset, 0);
        }
        if (scenario !== "narrow") {
          await resize(startWidth, height);
          await page.waitForFunction((target) => innerWidth === target, startWidth);
        }
        await expect.poll(() => page.locator("#workspace").getAttribute("data-resize-epoch"))
          .toBeNull();
        const settled = await preview.evaluate(probeResizePosition, expected);
        const samples = await control.evaluate(({ read }) => read());
        expect(samples.before.width).toBe(startWidth);
        expect(samples.final.width).toBe(scenario === "narrow" ? narrowWidth : startWidth);
        const events = await trace.evaluate(({ read }) => read());
        console.log("late resize geometry", JSON.stringify({ baseline, samples, settled, events }));
        expect(events.dropped).toBe(0);
        expect(samples.first?.epoch).toBeDefined();
        if (repeated) {
          const firstEpoch = events.entries.findIndex(([event]) => event === "epoch-start");
          const secondEpoch = events.entries.findIndex(([event], index) => index > firstEpoch && event === "epoch-start");
          const firstClear = events.entries.findIndex(([event]) => event === "epoch-clear");
          const firstRestore = events.entries.find(([event]) => event === "restore-write");
          expect(secondEpoch).toBeGreaterThan(0);
          expect(firstClear).toBeLessThan(secondEpoch);
          expect(firstClear).toBeGreaterThan(firstEpoch);
          expect(firstRestore?.[2]).toMatchObject({ block: expected.blockId, target: baseline.geometry.scrollTop });
        }
        if (scenario === "grow" || scenario === "shrink" || repeated) {
          expect(samples.late?.epoch).toBe(samples.first?.epoch);
          expect(samples.moved?.top).toBe(samples.late?.top);
          expect((samples.moved?.offset ?? 0) - (samples.late?.offset ?? 0))
            .toBe(scenario === "shrink" ? -434 : 434);
        }
        if (returning) {
          const corrections = events.entries.filter(([name]) => name === "resize-settle-write");
          const lateReturn = scenario.startsWith("return-after-");
          expect(corrections).toHaveLength(lateReturn ? 1 : 0);
          if (scenario === "return-after-no-drift") {
            expect(samples.firstPageGrowth).toBeCloseTo(6, 0);
            expect(samples.unchanged?.offset).toBe(samples.beforeReturn?.offset);
            expect(samples.unchanged?.top).toBe(samples.beforeReturn?.top);
          }
          if (lateReturn) {
            const correction = corrections[0];
            if (!correction) throw new Error("Missing settling correction");
            expect(events.entries.some(([name, at]) => name === "epoch-clear" && at > correction[1])).toBe(true);
            expect(events.entries.filter(([name, at]) => name === "preview-to-editor-write" && at >= correction[1]))
              .toHaveLength(0);
            expect(samples.after?.epoch).toBeDefined();
            expect((samples.after?.offset ?? 0) - (samples.beforeReturn?.offset ?? 0)).toBeCloseTo(112, 0);
          }
          expect(samples.final.offset).toBeCloseTo(samples.before.offset, 0);
          expect(samples.final.top).toBeCloseTo(samples.before.top, 0);
        }
        expect(settled).toMatchObject({ changed: false, final: expected });
      } finally {
        await control.evaluate(({ stop }) => stop());
        await control.dispose();
        await trace.evaluate(({ stop }) => stop());
        await trace.dispose();
      }
    } finally {
      await closeEditor(application, page);
    }
  });
}
