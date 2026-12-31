import { expectWithinBudget } from "./budget";

export interface LongAnimationScript {
  duration: number;
  forcedStyleAndLayoutDuration: number;
  invoker: string;
  sourceFunctionName: string;
  sourceURL: string;
}

export interface LongAnimationFrame {
  start: number;
  duration: number;
  blockingDuration: number;
  renderStart: number;
  styleAndLayoutStart: number;
  scripts: LongAnimationScript[];
}

export interface ScrollProbe {
  active: boolean;
  done: boolean;
  frameTimes: number[];
  flingStart: number | null;
  flingEnd: number | null;
  longtasks: number[];
  loafs: LongAnimationFrame[];
  scrollSteps: number[];
  syncSpans: SyncScrollDiagnosticSpan[];
  syncErrors: string[];
}

export interface SyncScrollDiagnosticSpan {
  kind: number;
  start: number;
  end: number;
}

export interface SyncScrollFrameAttribution {
  start: number;
  end: number;
  counts: number[];
  overlapMs: number[];
  totalMs: number;
}

export interface ScrollProbeSnapshot extends ScrollProbe {
  lastApplyMarks: (number | null)[];
}

interface ActiveScrollProbe extends ScrollProbe {
  frameRequest: number | null;
  flingRequest: number | null;
  syncOpen: Map<number, number[]>;
  stop: () => void;
}

interface ScrollProbeWindow {
  __scrollProbe?: ActiveScrollProbe;
  __recordSyncScrollDiagnostic?: (kind: number, phase: number, time: number) => void;
}

export interface ScrollProbeRunner<T> {
  resetScroll: () => Promise<void>;
  startProbe: () => Promise<void>;
  runFling: () => Promise<T>;
  stopProbe: () => Promise<void>;
}

export function installScrollProbe(): void {
  const scope = window as unknown as ScrollProbeWindow;
  scope.__scrollProbe?.stop();
  const observers: PerformanceObserver[] = [];
  const probe: ActiveScrollProbe = {
    active: true,
    done: false,
    frameTimes: [],
    flingStart: null,
    flingEnd: null,
    longtasks: [],
    loafs: [],
    scrollSteps: [],
    syncSpans: [],
    syncErrors: [],
    syncOpen: new Map(),
    frameRequest: null,
    flingRequest: null,
    stop: (): void => {
      probe.active = false;
      if (probe.frameRequest !== null) cancelAnimationFrame(probe.frameRequest);
      if (probe.flingRequest !== null) cancelAnimationFrame(probe.flingRequest);
      probe.frameRequest = null;
      probe.flingRequest = null;
      if ([...probe.syncOpen.values()].some((starts) => starts.length > 0)) {
        probe.syncErrors.push("incomplete_interval");
      }
      probe.syncOpen.clear();
      for (const observer of observers.splice(0)) observer.disconnect();
      if (scope.__recordSyncScrollDiagnostic === recordSyncScrollDiagnostic) {
        if (previousRecorder === undefined) delete scope.__recordSyncScrollDiagnostic;
        else scope.__recordSyncScrollDiagnostic = previousRecorder;
      }
      if (scope.__scrollProbe === probe) delete scope.__scrollProbe;
    },
  };
  const previousRecorder = scope.__recordSyncScrollDiagnostic;
  const recordSyncScrollDiagnostic = (kind: number, phase: number, time: number): void => {
    if (!probe.active) return;
    const addError = (code: string): void => {
      if (!probe.syncErrors.includes(code)) probe.syncErrors.push(code);
    };
    if (!Number.isInteger(kind) || kind < 0 || kind > 4) {
      addError("invalid_kind");
      return;
    }
    if (!Number.isFinite(time)) {
      addError("invalid_timestamp");
      return;
    }
    const starts = probe.syncOpen.get(kind) ?? [];
    if (phase === 0) {
      starts.push(time);
      probe.syncOpen.set(kind, starts);
      return;
    }
    if (phase !== 1) {
      addError("invalid_phase");
      return;
    }
    const start = starts.pop();
    if (start === undefined) {
      addError("unmatched_end");
      return;
    }
    if (time < start) {
      addError("negative_interval");
      return;
    }
    probe.syncSpans.push({ kind, start, end: time });
  };
  scope.__recordSyncScrollDiagnostic = recordSyncScrollDiagnostic;
  scope.__scrollProbe = probe;
  try {
    const longTaskObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) probe.longtasks.push(entry.duration);
    });
    observers.push(longTaskObserver);
    longTaskObserver.observe({ type: "longtask" });
    const loafObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const frame = entry as PerformanceEntry & LongAnimationFrame;
        probe.loafs.push({
          start: frame.startTime,
          duration: frame.duration,
          blockingDuration: frame.blockingDuration,
          renderStart: frame.renderStart,
          styleAndLayoutStart: frame.styleAndLayoutStart,
          scripts: frame.scripts.map(({ duration, forcedStyleAndLayoutDuration, invoker, sourceFunctionName, sourceURL }) =>
            ({ duration, forcedStyleAndLayoutDuration, invoker, sourceFunctionName, sourceURL })),
        });
      }
    });
    observers.push(loafObserver);
    loafObserver.observe({ type: "long-animation-frame" });
    const tick = (time: number): void => {
      probe.frameRequest = null;
      if (!probe.active) return;
      probe.frameTimes.push(time);
      probe.frameRequest = requestAnimationFrame(tick);
    };
    probe.frameRequest = requestAnimationFrame(tick);
  } catch (error) {
    probe.stop();
    throw error;
  }
}

export function startFlingScroll(): void {
  const preview = document.querySelector<HTMLElement>("#preview");
  const probe = (window as unknown as ScrollProbeWindow).__scrollProbe;
  if (!preview || !probe) {
    throw new Error("Preview or scroll probe missing");
  }
  const started = performance.now();
  const step = (time: number): void => {
    probe.flingRequest = null;
    if (!probe.active) {
      return;
    }
    if (time - started >= 1_000) {
      probe.flingEnd = time;
      probe.done = true;
      return;
    }
    probe.flingStart ??= time;
    const stepStarted = performance.now();
    preview.scrollTop += 400;
    probe.scrollSteps.push(performance.now() - stepStarted);
    probe.flingRequest = requestAnimationFrame(step);
  };
  probe.flingRequest = requestAnimationFrame(step);
}

export function isScrollProbeDone(): boolean {
  const probe = (window as unknown as ScrollProbeWindow).__scrollProbe;
  return probe?.done ?? false;
}

export function readScrollProbe(): ScrollProbeSnapshot {
  const probe = (window as unknown as ScrollProbeWindow).__scrollProbe;
  if (!probe) {
    throw new Error("Scroll probe missing");
  }
  probe.stop();
  const lastApplyMarks = ["preview-apply-start", "preview-apply-end"].map((name) =>
    performance.getEntriesByName(name, "mark").at(-1)?.startTime ?? null
  );
  return {
    active: probe.active,
    done: probe.done,
    frameTimes: probe.frameTimes,
    flingStart: probe.flingStart,
    flingEnd: probe.flingEnd,
    longtasks: probe.longtasks,
    loafs: probe.loafs,
    scrollSteps: probe.scrollSteps,
    syncSpans: probe.syncSpans,
    syncErrors: probe.syncErrors,
    lastApplyMarks,
  };
}

function unionDuration(intervals: readonly { start: number; end: number }[]): number {
  const sorted = [...intervals].sort((left, right) => left.start - right.start);
  let total = 0;
  let start: number | undefined;
  let end = 0;
  for (const interval of sorted) {
    if (start === undefined) {
      start = interval.start;
      end = interval.end;
    } else if (interval.start <= end) {
      end = Math.max(end, interval.end);
    } else {
      total += end - start;
      start = interval.start;
      end = interval.end;
    }
  }
  return start === undefined ? total : total + end - start;
}

export function attributeSyncScrollSpans(
  frameTimes: readonly number[],
  spans: readonly SyncScrollDiagnosticSpan[],
): { frames: SyncScrollFrameAttribution[]; errors: string[] } {
  const errors: string[] = [];
  if (spans.some(({ kind, start, end }) =>
    !Number.isInteger(kind) || kind < 0 || kind > 4 ||
    !Number.isFinite(start) || !Number.isFinite(end) || end < start)) {
    return { frames: [], errors: ["invalid_span"] };
  }
  const frames: SyncScrollFrameAttribution[] = [];
  for (let index = 1; index < frameTimes.length; index += 1) {
    const start = frameTimes[index - 1];
    const end = frameTimes[index];
    if (start === undefined || end === undefined || !Number.isFinite(start) ||
      !Number.isFinite(end) || end <= start) {
      errors.push("invalid_frame_interval");
      continue;
    }
    const clippedByKind = Array.from({ length: 5 }, () => [] as { start: number; end: number }[]);
    const clippedAll: { start: number; end: number }[] = [];
    const counts = [0, 0, 0, 0, 0];
    for (const span of spans) {
      if (span.start >= start && span.start < end) counts[span.kind] = (counts[span.kind] ?? 0) + 1;
      const clippedStart = Math.max(start, span.start);
      const clippedEnd = Math.min(end, span.end);
      if (clippedEnd <= clippedStart) continue;
      const clipped = { start: clippedStart, end: clippedEnd };
      clippedByKind[span.kind]?.push(clipped);
      clippedAll.push(clipped);
    }
    frames.push({
      start,
      end,
      counts,
      overlapMs: clippedByKind.map(unionDuration),
      totalMs: unionDuration(clippedAll),
    });
  }
  return { frames, errors };
}

export function retainSyncScrollFrames(
  frames: readonly SyncScrollFrameAttribution[],
): SyncScrollFrameAttribution[] {
  return frames.filter((frame) => frame.totalMs > 0 || frame.counts.some((count) => count > 0) ||
    frame.end - frame.start > 32);
}

export function stopScrollProbe(): void {
  (window as unknown as ScrollProbeWindow).__scrollProbe?.stop();
}

export async function runSmoothScrollWithinBudget<T>(
  label: string,
  runner: ScrollProbeRunner<T>,
  evaluateAttempt: (probe: T) => string | null,
): Promise<void> {
  await expectWithinBudget(label, async () => {
    await runner.resetScroll();
    try {
      await runner.startProbe();
      const probe = await runner.runFling();
      return evaluateAttempt(probe);
    } finally {
      await runner.stopProbe();
    }
  });
}
