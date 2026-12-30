import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type Locator } from "@playwright/test";

import {
  clickMenuItem,
  closeEditor,
  DOCUMENT_END,
  launchEditor,
  PRIMARY_MODIFIER,
  repositoryRoot,
  stubOpenDialog,
} from "./helpers";

const leftPath = path.join(repositoryRoot, "test/fixtures/compare/lines/left.txt");
const rightPath = path.join(repositoryRoot, "test/fixtures/compare/lines/right.txt");

test("two open files show aligned line and word differences with navigation", {
  tag: ["@AC-R14-01", "@AC-R14-02", "@AC-R14-07"],
  annotation: [
    { type: "AC-R14-01" },
    { type: "AC-R14-02" },
    { type: "AC-R14-07" },
  ],
}, async () => {
  const { application, page } = await launchEditor(leftPath);
  try {
    await expect(page.getByRole("tab", { name: /left\.txt/ })).toBeVisible();
    await stubOpenDialog(application, rightPath);
    await clickMenuItem(application, "file-open");
    await expect(page.getByRole("tab", { name: /right\.txt/ })).toBeVisible();

    await clickMenuItem(application, "file-compare-open");

    const compare = page.getByTestId("compare-view");
    await expect(compare).toBeVisible();
    await expect(page.getByTestId("compare-left-heading")).toHaveText("left.txt");
    await expect(page.getByTestId("compare-right-heading")).toHaveText("right.txt");
    const firstChange = compare.locator('[data-change-index="0"]').first();
    await expect(firstChange).toHaveAttribute("class", /compare-selected/);
    await expect(firstChange.locator(".compare-changed").last()).toHaveText(" and paper");

    await page.keyboard.press("F7");
    await expect(compare.locator('[data-change-index="1"]').first())
      .toHaveAttribute("class", /compare-selected/);
    await page.keyboard.press("F7");
    await expect(compare.locator('[data-change-index="2"]').first())
      .toHaveAttribute("class", /compare-selected/);
    await page.keyboard.press("F7");
    await expect(compare.locator('[data-change-index="3"]').first())
      .toHaveAttribute("class", /compare-selected/);
    await page.keyboard.press("Shift+F7");
    await expect(compare.locator('[data-change-index="2"]').first())
      .toHaveAttribute("class", /compare-selected/);
    await expect(compare.locator(".compare-overview-marker")).toHaveCount(5);
  } finally {
    await closeEditor(application, page);
  }
});

test("dirty text compares with saved and read-only clipboard text", {
  tag: ["@AC-R14-04"],
  annotation: [{ type: "AC-R14-04" }],
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-compare-saved-"));
  const savedPath = path.join(temporaryDirectory, "right.txt");
  await fs.copyFile(rightPath, savedPath);
  const { application, page } = await launchEditor(leftPath);
  try {
    await stubOpenDialog(application, savedPath);
    await clickMenuItem(application, "file-open");
    const editor = page.getByTestId("editor").locator(".cm-content");
    await editor.click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type("\nUnsaved comparison line");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText: async () => "Clipboard comparison line" },
      });
    });
    await fs.writeFile(savedPath, "External disk edit after opening\n");
    await clickMenuItem(application, "file-compare-open");
    const compare = page.getByTestId("compare-view");

    await compare.getByRole("button", { name: "Compare with Saved" }).click();
    await expect(page.getByTestId("compare-left-heading")).toHaveText(
      "right.txt (current)",
    );
    await expect(page.getByTestId("compare-right-heading")).toHaveText(
      "right.txt (saved)",
    );
    await expect(compare).toContainText("Unsaved comparison line");
    await expect(compare).toContainText("External disk edit after opening");

    await compare.getByRole("button", { name: "Compare with Clipboard" }).click();
    await expect(page.getByTestId("compare-right-heading")).toHaveText("Clipboard");
    await expect(compare).toContainText("Clipboard comparison line");
    await expect(compare.locator(".compare-apply")).toHaveCount(0);
  } finally {
    await closeEditor(application, page);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});

interface CompareWorkerPhaseTrace {
  readonly timeOrigin: number;
  readonly receiveAt: number;
  readonly postAt: number;
}

interface ChunkApplyTiming {
  readonly duration: number;
  readonly inputToHandler: number;
  readonly handlerToWorkerPost: number | null;
  readonly editorUpdate: number | null;
  readonly workerRoundTrip: number | null;
  readonly workerReplyToDom: number | null;
  readonly route: "prepared" | "worker" | null;
  readonly domToFrame: number;
  readonly workerTrace?: CompareWorkerPhaseTrace & {
    readonly id: number;
    readonly rendererTimeOrigin: number;
    readonly rendererPostAt: number;
    readonly rendererReceiveAt: number;
    readonly rendererFrameAt: number;
  };
}

async function measureChunkApply(compare: Locator, traceWorker: boolean): Promise<ChunkApplyTiming> {
  const timing = await compare.evaluateHandle((view, trace) => {
    const arrow = view.querySelector<HTMLButtonElement>('[data-testid="compare-apply-1"]');
    const overview = view.querySelector(".compare-overview");
    if (!arrow || !overview) throw new Error("Missing compare action or result view");
    const before = overview.childElementCount;
    let start: number | undefined;
    let handlerAt = 0;
    let frame: number | undefined;
    let postedAt: number | null = null;
    let replyAt: number | null = null;
    let watchedWorker: Worker | undefined;
    let requestId: number | undefined;
    const post = Worker.prototype.postMessage;
    let workerTrace: CompareWorkerPhaseTrace | undefined;
    let notifyReply: (() => void) | undefined;
    let replyDeadline: ReturnType<typeof setTimeout> | undefined;
    let renderCount = 0;
    const onReply = (event: MessageEvent<{
      id?: number;
      comparePhaseTrace?: CompareWorkerPhaseTrace;
      ok?: boolean;
    }>): void => {
      if (!event.isTrusted || event.data?.id !== requestId || event.data.ok !== true || replyAt !== null) return;
      replyAt = performance.now();
      if (trace) workerTrace = event.data.comparePhaseTrace;
      notifyReply?.();
    };
    Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, ...unknown[]]): void {
      const [message] = args;
      if (start !== undefined && postedAt === null && message !== null &&
        typeof message === "object" && "highlight" in message && "id" in message &&
        typeof message.id === "number") {
        postedAt = performance.now();
        requestId = message.id;
        watchedWorker = this;
        this.addEventListener("message", onReply, true);
        if (trace) args[0] = { comparePhaseRequest: message };
      }
      Reflect.apply(post, this, args);
    };
    const onClick = (event: MouseEvent): void => {
      start = event.timeStamp;
      handlerAt = performance.now();
    };
    arrow.addEventListener("click", onClick, { capture: true, once: true });
    let release = (): void => {};
    const result = new Promise<ChunkApplyTiming>((resolve, reject) => {
      let domObserved = false;
      const observer = new MutationObserver((records) => {
        if (start !== undefined) renderCount += records.length;
        if (domObserved) return;
        const started = start;
        if (started === undefined || overview.childElementCount !== before - 1) return;
        const domAt = performance.now();
        domObserved = true;
        frame = requestAnimationFrame(() => {
          const frameAt = performance.now();
          const handledAt = handlerAt;
          const sentAt = postedAt;
          // Give the measured frame a paint opportunity before querying marks.
          frame = requestAnimationFrame(() => {
            const finish = () => {
              const receivedAt = replyAt;
              if (renderCount !== 1 || receivedAt === null || (trace && !workerTrace)) {
                reject(new Error(`Expected one Compare render and its real worker response, got ${renderCount} renders`));
                return;
              }
              const marksDuringDispatch = (name: string): readonly PerformanceEntry[] =>
                sentAt === null ? [] : performance.getEntriesByName(name, "mark")
                  .filter(({ startTime }) => startTime >= handledAt && startTime <= sentAt);
              const updateStart = marksDuringDispatch("editor-update-start")[0]?.startTime;
              const updateEnd = marksDuringDispatch("editor-update-end").at(-1)?.startTime;
              resolve({
                duration: frameAt - started,
                inputToHandler: handledAt - started,
                handlerToWorkerPost: sentAt === null ? null : sentAt - handledAt,
                editorUpdate: updateStart === undefined || updateEnd === undefined
                  ? null : updateEnd - updateStart,
                workerRoundTrip: sentAt === null || receivedAt === null ? null : receivedAt - sentAt,
                workerReplyToDom: receivedAt === null || receivedAt > domAt ? null : domAt - receivedAt,
                route: receivedAt === null ? null : receivedAt > domAt ? "prepared" : "worker",
                domToFrame: frameAt - domAt,
                ...(workerTrace && requestId !== undefined && sentAt !== null && receivedAt !== null
                  ? { workerTrace: {
                      ...workerTrace,
                      id: requestId,
                      rendererTimeOrigin: performance.timeOrigin,
                      rendererPostAt: sentAt,
                      rendererReceiveAt: receivedAt,
                      rendererFrameAt: frameAt,
                    } }
                  : {}),
              });
            };
            if (requestId === undefined || sentAt === null) {
              reject(new Error("Missing Compare worker request for this click"));
              return;
            }
            if (replyAt !== null) {
              finish();
              return;
            }
            replyDeadline = setTimeout(() => {
              reject(new Error("Timed out waiting for the matching Compare worker response"));
            }, 2_000);
            notifyReply = () => {
              clearTimeout(replyDeadline);
              // The controller's own message handler runs before this readback.
              frame = requestAnimationFrame(finish);
            };
          });
        });
      });
      observer.observe(overview, { childList: true });
      release = () => {
        observer.disconnect();
        clearTimeout(replyDeadline);
        arrow.removeEventListener("click", onClick, true);
        if (frame !== undefined) cancelAnimationFrame(frame);
        watchedWorker?.removeEventListener("message", onReply, true);
        Worker.prototype.postMessage = post;
      };
    });
    return { result, release };
  }, traceWorker);
  try {
    await compare.getByTestId("compare-apply-1").click();
    await expect(compare.locator(".compare-overview-marker")).toHaveCount(2);
    return await timing.evaluate(({ result }) => result);
  } finally {
    try {
      await timing.evaluate(({ release }) => release());
    } finally {
      await timing.dispose();
    }
  }
}

test("a chunk arrow applies one change and Undo restores it", {
  tag: ["@AC-R14-05"],
  annotation: [{ type: "AC-R14-05" }],
}, async () => {
  const samples = 30;
  const warmups = 3;
  const traceFlag = process.env["SOLIDMD_COMPARE_PHASE_TRACE"];
  const traceWorker = traceFlag === undefined ? process.platform === "darwin" : traceFlag === "1";
  test.setTimeout(60_000);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-compare-apply-"));
  const leftFile = path.join(directory, "left.txt");
  const rightFile = path.join(directory, "right.txt");
  await Promise.all([
    fs.writeFile(leftFile, "north\nshared a\nblue\nshared b\nlong\n"),
    fs.writeFile(rightFile, "south\nshared a\ngreen\nshared b\nshort\n"),
  ]);
  const { application, page } = await launchEditor(leftFile);
  try {
    await stubOpenDialog(application, rightFile);
    await clickMenuItem(application, "file-open");
    await clickMenuItem(application, "file-compare-open");
    const compare = page.getByTestId("compare-view");
    const markers = compare.locator(".compare-overview-marker");
    const rightLines = compare.locator(".compare-row > .compare-cell:nth-child(2) .compare-line-content");
    const rightText = async (): Promise<string> => (await rightLines.allTextContents()).join("\n");
    const original = "south\nshared a\ngreen\nshared b\nshort\n";
    const applied = "south\nshared a\nblue\nshared b\nshort\n";
    const timings: ChunkApplyTiming[] = [];
    await expect(markers).toHaveCount(3);
    for (let sample = 0; sample < warmups + samples; sample += 1) {
      const timing = await measureChunkApply(compare, traceWorker && sample >= warmups);
      expect(await rightText()).toBe(applied);
      if (sample >= warmups) timings.push(timing);

      await compare.getByRole("button", { name: "Close compare" }).click();
      await page.getByTestId("editor").locator(".cm-content").focus();
      await page.keyboard.press(`${PRIMARY_MODIFIER}+z`);
      await clickMenuItem(application, "file-compare-open");
      await expect(markers).toHaveCount(3);
      expect(await rightText()).toBe(original);
    }
    const durations = timings.map(({ duration }) => duration);
    const sorted = [...durations].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(samples * 0.95) - 1] ?? Infinity;
    console.log(`AC-R14-05 click to updated frame (ms): ${JSON.stringify(durations)}; p95=${p95.toFixed(2)}`);
    console.log(`AC-R14-05 renderer phases (ms): ${JSON.stringify(timings, (_key, value: unknown) =>
      typeof value === "number" ? Math.round(value * 100) / 100 : value)}`);
    if (traceWorker) {
      // Compare process-relative timestamps using timeOrigin + timestamp.
      // Values near zero may be negative at the clocks' sampling resolution.
      expect(timings.filter(({ workerTrace }) => workerTrace !== undefined)).toHaveLength(samples);
    }
    expect(p95).toBeLessThan(50);
  } finally {
    await closeEditor(application, page);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("compare keeps the workspace sidebar in the left column", async () => {
  const { application, page } = await launchEditor(leftPath);
  try {
    await expect(page.getByRole("tab", { name: /left\.txt/ })).toBeVisible();
    await stubOpenDialog(application, rightPath);
    await clickMenuItem(application, "file-open");
    await expect(page.getByRole("tab", { name: /right\.txt/ })).toBeVisible();

    await clickMenuItem(application, "file-compare-open");

    const sidebar = page.getByRole("complementary", { name: "Workspace" });
    const compare = page.getByTestId("compare-view");
    await expect(compare).toBeVisible();
    const sidebarBox = await sidebar.boundingBox();
    const compareBox = await compare.boundingBox();
    expect(sidebarBox).not.toBeNull();
    expect(compareBox).not.toBeNull();
    if (!sidebarBox || !compareBox) throw new Error("The layout boxes are missing.");
    expect(compareBox.x).toBe(sidebarBox.x + sidebarBox.width);
    expect(compareBox.y).toBe(sidebarBox.y);
  } finally {
    await closeEditor(application, page);
  }
});

test("unified compare preserves changes, collapses context, and reports fallback", {
  tag: ["@AC-R14-03", "@AC-R14-09", "@AC-R14-11"],
  annotation: [
    { type: "AC-R14-03" },
    { type: "AC-R14-09" },
    { type: "AC-R14-11" },
  ],
}, async () => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "solidmd-compare-"));
  const left = Array.from({ length: 1_000 }, (_, index) => `line ${String(index + 1)}`);
  const right = [...left];
  left[499] = Array.from({ length: 200 }, (_, index) => `left${String(index)}`).join(" ");
  right[499] = Array.from({ length: 200 }, (_, index) => `right${String(index)}`).join(" ");
  const leftFile = path.join(temporaryDirectory, "left-long.txt");
  const rightFile = path.join(temporaryDirectory, "right-long.txt");
  await Promise.all([
    fs.writeFile(leftFile, left.join("\n")),
    fs.writeFile(rightFile, right.join("\n")),
  ]);
  const { application, page } = await launchEditor(leftFile);
  try {
    await stubOpenDialog(application, rightFile);
    await clickMenuItem(application, "file-open");
    await expect(page.getByRole("tab", { name: /right-long\.txt/ })).toBeVisible();
    await clickMenuItem(application, "file-compare-open");

    const compare = page.getByTestId("compare-view");
    await expect(compare.getByRole("status")).toContainText("shows line changes instead");
    await expect(compare.locator(".compare-expand")).toHaveCount(2);
    const markers = await compare.locator(".compare-overview-marker").count();
    await compare.locator(".compare-mode").click();

    await expect(compare).toHaveClass(/compare-unified/);
    await expect(compare.locator(".compare-overview-marker")).toHaveCount(markers);
    await compare.locator(".compare-expand").first().click();
    await expect(compare.locator(".compare-line-number").filter({ hasText: "250" }))
      .toBeVisible();
  } finally {
    await closeEditor(application, page);
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  }
});
