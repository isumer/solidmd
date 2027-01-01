// @vitest-environment jsdom
/* eslint-disable max-lines -- Sync-scroll scenarios share one stateful DOM fixture. */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { SyncScrollController } from "../../src/renderer/features/sync-scroll/controller";
import { resizeScrollDirection } from "../../src/renderer/features/sync-scroll/resizeInput";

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
getResizeEpoch?: () => string | undefined) {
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
  const addPage = (fixture: PageFixture, blockCount = 1): void => {
    const page = document.createElement("div");
    page.className = "preview-page";
    pages.push(fixture);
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
    root.append(page);
  };
  for (const fixture of initial) addPage(fixture, initialBlockCount);
  const frames: FrameRequestCallback[] = [];
  const scrollEditorToLine = vi.fn();
  let editorLine = 10;
  const controller = new SyncScrollController({
    blockLine: (element) => Number(element.dataset["line"]),
    editorScroll,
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
  beforeEach(() => {
    localStorage.clear();
    vi.useRealTimers();
  });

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

  it("AC-R3-02: a queued geometry refresh leaves the pending preview write to its frame", () => {
    const state = setup();
    state.preview.dispatchEvent(new Event("contentvisibilityautostatechange"));
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("AC-R3-02: sends the latest preview position once when two scrolls share a frame", () => {
    const state = setup([{ line: 1, height: 100 }, { line: 10, height: 100 }, { line: 20, height: 100 }]);
    for (const top of [100, 200]) {
      state.preview.scrollTop = top;
      state.preview.dispatchEvent(new Event("scroll"));
    }
    expect(state.frameCount()).toBe(1);
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(20);
  });

  it.each(["layout", "wheel", "new epoch"] as const)(
    "AC-R3-02: applies only the last permitted preview position in one resize frame (%s)",
    (second) => {
      let epoch = "1";
      const state = setup(undefined, 1, undefined, () => epoch);
      const { preview, scrollEditorToLine } = state;
      preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
      preview.scrollTop = 100;
      preview.dispatchEvent(new Event("scroll"));
      if (second === "wheel") preview.dispatchEvent(new WheelEvent("wheel", { deltaY: 200 }));
      if (second === "new epoch") epoch = "2";
      preview.scrollTop = 300;
      preview.dispatchEvent(new Event("scroll"));

      expect(state.frameCount()).toBe(1);
      state.flush();
      if (second === "new epoch") expect(scrollEditorToLine).not.toHaveBeenCalled();
      else expect(scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(second === "wheel" ? 20 : 10);
    },
  );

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
    const write = vi.spyOn(preview, "scrollTop", "set");
    setEditorLine(20);
    editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 80 }));
    editorScroll.scrollTop = 80;
    editorScroll.dispatchEvent(new Event("scroll"));
    expect(write).not.toHaveBeenCalled();
    flush();
    expect(write).toHaveBeenCalledExactlyOnceWith(300);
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

  it.each(["section", "chapter"])(
    "AC-R3-02: measures the visible page when the first child of a %s is hidden",
    async (kind) => {
      const state = setup([]);
      state.addPage({ line: 1, height: 100 });
      state.addPage({ line: 10, height: 500 });
      const chapter = document.createElement("div");
      chapter.className = "preview-chapter";
      const section = document.createElement("div");
      section.className = "preview-section";
      chapter.append(section);
      const second = kind === "chapter" ? document.createElement("div") : section;
      second.className = "preview-section";
      if (second !== section) chapter.append(second);
      section.append(state.root.children.item(0)!);
      second.append(state.root.children.item(0)!);
      const group = kind === "chapter" ? chapter : section;
      group.firstElementChild!.checkVisibility = () => false;
      group.lastElementChild!.checkVisibility = () => true;
      vi.spyOn(group, "getBoundingClientRect").mockReturnValue(rect(0, 600));
      const visible = second.lastElementChild!.firstElementChild!;
      state.root.append(chapter);
      await Promise.resolve();
      state.flush();
      state.preview.scrollTop = 100;
      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(10);
      expect(visible.getBoundingClientRect).toHaveBeenCalled();
    },
  );

  it("AC-R3-01: accounts for the skipped page above a heading before the only preview write", async () => {
    const state = setup([]);
    state.addPage({ line: 1, height: 480 });
    state.addPage({ line: 10, height: 120 });
    const [previous, target] = state.root.querySelectorAll<HTMLElement>(".preview-page");
    if (!previous || !target) throw new Error("Missing preview pages");
    previous.style.setProperty("content-visibility", "auto", "important");
    const block = target.querySelector<HTMLElement>(".preview-block")!;
    for (const child of state.root.querySelectorAll<HTMLElement>(".preview-block")) {
      child.checkVisibility = () => false;
    }
    vi.mocked(block.getBoundingClientRect).mockImplementation(() =>
      rect(previous.style.contentVisibility === "visible" ? 245 : 480, 120));
    await Promise.resolve();
    state.flush();
    const write = vi.spyOn(state.preview, "scrollTop", "set");
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(write).toHaveBeenCalledExactlyOnceWith(245);
    state.flush();
    expect(previous.style.contentVisibility).toBe("auto");
    expect(previous.style.getPropertyPriority("content-visibility")).toBe("important");
  });

  it.each(["frame", "dispose"])(
    "AC-R3-01: lays out multiple skipped pages across a chapter boundary until %s",
    async (cleanup) => {
      const state = setup([]);
      for (const line of [1, 5, 10]) state.addPage({ line, height: 480 });
      const [first, second, target] = state.root.querySelectorAll<HTMLElement>(".preview-page");
      if (!first || !second || !target) throw new Error("Missing preview pages");
      const chapter = document.createElement("div");
      chapter.className = "preview-chapter";
      const section = document.createElement("div");
      section.className = "preview-section";
      section.append(first, second);
      chapter.append(section);
      state.root.prepend(chapter);
      for (const child of state.root.querySelectorAll<HTMLElement>(".preview-block")) {
        child.checkVisibility = () => false;
      }
      const nodes = [chapter, section, first, second];
      const visible = (): boolean => nodes.every((node) => node.style.contentVisibility === "visible");
      const block = target.querySelector<HTMLElement>(".preview-block")!;
      vi.mocked(block.getBoundingClientRect).mockImplementation(() => rect(visible() ? 440 : 960, 120));
      await Promise.resolve();
      state.flush();
      const write = vi.spyOn(state.preview, "scrollTop", "set");
      state.editorScroll.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(write).toHaveBeenCalledExactlyOnceWith(440);
      expect(visible()).toBe(true);
      if (cleanup === "dispose") state.controller.dispose();
      else state.flush();
      for (const node of nodes) expect(node.style.contentVisibility).toBe("");
      expect(write).toHaveBeenCalledTimes(1);
    },
  );

  it("AC-R3-01: includes pages still opening near the origin of a distant jump", async () => {
    const state = setup([]);
    Object.defineProperty(state.preview, "scrollHeight", { value: 26_000 });
    for (let line = 1; line <= 65; line += 1) state.addPage({ line, height: 100 });
    const blocks = state.root.querySelectorAll<HTMLElement>(".preview-block");
    const opening = blocks[4]?.parentElement;
    const middle = blocks[30]?.parentElement;
    const target = blocks[60];
    if (!opening || !middle || !target) throw new Error("Missing jump fixtures");
    blocks.forEach((block, index) => { block.checkVisibility = () => index < 4; });
    vi.mocked(target.getBoundingClientRect).mockImplementation(() =>
      rect(opening.style.contentVisibility === "visible" ? 5_950 : 6_000, 100));
    await Promise.resolve();
    state.flush();
    state.setEditorLine(61);
    const write = vi.spyOn(state.preview, "scrollTop", "set");
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(write).toHaveBeenCalledExactlyOnceWith(5_950);
    expect(middle.style.contentVisibility).toBe("");
    state.flush();
    expect(opening.style.contentVisibility).toBe("");
  });

  it("AC-R3-01: skips layout inside a deferred chapter but finds its uneven second page", async () => {
    const state = setup([]);
    state.addPage({ line: 1, height: 120 });
    state.addPage({ line: 20, height: 280 });
    const chapter = document.createElement("div");
    chapter.className = "preview-chapter";
    const section = document.createElement("div");
    section.className = "preview-section";
    section.checkVisibility = () => false;
    vi.spyOn(chapter, "getBoundingClientRect").mockReturnValue(rect(0, 400));
    section.append(...Array.from(state.root.children));
    chapter.append(section);
    state.root.append(chapter);
    await Promise.resolve();
    state.flush();
    expect(state.pageRects()).toBe(0);
    expect(state.blockRects()).toBe(0);
    state.setEditorLine(20);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.preview.scrollTop).toBe(120);
  });

  it.each(["editor", "preview"])("AC-R3: uses real block positions on reveal from the %s", async (pane) => {
    vi.useFakeTimers();
    const state = setup([], 1);
    state.addPage({ line: 10, height: 400 }, 4);
    const page = state.root.querySelector<HTMLElement>(".preview-page")!;
    let skipped = true;
    const positions = [0, 30, 60, 350];
    const reads = vi.fn();
    page.querySelectorAll<HTMLElement>(".preview-block").forEach((block, i) => {
      block.checkVisibility = () => !skipped;
      vi.mocked(block.getBoundingClientRect).mockImplementation(() => {
        reads();
        return rect(positions[i]! - state.preview.scrollTop, 30);
      });
    });
    await Promise.resolve();
    state.flush();
    expect(reads).not.toHaveBeenCalled();
    if (pane === "editor") {
      state.setEditorLine(12);
      state.editorScroll.dispatchEvent(new Event("scroll"));
    } else {
      state.preview.scrollTop = 60;
      state.preview.dispatchEvent(new Event("scroll"));
    }
    state.flush();
    skipped = false;
    page.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    state.flush();
    if (pane === "editor") expect(state.preview.scrollTop).toBe(60);
    else expect(state.scrollEditorToLine).toHaveBeenLastCalledWith(12);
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

  it.each(["editor", "preview"])(
    "AC-R3-01 AC-R3-02: maps a chapter attached after its pages are built from the %s",
    async (source) => {
      const state = setup([{ line: 1, height: 200 }]);
      const chapter = document.createElement("div");
      chapter.className = "preview-chapter";
      const section = document.createElement("div");
      section.className = "preview-section";
      const page = document.createElement("div");
      page.className = "preview-page";
      const block = document.createElement("div");
      block.className = "preview-block";
      block.dataset["line"] = "19";
      vi.spyOn(page, "getBoundingClientRect").mockReturnValue(rect(200, 100));
      vi.spyOn(block, "getBoundingClientRect").mockReturnValue(rect(200, 100));
      page.append(block);
      section.append(page);
      chapter.append(section);
      state.root.append(chapter);
      await Promise.resolve();
      state.flush();

      if (source === "editor") {
        state.setEditorLine(20);
        state.editorScroll.dispatchEvent(new Event("scroll"));
        state.flush();
        expect(state.preview.scrollTop).toBe(200);
      } else {
        state.preview.scrollTop = 200;
        state.preview.dispatchEvent(new Event("scroll"));
        state.flush();
        expect(state.scrollEditorToLine).toHaveBeenCalledExactlyOnceWith(20);
      }
    },
  );

  it("AC-R3-02: resizing remeasures pages even without visibility events", async () => {
    vi.useFakeTimers();
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const state = setup();
      state.pages[0]!.height = 300;
      resize();
      await vi.advanceTimersByTimeAsync(100);
      state.flush();
      state.preview.scrollTop = 400;
      state.preview.dispatchEvent(new Event("scroll"));
      state.flush();
      expect(state.scrollEditorToLine).toHaveBeenLastCalledWith(15);
      state.controller.dispose();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("AC-R3-02: removing the middle page moves the following page to its new top", async () => {
    const state = setup();
    state.root.children[1]!.remove();
    state.pages.splice(1, 1);
    await Promise.resolve();
    state.flush();
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenLastCalledWith(20);
  });

  it("AC-R3-01: inserting a middle page shifts later editor targets", async () => {
    const state = setup();
    state.addPage({ line: 5, height: 150 });
    state.pages.splice(1, 0, state.pages.pop()!);
    state.root.insertBefore(state.root.lastElementChild!, state.root.children[1]!);
    await Promise.resolve();
    state.flush();
    state.setEditorLine(10);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.preview.scrollTop).toBe(250);
  });

  it("AC-R3-02: replacing all pages with a flat block clears the old page targets", async () => {
    const state = setup();
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "41";
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    state.root.replaceChildren(block);
    await Promise.resolve();
    state.flush();
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.scrollEditorToLine).toHaveBeenLastCalledWith(42);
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

  it("AC-R3-01: a different document can scroll to the previous editor write offset", async () => {
    const state = setup();
    state.scrollEditorToLine.mockImplementation(() => { state.editorScroll.scrollTop = 80; });
    state.preview.scrollTop = 100;
    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    const replacement = document.createElement("div");
    replacement.className = "preview-document";
    const block = document.createElement("div");
    block.className = "preview-block";
    block.dataset["line"] = "9";
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue(rect(130, 40));
    replacement.append(block);
    state.preview.replaceChildren(replacement);
    await Promise.resolve();
    state.flush();
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.preview.scrollTop).toBe(230);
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
    state.setEditorLine(640);
    state.editorScroll.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.pageRects()).toBe(pageReads);
    expect(state.blockRects()).toBe(blockReads);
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
