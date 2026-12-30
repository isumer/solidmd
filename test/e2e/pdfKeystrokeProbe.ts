import type { Page } from "@playwright/test";

export interface KeystrokeSample {
  readonly domMs: number;
  readonly paintMs: number;
  readonly phase?: {
    readonly keydown: number;
    readonly beforeinput: number | null;
    readonly dom: number;
    readonly raf: number;
    readonly rafTimestamp: number;
    readonly previousFrame?: number | null;
  };
}

export interface PdfKeyTimeline {
  readonly timeOrigin: number;
  readonly dropped: number;
  readonly entries: Array<{
    name: string;
    entryType: string;
    start: number;
    duration: number;
    renderStart?: number;
    styleStart?: number;
  }>;
}

export async function readPdfKeyTimeline(page: Page): Promise<PdfKeyTimeline> {
  return page.evaluate(() =>
    (window as unknown as { readPdfKeyPhases: () => PdfKeyTimeline }).readPdfKeyPhases());
}

export function percentile95(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
}

export function reportLatency(paintValues: readonly number[], domValues: readonly number[]): void {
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

// eslint-disable-next-line max-lines-per-function -- Playwright serializes the self-contained renderer probe.
export async function installKeystrokePaintProbe(page: Page, trace = false, trackFrames = false): Promise<void> {
  await page.evaluate(({ trace, trackFrames }) => {
    const content = document.querySelector<HTMLElement>("[data-testid=editor] .cm-content");
    if (!content) {
      throw new Error("The editor content is missing");
    }
    let targetPrefix = "";
    let startedAt = 0;
    let beforeInputAt: number | null = null;
    const entries: PdfKeyTimeline["entries"] = [];
    let dropped = 0;
    let frame = 0;
    let lastFrame: number | null = null;
    let previousFrame: number | null = null;
    if (trackFrames) {
      const observeFrame = (timestamp: number): void => {
        lastFrame = timestamp;
        frame = requestAnimationFrame(observeFrame);
      };
      frame = requestAnimationFrame(observeFrame);
    }
    const observe = (records: readonly PerformanceEntry[]) => {
      for (const entry of records) {
        if (entry.entryType === "mark" || entry.entryType === "measure") {
          if (!/^(editor-(update|change-hooks|document-hooks|state-hooks)|preview-(apply|patch|append|dispatch|response|scheduled))/.test(entry.name)) continue;
        }
        if (entries.length >= 2048) {
          dropped += 1;
          continue;
        }
        const frame = entry as PerformanceEntry & { renderStart?: number; styleAndLayoutStart?: number };
        entries.push({ name: entry.name, entryType: entry.entryType, start: entry.startTime, duration: entry.duration,
          renderStart: frame.renderStart, styleStart: frame.styleAndLayoutStart });
      }
    };
    const observer = trace ? new PerformanceObserver((list) => observe(list.getEntries())) : null;
    observer?.observe({ entryTypes: ["mark", "measure", "long-animation-frame", "longtask"].filter(
      (type) => PerformanceObserver.supportedEntryTypes.includes(type),
    ) });
    if (trace) {
      Object.assign(window, { readPdfKeyPhases: () => {
        if (trackFrames) cancelAnimationFrame(frame);
        if (observer) observe(observer.takeRecords());
        observer?.disconnect();
        return { entries: entries.sort((left, right) => left.start - right.start),
          dropped, timeOrigin: performance.timeOrigin };
      } });
      content.addEventListener("beforeinput", () => {
        if (startedAt > 0 && targetPrefix !== "" && beforeInputAt === null) beforeInputAt = performance.now();
      }, true);
    }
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
      const dom = performance.now();
      const domMs = startedAt > 0 ? dom - startedAt : -1;
      requestAnimationFrame((rafTimestamp) => {
        const raf = performance.now();
        const paintMs = startedAt > 0 ? raf - startedAt : -1;
        finish(trace
          ? { domMs, paintMs, phase: { keydown: startedAt, beforeinput: beforeInputAt, dom, raf, rafTimestamp,
            ...(trackFrames ? { previousFrame } : {}) } }
          : { domMs, paintMs });
      });
    };
    document.addEventListener("keydown", (event) => {
      if (targetPrefix !== "" && event.key.length === 1 && startedAt === 0) {
        startedAt = performance.now();
        if (trackFrames) previousFrame = lastFrame;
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
        beforeInputAt = null;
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
  }, { trace, trackFrames });
}

export async function measureKeystroke(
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
