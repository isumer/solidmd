import { afterEach, describe, expect, it, vi } from "vitest";

import { installResizeWorkDiagnostic, type ResizeWorkDiagnostic } from "../../src/shared/diagnostics/resizeWork";
import { attachResizeWork, summarizeResizeWork } from "../e2e/resizeWorkOverlaps";

interface Entry {
  startTime: number;
  duration: number;
}

function setup() {
  let now = 10;
  const callbacks = new Map<number, (deadline: unknown) => void>();
  const native = vi.fn((callback: (deadline: unknown) => void) => {
    const id = callbacks.size + 1;
    callbacks.set(id, callback);
    return id;
  });
  const observer = {
    observe: vi.fn(),
    takeRecords: vi.fn<() => Entry[]>().mockReturnValue([]),
    disconnect: vi.fn(),
  };
  const deliver = { entries: (_entries: Entry[], _drop?: number) => {} };
  class Observer {
    static supportedEntryTypes = ["long-animation-frame"];
    observe = observer.observe;
    takeRecords = observer.takeRecords;
    disconnect = observer.disconnect;

    constructor(callback: (list: { getEntries(): Entry[] }, observer: Observer,
      options?: { droppedEntriesCount: number }) => void) {
      deliver.entries = (entries, drop) => callback({ getEntries: () => entries }, this,
        drop === undefined ? undefined : { droppedEntriesCount: drop });
    }
  }
  vi.stubGlobal("top", globalThis);
  vi.stubGlobal("resizeWorkDiagnostic", undefined);
  vi.stubGlobal("requestIdleCallback", native);
  vi.stubGlobal("PerformanceObserver", Observer);
  vi.stubGlobal("performance", { now: () => now, timeOrigin: 1000 });
  const hook = () => {
    const value = Reflect.get(globalThis, "resizeWorkDiagnostic") as ResizeWorkDiagnostic | undefined;
    if (value === undefined) throw new Error("Diagnostic hook missing");
    return value;
  };
  return { native, callbacks, observer, deliver, hook, setTime: (time: number) => { now = time; } };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resize work diagnostic", () => {
  it("leaves child documents and duplicate installations untouched", () => {
    const fixture = setup();
    vi.stubGlobal("top", {});
    installResizeWorkDiagnostic();
    expect(Reflect.get(globalThis, "requestIdleCallback")).toBe(fixture.native);
    vi.stubGlobal("top", globalThis);
    installResizeWorkDiagnostic();
    const first = fixture.hook();
    installResizeWorkDiagnostic();
    expect(fixture.hook()).toBe(first);
    first.stop();
  });

  it("records parser identity and deadline while allowing queued callbacks to survive stop", () => {
    const fixture = setup();
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    const deadline = { didTimeout: false };
    const callback = vi.fn(() => fixture.setTime(79));
    const late = vi.fn();
    Object.defineProperty(callback, "__solidmdResizeParser", { value: true });
    const first = requestIdleCallback(callback);
    const second = requestIdleCallback(late);
    hook.start();
    hook.start();
    fixture.setTime(20);
    fixture.callbacks.get(first)?.(deadline);
    const snapshot = hook.stop();
    fixture.callbacks.get(second)?.(deadline);
    expect(snapshot.idle).toEqual([[first, 1, 20, 79]]);
    expect(callback).toHaveBeenCalledExactlyOnceWith(deadline);
    expect(late).toHaveBeenCalledExactlyOnceWith(deadline);
    expect(fixture.observer.observe).toHaveBeenCalledOnce();
    expect(Reflect.get(globalThis, "requestIdleCallback")).toBe(fixture.native);
  });

  it("marks a window incomplete when a native callback was already queued", () => {
    const fixture = setup();
    const callback = vi.fn();
    const id = requestIdleCallback(callback);
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    hook.start();
    fixture.callbacks.get(id)?.({});
    fixture.setTime(100);
    const snapshot = hook.stop();
    const timing = { timeOrigin: 1000, windowStart: 10, windowEnd: 80, longTaskDropped: 0,
      longTaskEntries: [[10, 60]] as const };
    expect(callback).toHaveBeenCalledOnce();
    expect(snapshot.idlePreexistingUnknown).toBe(1);
    expect(summarizeResizeWork(timing, snapshot).tasks[0]).toMatchObject({ idle: [], idleCovered: 0 });
  });

  it("records the end of a throwing ordinary idle callback and preserves its error", () => {
    const fixture = setup();
    const failure = new Error("callback");
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    hook.start();
    const id = requestIdleCallback(() => { fixture.setTime(77); throw failure; });
    expect(() => fixture.callbacks.get(id)?.({})).toThrow(failure);
    expect(hook.stop().idle).toEqual([[id, null, 10, 77]]);
  });

  it("preserves callback return and error when a marker getter would throw", () => {
    const fixture = setup();
    const failure = new Error("callback");
    const value = {};
    const readMarker = vi.fn(() => { throw new Error("marker getter"); });
    const callback = Object.defineProperty(() => value, "__solidmdResizeParser", { get: readMarker });
    const throwing = Object.defineProperty(() => { throw failure; }, "__solidmdResizeParser", { get: readMarker });
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    hook.start();
    const returned = requestIdleCallback(callback);
    const thrown = requestIdleCallback(throwing);
    expect(fixture.callbacks.get(returned)?.({})).toBe(value);
    expect(() => fixture.callbacks.get(thrown)?.({})).toThrow(failure);
    expect(readMarker).not.toHaveBeenCalled();
    expect(hook.stop().idle).toEqual([[returned, null, 10, 10], [thrown, null, 10, 10]]);
  });

  it("retains reported frame loss and queued numbers without script metadata", () => {
    const fixture = setup();
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    hook.start();
    const entry = { startTime: 10, duration: 60, renderStart: 20, styleAndLayoutStart: 30,
      scripts: [{ startTime: 10, duration: 10, executionStart: 11, forcedStyleAndLayoutDuration: 2,
        pauseDuration: 0, sourceURL: "metadata" }] };
    fixture.deliver.entries([entry], 2);
    fixture.observer.takeRecords.mockReturnValue([{ ...entry, startTime: 11 }]);
    fixture.setTime(100);
    const snapshot = hook.stop();
    const timing = { timeOrigin: 1000, windowStart: 10, windowEnd: 80, longTaskDropped: 0,
      longTaskEntries: [[10, 60]] as const };
    expect(snapshot.frames).toEqual([
      [10, 60, 20, 30, [[10, 10, 11, 2, 0]]], [11, 60, 20, 30, [[10, 10, 11, 2, 0]]],
    ]);
    expect(snapshot.frameDropped).toBe(2);
    expect(summarizeResizeWork(timing, snapshot).tasks[0]).toMatchObject({ framesCovered: 0, idleCovered: 0 });
    expect(summarizeResizeWork({ ...timing, timeOrigin: 999 }, snapshot).tasks[0])
      .toMatchObject({ frames: [], idle: [], framesCovered: 0, idleCovered: 0 });
  });

  it.each(["observe", "takeRecords", "disconnect"] as const)("restores native idle after %s fails", (method) => {
    const fixture = setup();
    fixture.observer[method].mockImplementationOnce(() => { throw new Error("observer"); });
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    if (method === "observe") {
      expect(() => hook.start()).toThrow("observer");
      hook.stop();
    } else {
      hook.start();
      expect(() => hook.stop()).toThrow("observer");
    }
    expect(fixture.observer.disconnect).toHaveBeenCalledOnce();
    expect(Reflect.get(globalThis, "resizeWorkDiagnostic")).toBeUndefined();
    expect(Reflect.get(globalThis, "requestIdleCallback")).toBe(fixture.native);
  });

  it("reports unsupported browser APIs without installing an idle wrapper", () => {
    const fixture = setup();
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.stubGlobal("PerformanceObserver", undefined);
    installResizeWorkDiagnostic();
    const hook = fixture.hook();
    hook.start();
    expect(hook.stop()).toMatchObject({ idleSupported: 0, frameSupported: 0, idle: [], frames: [] });
    expect(Reflect.get(globalThis, "requestIdleCallback")).toBeUndefined();
  });
});

it("reports unavailable observations after a read failure and tolerates attachment failure", async () => {
  const timing = { timeOrigin: 1000, windowStart: 10, windowEnd: 80, longTaskDropped: 0,
    longTaskEntries: [[10, 60]] as const };
  const read = vi.fn().mockRejectedValue(new Error("read"));
  const attach = vi.fn().mockRejectedValue(new Error("attachment"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await attachResizeWork(timing, read, attach);
  expect(attach).toHaveBeenCalledExactlyOnceWith(JSON.stringify(summarizeResizeWork(timing, null)));
});
