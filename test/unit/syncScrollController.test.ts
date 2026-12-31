// @vitest-environment jsdom
/* eslint-disable max-lines -- Sync-scroll scenarios share one stateful DOM fixture. */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { SyncScrollController } from "../../src/renderer/features/sync-scroll/controller";
import type { R3PreparationEvent } from "../../src/renderer/features/sync-scroll/r3PreparationTrace";
import { resizeScrollDirection } from "../../src/renderer/features/sync-scroll/resizeInput";

import { ViewController } from "../../src/renderer/features/views/viewController";

function rect(top: number, height: number): DOMRect {
  return {
    top, height, bottom: top + height, left: 0, right: 800, width: 800,
    x: 0, y: top, toJSON: () => ({}),
  };
}

interface PageFixture {
  height: number;
  readonly line: number;
}

function setup(initial: readonly PageFixture[] = [
  { line: 1, height: 100 },
  { line: 10, height: 200 },
  { line: 20, height: 240 },
], initialBlockCount = 1, isActive: () => boolean = () => true,
getResizeEpoch?: () => string | undefined, captureEditorAnchor?: () => () => number | null) {
  document.body.innerHTML = `<div id="editor"></div><div id="preview"></div>`;
  const editorScroll = document.querySelector<HTMLElement>("#editor");
  const preview = document.querySelector<HTMLElement>("#preview");
  if (editorScroll === null || preview === null) throw new Error("Missing scroll test element");
  let insideFrame = false;
  let layoutReadCount = 0;
  const recordLayoutRead = (): void => {
    if (insideFrame) layoutReadCount += 1;
  };
  Object.defineProperties(preview, {
    clientHeight: { get: () => { recordLayoutRead(); return 200; }, configurable: true },
    scrollHeight: { get: () => { recordLayoutRead(); return 1_000; }, configurable: true },
  });
  vi.spyOn(preview, "getBoundingClientRect").mockImplementation(() => {
    recordLayoutRead();
    return rect(0, 200);
  });
  const root = document.createElement("div");
  root.className = "preview-document";
  preview.append(root);
  const pages: PageFixture[] = [];
  let blockRectCount = 0;
  let pageRectCount = 0;
  const addPage = (fixture: PageFixture, blockCount = 1, parent = root, index = pages.length): void => {
    const page = document.createElement("div");
    page.className = "preview-page";
    pages.splice(index, 0, fixture);
    vi.spyOn(page, "getBoundingClientRect").mockImplementation(() => {
      recordLayoutRead();
      pageRectCount += 1;
      const index = pages.indexOf(fixture);
      const top = pages.slice(0, index).reduce((sum, item) => sum + item.height, 0);
      return rect(top - preview.scrollTop, fixture.height);
    });
    const querySelectorAll = page.querySelectorAll.bind(page);
    vi.spyOn(page, "querySelectorAll").mockImplementation((selectors: string) => {
      recordLayoutRead();
      return querySelectorAll(selectors);
    });
    for (let index = 0; index < blockCount; index += 1) {
      const block = document.createElement("div");
      block.className = "preview-block";
      block.dataset["line"] = String(fixture.line + index - 1);
      vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => {
        recordLayoutRead();
        blockRectCount += 1;
        const pageIndex = pages.indexOf(fixture);
        const pageTop = pages.slice(0, pageIndex).reduce((sum, item) => sum + item.height, 0);
        const blockHeight = fixture.height / blockCount;
        return rect(pageTop + index * blockHeight - preview.scrollTop, blockHeight);
      });
      page.append(block);
    }
    parent.append(page);
  };
  for (const fixture of initial) addPage(fixture, initialBlockCount);
  const frames: FrameRequestCallback[] = [];
  const scrollEditorToLine = vi.fn();
  let editorLine = 10;
  const controller = new SyncScrollController({
    blockLine: (element) => Number(element.dataset["line"]),
    editorScroll,
    ...(captureEditorAnchor === undefined ? {} : { captureEditorAnchor }),
    isActive,
    ...(getResizeEpoch === undefined ? {} : { getResizeEpoch }),
    preview,
    requestFrame: (callback) => {
      frames.push(callback);
      return frames.length;
    },
    sourceLineAtEditorTop: () => editorLine,
    scrollEditorToLine,
  });
  const flush = (): void => {
    const pending = frames.splice(0);
    for (const frame of pending) {
      insideFrame = true;
      try {
        frame(16);
      } finally {
        insideFrame = false;
      }
    }
  };
  flush();
  return {
    addPage,
    blockRects: () => blockRectCount,
    controller,
    editorScroll,
    frameCount: () => frames.length,
    queueFrame: (callback: FrameRequestCallback) => { frames.push(callback); },
    flush,
    layoutReads: () => layoutReadCount,
    pageRects: () => pageRectCount,
    pages,
    preview,
    root,
    scrollEditorToLine,
    setEditorLine: (line: number) => { editorLine = line; },
  };
}

interface PreparationTraceRun {
  readonly events: R3PreparationEvent[];
  readonly previewTops: number[];
}

function capturePreparationTraces(readPreviewTop: () => number): PreparationTraceRun[] {
  const traces: PreparationTraceRun[] = [];
  window.beginR3PreparationTrace = () => {
    const trace: PreparationTraceRun = { events: [], previewTops: [] };
    traces.push(trace);
    return (event: R3PreparationEvent): void => {
      trace.events.push(event);
      trace.previewTops.push(readPreviewTop());
    };
  };
  return traces;
}

describe("resize scroll input", () => {
  it("only treats vertical wheels and viewport navigation keys as scroll input", () => {
    const pane = document.createElement("section");
    expect(resizeScrollDirection(new WheelEvent("wheel", { deltaX: 80 }), pane, false)).toBeNull();
    expect(resizeScrollDirection(new WheelEvent("wheel", { deltaY: 60, ctrlKey: true }), pane, false))
      .toBeNull();
    expect(resizeScrollDirection(new KeyboardEvent("keydown", { key: "PageUp" }), pane, false))
      .toBe(-1);
    expect(resizeScrollDirection(new KeyboardEvent("keydown", { key: "Home", altKey: true }),
      pane, false)).toBeNull();
    const prevented = new KeyboardEvent("keydown", { key: "End", cancelable: true });
    prevented.preventDefault();
    expect(resizeScrollDirection(prevented, pane, false)).toBeNull();
    expect(resizeScrollDirection(new KeyboardEvent("keydown", { key: " " }), pane, false))
      .toBeNull();
  });

  it("recognizes preview space scrolling without treating a button activation as scroll", () => {
    const pane = document.createElement("section");
    const button = document.createElement("button");
    pane.append(button);
    let direction: number | null | undefined;
    pane.addEventListener("keydown", (event) => {
      direction = resizeScrollDirection(event, pane, true);
    });
    pane.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));
    expect(direction).toBe(1);
    pane.dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true }));
    expect(direction).toBe(-1);
    button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(direction).toBeNull();
  });
});

describe("sync scroll controller", () => {
  it("does not read geometry or schedule refresh while the preview is hidden", () => {
    vi.useFakeTimers();
    const editorScroll = document.createElement("div");
    const preview = document.createElement("div");
    const page = document.createElement("div");
    page.className = "preview-page";
    preview.append(page);
    document.body.append(editorScroll, preview);
    const previewRect = vi.spyOn(preview, "getBoundingClientRect");
    const pageRect = vi.spyOn(page, "getBoundingClientRect");
    const requestFrame = vi.fn(() => 1);
    const controller = new SyncScrollController({
      blockLine: () => 1,
      editorScroll,
      isActive: () => true,
      preview,
      previewVisibility: { isHidden: () => true, observe: () => ({ flush: () => {}, disconnect: () => {} }) },
      requestFrame,
      sourceLineAtEditorTop: () => 1,
      scrollEditorToLine: vi.fn(),
    });
    try {
      expect(requestFrame).not.toHaveBeenCalled();
      preview.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      controller.refreshAnchors();
      editorScroll.dispatchEvent(new Event("resizeepochchange"));
      page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));

      expect(previewRect).not.toHaveBeenCalled();
      expect(pageRect).not.toHaveBeenCalled();
      expect(requestFrame).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.dispose();
      editorScroll.remove();
      preview.remove();
      vi.useRealTimers();
    }
  });
  beforeEach(() => {
    localStorage.clear();
    vi.useRealTimers();
  });

  function withEditorResize(
    run: (state: ReturnType<typeof setup>, workspace: HTMLElement) => void,
    isActive?: () => boolean,
  ) {
    vi.useFakeTimers();
    const workspace = document.createElement("div");
    const state = setup(undefined, 1, isActive, () => workspace.dataset["resizeEpoch"]);
    new ViewController({
      divider: document.createElement("div"),
      editorScroll: state.editorScroll,
      skipInitialMeasurement: true,
      workspace,
    });
    try {
      state.editorScroll.scrollTop = 100;
      window.dispatchEvent(new Event("resize"));
      expect(workspace.dataset["resizeEpoch"]).toBeDefined();
      state.setEditorLine(20);
      run(state, workspace);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      vi.useRealTimers();
    }
  }

  function observeSettledPage(page: Element | null): (height: number) => void {
    let deliver: ((height: number) => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}

      observe(target: Element, options?: ResizeObserverOptions): void {
        if (target !== page || options?.box !== "border-box") return;
        deliver = (height) => this.callback([
          { target, borderBoxSize: [{ blockSize: height }] } as unknown as ResizeObserverEntry,
        ], this as unknown as ResizeObserver);
      }

      disconnect(): void {}
    });
    return (height) => {
      if (deliver === undefined) throw new Error("Missing settled page observer");
      deliver(height);
    };
  }

  function resizeAwayAndBack(viewport: ReturnType<typeof vi.mocked<HTMLElement["getBoundingClientRect"]>>): void {
    viewport.mockReturnValue(new DOMRect(0, 0, 750, 200));
    window.dispatchEvent(new Event("resize"));
    viewport.mockReturnValue(rect(0, 200));
    window.dispatchEvent(new Event("resize"));
  }

  function withClosingPreviewCorrection(
    run: (state: ReturnType<typeof setup>, workspace: HTMLElement) => void,
    {
      lateHeight = 120.22, deliverRestore = true, observer = false,
      deliverBeforeClear = false, clampCorrection = false,
    } = {},
  ): void {
    vi.useFakeTimers();
    const workspace = document.createElement("div");
    const firstPage = { line: 1, height: 100 };
    const state = setup([firstPage, { line: 10, height: 480 }, { line: 20, height: 500 }], 1,
      undefined, () => workspace.dataset["resizeEpoch"]);
    const { editorScroll, flush, preview, root } = state;
    const divider = document.createElement("div");
    vi.spyOn(root, "getBoundingClientRect").mockImplementation(() => rect(-preview.scrollTop, 1100));
    workspace.append(editorScroll, divider, preview);
    document.body.append(workspace);
    let top = 0;
    Object.defineProperty(preview, "scrollTop", {
      get: () => top,
      set: (value: number) => {
        if (!clampCorrection || value < 270) top = Math.round(value);
      },
    });
    const viewport = vi.mocked(preview.getBoundingClientRect);
    viewport.mockReturnValue(rect(0, 200));
    const deliverHeight = observer ? observeSettledPage(root.firstElementChild) : undefined;
    new ViewController({ divider, editorScroll, preview, workspace });
    try {
      vi.advanceTimersByTime(50);
      preview.scrollTop = 250;
      preview.dispatchEvent(new Event("scrollend"));
      vi.advanceTimersByTime(50);
      resizeAwayAndBack(viewport);
      firstPage.height = 80;
      vi.advanceTimersByTime(500);
      expect(preview.scrollTop).toBe(230);
      if (deliverRestore) preview.dispatchEvent(new Event("scroll"));
      flush();
      firstPage.height = lateHeight;
      deliverHeight?.(lateHeight);
      if (observer) expect(preview.scrollTop).toBe(clampCorrection ? 230 : 270);
      if (deliverBeforeClear) preview.dispatchEvent(new Event("scroll"));
      flush();
      vi.advanceTimersByTime(100);
      expect(workspace.dataset["resizeEpoch"]).toBeUndefined();
      run(state, workspace);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      if (observer) vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }

  it.each([
    { path: "timer", observer: false, deliverBeforeClear: false },
    { path: "observer, scroll after clear", observer: true, deliverBeforeClear: false },
    { path: "observer, scroll before clear", observer: true, deliverBeforeClear: true },
  ])("ignores repeated native scrolls from a rounded correction ($path)", ({ observer, deliverBeforeClear }) =>
    withClosingPreviewCorrection(({ flush, preview, scrollEditorToLine }) => {
      expect(preview.scrollTop).toBe(270);
      for (const _delivery of [1, 2]) {
        preview.dispatchEvent(new Event("scroll"));
        flush();
      }
      expect(scrollEditorToLine).not.toHaveBeenCalled();

      preview.scrollTop = 230;
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(13);
    }, { observer, deliverBeforeClear }),
  );

  it("accepts the first preview scroll when the observer correction is clamped", () =>
    withClosingPreviewCorrection(({ flush, preview, scrollEditorToLine }) => {
      expect(preview.scrollTop).toBe(230);
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenCalledTimes(1);
    }, { observer: true, clampCorrection: true, deliverRestore: false }),
  );

  it.each(["wheel", "key", "scrollbar"].flatMap((input) =>
    [false, true].map((observer) => ({ input, observer })),
  ))(
    "accepts a preview scroll at the corrected position after $input input (observer: $observer)",
    ({ input, observer }) => withClosingPreviewCorrection(({ flush, preview, scrollEditorToLine }) => {
      if (input === "wheel") preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
      if (input === "key") preview.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
      if (input === "scrollbar") {
        Object.defineProperties(preview, { offsetWidth: { value: 100 }, clientWidth: { value: 90 } });
        preview.dispatchEvent(new MouseEvent("pointerdown", { clientX: 95, button: 0 }));
      }
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(14);
    }, { observer }),
  );

  it("accepts the same preview position after a newer resize epoch", () =>
    withClosingPreviewCorrection(({ flush, preview, scrollEditorToLine }, workspace) => {
      window.dispatchEvent(new Event("resize"));
      expect(workspace.dataset["resizeEpoch"]).toBe("2");
      vi.advanceTimersByTime(600);
      expect(preview.scrollTop).toBe(270);
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(14);
    }),
  );

  it("accepts the first preview scroll when the closing check makes no correction", () =>
    withClosingPreviewCorrection(({ flush, preview, scrollEditorToLine }) => {
      expect(preview.scrollTop).toBe(230);
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(13);
    }, { lateHeight: 80, deliverRestore: false }),
  );

  it("ignores a late preview scroll after disposal", () =>
    withClosingPreviewCorrection(({ controller, flush, preview, scrollEditorToLine }) => {
      controller.dispose();
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).not.toHaveBeenCalled();
    }),
  );

  it.each([true, false])(
    "keeps the preview position when a resize scroll is delivered after clear (earlier delivery: %s)",
    (delivered) => withEditorResize(({ editorScroll, flush, preview }, workspace) => {
      editorScroll.scrollTop = 80;
      if (delivered) editorScroll.dispatchEvent(new Event("scroll"));
      vi.runAllTimers();
      expect(workspace.dataset["resizeEpoch"]).toBeUndefined();

      editorScroll.dispatchEvent(new Event("scroll"));
      flush();

      expect(preview.scrollTop).toBe(0);
    }),
  );

  it("synchronizes a different programmatic editor position first delivered after resize", () =>
    withEditorResize(({ editorScroll, flush, preview }) => {
      editorScroll.scrollTop = 80;
      vi.runAllTimers();

      editorScroll.scrollTop = 120;
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();

      expect(preview.scrollTop).toBe(300);
    }),
  );

  it.each([true, false])(
    "synchronizes editor wheel movement delivered after clear (wheel during resize: %s)",
    (duringResize) => withEditorResize(({ editorScroll, flush, preview }) => {
      const wheel = () => editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
      vi.advanceTimersByTime(590);
      if (duringResize) wheel();
      editorScroll.scrollTop = 80;
      vi.advanceTimersByTime(10);
      if (!duringResize) {
        editorScroll.scrollTop = 100;
        wheel();
        editorScroll.scrollTop = 80;
      }

      editorScroll.dispatchEvent(new Event("scroll"));
      flush();

      expect(preview.scrollTop).toBe(300);
    }),
  );

  it("keeps an accepted wheel position eligible to synchronize after resize", () =>
    withEditorResize(({ editorScroll, flush, preview, setEditorLine }) => {
      editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
      editorScroll.scrollTop = 80;
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();
      expect(preview.scrollTop).toBe(300);

      vi.runAllTimers();
      setEditorLine(10);
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();

      expect(preview.scrollTop).toBe(100);
    }),
  );

  it("synchronizes a pending editor scroll when resize leaves its position unchanged", () =>
    withEditorResize(({ editorScroll, flush, preview }) => {
      vi.runAllTimers();

      editorScroll.dispatchEvent(new Event("scroll"));
      flush();

      expect(preview.scrollTop).toBe(300);
    }),
  );

  it("leaves a pending editor position eligible when split view is inactive at resize clear", () => {
    let active = true;
    withEditorResize(({ editorScroll, flush, preview }) => {
      editorScroll.scrollTop = 80;
      active = false;
      vi.runAllTimers();

      active = true;
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();

      expect(preview.scrollTop).toBe(300);
    }, () => active);
  });

  it("does not read the editor scroll position at resize clear while synchronization is off", () =>
    withEditorResize(({ controller, editorScroll, flush, preview }) => {
      controller.setEnabled(false);
      editorScroll.scrollTop = 80;
      vi.advanceTimersByTime(590);
      const readTop = vi.spyOn(editorScroll, "scrollTop", "get");

      vi.advanceTimersByTime(10);

      expect(readTop).not.toHaveBeenCalled();
      controller.setEnabled(true);
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();
      expect(preview.scrollTop).toBe(300);
    }),
  );

  it("ignores layout scroll events and queued writes during window resize", () => {
    let epoch: string | undefined;
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } =
      setup(undefined, 1, undefined, () => epoch);
    setEditorLine(20);
    editorScroll.dispatchEvent(new Event("scroll"));
    epoch = "1";
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);
    expect(scrollEditorToLine).not.toHaveBeenCalled();
    editorScroll.dispatchEvent(new Event("scroll"));
    epoch = undefined;
    flush();
    expect(preview.scrollTop).toBe(100);
  });

  it("keeps user scrolling synchronized in both directions during a window resize", () => {
    let epoch = "1";
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } =
      setup(undefined, 1, undefined, () => epoch);
    setEditorLine(20);
    editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
    editorScroll.scrollTop = 80;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);
    preview.dispatchEvent(new WheelEvent("wheel", { deltaY: -200 }));
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
    epoch = "2";
    preview.scrollTop = 200;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledTimes(1);
  });

  it.each(["editor", "preview"] as const)(
    "ignores the repeated blocked %s position after resize but accepts a new programmatic position",
    (pane) => {
      let epoch: string | undefined = "1";
      const state = setup(undefined, 1, undefined, () => epoch);
      const scroller = pane === "editor" ? state.editorScroll : state.preview;
      state.setEditorLine(20);
      scroller.scrollTop = 80;
      scroller.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.preview.scrollTop).toBe(pane === "editor" ? 0 : 80);
      expect(state.scrollEditorToLine).not.toHaveBeenCalled();

      epoch = undefined;
      scroller.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.preview.scrollTop).toBe(pane === "editor" ? 0 : 80);
      expect(state.scrollEditorToLine).not.toHaveBeenCalled();

      scroller.scrollTop = 100;
      scroller.dispatchEvent(new Event("scroll"));
      state.flush();
      if (pane === "editor") expect(state.preview.scrollTop).toBe(300);
      else expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
    },
  );

  it.each(["editor", "preview"] as const)("lets a new %s wheel reach the blocked resize offset", (pane) => {
    let epoch: string | undefined = "1";
    const state = setup(undefined, 1, undefined, () => epoch);
    const scroller = pane === "editor" ? state.editorScroll : state.preview;
    state.setEditorLine(20);
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).not.toHaveBeenCalled();
    expect(state.preview.scrollTop).toBe(pane === "editor" ? 0 : 100);

    epoch = undefined;
    scroller.scrollTop = 50;
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 50 }));
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event("scroll"));
    state.flush();
    if (pane === "editor") expect(state.preview.scrollTop).toBe(300);
    else expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("does not let a non-scroll key or content click authorize later resize scroll events", () => {
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } =
      setup(undefined, 1, undefined, () => "1");
    setEditorLine(20);
    editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    editorScroll.scrollTop = 100;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(0);

    preview.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 30 }));
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).not.toHaveBeenCalled();
  });

  it("consumes a resize wheel permit after one scroll and expires unused permits", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { editorScroll, flush, preview, setEditorLine } =
      setup(undefined, 1, undefined, () => "1");
    const record = vi.fn((event: string, detail?: unknown) => ({
      event, detail, before: preview.scrollTop,
    }));
    window.recordResizeTrace = record;
    try {
      setEditorLine(20);
      editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
      editorScroll.scrollTop = 80;
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();
    } finally {
      delete window.recordResizeTrace;
    }
    expect(record.mock.results.map(({ value }) => value)).toEqual([
      { event: "editor-scroll-accepted", detail: { epoch: "1", trusted: false }, before: 0 },
      { event: "editor-sync-frame", detail: { epoch: "1" }, before: 0 },
      { event: "editor-sync-write", detail: { epoch: "1", line: 20, target: 300 }, before: 0 },
    ]);
    expect(preview.scrollTop).toBe(300);

    setEditorLine(10);
    editorScroll.scrollTop = 100;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);

    editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
    now.mockReturnValue(100);
    editorScroll.scrollTop = 180;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);
  });

  it("synchronizes a navigation key and a native scrollbar gesture during resize", () => {
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } =
      setup(undefined, 1, undefined, () => "1");
    setEditorLine(20);
    editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
    editorScroll.scrollTop = 80;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);

    Object.defineProperties(preview, {
      clientWidth: { value: 780 },
      offsetWidth: { value: 800 },
    });
    preview.dispatchEvent(new MouseEvent("pointerdown", { clientX: 790 }));
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);

    preview.scrollTop = 200;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledTimes(1);

    preview.dispatchEvent(new MouseEvent("pointermove", { clientX: 790, buttons: 0 }));
    preview.scrollTop = 300;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledTimes(1);

    preview.dispatchEvent(new MouseEvent("pointermove", { clientX: 790, buttons: 1 }));
    preview.scrollTop = 200;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledTimes(2);
  });

  it("dispose prevents queued sync writes", () => {
    const { editorScroll, flush, preview, setEditorLine } = setup();
    setEditorLine(20);
    editorScroll.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("pagehide"));
    flush();
    expect(preview.scrollTop).toBe(0);
  });

  it("AC-R3-01: maps the editor top line to the preview once per frame", () => {
    const { controller, editorScroll, flush, preview, setEditorLine } = setup();
    controller.refreshAnchors();
    setEditorLine(20);
    editorScroll.dispatchEvent(new Event("scroll"));
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);
  });

  it("AC-R3-02: maps the preview top to the editor source line", () => {
    const { controller, flush, preview, scrollEditorToLine } = setup();
    controller.refreshAnchors();
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("AC-R3-02: maps preview scrolling within the final page", () => {
    const { flush, preview, scrollEditorToLine } = setup([
      { line: 20, height: 200 },
    ], 10);
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(25);
  });

  it("AC-R3-01: maps editor scrolling within the final page", () => {
    const { editorScroll, flush, preview, setEditorLine } = setup([
      { line: 20, height: 200 },
    ], 10);
    setEditorLine(25);
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);
  });

  it("AC-R3-01: uses a terminal anchor when final-page blocks have no layout", () => {
    const state = setup([{ line: 20, height: 200 }], 10);
    for (const block of state.preview.querySelectorAll<HTMLElement>(".preview-block")) {
      vi.mocked(block.getBoundingClientRect).mockReturnValue(rect(0, 0));
    }
    state.setEditorLine(25);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.preview.scrollTop).toBe(100);
  });

  it.each([
    { order: "before", height: 100, line: 13 },
    { order: "after", height: 100, line: 13 },
    { order: "before", height: 200, line: 8 },
    { order: "after", height: 200, line: 8 },
  ])("writes the current target once when refresh queues $order scroll and height is $height", ({
    order, height, line,
  }) => {
    const firstPage = { line: 1, height: 100 };
    const { controller, editorScroll, flush, preview, scrollEditorToLine } = setup([
      firstPage, { line: 10, height: 200 }, { line: 20, height: 240 },
    ]);
    const queueRefresh = (): void => {
      preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    };
    scrollEditorToLine.mockImplementation(() => { editorScroll.scrollTop = 500; });
    const measurePreview = vi.mocked(preview.getBoundingClientRect);
    measurePreview.mockClear();
    firstPage.height = height;
    if (order === "before") queueRefresh();
    preview.scrollTop = 150;
    preview.dispatchEvent(new Event("scroll"));
    if (order === "after") queueRefresh();

    flush();

    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);

    editorScroll.dispatchEvent(new Event("scroll"));
    flush();

    expect(preview.scrollTop).toBe(150);
    expect(scrollEditorToLine).toHaveBeenCalledTimes(1);
    expect(measurePreview).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it.each(["editor input", "resize epoch", "disabled sync", "closed split", "dispose"])(
    "cancels a preview scroll queued with a refresh after %s",
    (reason) => {
      let epoch: string | undefined;
      let split = true;
      const { controller, editorScroll, flush, preview, scrollEditorToLine } =
        setup(undefined, 1, () => split, () => epoch);
      preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
      preview.scrollTop = 150;
      preview.dispatchEvent(new Event("scroll"));
      switch (reason) {
        case "editor input":
          editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 50 }));
          break;
        case "resize epoch":
          epoch = "1";
          break;
        case "disabled sync":
          controller.setEnabled(false);
          break;
        case "closed split":
          split = false;
          break;
        case "dispose":
          controller.dispose();
          break;
      }

      flush();

      expect(scrollEditorToLine).not.toHaveBeenCalled();
      controller.dispose();
    },
  );

  it.each([false, true])(
    "keeps an intervening editor scroll ahead of the preview write (editor read reflects writes: %s)",
    (reflectWrite) => {
      const { controller, editorScroll, flush, preview, scrollEditorToLine, setEditorLine } = setup();
      preview.scrollTop = 150;
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(13);
      scrollEditorToLine.mockClear();
      if (reflectWrite) scrollEditorToLine.mockImplementation(setEditorLine);

      preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
      setEditorLine(20);
      editorScroll.scrollTop = 500;
      editorScroll.dispatchEvent(new Event("scroll"));
      preview.scrollTop = 151;
      preview.dispatchEvent(new Event("scroll"));

      flush();
      flush();

      expect([scrollEditorToLine.mock.calls, preview.scrollTop]).toEqual([[], 300]);
      controller.dispose();
    },
  );

  it("AC-R3-02: refreshes and reapplies anchors during a steady fill", async () => {
    vi.useFakeTimers();
    const fixtures = [{ line: 1, height: 100 }, { line: 10, height: 100 }];
    const { addPage, flush, preview, scrollEditorToLine } = setup(fixtures);
    preview.dataset["renderComplete"] = "false";
    preview.scrollTop = 150;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenLastCalledWith(10);

    const firstFixture = fixtures[0];
    const secondFixture = fixtures[1];
    const pageElements = preview.querySelectorAll<HTMLElement>(".preview-page");
    const firstPage = pageElements.item(0);
    const secondPage = pageElements.item(1);
    if (firstFixture === undefined || secondFixture === undefined) {
      throw new Error("Missing fill fixtures");
    }
    firstFixture.height = 200;
    firstPage?.append(document.createElement("span"));
    addPage({ line: 20, height: 100 });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);
    secondFixture.height = 300;
    secondPage?.append(document.createElement("span"));
    addPage({ line: 30, height: 100 });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);
    flush();

    expect(scrollEditorToLine).toHaveBeenLastCalledWith(8);
  });

  it("AC-R3-02: a repeated layout refresh does not move the editor again", () => {
    const { flush, pages, preview, scrollEditorToLine } = setup();
    preview.scrollTop = 150;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenLastCalledWith(13);

    const firstPage = pages[0];
    const secondPage = pages[1];
    if (firstPage === undefined || secondPage === undefined) {
      throw new Error("Missing page fixtures");
    }
    firstPage.height = 200;
    secondPage.height = 300;
    preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    flush();
    expect(scrollEditorToLine).toHaveBeenLastCalledWith(8);
    preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledTimes(2);
  });

  it("AC-R3-02: unchanged page heights keep the mapping", () => {
    const { flush, preview, scrollEditorToLine } = setup();
    preview.scrollTop = 150;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(13);
  });

  it("scroll uses cached page geometry without measuring pages or blocks", async () => {
    const fixtures = Array.from({ length: 64 }, (_, index) => ({
      line: index * 20 + 1,
      height: 100,
    }));
    const state = setup([]);
    for (const fixture of fixtures) state.addPage(fixture, 20);
    await Promise.resolve();
    state.flush();
    const pagesBefore = state.pageRects();
    const blocksBefore = state.blockRects();
    state.preview.scrollTop = 3_000;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.pageRects() - pagesBefore).toBe(0);
    expect(state.blockRects() - blocksBefore).toBe(0);
  });

  it.each([
    { height: 100, target: 150, step: -1 },
    { height: 100, target: 150, step: 1 },
    { height: 300, target: 350, step: -1 },
    { height: 300, target: 350, step: 1 },
  ])("uses the visible page with preceding height $height and subsequent movement $step", ({
    height, target, step,
  }) => {
    const firstPage = { line: 1, height: 100 };
    const { controller, editorScroll, flush, preview, root, blockRects, scrollEditorToLine } = setup([
      firstPage, { line: 10, height: 100 }, { line: 20, height: 200 }, { line: 30, height: 200 },
    ], 2);
    const visiblePage = root.querySelectorAll(".preview-page").item(1);
    const block = visiblePage.querySelector(".preview-block");
    Object.defineProperty(preview.ownerDocument, "elementFromPoint", {
      configurable: true, value: () => block,
    });
    try {
      firstPage.height = height;
      visiblePage.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      scrollEditorToLine.mockImplementation(() => { editorScroll.scrollTop = 500; });
      const readsBefore = blockRects();
      preview.scrollTop = target;
      preview.dispatchEvent(new Event("scroll"));

      flush();

      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(11);
      expect(blockRects() - readsBefore).toBe(height === 100 ? 0 : 2);
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();
      expect(preview.scrollTop).toBe(target);

      preview.scrollTop = target + step;
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine.mock.calls).toEqual([[11], [11]]);
      expect(blockRects() - readsBefore).toBe(height === 100 ? 0 : step === 1 ? 3 : 2);
    } finally {
      Reflect.deleteProperty(preview.ownerDocument, "elementFromPoint");
      controller.dispose();
    }
  });

  it.each([
    { width: 800, secondOffset: 50, line: 122, reads: 0 },
    { width: 600, secondOffset: 80, line: 102, reads: 2 },
  ])("validates visible anchors when page width is $width and top and height stay fixed", ({
    width, secondOffset, line, reads,
  }) => {
    const { blockRects, controller, flush, preview, root, scrollEditorToLine } = setup([
      { line: 1, height: 100 }, { line: 101, height: 100 }, { line: 201, height: 100 },
    ], 2);
    const visible = root.querySelectorAll<HTMLElement>(".preview-page").item(1);
    const second = visible.querySelectorAll<HTMLElement>(".preview-block").item(1);
    vi.mocked(visible.getBoundingClientRect).mockImplementation(() => {
      const y = 100 - preview.scrollTop;
      return new DOMRect(0, y, width, 100);
    });
    const measureSecond = vi.mocked(second.getBoundingClientRect);
    measureSecond.mockClear();
    measureSecond.mockImplementation(() =>
      new DOMRect(0, 100 + secondOffset - preview.scrollTop, width, 100 - secondOffset));
    const document = preview.ownerDocument;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true, value: () => visible.firstElementChild,
    });
    try {
      visible.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      const before = blockRects();
      preview.scrollTop = 160;
      preview.dispatchEvent(new Event("scroll"));
      flush();

      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
      expect(blockRects() - before + measureSecond.mock.calls.length).toBe(reads);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
      controller.dispose();
    }
  });

  it.each([
    { precedingHeight: 100, blocks: 1, target: 375, line: 376, visibleIndex: 3 },
    { precedingHeight: 350, blocks: 1, target: 375, line: 126, visibleIndex: 1 },
    { precedingHeight: 350, blocks: 2, target: 425, line: 152, visibleIndex: 1 },
  ])("interpolates at $target with $blocks blocks and preceding height $precedingHeight", async ({
    precedingHeight, blocks, target, line, visibleIndex,
  }) => {
    vi.useFakeTimers();
    const firstPage = { line: 1, height: 100 };
    const { blockRects, controller, flush, preview, root, scrollEditorToLine } = setup([
      firstPage, ...[101, 201, 301, 401, 501].map((pageLine) => ({ line: pageLine, height: 100 })),
    ], blocks);
    const pages = root.querySelectorAll(".preview-page");
    const visible = pages.item(visibleIndex);
    const document = preview.ownerDocument;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true, value: () => visible.firstElementChild,
    });
    try {
      firstPage.height = precedingHeight;
      pages.item(0).dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      const before = blockRects();
      preview.scrollTop = target;
      preview.dispatchEvent(new Event("scroll"));

      flush();

      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
      expect(blockRects() - before).toBe(precedingHeight === 100 ? 0 : blocks + 1);

      await vi.advanceTimersByTimeAsync(250);
      flush();

      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["removed", "moved to the end"] as const)(
    "keeps the deferred editor target on the same preview page when the first page is %s",
    async (change) => {
      vi.useFakeTimers();
      const state = setup([
        { line: 1, height: 100 },
        { line: 101, height: 150 },
        { line: 201, height: 150 },
        { line: 301, height: 100 },
      ]);
      try {
        const [first, , , target] = state.root.querySelectorAll<HTMLElement>(".preview-page");
        const firstFixture = state.pages[0];
        const firstBlock = first?.querySelector<HTMLElement>(".preview-block");
        if (!first || !target || !firstFixture || !firstBlock) throw new Error("Missing page fixtures");

        Object.defineProperty(target, "checkVisibility", { value: () => false });
        target.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(50);
        state.flush();

        first.remove();
        state.pages.shift();
        await Promise.resolve();
        if (change === "moved to the end") {
          firstBlock.dataset["line"] = "401";
          state.pages.push(firstFixture);
          state.root.append(first);
          await Promise.resolve();
        }
        state.flush();

        state.setEditorLine(301);
        state.editorScroll.dispatchEvent(new Event("scroll"));
        state.flush();

        expect(state.preview.scrollTop).toBe(300);
        expect(target.getBoundingClientRect().top).toBe(0);
      } finally {
        state.controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("uses cached anchors while a deferred section has no visible box", async () => {
    vi.useFakeTimers();
    const { controller, flush, preview, root, scrollEditorToLine } = setup(
      [1, 101, 201, 301, 401].map((line) => ({ line, height: 100 })),
    );
    const pages = [...root.querySelectorAll<HTMLElement>(".preview-page")];
    const section = document.createElement("section");
    section.className = "preview-section";
    const first = pages[1];
    const second = pages[2];
    if (first === undefined || second === undefined) throw new Error("Missing section pages");
    root.insertBefore(section, first);
    section.append(first, second);
    const sectionVisible = vi.fn(() => false);
    Object.defineProperty(section, "checkVisibility", { value: sectionVisible });
    const sectionRect = vi.spyOn(section, "getBoundingClientRect");
    const blocks = [...section.querySelectorAll<HTMLElement>(".preview-block")];
    try {
      await Promise.resolve();
      flush();
      for (const page of [first, second]) {
        Object.defineProperty(page, "checkVisibility", { value: () => false });
      }
      section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      flush();
      sectionVisible.mockClear();
      sectionRect.mockClear();
      for (const element of [...pages, ...blocks]) vi.mocked(element.getBoundingClientRect).mockClear();
      preview.scrollTop = 150;
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(sectionVisible).toHaveBeenCalled();
      expect(sectionRect).not.toHaveBeenCalled();
      for (const element of [...pages, ...blocks]) expect(element.getBoundingClientRect).not.toHaveBeenCalled();
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(151);
    } finally {
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["hidden page", "hidden block", "zero block", "missing block", "backward block"] as const)(
    "keeps the visible page mapping when the next page has a %s", (kind) => {
      const preceding = { line: 1, height: 100 };
      const { controller, flush, preview, root, scrollEditorToLine } = setup([
        preceding, ...[101, 201, 301, 401, 501].map((line) => ({ line, height: 100 })),
      ]);
      const pages = root.querySelectorAll<HTMLElement>(".preview-page");
      const page = pages.item(1);
      const next = pages.item(2);
      const block = next.querySelector<HTMLElement>(".preview-block");
      if (block === null) throw new Error("Missing next block");
      if (kind === "hidden page") Object.defineProperty(next, "checkVisibility", { value: () => false });
      if (kind === "hidden block") Object.defineProperty(block, "checkVisibility", { value: () => false });
      if (kind === "zero block") vi.mocked(block.getBoundingClientRect).mockImplementation(() => rect(0, 0));
      if (kind === "missing block") block.remove();
      if (kind === "backward block") vi.mocked(block.getBoundingClientRect).mockImplementation(() => rect(-300, 100));
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => page.firstElementChild });
      try {
        preceding.height = 350;
        pages.item(0).dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        preview.scrollTop = 375;
        preview.dispatchEvent(new Event("scroll"));
        flush();
        expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(101);
      } finally {
        Reflect.deleteProperty(document, "elementFromPoint");
        controller.dispose();
      }
    },
  );

  it.each(["empty", "foreign", "hidden", "outside", "zero", "empty viewport"] as const)(
    "falls back to cached mapping when the hit page is %s", (kind) => {
      const preceding = { line: 1, height: 100 };
      const { controller, flush, preview, root, scrollEditorToLine } = setup([
        preceding, ...[101, 201, 301, 401, 501].map((line) => ({ line, height: 100 })),
      ]);
      const pages = root.querySelectorAll<HTMLElement>(".preview-page");
      const page = pages.item(1);
      const foreign = document.createElement("div");
      foreign.className = "preview-page";
      const hit = kind === "empty" ? null : kind === "foreign" ? foreign : page.firstElementChild;
      if (kind === "hidden") Object.defineProperty(page, "checkVisibility", { value: () => false });
      if (kind === "outside") vi.mocked(page.getBoundingClientRect).mockImplementation(() => rect(50, 100));
      if (kind === "zero") vi.mocked(page.getBoundingClientRect).mockImplementation(() => rect(0, 0));
      if (kind === "empty viewport") vi.mocked(preview.getBoundingClientRect).mockImplementation(() => rect(0, 0));
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => hit });
      try {
        preceding.height = 350;
        pages.item(0).dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        preview.scrollTop = 375;
        preview.dispatchEvent(new Event("scroll"));
        flush();
        expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(376);
      } finally {
        Reflect.deleteProperty(document, "elementFromPoint");
        controller.dispose();
      }
    },
  );

  it.each([
    { queued: 250, line: 101, hitY: 0 },
    { queued: 575, line: 101, hitY: 0 },
    { queued: 375, line: 126, hitY: 25 },
  ])("uses the visible target when a queued position of $queued reaches a viewport at 350", async ({
    queued, line, hitY,
  }) => {
    vi.useFakeTimers();
    const firstPage = { line: 1, height: 100 };
    const { controller, flush, preview, root, scrollEditorToLine } = setup([
      firstPage, ...[101, 201, 301, 401, 501].map((pageLine) => ({ line: pageLine, height: 100 })),
    ]);
    const pages = root.querySelectorAll(".preview-page");
    const document = preview.ownerDocument;
    const hit = vi.fn(() => pages.item(1).firstElementChild);
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
    try {
      firstPage.height = 350;
      pages.item(0).dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      preview.scrollTop = queued;
      preview.dispatchEvent(new Event("scroll"));
      preview.scrollTop = 350;

      flush();

      expect(hit).toHaveBeenCalledExactlyOnceWith(400, hitY);
      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);

      if (hitY === 0) {
        preview.dispatchEvent(new Event("scroll"));
        flush();
      }
      await vi.advanceTimersByTimeAsync(250);
      flush();

      expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    { height: 100, deferredHeight: 100, firstTop: 250, visibleIndex: 2, targets: [251, 261, 241] },
    { height: 100, deferredHeight: 100, firstTop: 100, visibleIndex: 1, targets: [101, 111, 91] },
    { height: 100, deferredHeight: 100, firstTop: 399, visibleIndex: 3, targets: [400, 410, 390] },
    { height: 200, deferredHeight: 200, firstTop: 250, visibleIndex: 1, targets: [176, 181, 171] },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "related" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "unrelated" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "first-mutation" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "middle-mutation" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "last-mutation" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "last-background" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "last-placeholder" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "last-placeholder-partial" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "last-placeholder-repeat" },
    { height: 500, deferredHeight: 100, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189], refresh: "last-background-repeat" },
    { height: 500, deferredHeight: 500, firstTop: 550, visibleIndex: 1, targets: [191, 193, 189] },
    { height: 50, deferredHeight: 100, firstTop: 125, visibleIndex: 1, targets: [151, 171, 131] },
    { height: 50, deferredHeight: 50, firstTop: 125, visibleIndex: 1, targets: [151, 171, 131] },
  ])("maps pages inside and after a revealed section at height $height deferred at $deferredHeight (refresh $refresh)", async ({
    height, deferredHeight, firstTop, visibleIndex, targets, refresh,
  }) => {
    vi.useFakeTimers();
    const fixtures = [1, 101, 201, 301, 401, 501, 601].map((line) => ({ line, height: 100 }));
    const state = setup(fixtures);
    const { controller, flush, preview, root, scrollEditorToLine } = state;
    Object.defineProperty(preview, "scrollHeight", { value: 1200 });
    const section = document.createElement("section");
    section.className = "preview-section";
    const pages = [...root.querySelectorAll<HTMLElement>(".preview-page")];
    const [first, second, third, outside] = pages.slice(1);
    if (first === undefined || second === undefined || third === undefined || outside === undefined) {
      throw new Error("Missing pages for deferred section");
    }
    const changedPage = fixtures[1];
    if (changedPage === undefined) throw new Error("Missing deferred page geometry");
    root.insertBefore(section, first);
    section.append(first, second, third);
    let hidden = false;
    let visiblePage: HTMLElement | undefined;
    let skippedBlock = false;
    for (const page of [first, second, third]) {
      Object.defineProperty(page, "checkVisibility", { value: () => !hidden || visiblePage === page });
    }
    const middleFixture = fixtures[2];
    const lastFixture = fixtures[3];
    const lastBlock = third.firstElementChild;
    if (middleFixture === undefined || lastFixture === undefined || lastBlock === null) {
      throw new Error("Missing middle or last page fixture");
    }
    Object.defineProperty(lastBlock, "checkVisibility", { value: () => !skippedBlock });
    let sectionVisible = true;
    Object.defineProperty(section, "checkVisibility", { value: () => sectionVisible });
    const sectionBounds = vi.spyOn(section, "getBoundingClientRect").mockImplementation(() =>
      rect(100 - preview.scrollTop, changedPage.height + middleFixture.height + lastFixture.height));
    const documentNode = preview.ownerDocument;
    const hit = vi.fn(() => pages[visibleIndex]?.firstElementChild ?? null);
    Object.defineProperty(documentNode, "elementFromPoint", { configurable: true, value: hit });
    try {
      await Promise.resolve();
      flush();
      changedPage.height = deferredHeight;
      hidden = true;
      section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      flush();

      changedPage.height = height;
      hidden = false;
      const scroll = (top: number): void => {
        preview.scrollTop = top;
        preview.dispatchEvent(new Event("scroll"));
        flush();
      };
      for (const top of [firstTop, firstTop + 10, firstTop - 10]) scroll(top);
      expect(scrollEditorToLine.mock.calls).toEqual(targets.map((line) => [line]));

      hit.mockClear();
      const reads = [state.pageRects(), state.blockRects()];
      scroll(height + 300);
      expect(scrollEditorToLine).toHaveBeenLastCalledWith(401);
      expect(hit).not.toHaveBeenCalled();
      expect([state.pageRects(), state.blockRects()]).toEqual(reads);

      sectionVisible = false;
      if (refresh === "unrelated") {
        pages.at(-1)?.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(50);
        flush();
        expect(scrollEditorToLine.mock.calls).toEqual([...targets, 401].map((line) => [line]));
      }
      const readsBeforeNext = [state.pageRects(), state.blockRects()];
      sectionBounds.mockClear();
      const layoutReads = state.layoutReads();
      scroll(height + 400);

      expect(scrollEditorToLine).toHaveBeenLastCalledWith(501);
      expect(sectionBounds).not.toHaveBeenCalled();
      expect(state.layoutReads()).toBe(layoutReads);
      expect(hit).not.toHaveBeenCalled();
      expect([state.pageRects(), state.blockRects()]).toEqual(readsBeforeNext);

      const expectedTargets = [...targets, 401, 501];
      const placeholder = refresh?.startsWith("last-placeholder") === true;
      const repeat = refresh?.endsWith("-repeat") === true;
      if (refresh !== undefined && refresh !== "unrelated") {
        state.setEditorLine(1);
        state.editorScroll.dispatchEvent(new Event("scroll"));
        flush();
        sectionVisible = true;
        hidden = true;
        if (refresh === "related") {
          changedPage.height += 100;
          section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
          await vi.advanceTimersByTimeAsync(50);
        } else if (placeholder || refresh.startsWith("last-background")) {
          lastFixture.height += 100;
          visiblePage = third;
          skippedBlock = placeholder;
          third.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        } else {
          const [page, fixture] = refresh === "first-mutation" ? [first, changedPage]
            : refresh === "middle-mutation" ? [second, middleFixture] : [third, lastFixture];
          fixture.height += 100;
          page.append(document.createTextNode("page changed"));
          await Promise.resolve();
        }
        flush();
        sectionVisible = false;
        scroll(height + 400);
        expect(scrollEditorToLine).toHaveBeenLastCalledWith(401);
        expectedTargets.push(401);
        if (refresh === "last-placeholder-partial" || repeat) {
          sectionVisible = true;
          const remeasureLast = async (): Promise<void> => {
            third.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
            flush();
            expect(scrollEditorToLine.mock.calls).toEqual(expectedTargets.map((line) => [line]));
            await vi.advanceTimersByTimeAsync(50);
            flush();
            expect(scrollEditorToLine.mock.calls).toEqual(expectedTargets.map((line) => [line]));
          };
          if (placeholder && repeat) {
            await remeasureLast();
            await remeasureLast();
          }
          skippedBlock = false;
          await remeasureLast();
          if (repeat) await remeasureLast();
        }
        hidden = false;
        skippedBlock = false;
      }

      sectionVisible = true;
      section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      flush();
      expect(scrollEditorToLine.mock.calls).toEqual(expectedTargets.map((line) => [line]));

      if (refresh === "last-placeholder-partial" || repeat) {
        sectionBounds.mockClear();
        first.append(document.createTextNode("unchanged geometry after reveal"));
        await Promise.resolve();
        flush();

        expect(sectionBounds).not.toHaveBeenCalled();
        expect(scrollEditorToLine.mock.calls).toEqual(expectedTargets.map((line) => [line]));
      }
    } finally {
      Reflect.deleteProperty(documentNode, "elementFromPoint");
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it("scroll callbacks use only cached geometry when a page refresh is pending", () => {
    const state = setup();
    const page = state.root.querySelector<HTMLElement>(".preview-page");
    if (page === null) throw new Error("Missing preview page");
    page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    const readsBefore = state.layoutReads();

    state.preview.scrollTop = 150;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.layoutReads() - readsBefore).toBe(0);
  });

  it("a changed cached page shifts the geometry after it", async () => {
    vi.useFakeTimers();
    const fixtures = Array.from({ length: 101 }, (_, index) => ({
      line: index * 10 + 1,
      height: 100,
    }));
    const state = setup([]);
    for (const fixture of fixtures) state.addPage(fixture);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    state.flush();
    const pages = state.root.querySelectorAll<HTMLElement>(".preview-page");
    const firstFixture = fixtures[0];
    const firstPage = pages.item(0);
    if (firstFixture === undefined || firstPage === null) throw new Error("Missing first page");
    firstFixture.height = 200;
    firstPage.append(document.createElement("span"));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    state.flush();
    const pageReads = state.pageRects();
    firstPage.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    state.flush();

    expect(state.pageRects()).toBeGreaterThan(pageReads);
  });

  it("refresh uses visible blocks when the preview has no pages", () => {
    const { controller, flush, preview, root, scrollEditorToLine } = setup([]);
    const hidden = document.createElement("div");
    hidden.className = "preview-block";
    hidden.dataset["line"] = "0";
    vi.spyOn(hidden, "getBoundingClientRect").mockReturnValue(rect(0, 0));
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "9";
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(rect(100, 40));
    root.append(hidden, block);
    controller.refreshAnchors();
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("orders block anchors that share a top by source line", () => {
    const { controller, flush, preview, root, scrollEditorToLine } = setup([]);
    const later = document.createElement("div");
    later.className = "preview-block";
    later.dataset["line"] = "9";
    vi.spyOn(later, "getBoundingClientRect").mockReturnValue(rect(100, 40));
    const earlier = document.createElement("div");
    earlier.className = "preview-block";
    earlier.dataset["line"] = "4";
    vi.spyOn(earlier, "getBoundingClientRect").mockReturnValue(rect(100, 40));
    root.append(later, earlier);

    controller.refreshAnchors();
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(5);
  });

  it("maps editor scrolling through block anchors when pages are absent", () => {
    const { controller, editorScroll, flush, preview, root, setEditorLine } = setup([]);
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "9";
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(rect(100, 40));
    root.append(block);
    controller.refreshAnchors();
    setEditorLine(10);
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);
  });

  it("keeps page order after pages move or are removed", async () => {
    const state = setup();
    const pageElements = [...state.root.querySelectorAll<HTMLElement>(".preview-page")];
    const first = pageElements[0];
    const second = pageElements[1];
    const third = pageElements[2];
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("Missing page elements");
    }
    const inserted = document.createElement("div");
    inserted.className = "preview-page";
    vi.spyOn(inserted, "getBoundingClientRect").mockReturnValue(rect(100, 100));
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "4";
    inserted.append(block);
    state.root.insertBefore(inserted, second);
    state.root.append(third);
    second.remove();
    state.root.append(document.createTextNode("fill"));
    await Promise.resolve();

    state.preview.scrollTop = 0;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.scrollEditorToLine).toHaveBeenCalledWith(1);
  });

  it.each(["settled", "wheel", "disable", "dispose", "document", "view", "resize", "overlap", "error"])(
    "prepares only the cold editor target and restores its styles after %s", async (stop) => {
      let active = true;
      let resizeEpoch: string | undefined;
      const state = setup([{ line: 1, height: 100 }], 1, () => active, () => resizeEpoch);
      const chapter = document.createElement("div");
      chapter.className = "preview-chapter";
      const section = document.createElement("div");
      section.className = "preview-section";
      chapter.append(section);
      state.addPage({ line: 10, height: 200 }, 2, section);
      state.addPage({ line: 20, height: 200 }, 2, section);
      const [page, neighbor] = section.querySelectorAll<HTMLElement>(".preview-page");
      if (!page || !neighbor || !page.firstElementChild) throw new Error("Missing cold pages");
      const pageVisibility = vi.fn(() => false);
      Object.defineProperty(page.firstElementChild, "checkVisibility", { value: pageVisibility });
      Object.defineProperty(neighbor.firstElementChild, "checkVisibility", { value: () => false });
      chapter.style.setProperty("content-visibility", "auto", "important");
      page.style.setProperty("contain", "paint", "important");
      section.style.setProperty("contain", "style");
      state.root.append(chapter);
      await Promise.resolve();
      state.controller.refreshAnchors();

      const scroll = (line: number): void => {
        state.setEditorLine(line);
        state.editorScroll.scrollTop += 10;
        state.editorScroll.dispatchEvent(new Event("scroll"));
        state.flush();
      };
      if (stop === "error") {
        vi.spyOn(page, "getBoundingClientRect").mockImplementationOnce(() => {
          expect(page.style.getPropertyValue("contain")).toBe("layout");
          throw new Error("geometry unavailable");
        });
        expect(() => scroll(11)).toThrow("geometry unavailable");
      } else {
        scroll(11);
        expect(state.preview.scrollTop).toBe(200);
        for (const node of [page, section, chapter]) {
          expect(node.style.getPropertyValue("content-visibility")).toBe("visible");
        }
        expect(neighbor.style.getPropertyValue("content-visibility")).toBe("");
        expect(page.style.getPropertyValue("contain")).toBe("layout");
        expect(page.style.getPropertyPriority("contain")).toBe("important");
        expect(neighbor.style.getPropertyValue("contain")).toBe("");
        expect(section.style.getPropertyValue("contain")).toBe("style");
        expect(chapter.style.getPropertyValue("contain")).toBe("");
        if (stop === "wheel") state.preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
        if (stop === "disable") state.controller.setEnabled(false);
        if (stop === "dispose") state.controller.dispose();
        if (stop === "document") {
          state.root.replaceWith(document.createElement("div"));
          await Promise.resolve();
        }
        if (stop === "view") {
          active = false;
          state.flush();
        }
        if (stop === "resize") {
          resizeEpoch = "resize";
          state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
        }
        if (stop === "overlap") {
          pageVisibility.mockReturnValue(true);
          scroll(21);
          expect(page.style.getPropertyValue("content-visibility")).toBe("");
          expect(neighbor.style.getPropertyValue("content-visibility")).toBe("visible");
          expect(page.style.getPropertyValue("contain")).toBe("paint");
          expect(neighbor.style.getPropertyValue("contain")).toBe("layout");
          // Let the older target callback run while the newer target owns its styles.
          state.flush();
          expect(neighbor.style.getPropertyValue("contain")).toBe("layout");
        }
        if (stop === "settled" || stop === "overlap") {
          if (stop === "settled") state.flush();
          state.flush();
          expect(chapter.style.getPropertyValue("content-visibility")).toBe("visible");
          state.flush();
        }
      }
      expect(chapter.style.getPropertyValue("content-visibility")).toBe("auto");
      expect(chapter.style.getPropertyPriority("content-visibility")).toBe("important");
      for (const node of [page, neighbor, section]) {
        expect(node.style.getPropertyValue("content-visibility")).toBe("");
      }
      expect(page.style.getPropertyValue("contain")).toBe("paint");
      expect(page.style.getPropertyPriority("contain")).toBe("important");
      expect(section.style.getPropertyValue("contain")).toBe("style");
      expect(section.style.getPropertyPriority("contain")).toBe("");
      expect(neighbor.style.getPropertyValue("contain")).toBe("");
      expect(chapter.style.getPropertyValue("contain")).toBe("");
      state.controller.dispose();
    },
  );

  it("preserves layout only on the target and skipped predecessors that it opens", async () => {
    const state = setup([]);
    const section = document.createElement("div");
    section.className = "preview-section";
    for (const [line, height] of [[1, 200], [10, 500], [20, 150], [30, 200], [40, 150]] as const) {
      state.addPage({ line, height }, 1, section);
    }
    const [distant, visible, preceding, target, next] = [...section.children];
    for (const page of [distant, preceding, target, next]) {
      if (!page?.firstElementChild) throw new Error("Missing preview block");
      Object.defineProperty(page.firstElementChild, "checkVisibility", { value: () => false });
    }
    if (!(preceding instanceof HTMLElement) || !(target instanceof HTMLElement) ||
      !(distant instanceof HTMLElement) || !(visible instanceof HTMLElement) ||
      !(next instanceof HTMLElement)) throw new Error("Missing preview page");
    preceding.style.setProperty("contain", "style");
    state.root.append(section);
    await Promise.resolve();
    state.controller.refreshAnchors();
    const writeTop = vi.spyOn(state.preview, "scrollTop", "set");
    const writeStyle = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");

    state.setEditorLine(30);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(writeTop).toHaveBeenCalledTimes(1);
    expect(writeStyle.mock.calls).toEqual([
      ["contain", "layout", "important"],
      ["contain", "layout", "important"],
      ["content-visibility", "visible", "important"],
      ["content-visibility", "visible", "important"],
      ["content-visibility", "visible", "important"],
    ]);
    expect(preceding.style.getPropertyValue("contain")).toBe("layout");
    expect(target.style.getPropertyValue("contain")).toBe("layout");
    for (const node of [distant, visible, next, section]) {
      expect(node.style.getPropertyValue("contain")).toBe("");
    }
    writeStyle.mockClear();
    state.controller.dispose();
    expect(writeStyle.mock.calls).toEqual([
      ["contain", "", ""],
      ["contain", "style", ""],
      ["content-visibility", "", ""],
      ["content-visibility", "", ""],
      ["content-visibility", "", ""],
    ]);
    expect(preceding.style.getPropertyValue("contain")).toBe("style");
    expect(preceding.style.getPropertyPriority("contain")).toBe("");
    expect(target.style.getPropertyValue("contain")).toBe("");
  });

  it("tracks pages in batched chapters, an inserted chapter, and a replaced document root", async () => {
    const state = setup([{ line: 1, height: 100 }]);
    const makeChapter = (fixtures: readonly PageFixture[], firstPageIndex: number): HTMLElement => {
      const chapter = document.createElement("div");
      chapter.className = "preview-chapter";
      const section = document.createElement("div");
      section.className = "preview-section";
      chapter.append(section);
      fixtures.forEach((fixture, offset) =>
        state.addPage(fixture, 1, section, firstPageIndex + offset));
      return chapter;
    };
    const initialPage = state.root.querySelector<HTMLElement>(".preview-page");
    if (initialPage === null) throw new Error("Missing initial preview page");
    const initialChapter = document.createElement("div");
    initialChapter.className = "preview-chapter";
    const initialSection = document.createElement("div");
    initialSection.className = "preview-section";
    initialSection.append(initialPage);
    initialChapter.append(initialSection);
    state.root.append(initialChapter);
    await Promise.resolve();
    state.flush();
    const earlier = makeChapter([
      { line: 101, height: 100 },
      { line: 151, height: 100 },
    ], 1);
    const later = makeChapter([
      { line: 201, height: 100 },
      { line: 251, height: 100 },
    ], 3);
    state.root.append(earlier, later);
    await Promise.resolve();
    state.flush();
    let editorScrollTop = 0;
    const scrollToLine = (line: number): void => {
      state.setEditorLine(line);
      state.editorScroll.scrollTop = ++editorScrollTop;
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
    };

    scrollToLine(226);
    expect(state.preview.scrollTop).toBe(350);

    scrollToLine(126);
    expect(state.preview.scrollTop).toBe(150);

    const middle = makeChapter([{ line: 176, height: 100 }], 3);
    state.root.insertBefore(middle, later);
    await Promise.resolve();
    state.flush();
    scrollToLine(176);
    expect(state.preview.scrollTop).toBe(300);

    const replacement = document.createElement("div");
    replacement.className = "preview-document";
    replacement.append(...state.root.childNodes);
    state.preview.replaceChild(replacement, state.root);
    await Promise.resolve();
    state.flush();
    scrollToLine(226);
    expect(state.preview.scrollTop).toBe(450);
    state.controller.dispose();
  });

  it("collects a normally appended section with a live page", async () => {
    const state = setup([{ line: 1, height: 100 }]);
    const section = document.createElement("div");
    section.className = "preview-section";
    state.addPage({ line: 101, height: 100 }, 1, section);
    state.root.append(section);
    await Promise.resolve();
    state.flush();

    state.setEditorLine(101);
    state.editorScroll.scrollTop = 1;
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.preview.scrollTop).toBe(100);
    state.controller.dispose();
  });

  it("skips an empty final page while finding an editor line", async () => {
    const state = setup([]);
    state.addPage({ line: 10, height: 100 });
    const empty = document.createElement("div");
    empty.className = "preview-page";
    state.root.append(empty);
    await Promise.resolve();

    state.setEditorLine(10);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.preview.scrollTop).toBe(0);
  });

  it("scroll ignores empty and hidden pages", async () => {
    const { flush, preview, root, scrollEditorToLine } = setup([]);
    const empty = document.createElement("div");
    empty.className = "preview-page";
    vi.spyOn(empty, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    const hidden = document.createElement("div");
    hidden.className = "preview-page";
    vi.spyOn(hidden, "getBoundingClientRect").mockReturnValue(rect(100, 0));
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "9";
    hidden.append(block);
    root.append(empty, hidden);
    await Promise.resolve();

    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();

    expect(scrollEditorToLine).not.toHaveBeenCalled();
  });

  it("keeps the editor in place when the scrolled preview page has no source anchor", async () => {
    const { controller, flush, preview, root, scrollEditorToLine } = setup([{ line: 10, height: 100 }]);
    const empty = document.createElement("div");
    empty.className = "preview-page";
    vi.spyOn(empty, "getBoundingClientRect").mockImplementation(() => rect(100 - preview.scrollTop, 500));
    root.append(empty);
    await Promise.resolve();
    controller.refreshAnchors();

    preview.scrollTop = 150;
    preview.dispatchEvent(new Event("scroll"));
    flush();

    expect(scrollEditorToLine).not.toHaveBeenCalled();

    preview.scrollTop = 50;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("caches empty pages and a hidden final page without anchors", async () => {
    const state = setup([]);
    const empty = document.createElement("div");
    empty.className = "preview-page";
    vi.spyOn(empty, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    const hidden = document.createElement("div");
    hidden.className = "preview-page";
    vi.spyOn(hidden, "getBoundingClientRect").mockReturnValue(rect(100, 0));
    for (const line of [9, 19]) {
      const block = document.createElement("div");
      block.className = "preview-block";
      block.dataset["line"] = String(line);
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue(rect(100, 0));
      hidden.append(block);
    }
    state.root.append(empty, hidden);
    await Promise.resolve();
    state.controller.refreshAnchors();
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.scrollEditorToLine).not.toHaveBeenCalled();
  });

  it.each([[160, 0], [70, 0], [100, 0], [100, 20]])(
    "maps later editor lines after a skipped background page changes to height %i and top %i",
    async (height, top) => {
      vi.useFakeTimers();
      const state = setup();
      const page = state.root.firstElementChild;
      const block = page?.firstElementChild;
      const fixture = state.pages[0];
      if (!page || !block || !fixture) throw new Error("Missing page fixture");
      Object.defineProperty(page, "checkVisibility", { value: () => true });
      Object.defineProperty(block, "checkVisibility", { value: () => false });

      const blockReads = state.blockRects();
      fixture.height = height;
      vi.spyOn(page, "getBoundingClientRect").mockImplementation(() =>
        rect(top - state.preview.scrollTop, height));
      page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      state.flush();
      state.setEditorLine(20);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();

      expect(state.preview.scrollTop).toBe(height + top + 200);
      expect(state.blockRects()).toBe(blockReads);
      state.controller.dispose();
    },
  );

  it("restores unclipped anchors after a skipped page grows back and replaces them when visible", async () => {
    vi.useFakeTimers();
    const state = setup([{ line: 1, height: 100 }, { line: 10, height: 200 },
      { line: 20, height: 100 }], 2);
    const page = state.root.children[1];
    const first = page?.firstElementChild;
    const second = first?.nextElementSibling;
    const fixture = state.pages[1];
    if (!page || !first || !(second instanceof HTMLElement) || !fixture) {
      throw new Error("Missing page fixture");
    }
    const visible = vi.fn(() => false);
    Object.defineProperty(page, "checkVisibility", { value: () => true });
    Object.defineProperty(first, "checkVisibility", { value: visible });
    const refresh = async (): Promise<void> => {
      page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      state.flush();
    };
    const scrollToSecondBlock = (): void => {
      state.setEditorLine(11);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
    };
    const reads = state.blockRects();

    fixture.height = 50;
    await refresh();
    scrollToSecondBlock();
    expect(state.preview.scrollTop).toBe(150);

    fixture.height = 200;
    await refresh();
    scrollToSecondBlock();
    expect(state.preview.scrollTop).toBe(200);
    expect(state.blockRects()).toBe(reads);

    const secondRect = vi.spyOn(second, "getBoundingClientRect").mockImplementation(() =>
      rect(225 - state.preview.scrollTop, 75));
    const secondReads = secondRect.mock.calls.length;
    visible.mockReturnValue(true);
    await refresh();
    scrollToSecondBlock();
    expect(state.preview.scrollTop).toBe(225);
    expect(secondRect).toHaveBeenCalledTimes(secondReads + 1);

    visible.mockReturnValue(false);
    fixture.height = 50;
    await refresh();
    fixture.height = 200;
    await refresh();
    scrollToSecondBlock();
    expect(state.preview.scrollTop).toBe(225);
    expect(secondRect).toHaveBeenCalledTimes(secondReads + 1);
    state.controller.dispose();
  });

  it("reuses real anchors for a skipped background refresh without moving either pane again", async () => {
    vi.useFakeTimers();
    const state = setup([{ line: 1, height: 100 }, { line: 10, height: 200 }], 2);
    const page = state.root.lastElementChild;
    const first = page?.querySelector<HTMLElement>(".preview-block");
    const second = first?.nextElementSibling;
    if (!page || !first || !(second instanceof HTMLElement)) throw new Error("Missing page fixture");
    const visible = vi.fn(() => true);
    Object.defineProperty(page, "checkVisibility", { value: () => true });
    Object.defineProperty(first, "checkVisibility", { value: visible });
    const secondRect = vi.spyOn(second, "getBoundingClientRect").mockImplementation(() =>
      rect(225 - state.preview.scrollTop, 75));
    const refresh = async (): Promise<void> => {
      page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      state.flush();
    };
    await refresh();
    const reads = [state.blockRects(), secondRect.mock.calls.length] as const;

    visible.mockReturnValue(false);
    await refresh();
    expect([state.blockRects(), secondRect.mock.calls.length]).toEqual(reads);

    state.setEditorLine(11);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.preview.scrollTop).toBe(225);

    secondRect.mockImplementation(() => rect(240 - state.preview.scrollTop, 60));
    visible.mockReturnValue(true);
    await refresh();
    expect(secondRect).toHaveBeenCalledTimes(reads[1] + 1);
    expect(state.preview.scrollTop).toBe(225);
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).not.toHaveBeenCalled();
    state.controller.dispose();
  });

  it.each(["document edit", "width change"] as const)(
    "measures a skipped page when its cached anchors may be stale (%s)",
    async (change) => {
      vi.useFakeTimers();
      const state = setup();
      const page = state.root.lastElementChild;
      const block = page?.querySelector<HTMLElement>(".preview-block");
      if (!page || !block) throw new Error("Missing page fixture");
      Object.defineProperty(page, "checkVisibility", { value: () => change !== "document edit" });
      Object.defineProperty(block, "checkVisibility", { value: () => false });
      const reads = state.blockRects();

      page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      if (change === "document edit") {
        page.append(document.createTextNode("changed"));
        await Promise.resolve();
        state.flush();
      } else if (change === "width change") {
        Object.defineProperty(state.preview, "clientWidth", { value: 400 });
      }
      await vi.advanceTimersByTimeAsync(50);
      state.flush();

      expect(state.blockRects()).toBe(reads + 1);
      state.controller.dispose();
    },
  );

  it.each([
    { height: 80, emptyBlocks: 0, changedWidth: false, startsHidden: false, firstMove: "tail" },
    { height: 240, emptyBlocks: 0, changedWidth: false, startsHidden: false, firstMove: "tail" },
    { height: 80, emptyBlocks: 1, changedWidth: false, startsHidden: false, firstMove: "tail" },
    { height: 240, emptyBlocks: 1, changedWidth: false, startsHidden: false, firstMove: "tail" },
    { height: 80, emptyBlocks: 1, changedWidth: true, startsHidden: false, firstMove: "tail" },
    { height: 80, emptyBlocks: 2, changedWidth: false, startsHidden: false, firstMove: "tail" },
    { height: 80, emptyBlocks: 1, changedWidth: false, startsHidden: true, firstMove: "tail" },
    { height: 80, emptyBlocks: 1, changedWidth: false, startsHidden: false, firstMove: "preview block" },
    { height: 80, emptyBlocks: 1, changedWidth: false, startsHidden: false, firstMove: "editor block" },
    { height: 80, emptyBlocks: 1, changedWidth: false, startsHidden: false, firstMove: "editor gap" },
  ])("maps first-seen hidden neighbours at height $height ($emptyBlocks empty blocks, width changed: $changedWidth, section initially hidden: $startsHidden, first move: $firstMove)", async ({
    height, emptyBlocks, changedWidth, startsHidden, firstMove,
  }) => {
    vi.useFakeTimers();
    const state = setup([], 2);
    const { controller, editorScroll, flush, preview, root, scrollEditorToLine, setEditorLine } = state;
    const sections = [{ line: 101, height }, { line: 201, height: 120 }, { line: 301, height: height + 40 }];
    const visible = [false, !startsHidden, false];
    const jump = (line: number): number => {
      setEditorLine(line);
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();
      return preview.scrollTop;
    };
    const follow = (top: number): number | undefined => {
      scrollEditorToLine.mockClear();
      preview.dispatchEvent(new MouseEvent("pointerdown"));
      preview.scrollTop = top;
      preview.dispatchEvent(new Event("scroll"));
      flush();
      return scrollEditorToLine.mock.lastCall?.[0];
    };
    try {
      for (const section of sections) state.addPage(section, 2);
      const pages = [...root.querySelectorAll<HTMLElement>(".preview-page")];
      if (startsHidden) {
        const section = document.createElement("section");
        section.className = "preview-section";
        Object.defineProperty(section, "checkVisibility", { value: () => visible[1] });
        vi.spyOn(section, "getBoundingClientRect").mockImplementation(() =>
          rect(-preview.scrollTop, sections.reduce((sum, page) => sum + page.height, 0)));
        section.append(...pages);
        root.append(section);
      }
      for (const [index, page] of pages.entries()) {
        for (const node of [page, ...page.querySelectorAll(".preview-block")]) {
          Object.defineProperty(node, "checkVisibility", { value: () => visible[index] === true });
        }
      }
      const hiddenBlocks = [...(pages[2]?.querySelectorAll(".preview-block") ?? [])];
      for (const block of hiddenBlocks.slice(0, emptyBlocks)) {
        const mockedRect = vi.mocked(block.getBoundingClientRect);
        const original = mockedRect.getMockImplementation();
        mockedRect.mockImplementation(() => {
          const bounds = original?.();
          if (bounds === undefined) throw new Error("Missing original block geometry");
          return rect(bounds.top, 0);
        });
      }
      const hiddenReads = (): number => hiddenBlocks.reduce(
        (count, block) => count + vi.mocked(block.getBoundingClientRect).mock.calls.length, 0,
      );
      const hit = vi.fn(() => {
        const top = preview.scrollTop;
        return top >= height && top < height + 120 ? pages[1] ?? null : null;
      });
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
      await Promise.resolve();
      flush();
      expect(state.blockRects()).toBe(startsHidden ? 0 : 2);
      visible[1] = true;
      const middle = pages[1];
      if (changedWidth && middle !== undefined) {
        const mockedRect = vi.mocked(middle.getBoundingClientRect);
        const original = mockedRect.getMockImplementation();
        mockedRect.mockImplementation(() => {
          const bounds = original?.();
          if (bounds === undefined) throw new Error("Missing original page geometry");
          return new DOMRect(bounds.left, bounds.top, bounds.width - 1, bounds.height);
        });
      }
      if (firstMove === "editor gap") {
        const beforePages = state.pageRects();
        expect(jump(251)).toBeCloseTo(height + 60 + 0.49 * (60 + (height + 40) / 2));
        expect(state.pageRects()).toBe(beforePages);
        expect(hiddenReads()).toBe(2);
      } else if (firstMove !== "tail") {
        const beforePages = state.pageRects();
        const beforeHidden = hiddenReads();
        if (firstMove === "preview block") {
          expect(follow(height + 60)).toBe(202);
          expect(state.pageRects() - beforePages).toBe(1);
        } else {
          expect(jump(202)).toBe(height + 60);
          expect(state.pageRects()).toBe(beforePages);
        }
        expect(hiddenReads()).toBe(beforeHidden);
        for (const page of [pages[0], pages[2]]) {
          if (page !== undefined) expect(page.getBoundingClientRect).toHaveBeenCalledTimes(1);
        }
      }
      const readsBeforeTail = hiddenReads();
      const visibleTrailingSpace = follow(height + 90);
      const readsAfterTail = hiddenReads();
      const visibleBlock = follow(height + 60);
      expect(hiddenReads()).toBe(readsAfterTail);
      const firstHidden = jump(102);
      const lastHidden = jump(302);
      const last = pages[2];
      const lastFixture = sections[2];
      if (last === undefined || lastFixture === undefined) throw new Error("Missing hidden page");
      lastFixture.height += 40;
      visible[2] = true;
      last.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      flush();
      const revealed = jump(302);

      expect({ firstHidden, lastHidden, visibleBlock, visibleTrailingSpace, revealed }).toEqual({
        firstHidden: height / 2,
        lastHidden: height + 120 + (height + 40) / 2,
        visibleBlock: 202,
        visibleTrailingSpace: emptyBlocks === 1 ? Math.round(202 + 3000 / (60 + (height + 40) / 2)) : 252,
        revealed: height + 120 + (height + 80) / 2,
      });
      expect(readsAfterTail - readsBeforeTail).toBe(emptyBlocks === 0 ? 1 : 2);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
      controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    { measured: false, emptyFirst: false, line: 52, nextLine: 61, change: "none" },
    { measured: false, emptyFirst: true, line: 27, nextLine: 32, change: "none" },
    { measured: true, emptyFirst: false, line: 52, nextLine: 61, change: "none" },
    { measured: true, emptyFirst: true, line: 27, nextLine: 32, change: "none" },
    ...["repeat", "refresh", "fresh scroll", "later drag", "editor input", "preview input", "position", "settled",
      "root", "epoch", "disable", "dispose", "owner", "input before frame"].map((change) =>
      ({ measured: false, emptyFirst: true, line: 27, nextLine: 32, change })),
    ...["wheel", "editor key", "settled event", "toggle"].flatMap((input) =>
      [false, true].map((reenter) =>
        ({ measured: false, emptyFirst: true, line: 27, nextLine: 32, change: input, reenter })),
    ),
  ].flatMap((testCase) => {
    const needsActiveFrame = ["repeat", "refresh", "input before frame"].includes(testCase.change);
    return (needsActiveFrame ? [false] : [false, true]).map((closeBeforeFrame) => ({ reenter: false, ...testCase, closeBeforeFrame }));
  }))(
    "uses only known anchors for a resize scrollbar drag (measured: $measured, empty first: $emptyFirst, $change, reenter: $reenter, close before frame: $closeBeforeFrame)",
    async ({ measured, emptyFirst, line, nextLine, change, reenter, closeBeforeFrame }) => {
      vi.useFakeTimers();
      let epoch: string | undefined;
      let visible = measured;
      const state = setup([], 2, undefined, () => epoch);
      const { controller, flush, preview, root, scrollEditorToLine } = state;
      const scroll = (top: number): void => {
        preview.scrollTop = top;
        preview.dispatchEvent(new Event("scroll"));
        flush();
      };
      const drag = (): void => {
        preview.dispatchEvent(new MouseEvent("pointerdown", { clientX: 790, button: 0 }));
      };
      try {
        state.addPage({ line: 1, height: 100 }, 2);
        state.addPage({ line: 101, height: 100 }, 2);
        const hidden = root.lastElementChild;
        if (!(hidden instanceof HTMLElement)) throw new Error("Missing hidden page");
        const blocks = [...hidden.querySelectorAll(".preview-block")];
        for (const node of [hidden, ...blocks]) {
          Object.defineProperty(node, "checkVisibility", { value: () => visible });
        }
        const first = blocks[0];
        if (emptyFirst && first !== undefined) {
          const rectMock = vi.mocked(first.getBoundingClientRect);
          const getRect = rectMock.getMockImplementation();
          rectMock.mockImplementation(() => {
            const bounds = getRect?.();
            if (bounds === undefined) throw new Error("Missing first block geometry");
            return rect(bounds.top, 0);
          });
        }
        await Promise.resolve();
        flush();
        expect(state.blockRects()).toBe(measured ? 4 : 2);
        visible = false;
        if (measured) {
          hidden.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
          await vi.advanceTimersByTimeAsync(50);
          flush();
        }

        Object.defineProperties(preview, { clientWidth: { value: 780 }, offsetWidth: { value: 800 } });
        epoch = "resize";
        state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
        drag();
        scroll(50);
        expect(scrollEditorToLine).toHaveBeenLastCalledWith(2);
        scrollEditorToLine.mockClear();
        drag();
        const reads = () => [
          vi.mocked(preview.getBoundingClientRect).mock.calls.length,
          state.pageRects(),
          state.blockRects(),
        ];
        const before = reads();
        if (change === "input before frame") {
          preview.scrollTop = 75;
          preview.dispatchEvent(new Event("scroll"));
          preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
          flush();
        } else if (closeBeforeFrame) {
          preview.scrollTop = 75;
          preview.dispatchEvent(new Event("scroll"));
        } else {
          scroll(75);
        }
        expect(reads()).toEqual(before);
        if (measured && !closeBeforeFrame) expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
        else expect(scrollEditorToLine).not.toHaveBeenCalled();

        if (change === "repeat") scroll(75);
        if (change === "later drag") {
          drag();
          const laterReads = reads();
          scroll(80);
          expect(reads()).toEqual(laterReads);
        }
        if (change === "settled") preview.dispatchEvent(new Event("resizepreviewsettled"));
        if (change === "refresh") preview.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        if (change === "wheel") preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
        if (change === "editor key") state.editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
        if (change === "settled event") preview.dispatchEvent(new Event("resizepreviewsettled"));
        if (change === "toggle") {
          controller.setEnabled(false);
          controller.setEnabled(true);
        }
        epoch = undefined;
        state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
        if (reenter && change !== "wheel") preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
        if (change === "fresh scroll" || reenter) scroll(80);
        if (change === "editor input") state.editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
        if (change === "preview input") preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
        if (change === "position") preview.scrollTop = 80;
        if (change === "root") root.replaceWith(document.createElement("div"));
        if (change === "epoch") {
          epoch = "next";
          state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
          epoch = undefined;
          state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
        }
        if (change === "disable") {
          controller.setEnabled(false);
          controller.setEnabled(true);
        }
        if (change === "dispose") controller.dispose();
        if (change === "owner") preview.dataset["syncScrollOwner"] = "editor";
        await vi.advanceTimersByTimeAsync(1000);
        flush();
        if (change === "fresh scroll" || change === "later drag" || reenter) {
          expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(nextLine);
        } else if (change === "none" || change === "repeat" || change === "refresh") {
          expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
          if (change === "repeat") {
            scroll(75);
            expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(line);
          }
          scroll(80);
          expect(scrollEditorToLine).toHaveBeenLastCalledWith(nextLine);
        } else {
          expect(scrollEditorToLine).not.toHaveBeenCalled();
        }
      } finally {
        controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { mode: "unchanged width", initiallyVisible: true, nextBlockOffset: 50, expected: 27 },
    { mode: "changed width", initiallyVisible: true, nextBlockOffset: 70, expected: 23 },
    { mode: "all initially skipped", initiallyVisible: false, nextBlockOffset: 50, expected: 27 },
  ].flatMap((testCase) => [false, true].map((closeBeforeFrame) => ({ ...testCase, closeBeforeFrame }))))(
    "resolves the last scrollbar target at resize close with $mode (close before frame: $closeBeforeFrame)",
    async ({ initiallyVisible, nextBlockOffset, expected, closeBeforeFrame }) => {
      vi.useFakeTimers();
      let epoch: string | undefined;
      let firstVisible = initiallyVisible;
      let offset = 50;
      const state = setup([], 2, undefined, () => epoch);
      const { controller, preview, root, flush, scrollEditorToLine } = state;
      try {
        for (const line of [1, 101, 201]) state.addPage({ line, height: 100 }, 2);
        const [visible, next, distant] = [...root.querySelectorAll<HTMLElement>(".preview-page")];
        if (visible === undefined || next === undefined || distant === undefined) throw new Error("Missing pages");
        for (const page of [visible, next, distant]) {
          for (const node of [page, ...page.querySelectorAll(".preview-block")]) {
            Object.defineProperty(node, "checkVisibility", { value: () => page === visible && firstVisible });
          }
        }
        const [empty, usable] = [...next.querySelectorAll<HTMLElement>(".preview-block")];
        if (empty === undefined || usable === undefined) throw new Error("Missing boundary blocks");
        vi.mocked(empty.getBoundingClientRect).mockImplementation(() => rect(100 - preview.scrollTop, 0));
        vi.mocked(usable.getBoundingClientRect).mockImplementation(() => rect(100 + offset - preview.scrollTop, 10));
        Object.defineProperties(preview, {
          clientWidth: { configurable: true, value: 780 },
          offsetWidth: { value: 800 },
        });
        await Promise.resolve();
        flush();

        const preparation = [empty, usable].map((block) => vi.mocked(block.getBoundingClientRect).mock.calls.length);
        expect(preparation).toEqual([0, 0]);
        for (const block of distant.querySelectorAll(".preview-block")) {
          expect(block.getBoundingClientRect).not.toHaveBeenCalled();
        }
        epoch = "resize";
        state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
        firstVisible = true;
        offset = nextBlockOffset;
        if (offset !== 50) Object.defineProperty(preview, "clientWidth", { value: 730 });
        preview.dispatchEvent(new MouseEvent("pointerdown", { clientX: 790 }));
        preview.scrollTop = 75;
        preview.dispatchEvent(new Event("scroll"));
        if (!closeBeforeFrame) flush();
        const during = [empty, usable].map((block) => vi.mocked(block.getBoundingClientRect).mock.calls.length);
        expect(during).toEqual(preparation);

        expect(scrollEditorToLine).not.toHaveBeenCalled();
        epoch = undefined;
        state.editorScroll.dispatchEvent(new Event("resizeepochchange"));
        flush();
        await vi.advanceTimersByTimeAsync(1000);
        flush();
        expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(expected);
        preview.dispatchEvent(new Event("scroll"));
        flush();
        expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(expected);
      } finally {
        controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(["mutation", "reveal", "root"])(
    "reuses measured anchors after a first hidden page is measured through %s",
    async (change) => {
      vi.useFakeTimers();
      const state = setup([], 2);
      const { controller, flush, preview, root, scrollEditorToLine } = state;
      let visible = false;
      try {
        state.addPage({ line: 101, height: 100 }, 2);
        state.addPage({ line: 201, height: 100 }, 2);
        const hidden = root.lastElementChild;
        if (!(hidden instanceof HTMLElement)) throw new Error("Missing hidden page");
        const blocks = [...hidden.querySelectorAll(".preview-block")];
        for (const node of [hidden, ...blocks]) {
          Object.defineProperty(node, "checkVisibility", { value: () => visible });
        }
        await Promise.resolve();
        flush();
        expect(state.blockRects()).toBe(2);

        if (change === "mutation") hidden.append(document.createTextNode("changed"));
        else if (change === "reveal") {
          visible = true;
          hidden.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        } else {
          visible = true;
          const replacement = document.createElement("div");
          replacement.className = "preview-document";
          replacement.append(...root.children);
          preview.replaceChildren(replacement);
        }
        await Promise.resolve();
        flush();
        visible = false;
        hidden.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(50);
        flush();
        const before = state.blockRects();
        const beforePage = vi.mocked(hidden.getBoundingClientRect).mock.calls.length;

        preview.scrollTop = 75;
        preview.dispatchEvent(new Event("scroll"));
        flush();

        expect(scrollEditorToLine).toHaveBeenLastCalledWith(152);
        expect(state.blockRects()).toBe(before);
        expect(hidden.getBoundingClientRect).toHaveBeenCalledTimes(beforePage);
      } finally {
        controller.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([475, 425])(
    "defers background block geometry under a skipped ancestor at width %i",
    async (width) => {
      vi.useFakeTimers();
      const state = setup([{ line: 1, height: 100 }, { line: 10, height: 200 }], 2);
      Object.defineProperty(state.preview, "clientWidth", { value: 475, configurable: true });
      const page = state.root.lastElementChild;
      const first = page?.firstElementChild;
      const second = first?.nextElementSibling;
      if (!(page instanceof HTMLElement) || !(first instanceof HTMLElement) ||
        !(second instanceof HTMLElement)) throw new Error("Missing page fixture");
      const section = document.createElement("div");
      section.className = "preview-section";
      state.root.append(section);
      section.append(page);
      const visible = vi.fn(() => true);
      Object.defineProperty(page, "checkVisibility", { value: visible });
      Object.defineProperty(first, "checkVisibility", { value: () => true });
      page.append(document.createTextNode("changed"));
      await Promise.resolve();
      state.flush();
      const reads = [state.pageRects(), state.blockRects()];
      Object.defineProperty(state.preview, "clientWidth", { value: width });
      visible.mockReturnValue(false);
      section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      state.flush();
      expect([state.pageRects(), state.blockRects()]).toEqual(reads);

      // A far editor jump must use current geometry before its first preview write.
      const secondRect = vi.spyOn(second, "getBoundingClientRect").mockImplementation(() =>
        rect(240 - state.preview.scrollTop, 60));
      const write = vi.spyOn(state.preview, "scrollTop", "set");
      state.setEditorLine(11);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(write).toHaveBeenCalledExactlyOnceWith(240);

      const readsBeforeReveal = state.blockRects();
      const secondReadsBeforeReveal = secondRect.mock.calls.length;
      visible.mockReturnValue(true);
      section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      state.flush();
      expect(state.blockRects()).toBe(readsBeforeReveal + 1);
      expect(secondRect).toHaveBeenCalledTimes(secondReadsBeforeReveal + 1);
      state.preview.scrollTop = 255;
      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(11);
      state.controller.dispose();
    },
  );

  it.each([
    ["missing block", "missing", 30, 60],
    ["zero block and page", "zero", 0, 60],
    ["positive page box", "zero", 30, 75],
    ["positive block box", "real", 0, 75],
  ] as const)("keeps the editor target with an unmeasured neighbour: %s", async (_name, kind, pageHeight, expected) => {
    const state = setup([{ line: 1, height: 60 }, { line: 9, height: 30 }]);
    try {
      const nextFixture = { line: 11, height: 30 };
      state.addPage(nextFixture);
      const page = state.root.lastElementChild as HTMLElement;
      const block = page.querySelector<HTMLElement>(".preview-block");
      if (block === null) throw new Error("Missing neighbour block");
      Object.defineProperty(block, "checkVisibility", { value: () => false });
      await Promise.resolve();
      state.controller.refreshAnchors();
      state.flush();
      nextFixture.height = pageHeight;
      if (kind === "missing") block.remove();
      else vi.mocked(block.getBoundingClientRect).mockImplementation(() =>
        rect(90 - state.preview.scrollTop, kind === "real" ? 30 : 0));
      state.setEditorLine(10);
      const write = vi.spyOn(state.preview, "scrollTop", "set");
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(write).toHaveBeenCalledExactlyOnceWith(expected);
    } finally {
      state.controller.dispose();
    }
  });

  it.each([475, 425])("refreshes an unmeasured page box without reading skipped blocks at width %i", async (width) => {
    const state = setup([{ line: 1, height: 100 }]);
    Object.defineProperty(state.preview, "clientWidth", { value: 475, configurable: true });
    const fixture = { line: 10, height: 200 };
    state.addPage(fixture, 4);
    const page = state.root.lastElementChild as HTMLElement;
    const first = page.firstElementChild as HTMLElement;
    const visible = vi.fn(() => false);
    Object.defineProperty(page, "checkVisibility", { value: () => true });
    Object.defineProperty(first, "checkVisibility", { value: visible });
    await Promise.resolve();
    state.controller.refreshAnchors();

    const before = [state.pageRects(), state.blockRects()] as const;
    fixture.height = 240;
    Object.defineProperty(state.preview, "clientWidth", { value: width });
    page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    state.controller.refreshAnchors();
    expect(state.pageRects()).toBe(before[0] + 1);
    expect(state.blockRects()).toBe(before[1]);

    visible.mockReturnValue(true);
    page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    state.controller.refreshAnchors();
    expect(state.blockRects()).toBe(before[1] + 4);
    state.controller.dispose();
  });

  it("delays a pending page refresh until preview scrolling settles", async () => {
    vi.useFakeTimers();
    const state = setup();
    state.preview.scrollTop = 150;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenLastCalledWith(13);
    const page = state.preview.querySelector<HTMLElement>(".preview-page");
    if (page === null || state.pages[0] === undefined) throw new Error("Missing page fixture");
    state.pages[0].height = 200;
    page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(25);
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    state.scrollEditorToLine.mockClear();
    await vi.advanceTimersByTimeAsync(249);
    state.flush();
    expect(state.scrollEditorToLine).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenLastCalledWith(8);
    state.controller.dispose();
  });

  it("defers the resize refresh until continuous resizing stops", async () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    let resizeCallback: ResizeObserverCallback | null = null;
    const disconnect = vi.fn();
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      disconnect = disconnect;
      observe = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    document.body.innerHTML = `<div id="editor"></div><div id="preview"></div>`;
    const editorScroll = document.querySelector<HTMLElement>("#editor");
    const preview = document.querySelector<HTMLElement>("#preview");
    if (editorScroll === null || preview === null) throw new Error("Missing observer elements");
    const controller = new SyncScrollController({
      blockLine: () => 0,
      editorScroll,
      preview,
      sourceLineAtEditorTop: () => 1,
      scrollEditorToLine: vi.fn(),
    });
    const callback = resizeCallback as ResizeObserverCallback | null;
    if (callback === null) throw new Error("Missing resize observer callback");
    for (const frame of frames.splice(0)) frame(16);

    callback([], {} as ResizeObserver);
    await vi.advanceTimersByTimeAsync(50);
    callback([], {} as ResizeObserver);
    await vi.advanceTimersByTimeAsync(50);
    expect(frames).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(frames).toHaveLength(1);
    for (const frame of frames.splice(0)) frame(16);
    controller.dispose();

    expect(requestAnimationFrame).toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("later pages cannot reapply an old preview target after a document switch", async () => {
    const { flush, frameCount, preview, scrollEditorToLine } = setup();
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledOnce();
    flush();
    scrollEditorToLine.mockClear();
    const replacement = document.createElement("div");
    replacement.className = "preview-document";
    preview.dataset["renderComplete"] = "true";
    preview.replaceChildren(replacement);
    await Promise.resolve();
    preview.scrollTop = 200;
    preview.dispatchEvent(new Event("scroll"));
    expect(frameCount()).toBe(1);
    flush();

    const page = document.createElement("div");
    page.className = "preview-page";
    vi.spyOn(page, "getBoundingClientRect").mockReturnValue(rect(0, 200));
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "39";
    page.append(block);
    replacement.append(page);
    await Promise.resolve();
    flush();
    expect(scrollEditorToLine).not.toHaveBeenCalled();
  });

  it.each([
    { input: "none", writeMovesEditor: true, finalTop: 900 },
    { input: "none", writeMovesEditor: false, finalTop: 441 },
    { input: "programmatic", writeMovesEditor: true, finalTop: 100 },
    { input: "wheel", writeMovesEditor: true, finalTop: 100 },
    { input: "key", writeMovesEditor: true, finalTop: 100 },
  ])("handles a queued editor event after a preview write (moves editor: $writeMovesEditor, new input: $input)", ({
    input, writeMovesEditor, finalTop,
  }) => {
    const state = setup([
      { line: 1, height: 100 }, { line: 531, height: 341 }, { line: 559, height: 59 },
      { line: 561, height: 500 }, { line: 590, height: 200 },
    ]);
    const { controller, editorScroll, flush, preview, queueFrame, scrollEditorToLine, setEditorLine } = state;
    scrollEditorToLine.mockImplementation((line: number) => {
      if (line !== 561 || writeMovesEditor) editorScroll.scrollTop = line * 10;
      setEditorLine(line === 561 ? 559 : line);
    });
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();

    preview.scrollTop = 500;
    preview.dispatchEvent(new Event("scroll"));
    if (input !== "none") {
      queueFrame(() => {
        if (input === "wheel") editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
        if (input === "key") editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
        editorScroll.scrollTop = 5310;
        setEditorLine(531);
        editorScroll.dispatchEvent(new Event("scroll"));
      });
    }
    editorScroll.scrollTop = 5300;
    editorScroll.dispatchEvent(new Event("scroll"));
    preview.scrollTop = 900;

    flush();

    expect(preview.scrollTop).toBe(writeMovesEditor ? 900 : 441);
    expect(scrollEditorToLine.mock.calls).toEqual([[531], [561]]);

    flush();

    expect(preview.scrollTop).toBe(finalTop);
    controller.dispose();
  });

  it.each(["inactive split", "replaced root"] as const)("drops a saved editor layout anchor after %s", (kind) => {
    let active = true;
    const readAnchor = vi.fn(() => 5310);
    const { controller, editorScroll, flush, preview, scrollEditorToLine, setEditorLine } = setup(
      [{ line: 1, height: 100 }, { line: 531, height: 341 }, { line: 559, height: 59 },
        { line: 561, height: 500 }, { line: 590, height: 200 }],
      1, () => active, undefined, () => readAnchor,
    );
    scrollEditorToLine.mockImplementation((line: number) => { editorScroll.scrollTop = line * 10; });
    preview.scrollTop = 900;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    if (kind === "inactive split") active = false;
    const originalRoot = preview.firstElementChild;
    if (kind === "replaced root") preview.replaceChildren(document.createElement("div"));
    controller.editorLayoutChanged();
    if (kind === "replaced root" && originalRoot !== null) preview.replaceChildren(originalRoot);
    active = true;
    controller.editorLayoutChanged();
    expect(readAnchor).not.toHaveBeenCalled();
    editorScroll.scrollTop = 5310;
    setEditorLine(531);
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);
    controller.dispose();
  });

  it.each([
    ["layout", 900],
    ["programmatic", 100],
    ["different target", 100],
    ["unmatched geometry", 100],
    ["next preview target", 100],
    ["root", 100],
    ["wheel", 100],
    ["key", 100],
    ["pointer", 100],
    ["invalidated snapshot", 100],
    ["disable", 100],
    ["epoch", 100],
    ["dispose", 900],
  ] as const)("handles %s after the preview writes the editor position", (kind, expected) => {
    let expectedTop: number | null = null;
    let epoch: string | undefined;
    const { controller, editorScroll, flush, preview, scrollEditorToLine, setEditorLine } = setup([
      { line: 1, height: 100 }, { line: 531, height: 341 }, { line: 559, height: 59 },
      { line: 561, height: 500 }, { line: 590, height: 200 },
    ], 1, undefined, () => epoch, () => () => expectedTop);
    scrollEditorToLine.mockImplementation((line: number) => { editorScroll.scrollTop = line * 10; });
    preview.scrollTop = 900;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledWith(584);

    if (kind === "invalidated snapshot") controller.invalidateEditorAnchor();
    if (kind === "disable") {
      controller.setEnabled(false);
      controller.setEnabled(true);
    }
    if (kind === "epoch") {
      epoch = "next";
      editorScroll.dispatchEvent(new Event("resizeepochchange"));
      epoch = undefined;
      editorScroll.dispatchEvent(new Event("resizeepochchange"));
    }
    if (kind === "dispose") controller.dispose();
    expectedTop = kind === "unmatched geometry" ? 5320 : 5310.4;
    editorScroll.scrollTop = 5310;
    if (kind !== "programmatic") controller.editorLayoutChanged();
    if (kind === "different target") editorScroll.scrollTop = 5311;
    if (kind === "next preview target") {
      preview.scrollTop = 500;
      preview.dispatchEvent(new Event("scroll"));
      flush();
      expect(scrollEditorToLine).toHaveBeenLastCalledWith(561);
      editorScroll.scrollTop = 5310;
    }
    if (kind === "root") {
      const root = preview.firstElementChild;
      if (root === null) throw new Error("Missing preview root");
      const replacement = root.cloneNode(false);
      replacement.appendChild(root.firstChild ?? document.createElement("div"));
      preview.replaceChildren(replacement);
    }
    if (kind === "wheel") editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    if (kind === "key") editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    if (kind === "pointer") {
      Object.defineProperties(editorScroll, {
        offsetWidth: { value: 100 }, clientWidth: { value: 85 },
      });
      editorScroll.dispatchEvent(new MouseEvent("pointerdown", { clientX: 95 }));
    }
    setEditorLine(531);
    for (let index = 0; index < 2; index += 1) {
      editorScroll.dispatchEvent(new Event("scroll"));
      flush();
    }

    expect(preview.scrollTop).toBe(expected);
    controller.dispose();
  });

  it.each([
    { ratio: 1.25, rounded: 5310.39990234375, adjacent: 5311.2001953125 },
    { ratio: 2, rounded: 5310.5, adjacent: 5310 },
  ])("ignores only the matching device-pixel position at scale $ratio", ({ ratio, rounded, adjacent }) => {
    vi.stubGlobal("devicePixelRatio", ratio);
    try {
      const { controller, editorScroll, flush, preview, scrollEditorToLine, setEditorLine } = setup([
        { line: 1, height: 100 }, { line: 531, height: 341 }, { line: 559, height: 59 },
        { line: 561, height: 500 }, { line: 590, height: 200 },
      ], 1, undefined, undefined, () => () => 5310.4);
      scrollEditorToLine.mockImplementation((line: number) => { editorScroll.scrollTop = line * 10; });
      const deliverEditorScroll = (): void => {
        editorScroll.dispatchEvent(new Event("scroll"));
        flush();
      };
      const scrollPreview = (): void => {
        preview.scrollTop = 900;
        preview.dispatchEvent(new Event("scroll"));
        flush();
      };

      scrollPreview();
      expect(scrollEditorToLine).toHaveBeenCalledWith(584);
      setEditorLine(531);
      editorScroll.scrollTop = rounded;
      controller.editorLayoutChanged();
      deliverEditorScroll();
      deliverEditorScroll();
      expect(preview.scrollTop).toBe(900);

      editorScroll.scrollTop = adjacent;
      deliverEditorScroll();
      expect(preview.scrollTop).toBe(100);

      preview.dispatchEvent(new MouseEvent("pointerdown"));
      scrollPreview();
      expect(scrollEditorToLine).toHaveBeenCalledTimes(2);
      editorScroll.scrollTop = adjacent;
      controller.editorLayoutChanged();
      deliverEditorScroll();
      expect(preview.scrollTop).toBe(100);
      controller.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("AC-R3-03: suppresses the reverse scroll caused by synchronization", () => {
    const { controller, editorScroll, flush, preview, scrollEditorToLine } = setup();
    controller.refreshAnchors();
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).not.toHaveBeenCalled();
  });

  it("AC-R3-03: suppresses a synchronized preview event delayed across frames", () => {
    const { editorScroll, flush, preview, scrollEditorToLine } = setup();
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    flush();

    preview.dispatchEvent(new Event("scroll"));
    flush();

    expect(scrollEditorToLine).not.toHaveBeenCalled();
  });

  it("does not echo the preview's initial scroll when the editor lands on a different source line", () => {
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } = setup();
    scrollEditorToLine.mockImplementation(() => {
      editorScroll.scrollTop = 80;
      setEditorLine(20);
    });
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);

    editorScroll.dispatchEvent(new KeyboardEvent("keydown", { key: "End" }));
    editorScroll.scrollTop = 120;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);
  });

  it("releases a synchronized editor offset once a different scroll is observed", () => {
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } = setup();
    scrollEditorToLine.mockImplementation(() => {
      editorScroll.scrollTop = 80;
      setEditorLine(20);
    });
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);

    editorScroll.scrollTop = 120;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);

    // The old echo offset is now a real editor position again.
    setEditorLine(10);
    editorScroll.scrollTop = 80;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(100);
  });

  it("only an editor scrollbar drag takes ownership from the preview during resize", () => {
    let epoch: string | undefined;
    const { editorScroll, flush, preview, scrollEditorToLine, setEditorLine } =
      setup(undefined, 1, undefined, () => epoch);
    scrollEditorToLine.mockImplementation(() => { editorScroll.scrollTop = 80; });
    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    flush();

    epoch = "1";
    Object.defineProperties(editorScroll, {
      clientWidth: { value: 780 },
      offsetWidth: { value: 800 },
    });
    editorScroll.dispatchEvent(new MouseEvent("pointermove", { clientX: 400, buttons: 1 }));
    preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
    preview.scrollTop = 200;
    preview.dispatchEvent(new Event("scroll"));
    flush();
    expect(scrollEditorToLine).toHaveBeenCalledTimes(2);

    setEditorLine(20);
    editorScroll.dispatchEvent(new MouseEvent("pointermove", { clientX: 790, buttons: 1 }));
    editorScroll.scrollTop = 120;
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(300);
  });

  it("AC-R3-03: suppresses a synchronized editor event delayed across frames", () => {
    const state = setup();
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    state.flush();

    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.frameCount()).toBe(0);
    expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("AC-R2-01: a queued preview sync cannot move the editor after split view closes", () => {
    let active = true;
    const state = setup(undefined, 1, () => active);
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));

    active = false;
    state.flush();

    expect(state.scrollEditorToLine).not.toHaveBeenCalled();
  });

  it("AC-R2-01: a queued editor sync cannot move the preview after split view closes", () => {
    let active = true;
    const state = setup(undefined, 1, () => active);
    state.setEditorLine(20);
    state.editorScroll.dispatchEvent(new Event("scroll"));

    active = false;
    state.flush();

    expect(state.preview.scrollTop).toBe(0);
  });

  it("AC-R2-01: closing split view cancels a queued preview layout refresh", () => {
    let active = true;
    const state = setup(undefined, 1, () => active);
    const readsBeforeRefresh = state.layoutReads();
    state.preview.dispatchEvent(new Event("contentvisibilityautostatechange"));

    active = false;
    state.flush();

    expect(state.layoutReads()).toBe(readsBeforeRefresh);
  });

  it.each(["wheel", "programmatic", "disable", "document", "dispose"] as const)(
    "releases preview scroll anchoring ownership on %s",
    async (release) => {
      const state = setup();
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.preview.dataset["syncScrollOwner"]).toBe("editor");
      state.preview.dispatchEvent(new Event("scroll"));
      expect(state.preview.dataset["syncScrollOwner"]).toBe("editor");

      switch (release) {
        case "wheel":
          state.preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
          break;
        case "programmatic":
          state.preview.scrollTop += 80;
          state.preview.dispatchEvent(new Event("scroll"));
          state.flush();
          expect(state.scrollEditorToLine).toHaveBeenCalledOnce();
          break;
        case "disable":
          state.controller.setEnabled(false);
          break;
        case "document":
          state.root.replaceWith(state.root.cloneNode(true));
          await Promise.resolve();
          break;
        case "dispose":
          state.controller.dispose();
          break;
      }
      expect(state.preview.dataset["syncScrollOwner"]).toBeUndefined();
    },
  );

  it("accepts a programmatic preview position when geometry changes in the same turn", () => {
    const state = setup();
    vi.spyOn(state.root, "getBoundingClientRect").mockImplementation(() => rect(-state.preview.scrollTop, 1000));
    state.setEditorLine(12);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    state.pages[0]!.height += 120;
    state.preview.scrollTop += 30;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenCalledOnce();
    expect(state.preview.dataset["syncScrollOwner"]).toBeUndefined();
  });

  it.each([
    { initial: 250, owned: false, expected: undefined },
    { initial: 200, owned: false, expected: "editor" },
    { initial: 250, owned: true, expected: "editor" },
  ])("preserves preview ownership when a write from $initial is clamped to 250 (owned: $owned)", ({
    initial, owned, expected,
  }) => {
    const state = setup();
    let top = initial;
    const writeTop = vi.fn((value: number) => { top = Math.min(250, value); });
    Object.defineProperties(state.preview, {
      scrollHeight: { value: 450 },
      scrollTop: { get: () => top, set: writeTop },
    });
    if (owned) state.preview.dataset["syncScrollOwner"] = "editor";
    state.setEditorLine(20);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(writeTop).toHaveBeenCalledExactlyOnceWith(300);
    expect(state.preview.scrollTop).toBe(250);
    expect(state.preview.dataset["syncScrollOwner"]).toBe(expected);
  });

  it("preserves preview ownership when the editor write is clamped", () => {
    const { controller, editorScroll, flush, preview, setEditorLine } = setup();
    let top = 250;
    Object.defineProperties(preview, {
      scrollHeight: { value: 450 },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(250, value); } },
    });
    preview.dataset["syncScrollOwner"] = "preview";
    setEditorLine(20);
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(250);
    expect(preview.dataset["syncScrollOwner"]).toBe("preview");
    controller.dispose();
  });

  it.each([true, false])("ignores a native clamp after the scroll range shrinks (separate echo: %s)", (separate) => {
    const state = setup();
    state.setEditorLine(20);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.preview.scrollTop).toBe(300);
    if (separate) state.preview.dispatchEvent(new Event("scroll"));

    Object.defineProperty(state.preview, "scrollHeight", { value: 450 });
    state.preview.scrollTop = 250;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).not.toHaveBeenCalled();

    state.preview.scrollTop = 200;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenCalledOnce();
  });

  it.each([
    ["wheel", () => new WheelEvent("wheel", { deltaY: 30 })],
    ["keyboard", () => new KeyboardEvent("keydown", { key: "PageDown" })],
    ["scrollbar", () => new MouseEvent("pointerdown", { buttons: 1 })],
  ] as const)("keeps preview %s input eligible to drive the editor", (_type, input) => {
    const state = setup();
    vi.spyOn(state.root, "getBoundingClientRect").mockImplementation(() => rect(-state.preview.scrollTop, 1000));
    state.setEditorLine(12);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    state.preview.dispatchEvent(new Event("scroll"));
    state.preview.dispatchEvent(input());

    state.pages[0]!.height += 30;
    state.preview.scrollTop += 30;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenCalledOnce();
  });

  it.each(["missing block", "changed document", "stale offset"] as const)(
    "keeps preview scrolling eligible with a %s",
    (condition) => {
      const state = setup();
      if (condition !== "missing block") {
        vi.spyOn(state.root, "getBoundingClientRect").mockImplementation(() => rect(-state.preview.scrollTop, 1000));
      }
      state.setEditorLine(12);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      if (condition === "changed document") state.root.replaceWith(state.root.cloneNode(true));
      state.preview.scrollTop += 30;
      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.scrollEditorToLine).toHaveBeenCalledOnce();
    },
  );

  it("uses cached geometry for large-document editor writes", async () => {
    const state = setup([]);
    for (let index = 0; index < 64; index += 1) {
      state.addPage({ line: index * 20 + 1, height: 100 }, 20);
    }
    Object.defineProperty(state.preview, "scrollHeight", { value: 6400 });
    vi.spyOn(state.root, "getBoundingClientRect").mockImplementation(() => rect(-state.preview.scrollTop, 6400));
    await Promise.resolve();
    state.flush();
    const pageReads = state.pageRects();
    const blockReads = state.blockRects();
    const readStyle = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyValue");
    const readPriority = vi.spyOn(CSSStyleDeclaration.prototype, "getPropertyPriority");
    state.setEditorLine(640);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.pageRects()).toBe(pageReads);
    expect(state.blockRects()).toBe(blockReads);
    expect(readStyle).not.toHaveBeenCalled();
    expect(readPriority).not.toHaveBeenCalled();
  });

  it("AC-R2-01: an editor interaction ignores a non-interactive preview scroll", () => {
    const state = setup();
    state.editorScroll.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.scrollEditorToLine).not.toHaveBeenCalled();
  });

  it("AC-R2-01: a preview interaction restores preview-driven synchronization", () => {
    const state = setup();
    state.editorScroll.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    state.preview.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("AC-R3-04: disables synchronization and saves the setting", () => {
    const { controller, editorScroll, flush, preview } = setup();
    controller.refreshAnchors();
    controller.toggle();
    editorScroll.dispatchEvent(new Event("scroll"));
    flush();
    expect(preview.scrollTop).toBe(0);
    expect(localStorage.getItem("syncScroll.enabled")).toBe("false");
  });

  it("AC-R3-04: restores the disabled setting", () => {
    localStorage.setItem("syncScroll.enabled", "false");
    const { controller } = setup();
    expect(controller.isEnabled).toBe(false);
  });

  it("dispose removes listeners and cancels a pending refresh", async () => {
    vi.useFakeTimers();
    const { addPage, controller, editorScroll, pageRects, preview } = setup();
    preview.dataset["renderComplete"] = "false";
    addPage({ line: 30, height: 100 });
    await Promise.resolve();
    const measured = pageRects();
    const page = preview.querySelector<HTMLElement>(".preview-page");
    page?.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));

    controller.dispose();
    editorScroll.dispatchEvent(new Event("scroll"));
    preview.dispatchEvent(new Event("scroll"));
    preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    await vi.advanceTimersByTimeAsync(100);

    expect(pageRects()).toBe(measured);
  });

  it("ignores a visibility event from a non-element target", () => {
    const state = setup();
    const text = document.createTextNode("fill");
    state.root.append(text);

    text.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();

    expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });
});

describe("target beyond a skipped section", () => {

  it("maps the first page after an outer section past its nested section and final page", async () => {
    vi.useFakeTimers();
    const state = setup([1, 101, 201, 301].map((line) => ({ line, height: 100 })));
    try {
      const [first, middle, last] = state.root.querySelectorAll<HTMLElement>(".preview-page");
      if (!first || !middle || !last) throw new Error("Missing section pages");
      const outer = document.createElement("section");
      const inner = document.createElement("section");
      outer.className = inner.className = "preview-section";
      state.root.insertBefore(outer, first);
      outer.append(first, inner, last);
      inner.append(middle);
      Object.defineProperty(outer, "checkVisibility", { value: () => true });
      vi.spyOn(outer, "getBoundingClientRect").mockImplementation(() =>
        rect(-state.preview.scrollTop, 300));
      await Promise.resolve();
      state.flush();

      Object.defineProperty(first, "checkVisibility", { value: () => false });
      outer.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      state.flush();

      state.preview.scrollTop = 300;
      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(301);
    } finally {
      state.controller.dispose();
      vi.useRealTimers();
    }
  });


  it.each([
    { boxHeight: 0, targetTop: 200 },
    { boxHeight: 140, targetTop: 240 },
  ])("maps the following page to $targetTop px with a $boxHeight px section box", async ({
    boxHeight, targetTop,
  }) => {
    vi.useFakeTimers();
    const state = setup([
      { line: 1, height: 100 },
      { line: 101, height: 100 },
      { line: 201, height: 100 },
    ]);
    try {
      const page = state.root.children[1];
      const fixture = state.pages[1];
      if (!page || !fixture) throw new Error("Missing section page fixture");
      const section = document.createElement("section");
      section.className = "preview-section";
      state.root.insertBefore(section, page);
      section.append(page);
      Object.defineProperty(section, "checkVisibility", { value: () => true });
      const sectionRect = vi.spyOn(section, "getBoundingClientRect").mockImplementation(() =>
        rect(100 - state.preview.scrollTop, boxHeight));
      await Promise.resolve();
      state.flush();

      if (boxHeight > 0) fixture.height = boxHeight;
      Object.defineProperty(page, "checkVisibility", { value: () => false });
      section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(50);
      state.flush();
      expect(sectionRect).toHaveBeenCalledOnce();

      state.setEditorLine(201);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.preview.scrollTop).toBe(targetTop);
    } finally {
      state.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    [40, "none", false], [-40, "none", false], [0, "none", false],
    [40, "first", false], [-40, "first", false], [0, "first", false],
    [40, "first", true], [-40, "first", true], [0, "first", true],
    [40, "last", false], [-40, "last", false], [0, "last", false],
    [40, "last", true], [-40, "last", true], [0, "last", true],
  ])("carries a section change of %i px once (mutation %s, two sections %s)", async (delta, mutate, twoSections) => {
    vi.useFakeTimers();
    const state = setup(Array.from({ length: twoSections ? 9 : 8 }, (_, index) => ({
      line: 1 + index * 10,
      height: 100,
    })), 2);
    try {
      const allPages = [...state.root.children];
      const pages = allPages.slice(2, 5);
      const section = document.createElement("section");
      section.className = "preview-section";
      state.root.insertBefore(section, pages[0] ?? null);
      section.append(...pages);
      const firstPage = state.pages[2];
      if (firstPage === undefined) throw new Error("Missing section page fixture");
      let hidden = false;
      for (const page of pages) {
        Object.defineProperty(page, "checkVisibility", { value: () => !hidden });
      }
      Object.defineProperty(section, "checkVisibility", { value: () => true });
      const sectionRect = vi.spyOn(section, "getBoundingClientRect").mockImplementation(() =>
        rect(200 - state.preview.scrollTop, 200 + firstPage.height));
      const second = document.createElement("section");
      const secondPages = allPages.slice(5, 7);
      const secondFirstPage = state.pages[5];
      if (secondFirstPage === undefined) throw new Error("Missing second section fixture");
      if (twoSections) {
        Object.defineProperty(state.preview, "scrollHeight", { value: 1200 });
        second.className = "preview-section";
        state.root.insertBefore(second, secondPages[0] ?? null);
        second.append(...secondPages);
        for (const page of secondPages) {
          Object.defineProperty(page, "checkVisibility", { value: () => !hidden });
        }
        Object.defineProperty(second, "checkVisibility", { value: () => true });
        vi.spyOn(second, "getBoundingClientRect").mockImplementation(() =>
          rect(400 + firstPage.height - state.preview.scrollTop, 100 + secondFirstPage.height));
      }
      await Promise.resolve();
      state.flush();

      const notify = async (): Promise<void> => {
        if (twoSections) second.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        section.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(50);
        state.flush();
      };
      firstPage.height += delta;
      if (twoSections) secondFirstPage.height += delta;
      hidden = true;
      const reads = [state.pageRects(), state.blockRects()];
      const followingPage = allPages.at(-1);
      if (followingPage === undefined) throw new Error("Missing following page");
      const readFollowingParent = vi.spyOn(followingPage, "parentElement", "get");
      await notify();
      expect(readFollowingParent).toHaveBeenCalledOnce();
      expect(sectionRect).toHaveBeenCalledOnce();
      await notify();
      expect(sectionRect).toHaveBeenCalledTimes(2);
      expect([state.pageRects(), state.blockRects()]).toEqual(reads);

      if (mutate !== "none") {
        const index = mutate === "first" ? 0 : -1;
        pages.at(index)?.append(document.createTextNode("changed while skipped"));
        if (mutate === "last" && twoSections) {
          secondPages.at(-1)?.append(document.createTextNode("changed while skipped"));
        }
        await Promise.resolve();
        state.flush();
      }
      const write = vi.spyOn(state.preview, "scrollTop", "set");
      const firstTarget = twoSections ? 750 + 2 * delta : 650 + delta;
      state.setEditorLine(twoSections ? 72 : 62);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.preview.scrollTop).toBe(firstTarget);

      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
      hidden = false;
      await notify();
      expect(write).toHaveBeenCalledExactlyOnceWith(firstTarget);
      expect(state.scrollEditorToLine).not.toHaveBeenCalled();

      write.mockClear();
      state.setEditorLine(twoSections && mutate === "last" ? 82 : twoSections ? 62 : 72);
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      const nextTarget = twoSections
        ? (mutate === "last" ? 850 : 650) + 2 * delta
        : 750 + delta;
      expect(write).toHaveBeenCalledExactlyOnceWith(nextTarget);
    } finally {
      state.controller.dispose();
      vi.useRealTimers();
    }
  });

  it("traces cold preparation durations before the preview write", async () => {
    const state = setup([{ line: 1, height: 100 }]);
    const chapter = document.createElement("div");
    chapter.className = "preview-chapter";
    chapter.style.setProperty("content-visibility", "auto");
    const section = document.createElement("div");
    section.className = "preview-section";
    chapter.append(section);
    state.addPage({ line: 10, height: 200 }, 2, section);
    const target = section.querySelector<HTMLElement>(".preview-page");
    const block = target?.firstElementChild;
    if (!(target instanceof HTMLElement) || !(block instanceof HTMLElement)) {
      throw new Error("Missing cold target page");
    }
    Object.defineProperty(block, "checkVisibility", { value: () => false });
    state.root.append(chapter);
    await Promise.resolve();
    state.controller.refreshAnchors();
    const traces = capturePreparationTraces(() => state.preview.scrollTop);
    let time = 0;
    let nowCalls = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => {
      nowCalls += 1;
      time += 5;
      return time;
    });
    try {
      state.setEditorLine(11);
      state.editorScroll.scrollTop = 10;
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
    } finally {
      delete window.beginR3PreparationTrace;
      now.mockRestore();
      state.controller.dispose();
    }

    expect(traces[0]?.events).toEqual([[1], [2, 11, 1, 5, 5, 5], [3]]);
    expect(traces[0]?.previewTops).toEqual([0, 0, 200]);
    expect(nowCalls).toBe(5);
  });

  it("traces a repeatedly skipped measured target with mode two", async () => {
    const state = setup([{ line: 1, height: 100 }]);
    const section = document.createElement("div");
    section.className = "preview-section";
    state.addPage({ line: 10, height: 200 }, 2, section);
    state.root.append(section);
    await Promise.resolve();
    state.controller.refreshAnchors();
    const block = section.querySelector<HTMLElement>(".preview-block");
    if (!(block instanceof HTMLElement)) throw new Error("Missing measured target block");
    Object.defineProperty(block, "checkVisibility", { value: () => false });
    const traces = capturePreparationTraces(() => state.preview.scrollTop);
    try {
      for (let index = 0; index < 2; index += 1) {
        state.setEditorLine(11);
        state.editorScroll.scrollTop += 10;
        state.editorScroll.dispatchEvent(new Event("scroll"));
        state.flush();
        state.flush();
        state.flush();
        state.flush();
      }
    } finally {
      delete window.beginR3PreparationTrace;
      state.controller.dispose();
    }
    expect(traces.map(({ events }) => events[1]?.[0] === 2 ? events[1][2] : -1)).toEqual([2, 2]);
  });

  it("traces a hot visible page without preparation", () => {
    const state = setup();
    state.controller.refreshAnchors();
    const traces = capturePreparationTraces(() => state.preview.scrollTop);
    try {
      state.setEditorLine(20);
      state.editorScroll.scrollTop = 10;
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
    } finally {
      delete window.beginR3PreparationTrace;
      state.controller.dispose();
    }
    const event = traces[0]?.events[1];
    expect(event?.slice(0, 3)).toEqual([2, 20, 0]);
    expect(event?.slice(3).every((duration) => Number.isFinite(duration) && duration >= 0)).toBe(true);
  });

  it("traces a plain document with no preview pages", () => {
    const state = setup([]);
    const first = document.createElement("div");
    const target = document.createElement("div");
    first.className = target.className = "preview-block";
    first.dataset["line"] = "1";
    target.dataset["line"] = "10";
    vi.spyOn(first, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(rect(100, 100));
    state.root.append(first, target);
    state.controller.refreshAnchors();
    const traces = capturePreparationTraces(() => state.preview.scrollTop);
    try {
      state.setEditorLine(10);
      state.editorScroll.scrollTop = 10;
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
    } finally {
      delete window.beginR3PreparationTrace;
      state.controller.dispose();
    }
    const event = traces[0]?.events[1];
    expect(event?.slice(0, 3)).toEqual([2, 10, 0]);
    expect(event?.slice(3).every((duration) => Number.isFinite(duration) && duration >= 0)).toBe(true);
    expect(traces[0]?.previewTops).toEqual([0, 0, state.preview.scrollTop]);
    expect(state.preview.scrollTop).toBeGreaterThan(0);
  });

  it("preserves preview scroll when sync diagnostic callbacks throw", () => {
    const state = setup();
    state.controller.refreshAnchors();
    const diagnostics: Array<{ kind: number; phase: number; time: number }> = [];
    const scope = window as Window & {
      __recordSyncScrollDiagnostic?: (kind: number, phase: 0 | 1, time: number) => void;
    };
    scope.__recordSyncScrollDiagnostic = (kind, phase, time) => {
      diagnostics.push({ kind, phase, time });
      throw new Error("temporary diagnostic callback failed");
    };
    try {
      state.preview.scrollTop = 100;
      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
    } finally {
      delete scope.__recordSyncScrollDiagnostic;
      state.controller.dispose();
    }

    expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
    expect(diagnostics.map(({ kind, phase }) => [kind, phase])).toEqual([
      [3, 0], [4, 0], [4, 1], [3, 1],
    ]);
    expect(diagnostics.every(({ time }) => Number.isFinite(time) && time >= 0)).toBe(true);
    expect([state.editorScroll.scrollTop, state.preview.scrollTop]).toEqual([0, 100]);
  });
});
