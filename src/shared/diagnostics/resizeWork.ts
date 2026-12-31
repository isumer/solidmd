interface Entry {
  readonly startTime: number;
  readonly duration: number;
}

interface ScriptEntry extends Entry {
  readonly executionStart: number;
  readonly forcedStyleAndLayoutDuration: number;
  readonly pauseDuration: number;
}

interface FrameEntry extends Entry {
  readonly renderStart: number;
  readonly styleAndLayoutStart: number;
  readonly scripts?: readonly ScriptEntry[];
}

interface Observer {
  observe(options: { type: string }): void;
  takeRecords(): readonly Entry[];
  disconnect(): void;
}

type IdleCallback = (this: unknown, deadline: unknown) => void;
type IdleRequest = (this: unknown, callback: IdleCallback, ...options: unknown[]) => number;

interface Scope {
  readonly top: unknown;
  readonly performance: { now(): number; timeOrigin: number };
  readonly PerformanceObserver?: {
    readonly supportedEntryTypes: readonly string[];
    new (callback: (list: { getEntries(): readonly Entry[] }, observer: Observer,
      options?: { droppedEntriesCount?: number }) => void): Observer;
  };
  requestIdleCallback?: IdleRequest;
  resizeWorkDiagnostic?: ResizeWorkDiagnostic;
}

type IdleRow = [id: number, kind: 1 | null, start: number, end: number];
type ScriptRow = [start: number, duration: number, executionStart: number, forcedLayout: number, pause: number];
type FrameRow = [start: number, duration: number, renderStart: number, styleAndLayoutStart: number,
  scripts: ScriptRow[] | null];

export interface ResizeWorkSnapshot {
  readonly timeOrigin: number;
  readonly startedAt: number | null;
  readonly readAt: number;
  readonly idleSupported: number;
  readonly idlePreexistingUnknown: number;
  readonly frameSupported: number;
  readonly frameDropped: number;
  readonly idle: readonly IdleRow[];
  readonly frames: readonly FrameRow[];
}

export interface ResizeWorkDiagnostic {
  start(): void;
  stop(): ResizeWorkSnapshot;
}

// Serialized by Playwright in the renderer before resize.
// eslint-disable-next-line max-lines-per-function -- The renderer script must serialize without imports.
export function installResizeWorkDiagnostic(): void {
  "use strict";
  const scope = globalThis as unknown as Scope;
  if (scope.top !== scope || scope.resizeWorkDiagnostic !== undefined) return;
  const nativeRequest = scope.requestIdleCallback;
  const idle: IdleRow[] = [];
  const frames: FrameRow[] = [];
  const clock = scope.performance;
  let frameDropped = 0;
  let startedAt: number | null = null;
  let active = false;
  let observer: Observer | undefined;

  const collect = (entries: readonly Entry[]) => {
    for (const entry of entries as readonly FrameEntry[]) {
      frames.push([entry.startTime, entry.duration, entry.renderStart, entry.styleAndLayoutStart,
        entry.scripts?.map((script): ScriptRow => [
          script.startTime, script.duration, script.executionStart,
          script.forcedStyleAndLayoutDuration, script.pauseDuration,
        ]) ?? null]);
    }
  };
  const ObserverConstructor = scope.PerformanceObserver;
  const frameSupported = ObserverConstructor?.supportedEntryTypes.includes("long-animation-frame") === true;

  const parserKind = (callback: IdleCallback): IdleRow[1] => {
    try {
      const marker = Object.getOwnPropertyDescriptor(callback, "__solidmdResizeParser");
      return marker?.value === true ? 1 : null;
    } catch {
      return null;
    }
  };

  const request: IdleRequest = function (callback, ...options) {
    if (nativeRequest === undefined) throw new Error("Idle callback unavailable");
    if (typeof callback !== "function") return nativeRequest.call(this, callback, ...options);
    let id: number;
    const run: IdleCallback = function (deadline) {
      if (!active) return Reflect.apply(callback, this, [deadline]);
      const start = clock.now();
      try {
        return Reflect.apply(callback, this, [deadline]);
      } finally {
        idle.push([id, parserKind(callback), start, clock.now()]);
      }
    };
    id = nativeRequest.call(this, run, ...options);
    return id;
  };
  if (nativeRequest !== undefined) scope.requestIdleCallback = request;

  scope.resizeWorkDiagnostic = {
    start() {
      if (active) return;
      if (frameSupported && ObserverConstructor !== undefined) {
        observer = new ObserverConstructor((list, _observer, options) => {
          frameDropped += options?.droppedEntriesCount ?? 0;
          collect(list.getEntries());
        });
        observer.observe({ type: "long-animation-frame" });
      }
      startedAt = clock.now();
      active = true;
    },
    stop() {
      active = false;
      try {
        try {
          if (observer !== undefined) collect(observer.takeRecords());
        } finally {
          observer?.disconnect();
        }
      } finally {
        if (nativeRequest !== undefined && scope.requestIdleCallback === request) {
          scope.requestIdleCallback = nativeRequest;
        }
        delete scope.resizeWorkDiagnostic;
      }
      return {
        timeOrigin: clock.timeOrigin, startedAt, readAt: clock.now(),
        idleSupported: Number(nativeRequest !== undefined),
        // Native idle handles queued before installation cannot be enumerated.
        idlePreexistingUnknown: 1,
        frameSupported: Number(frameSupported), frameDropped, idle, frames,
      };
    },
  };
}
