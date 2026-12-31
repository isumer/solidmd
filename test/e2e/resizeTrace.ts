import type { ResizeTraceDetail } from "../../src/renderer/core/resizeTrace";

// Playwright serializes this function into the renderer.
export function startResizeTrace(options: number | { limit: number; watchScroll: boolean }) {
  const limit = typeof options === "number" ? options : options.limit;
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
  const listeners = new AbortController();
  if (typeof options !== "number" && options.watchScroll) {
    window.recordScrollPositionTrace = record;
    const editor = document.querySelector<HTMLElement>(".cm-scroller");
    const preview = document.querySelector<HTMLElement>("#preview");
    for (const [name, pane] of [["editor", editor], ["preview", preview]] as const) {
      pane?.addEventListener("scroll", (event) => record(`${name}-scroll-event`, {
        editorTop: editor?.scrollTop ?? -1,
        previewTop: preview?.scrollTop ?? -1,
        trusted: event.isTrusted,
      }), { passive: true, signal: listeners.signal });
    }
  }
  return {
    read: () => ({ timeOrigin: performance.timeOrigin, startedAt, entries: entries.slice(), dropped }),
    stop: () => {
      listeners.abort();
      if (window.recordScrollPositionTrace === record) delete window.recordScrollPositionTrace;
      if (window.recordResizeTrace === record) delete window.recordResizeTrace;
      entries.length = 0;
      dropped = 0;
    },
  };
}
