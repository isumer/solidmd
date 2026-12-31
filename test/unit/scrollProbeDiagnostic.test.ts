// @vitest-environment jsdom

import { expect, it, vi } from "vitest";

import {
  attributeSyncScrollSpans,
  installScrollProbe,
  readScrollProbe,
  retainSyncScrollFrames,
} from "../e2e/scrollProbe";
import { SyncScrollController } from "../../src/renderer/features/sync-scroll/controller";

it("counts overlapping diagnostic spans once in the rAF union", () => {
  const result = attributeSyncScrollSpans([0, 16], [
    { kind: 0, start: 2, end: 12 },
    { kind: 1, start: 4, end: 10 },
    { kind: 3, start: 8, end: 9 },
    { kind: 4, start: 8.25, end: 8.75 },
  ]);

  expect(result.errors).toEqual([]);
  expect(result.frames).toEqual([{
    start: 0,
    end: 16,
    counts: [1, 1, 0, 1, 1],
    overlapMs: [10, 6, 0, 1, 0.5],
    totalMs: 10,
  }]);
});

it("returns fixed errors for invalid spans and frame intervals", () => {
  expect(attributeSyncScrollSpans([16, 16], []).errors).toEqual([
    "invalid_frame_interval",
  ]);
  expect(attributeSyncScrollSpans([0, 16], [
    { kind: 0, start: 4, end: Number.NaN },
  ])).toEqual({ frames: [], errors: ["invalid_span"] });
});

it("retains zero-duration call starts and slow frames with zero calls", () => {
  const { frames } = attributeSyncScrollSpans([0, 16, 32, 65], [
    { kind: 4, start: 16, end: 16 },
  ]);
  const retained = retainSyncScrollFrames(frames);

  expect(retained.map(({ start, end, counts, totalMs }) => ({ start, end, counts, totalMs })))
    .toEqual([
      { start: 16, end: 32, counts: [0, 0, 0, 0, 1], totalMs: 0 },
      { start: 32, end: 65, counts: [0, 0, 0, 0, 0], totalMs: 0 },
    ]);
});

it("restores the diagnostic hook and reports an unmatched interval with a fixed code", () => {
  vi.stubGlobal("PerformanceObserver", class {
    observe(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  expect((window as Window & { __recordSyncScrollDiagnostic?: unknown })
    .__recordSyncScrollDiagnostic).toBeUndefined();
  try {
    installScrollProbe();
    const scope = window as Window & {
      __recordSyncScrollDiagnostic?: (kind: number, phase: number, time: number) => void;
    };
    scope.__recordSyncScrollDiagnostic?.(2, 0, 10);
    const snapshot = readScrollProbe();
    expect(snapshot.syncErrors).toEqual(["incomplete_interval"]);
    expect(scope.__recordSyncScrollDiagnostic).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("captures paired spans from the live controller methods", () => {
  vi.stubGlobal("PerformanceObserver", class {
    observe(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  const editorScroll = document.createElement("div");
  const preview = document.createElement("div");
  const controller = new SyncScrollController({
    blockLine: () => 0,
    editorScroll,
    preview,
    requestFrame: () => 1,
    sourceLineAtEditorTop: () => 1,
    scrollEditorToLine: () => undefined,
  });
  installScrollProbe();
  try {
    const measured = controller as unknown as {
      measureSyncScrollMethod<T>(kind: 0 | 1 | 2 | 3 | 4, work: () => T): T;
      refreshAndReapply(): void;
      refreshPageGeometry(previewTop: number, scrollTop: number): void;
      updateDeferredSections(
        geometry: readonly [],
        parents: readonly (HTMLElement | null)[],
        starts: readonly number[],
        deferredParents: ReadonlySet<HTMLElement>,
      ): void;
    };
    measured.refreshAndReapply();
    measured.refreshPageGeometry(0, 0);
    measured.updateDeferredSections([], [], [], new Set());
    measured.measureSyncScrollMethod(4, () => undefined);
    const snapshot = readScrollProbe();
    expect(snapshot.syncErrors).toEqual([]);
    expect(snapshot.syncSpans.map(({ kind }) => kind).sort()).toEqual([0, 1, 2, 2, 3, 4]);
    expect((window as Window & { __recordSyncScrollDiagnostic?: unknown })
      .__recordSyncScrollDiagnostic).toBeUndefined();
  } finally {
    controller.dispose();
    vi.unstubAllGlobals();
  }
});
