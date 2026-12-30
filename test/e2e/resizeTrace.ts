import type { ResizeTraceDetail } from "../../src/renderer/core/resizeTrace";

// Playwright serializes this function into the renderer.
export function startResizeTrace(limit: number) {
  const startedAt = performance.now();
  const entries: [event: string, elapsedMs: number, detail?: ResizeTraceDetail][] = [];
  let dropped = 0;
  const record: NonNullable<Window["recordResizeTrace"]> = (event, detail) => {
    if (entries.length === limit) {
      dropped += 1;
      return;
    }
    entries.push([event, performance.now() - startedAt, detail]);
  };
  window.recordResizeTrace = record;
  return {
    read: () => ({ timeOrigin: performance.timeOrigin, startedAt, entries: entries.slice(), dropped }),
    stop: () => {
      if (window.recordResizeTrace === record) delete window.recordResizeTrace;
      entries.length = 0;
      dropped = 0;
    },
  };
}
