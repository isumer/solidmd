import { describe, expect, it, vi } from "vitest";

import { CompareWorkerHandler } from "../../src/renderer/features/compare/worker";
import {
  MAX_COMPARE_TEXT_LENGTH,
  type CompareWorkerResponse,
} from "../../src/shared/workers/compare";

function withOwnProto<T extends object>(value: T): T {
  Object.defineProperty(value, "__proto__", {
    configurable: true,
    enumerable: true,
    value: { polluted: true },
  });
  return value;
}

describe("compare worker", () => {
  it("AC-R14-01 AC-R14-02: returns a typed compare result for one request", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler((response) => responses.push(response));

    handler.handle({ id: 4, left: "old word", right: "new word", highlight: "words" });

    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      id: 4,
      ok: true,
      state: { changeCount: 1, highlight: "words" },
    });
  });

  it("rejects non-objects, wrong keys, wrong types and prototype keys", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler((response) => responses.push(response));

    for (const request of [
      null,
      "compare",
      [],
      { id: 1, left: "left", right: "right" },
      { id: 1, left: "left", right: "right", highlight: "words", extra: true },
      { id: "1", left: "left", right: "right", highlight: "words" },
      { id: 1, left: 1, right: "right", highlight: "words" },
      { id: 1, left: "left", right: false, highlight: "words" },
      { id: 1, left: "left", right: "right", highlight: "pixels" },
      withOwnProto({ id: 1, left: "left", right: "right", highlight: "words" }),
    ]) {
      handler.handle(request);
    }

    expect(responses).toEqual([]);
  });

  it("rejects negative, fractional and unsafe request ids", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler((response) => responses.push(response));

    for (const id of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      handler.handle({ id, left: "left", right: "right", highlight: "words" });
    }

    expect(responses).toEqual([]);
  });

  it("rejects accessors and hostile request objects", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler((response) => responses.push(response));
    const accessor = { id: 1, right: "right", highlight: "words" };
    Object.defineProperty(accessor, "left", { enumerable: true, get: () => "left" });
    const hostile = new Proxy({}, {
      ownKeys: () => { throw new Error("hostile keys"); },
    });

    handler.handle(accessor);
    handler.handle(hostile);

    expect(responses).toEqual([]);
  });

  it("rejects oversized compare text", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler((response) => responses.push(response));
    const half = "x".repeat((MAX_COMPARE_TEXT_LENGTH / 2) + 1);

    handler.handle({
      id: 1,
      left: half + half,
      right: "right",
      highlight: "words",
    });
    handler.handle({
      id: 2,
      left: "left",
      right: half + half,
      highlight: "words",
    });

    expect(responses).toEqual([]);
  });

  it("returns a typed error when compare state creation fails", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler(
      (response) => responses.push(response),
      () => { throw new Error("failed"); },
    );

    handler.handle({ id: 8, left: "left", right: "right", highlight: "words" });

    expect(responses).toEqual([{ id: 8, ok: false, message: "failed" }]);
  });

  it("returns a string for a non-error compare failure", () => {
    const responses: CompareWorkerResponse[] = [];
    const handler = new CompareWorkerHandler(
      (response) => responses.push(response),
      () => { throw "failed"; },
    );

    handler.handle({ id: 9, left: "left", right: "right", highlight: "words" });

    expect(responses).toEqual([{ id: 9, ok: false, message: "failed" }]);
  });

  it("validates and dispatches messages at the worker entry", async () => {
    const workerScope = {
      onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
      postMessage: vi.fn(),
    };
    vi.stubGlobal("self", workerScope);
    try {
      vi.resetModules();
      await import("../../src/renderer/features/compare/compare.worker");

      const request = { id: 2, left: "old", right: "new", highlight: "words" };
      workerScope.onmessage?.({ data: "invalid" } as MessageEvent<unknown>);
      workerScope.onmessage?.({ data: request } as MessageEvent<unknown>);
      workerScope.onmessage?.({ data: { comparePhaseRequest: { ...request, extra: true } } } as MessageEvent<unknown>);
      workerScope.onmessage?.({ data: { comparePhaseRequest: { ...request, id: 3 } } } as MessageEvent<unknown>);
      workerScope.onmessage?.({ data: { ...request, id: 4 } } as MessageEvent<unknown>);

      expect(workerScope.postMessage).toHaveBeenCalledTimes(3);
      const plain = workerScope.postMessage.mock.calls[0]?.[0];
      const traced = workerScope.postMessage.mock.calls[1]?.[0];
      expect(plain).toMatchObject({ id: 2, ok: true, state: { changeCount: 1 } });
      expect(plain).not.toHaveProperty("comparePhaseTrace");
      expect(traced).toMatchObject({
        id: 3, ok: true, state: { changeCount: 1 },
        comparePhaseTrace: { timeOrigin: performance.timeOrigin, receiveAt: expect.any(Number), postAt: expect.any(Number) },
      });
      expect(traced.comparePhaseTrace.postAt).toBeGreaterThanOrEqual(traced.comparePhaseTrace.receiveAt);
      expect(workerScope.postMessage.mock.calls[2]?.[0]).not.toHaveProperty("comparePhaseTrace");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prepares the same alternatives with or without worker reply tracing", async () => {
    const workerScope = {
      onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
      postMessage: vi.fn(),
    };
    vi.useFakeTimers();
    vi.stubGlobal("self", workerScope);
    try {
      vi.resetModules();
      await import("../../src/renderer/features/compare/compare.worker");
      const plain = { id: 11, left: "blue", right: "green", highlight: "words" };
      workerScope.onmessage?.({ data: plain } as MessageEvent<unknown>);
      expect(workerScope.postMessage.mock.calls[0]?.[0]).toMatchObject({ id: 11, ok: true });
      await vi.runOnlyPendingTimersAsync();

      workerScope.onmessage?.({
        data: { comparePhaseRequest: { ...plain, id: 12 } },
      } as MessageEvent<unknown>);
      expect(workerScope.postMessage.mock.calls[2]?.[0]).toMatchObject({ id: 12, ok: true });
      await vi.runOnlyPendingTimersAsync();
      const regular = workerScope.postMessage.mock.calls[1]?.[0];
      const traced = workerScope.postMessage.mock.calls[3]?.[0];
      expect(regular.prepared).toHaveLength(1);
      expect(traced).toEqual({ ...regular, id: 12 });

      workerScope.postMessage.mockClear();
      const send = (id: number, left: string, right: string) =>
        workerScope.onmessage?.(new MessageEvent("message", { data: { ...plain, id, left, right } }));
      send(13, "blue", "green");
      send(14, "a".repeat(4097), "b");
      await vi.runOnlyPendingTimersAsync();
      expect(workerScope.postMessage.mock.calls.map(([message]) => message)).toEqual([
        expect.objectContaining({ id: 13, ok: true }),
        expect.objectContaining({ id: 14, ok: true }),
      ]);

      workerScope.postMessage.mockClear();
      send(15, "same", "same");
      await vi.runOnlyPendingTimersAsync();
      expect(workerScope.postMessage.mock.calls.map(([message]) => message)).toEqual([
        expect.objectContaining({ id: 15, ok: true, state: expect.objectContaining({ changeCount: 0 }) }),
      ]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
