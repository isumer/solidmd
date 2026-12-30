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
  frames: number[];
  longtasks: number[];
  loafs: LongAnimationFrame[];
  scrollSteps: number[];
}

interface ActiveScrollProbe extends ScrollProbe {
  frameRequest: number | null;
  flingRequest: number | null;
  stop: () => void;
}

interface ScrollProbeWindow {
  __scrollProbe?: ActiveScrollProbe;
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
    frames: [],
    longtasks: [],
    loafs: [],
    scrollSteps: [],
    frameRequest: null,
    flingRequest: null,
    stop: (): void => {
      probe.active = false;
      if (probe.frameRequest !== null) cancelAnimationFrame(probe.frameRequest);
      if (probe.flingRequest !== null) cancelAnimationFrame(probe.flingRequest);
      probe.frameRequest = null;
      probe.flingRequest = null;
      for (const observer of observers.splice(0)) observer.disconnect();
      if (scope.__scrollProbe === probe) delete scope.__scrollProbe;
    },
  };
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
    let previous = 0;
    const tick = (time: number): void => {
      probe.frameRequest = null;
      if (!probe.active) return;
      if (previous > 0) probe.frames.push(time - previous);
      previous = time;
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
      probe.done = true;
      return;
    }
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

export function readScrollProbe(): ScrollProbe {
  const probe = (window as unknown as ScrollProbeWindow).__scrollProbe;
  if (!probe) {
    throw new Error("Scroll probe missing");
  }
  probe.stop();
  return {
    active: probe.active,
    done: probe.done,
    frames: probe.frames,
    longtasks: probe.longtasks,
    loafs: probe.loafs,
    scrollSteps: probe.scrollSteps,
  };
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
