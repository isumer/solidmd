import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, test, type JSHandle, type Locator } from "@playwright/test";

import {
  interceptCompareWorkerDelivery,
  type CompareDeliveryExperiment,
  type CompareWorkerPhaseTrace,
  type DeliveryCache,
} from "./compareWorkerDelivery";

import {
  clickMenuItem,
  closeEditor,
  launchEditor,
  PRIMARY_MODIFIER,
  stubOpenDialog,
} from "./helpers";

type DeliveryExperiment = Omit<CompareDeliveryExperiment, "cache"> & { cache: JSHandle<DeliveryCache> };

interface ChunkApplyTiming {
  readonly delivery?: "worker" | "replay";
  readonly realWorkerRoundTrip?: number;
  readonly realWorkerTrace?: CompareWorkerPhaseTrace & {
    readonly rendererTimeOrigin: number;
    readonly rendererReceiveAt: number;
  };
  readonly duration: number;
  readonly inputToHandler: number;
  readonly handlerToWorkerPost: number | null;
  readonly editorUpdate: number | null;
  readonly workerRoundTrip: number | null;
  readonly workerReplyToDom: number | null;
  readonly domToFrame: number;
  readonly workerTrace?: CompareWorkerPhaseTrace & {
    readonly id: number;
    readonly rendererTimeOrigin: number;
    readonly rendererPostAt: number;
    readonly rendererReceiveAt: number;
    readonly rendererFrameAt: number;
  };
}

async function measureChunkApply(
  compare: Locator,
  traceWorker: boolean,
  delivery: DeliveryExperiment | null,
): Promise<ChunkApplyTiming> {
  const worker = await compare.evaluateHandle(interceptCompareWorkerDelivery, {
    trace: traceWorker,
    experiment: delivery,
  });
  try {
    const timing = await compare.evaluateHandle((view, probe) => {
      const arrow = view.querySelector<HTMLButtonElement>('[data-testid="compare-apply-1"]');
      const overview = view.querySelector(".compare-overview");
      if (!arrow || !overview) throw new Error("Missing compare action or result view");
      const before = overview.childElementCount;
      let start: number | undefined;
      let handlerAt = 0;
      let frame: number | undefined;
      let replayedMarker: Element | null = null;
      const onClick = (event: MouseEvent): void => {
        start = event.timeStamp;
        handlerAt = performance.now();
        probe.arm();
      };
      arrow.addEventListener("click", onClick, { capture: true, once: true });
      let release = (): void => {};
      const result = new Promise<ChunkApplyTiming>((resolve) => {
        const observer = new MutationObserver(() => {
          const started = start;
          if (started === undefined || overview.childElementCount !== before - 1) return;
          const domAt = performance.now();
          if (probe.replayed) replayedMarker = overview.firstElementChild;
          observer.disconnect();
          frame = requestAnimationFrame(() => {
            const frameAt = performance.now();
            const handledAt = handlerAt;
            const { postedAt: sentAt, replyAt: receivedAt, requestId, workerTrace } = probe.read();
            // Give the measured frame a paint opportunity before querying marks.
            frame = requestAnimationFrame(() => {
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
                workerReplyToDom: receivedAt === null ? null : domAt - receivedAt,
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
            });
          });
        });
        observer.observe(overview, { childList: true });
        release = () => {
          observer.disconnect();
          arrow.removeEventListener("click", onClick, true);
          if (frame !== undefined) cancelAnimationFrame(frame);
        };
      });
      const verifiedResult = result.then(async (sample): Promise<ChunkApplyTiming> => {
        const deliveryPhases = await probe.finish();
        if (probe.replayed && (replayedMarker === null || overview.firstElementChild !== replayedMarker)) {
          throw new Error("Late Compare worker response reached the view");
        }
        return { ...sample, ...deliveryPhases };
      });
      return { result: verifiedResult, release };
    }, worker);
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
  } finally {
    try {
      await worker.evaluate(({ release }) => release());
    } finally {
      await worker.dispose();
    }
  }
}

for (const [index, mode] of (["worker", "replay", "worker", "replay"] as const).entries()) {
  test(`Compare delivery diagnostic ${index + 1} ${mode}`, async () => {
    const samples = 30;
    const warmups = 3;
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
      const cache = await page.evaluateHandle((): DeliveryCache => ({}));
      try {
        await expect(markers).toHaveCount(3);
        for (let sample = 0; sample < warmups + samples; sample += 1) {
          const delivery: DeliveryExperiment = {
            cache,
            mode: sample < warmups ? "capture" : mode,
          };
          const timing = await measureChunkApply(compare, sample >= warmups, delivery);
          if (sample >= warmups) expect(timing.delivery).toBe(mode);
          expect(await rightText()).toBe(applied);
          if (sample >= warmups) timings.push(timing);

          await compare.getByRole("button", { name: "Close compare" }).click();
          await page.getByTestId("editor").locator(".cm-content").focus();
          await page.keyboard.press(`${PRIMARY_MODIFIER}+z`);
          await clickMenuItem(application, "file-compare-open");
          await expect(markers).toHaveCount(3);
          expect(await rightText()).toBe(original);
        }
      } finally {
        await cache.dispose();
      }
      const durations = timings.map(({ duration }) => duration);
      const sorted = [...durations].sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(samples * 0.95) - 1] ?? Infinity;
      console.log(`Compare delivery diagnostic click to updated frame (ms): ${JSON.stringify(durations)}; p95=${p95.toFixed(2)}`);
      console.log(`Compare delivery diagnostic renderer phases (ms): ${JSON.stringify(timings, (_key, value: unknown) =>
        typeof value === "number" ? Math.round(value * 100) / 100 : value)}`);
      // Worker and renderer timestamps use separate time origins.
      expect(timings.filter(({ workerTrace, realWorkerTrace }) =>
        (mode === "replay" ? realWorkerTrace : workerTrace) !== undefined)).toHaveLength(samples);
      expect(p95).toBeLessThan(50);
    } finally {
      try {
        await closeEditor(application, page);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  });
}
