import type { Page } from "@playwright/test";
import type { ScrollProbeSnapshot } from "./scrollProbe";

interface TraceEvent {
  name: string;
  ts: number;
  dur?: number;
  tid: number;
  pid: number;
  args?: { data?: { startTime?: number; lineNumber?: number; columnNumber?: number; type?: string } };
}

const kinds = new Set(["FunctionCall", "Layout", "UpdateLayoutTree", "FireIdleCallback", "Paint",
  "PrePaint", "Layerize", "EventDispatch", "TimerFire", "ScrollLayer", "FireAnimationFrame"]);

function isTraceEvent(item: unknown): item is TraceEvent {
  if (typeof item !== "object" || item === null) return false;
  return "name" in item && typeof item.name === "string" &&
    "ts" in item && typeof item.ts === "number" &&
    "pid" in item && typeof item.pid === "number" &&
    "tid" in item && typeof item.tid === "number";
}

function report(events: TraceEvent[], probes: ScrollProbeSnapshot[], label: string): void {
  const origin = events.find((e) => e.name === "scrollTimelineOrigin");
  const start = origin?.args?.data?.startTime;
  if (!origin || start === undefined) throw new Error("Missing renderer clock marker");
  const offset = origin.ts / 1000 - start;
  const work = events.filter((e) => e.pid === origin.pid && e.tid === origin.tid && kinds.has(e.name))
    .map((e) => ({ e, from: e.ts / 1000 - offset, to: (e.ts + (e.dur ?? 0)) / 1000 - offset }));
  const ms = (n: number): number => Math.round(n * 100) / 100;
  probes.forEach(({ frameTimes, arrivals, flingStart, flingEnd }, attempt) => {
    if (frameTimes.length !== arrivals.length || flingStart === null || flingEnd === null) {
      throw new Error("Incomplete scroll timing data");
    }
    const samples: number[][] = [];
    for (let i = 1; i < frameTimes.length; i++) {
      const a = frameTimes[i - 1]!;
      const b = frameTimes[i]!;
      const from = arrivals[i - 1]!;
      const to = arrivals[i]!;
      const phase = b <= flingStart ? -1 : a >= flingEnd ? 1 : 0;
      // Intersect with actual callback boundaries. Trace events can nest, so
      // report individual durations and never sum parent and child events.
      const calls = work.filter((w) => w.from < to && w.to > from).map(({ e, from: x, to: y }) => ({
        kind: e.name, duration: ms(Math.min(y, to) - Math.max(x, from)),
        line: e.args?.data?.lineNumber, column: e.args?.data?.columnNumber,
        scroll: e.args?.data?.type === "scroll" || undefined,
      })).sort((x, y) => y.duration - x.duration);
      samples.push([phase, ms(a - flingEnd), ms(b - a), ms(to - from), ms(to - b),
        calls[0]?.duration ?? 0, calls.filter((c) => c.scroll).length]);
      if (to - from > 32 || (calls[0]?.duration ?? 0) > 16) {
        console.log("callback work", label, attempt + 1, i, JSON.stringify(calls.slice(0, 5)));
      }
      if (b - a > 32) {
        console.log("scroll interval", label, attempt + 1, i, JSON.stringify(samples.at(-1)),
          JSON.stringify(calls.slice(0, 5)));
      }
    }
    console.log("scroll samples", label, attempt + 1,
      "phase,relativeStart,frameGap,callbackGap,callbackLag,longestEvent,scrollCount", JSON.stringify(samples));
  });
}

export async function traceScroll(page: Page, label: string,
  measure: (probes: ScrollProbeSnapshot[]) => Promise<void>): Promise<void> {
  const client = await page.context().newCDPSession(page);
  const events: TraceEvent[] = [];
  const probes: ScrollProbeSnapshot[] = [];
  try {
    client.on("Tracing.dataCollected", ({ value }) => {
      for (const event of value as unknown[]) {
        if (!isTraceEvent(event)) continue;
        if (kinds.has(event.name) || event.name === "scrollTimelineOrigin") events.push(event);
      }
    });
    await client.send("Tracing.start", {
      categories: "devtools.timeline,blink.user_timing", transferMode: "ReportEvents",
    });
    try {
      await page.evaluate(() => { performance.mark("scrollTimelineOrigin"); });
      await measure(probes);
    } finally {
      const done = new Promise<boolean>((resolve) => {
        client.once("Tracing.tracingComplete", (event) => resolve(event.dataLossOccurred === true));
      });
      await client.send("Tracing.end");
      if (await done) throw new Error("Incomplete scroll trace");
      report(events, probes, label);
    }
  } finally {
    await client.detach();
  }
}
