// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  installScrollProbe,
  isScrollProbeDone,
  readScrollProbe,
  runSmoothScrollWithinBudget,
  startFlingScroll,
  stopScrollProbe,
  type ScrollProbeSnapshot,
} from "../e2e/scrollProbe";

interface FakeObserver {
  readonly types: string[];
  readonly callback: (list: { getEntries: () => unknown[] }) => void;
  disconnected: boolean;
}

interface FakeRendererEnvironment {
  readonly activeObservers: Set<FakeObserver>;
  readonly allObservers: FakeObserver[];
  readonly pendingRafs: Map<number, FrameRequestCallback>;
  readonly cancelledRafs: number[];
  readonly preview: { scrollTop: number };
  readonly scope: Record<string, unknown>;
  now: number;
  failObserveType: string | null;
  emit: (type: string, entry: unknown) => number;
  runNextFrame: (timestamp: number) => void;
}

function createFakeRenderer(): FakeRendererEnvironment {
  const activeObservers = new Set<FakeObserver>();
  const allObservers: FakeObserver[] = [];
  const pendingRafs = new Map<number, FrameRequestCallback>();
  const cancelledRafs: number[] = [];
  const preview = { scrollTop: 0 };
  const scope: Record<string, unknown> = {};
  let nextRafId = 1;

  const env: FakeRendererEnvironment = {
    activeObservers,
    allObservers,
    pendingRafs,
    cancelledRafs,
    preview,
    scope,
    now: 0,
    failObserveType: null,
    emit(type, entry) {
      let delivered = 0;
      for (const observer of [...activeObservers]) {
        if (!observer.types.includes(type)) continue;
        delivered += 1;
        observer.callback({ getEntries: () => [entry] });
      }
      return delivered;
    },
    runNextFrame(timestamp) {
      env.now = timestamp;
      const queued = [...pendingRafs.entries()];
      pendingRafs.clear();
      for (const [, callback] of queued) callback(timestamp);
    },
  };

  class FakePerformanceObserver {
    private readonly record: FakeObserver;
    constructor(callback: (list: { getEntries: () => unknown[] }) => void) {
      this.record = { types: [], callback, disconnected: false };
      allObservers.push(this.record);
    }
    observe(options: { type?: string }): void {
      if (options.type === env.failObserveType) {
        throw new Error(`unsupported entry type: ${options.type}`);
      }
      if (options.type !== undefined) this.record.types.push(options.type);
      activeObservers.add(this.record);
    }
    disconnect(): void {
      this.record.disconnected = true;
      activeObservers.delete(this.record);
    }
  }

  vi.stubGlobal("window", scope);
  vi.stubGlobal("document", {
    querySelector: (selector: string) => (selector === "#preview" ? preview : null),
  });
  vi.stubGlobal("PerformanceObserver", FakePerformanceObserver);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextRafId;
    nextRafId += 1;
    pendingRafs.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    cancelledRafs.push(id);
    pendingRafs.delete(id);
  });
  vi.spyOn(performance, "now").mockImplementation(() => env.now);

  return env;
}

describe("scroll probe lifecycle across budget retries", () => {
  let env: FakeRendererEnvironment;

  beforeEach(() => {
    env = createFakeRenderer();
  });

  afterEach(() => {
    stopScrollProbe();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("disconnects observers and cancels rAF chains across consecutive retry attempts", async () => {
    const activeCountsDuringAttempts: number[] = [];
    const activeCountsBetweenAttempts: number[] = [];
    const observedProbes: ScrollProbeSnapshot[] = [];
    let attempt = 0;

    await runSmoothScrollWithinBudget(
      "scroll retry test",
      {
        resetScroll: async () => {
          if (attempt > 0) activeCountsBetweenAttempts.push(env.activeObservers.size);
          env.preview.scrollTop = 0;
        },
        startProbe: async () => {
          attempt += 1;
          installScrollProbe();
          activeCountsDuringAttempts.push(env.activeObservers.size);
        },
        runFling: async () => {
          const base = attempt * 10_000;
          env.now = base;
          startFlingScroll();
          env.runNextFrame(base + 16);
          if (attempt === 1) {
            expect(env.emit("longtask", { duration: 60 })).toBe(1);
            expect(env.emit("long-animation-frame", {
              startTime: base + 16,
              duration: 65,
              blockingDuration: 15,
              renderStart: base + 20,
              styleAndLayoutStart: base + 30,
              scripts: [],
            })).toBe(1);
            env.runNextFrame(base + 56);
            for (let elapsed = 72; elapsed <= 1_016; elapsed += 16) {
              env.runNextFrame(base + elapsed);
            }
          } else {
            for (let elapsed = 32; elapsed <= 1_008; elapsed += 16) {
              env.runNextFrame(base + elapsed);
            }
          }
          expect(isScrollProbeDone()).toBe(true);
          return readScrollProbe();
        },
        stopProbe: async () => {
          stopScrollProbe();
        },
      },
      (probe) => {
        observedProbes.push(probe);
        const intervals = probe.frameTimes.slice(1).map((end, index) => end - (probe.frameTimes[index] ?? 0));
        const slow = intervals.filter((duration) => duration > 32);
        return slow.length === 0 && probe.longtasks.length === 0
          ? null
          : "over budget";
      },
    );

    expect(attempt).toBe(2);
    expect(activeCountsDuringAttempts).toEqual([2, 2]);
    expect(activeCountsBetweenAttempts).toEqual([0]);
    expect(env.activeObservers.size).toBe(0);
    expect(env.pendingRafs.size).toBe(0);
    expect(env.scope["__scrollProbe"]).toBeUndefined();
    expect(env.allObservers).toHaveLength(4);
    expect(env.allObservers.every((observer) => observer.disconnected)).toBe(true);
    expect(env.emit("longtask", { duration: 99 })).toBe(0);
    expect(observedProbes[0]?.longtasks).toEqual([60]);
    expect(observedProbes[0]?.flingStart).toBe(10_016);
    expect(observedProbes[0]?.flingEnd).toBe(11_000);
    expect(observedProbes[1]?.longtasks).toEqual([]);
    expect(observedProbes[1]?.frameTimes.slice(0, 2)).toEqual([20_016, 20_032]);
  });

  it("records the callback arrival separately from the animation timestamp", () => {
    installScrollProbe();
    const tick = [...env.pendingRafs.values()][0]!;
    env.pendingRafs.clear();
    env.now = 127;
    tick(100);
    const sample = readScrollProbe();
    expect(sample.frameTimes).toEqual([100]);
    expect(sample.arrivals).toEqual([127]);
    expect(env.pendingRafs.size).toBe(0);
  });

  it("closes observers and cancels both rAF chains when an attempt throws", async () => {
    const capturedCallbacks: FrameRequestCallback[] = [];

    await expect(runSmoothScrollWithinBudget(
      "scroll throw test",
      {
        resetScroll: async () => {
          env.preview.scrollTop = 0;
        },
        startProbe: async () => {
          installScrollProbe();
        },
        runFling: async () => {
          startFlingScroll();
          env.runNextFrame(16);
          capturedCallbacks.push(...env.pendingRafs.values());
          expect(env.activeObservers.size).toBe(2);
          expect(env.pendingRafs.size).toBe(2);
          throw new Error("fling poll timed out");
        },
        stopProbe: async () => {
          stopScrollProbe();
        },
      },
      () => null,
    )).rejects.toThrow("fling poll timed out");

    expect(env.activeObservers.size).toBe(0);
    expect(env.pendingRafs.size).toBe(0);
    expect(env.allObservers).toHaveLength(2);
    expect(env.allObservers.every((observer) => observer.disconnected)).toBe(true);
    expect(env.scope["__scrollProbe"]).toBeUndefined();

    const scrollAfterThrow = env.preview.scrollTop;
    for (const staleCallback of capturedCallbacks) staleCallback(32);
    expect(env.preview.scrollTop).toBe(scrollAfterThrow);
    expect(env.pendingRafs.size).toBe(0);
  });

  it("disconnects already-registered observers when setup throws", async () => {
    env.failObserveType = "long-animation-frame";

    await expect(runSmoothScrollWithinBudget(
      "scroll setup throw test",
      {
        resetScroll: async () => {
          env.preview.scrollTop = 0;
        },
        startProbe: async () => {
          installScrollProbe();
        },
        runFling: async () => readScrollProbe(),
        stopProbe: async () => {
          stopScrollProbe();
        },
      },
      () => null,
    )).rejects.toThrow("unsupported entry type: long-animation-frame");

    expect(env.activeObservers.size).toBe(0);
    expect(env.pendingRafs.size).toBe(0);
    expect(env.allObservers.every((observer) => observer.disconnected)).toBe(true);
    expect(env.scope["__scrollProbe"]).toBeUndefined();
  });

  it("replaces a previous active probe without leaking observers or rAF", () => {
    installScrollProbe();
    expect(env.activeObservers.size).toBe(2);
    expect(env.pendingRafs.size).toBe(1);

    installScrollProbe();
    expect(env.activeObservers.size).toBe(2);
    expect(env.pendingRafs.size).toBe(1);
    expect(env.allObservers.slice(0, 2).every((observer) => observer.disconnected)).toBe(true);

    stopScrollProbe();
    expect(env.activeObservers.size).toBe(0);
    expect(env.pendingRafs.size).toBe(0);
  });
});
