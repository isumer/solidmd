type Detail = { target: number } | { editorTop: number; previewTop: number; trusted: boolean };

// Playwright serializes this function into the renderer.
/* eslint-disable-next-line max-lines-per-function -- Keep the per-pane probes and their teardown in the serialized closure. */
export function startResizeTrace(options: number | { limit: number; watchScroll: boolean; sync?: boolean }) {
  const limit = typeof options === "number" ? options : options.limit;
  const startedAt = performance.now();
  const entries: [event: string, elapsedMs: number, detail?: Detail][] = [];
  let dropped = 0;
  const record = (event: string, detail?: Detail) => {
    if (entries.length === limit) {
      dropped += 1;
      return;
    }
    entries.push([event, performance.now() - startedAt, detail]);
  };
  const workspace = document.querySelector("#workspace");
  if (!workspace) throw new Error("Missing workspace");
  let restored = false;
  let onRestore: (() => void) | undefined;
  const observer = new MutationObserver(() => {
    restored = false;
    record(workspace.hasAttribute("data-resize-epoch") ? "epoch-start" : "epoch-clear");
  });
  observer.observe(workspace, { attributes: true, attributeFilter: ["data-resize-epoch"] });
  const listeners = new AbortController();
  const cleanup: (() => void)[] = [];
  const watch = (name: string, pane: HTMLElement) => {
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const original = descriptor?.set;
    if (!original || !descriptor.get || Object.hasOwn(pane, "scrollTop")) throw new Error("Cannot trace scrollTop");
    const set = (target: number) => {
      if (typeof options !== "number" && options.sync) {
        const before = pane.scrollTop;
        original.call(pane, target);
        if (before !== pane.scrollTop) record(name + "-change", { target: pane.scrollTop });
        return;
      }
      original.call(pane, target);
      if (name === "editor") {
        record("editor-write", { target });
      } else if (workspace.hasAttribute("data-resize-epoch")) {
        record(restored ? "resize-settle-write" : "restore-write", { target });
        if (!restored) onRestore?.();
        restored = true;
      }
    };
    Object.defineProperty(pane, "scrollTop", { configurable: true, get: descriptor.get, set });
    cleanup.push(() => {
      if (Object.getOwnPropertyDescriptor(pane, "scrollTop")?.set === set) Reflect.deleteProperty(pane, "scrollTop");
    });
  };
  const stop = () => {
    observer.disconnect();
    listeners.abort();
    cleanup.splice(0).forEach((remove) => remove());
    onRestore = undefined;
    entries.length = 0;
    dropped = 0;
  };
  try {
    if (typeof options !== "number" && options.watchScroll) {
      const editor = document.querySelector<HTMLElement>("#editor .cm-scroller");
      const preview = document.querySelector<HTMLElement>("#preview");
      if (!editor || !preview) throw new Error("Missing scroll panes");
      for (const [name, pane] of [["editor", editor], ["preview", preview]] as const) {
        watch(name, pane);
        pane.addEventListener("scroll", (event) => record(`${name}-scroll-event`, {
          editorTop: editor.scrollTop, previewTop: preview.scrollTop, trusted: event.isTrusted,
        }), { passive: true, signal: listeners.signal });
      }
    }
  } catch (error) {
    stop();
    throw error;
  }
  return {
    read: () => ({ timeOrigin: performance.timeOrigin, startedAt, entries: entries.slice(), dropped }),
    afterRestore: (callback?: () => void) => { onRestore = callback; },
    stop,
  };
}
