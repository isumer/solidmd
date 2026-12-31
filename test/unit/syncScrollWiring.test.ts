// @vitest-environment jsdom

import { EditorState } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { syncScrollFeature } from "../../src/renderer/features/list";

beforeEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function installSyncScroll() {
  const editorScroll = document.createElement("div");
  const preview = document.createElement("div");
  const workspace = document.createElement("main");
  workspace.dataset["viewMode"] = "split";
  workspace.append(editorScroll, preview);
  document.body.append(workspace);
  const hooks = syncScrollFeature.create({
    editor: { scrollDOM: editorScroll },
    preview,
    workspace,
  } as unknown as Parameters<typeof syncScrollFeature.create>[0]);
  return hooks;
}

it("AC-R3-04: the feature command toggles sync scroll", () => {
  const hooks = installSyncScroll();

  hooks.commands?.["view.syncScroll"]?.();

  expect(localStorage.getItem("syncScroll.enabled")).toBe("false");
});

function editorDouble(scrollDOM: HTMLElement) {
  const lineAt = vi.fn(() => ({ number: 10 }));
  const lineBlockAt = vi.fn((_from: number) => ({ top: 75 }));
  const scrollSnapshot = vi.fn(() => ({ value: { range: { head: 25 }, yMargin: -5 } }));
  return {
    documentPadding: { top: 5 },
    documentTop: -15,
    lineAt,
    lineBlockAt,
    lineBlockAtHeight: vi.fn((_height: number) => ({ from: 90, to: 99, bottom: 20 })),
    scaleY: 1,
    scrollDOM,
    scrollSnapshot,
    state: { doc: { length: 200, line: (line: number) => ({ from: line * 10, text: "source" }), lineAt, lines: 20 } },
  };
}

function installBidirectionalSync(options: {
  missingLine?: boolean;
  blockLine?: (element: HTMLElement) => number;
  hidden?: boolean;
} = {}) {
  const editorScroll = document.createElement("div");
  const preview = document.createElement("div");
  const workspace = document.createElement("main");
  workspace.dataset["viewMode"] = "split";
  workspace.classList.toggle("has-document-view-two", options.hidden === true);
  const page = document.createElement("div");
  page.className = "preview-page";
  const block = document.createElement("div");
  block.className = "preview-block";
  if (!options.missingLine) block.dataset["line"] = "9";
  page.append(block);
  preview.append(page);
  workspace.append(editorScroll, preview);
  document.body.append(workspace);
  Object.defineProperties(preview, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 200 },
  });
  vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  vi.spyOn(page, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  vi.spyOn(block, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  const editor = editorDouble(editorScroll);
  const hooks = syncScrollFeature.create({
    editor,
    preview,
    workspace,
    ...(options.blockLine === undefined ? {} : { previewBlockLine: options.blockLine }),
  } as unknown as Parameters<typeof syncScrollFeature.create>[0]);
  return { block, editor, editorScroll, lineBlockAt: editor.lineBlockAt, preview, workspace, hooks };
}

function flushFrames(frames: FrameRequestCallback[], time: number): void {
  for (const frame of frames.splice(0)) frame(time);
}

it("AC-R3-01 AC-R3-02: the feature wires both scroll directions", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  const { editorScroll, lineBlockAt, preview } = installBidirectionalSync();
  flushFrames(frames, 0);

  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  preview.dispatchEvent(new MouseEvent("pointerdown"));
  preview.scrollTop = 50;
  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 32);

  expect(preview.scrollTop).toBe(50);
  expect(lineBlockAt).toHaveBeenNthCalledWith(1, 100);
  expect(editorScroll.scrollTop).toBe(80);
});


it.each([
  { label: "the first line above the document padding", scrollTop: 0, height: 0, from: 90 },
  { label: "the current source line just before its end", scrollTop: 24, height: 19, from: 90 },
  { label: "the next source line at the exact boundary", scrollTop: 25, height: 20, from: 100 },
])("syncs from $label", ({ scrollTop, height, from }) => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const { editor, editorScroll } = installBidirectionalSync();
  flushFrames(frames, 0);
  editor.lineBlockAtHeight.mockClear();
  editor.lineAt.mockClear();

  editorScroll.scrollTop = scrollTop;
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);

  expect(editor.lineBlockAtHeight).toHaveBeenCalledExactlyOnceWith(height);
  expect(editor.lineAt).toHaveBeenCalledExactlyOnceWith(from);
});

it.each([
  { text: "", nextLine: 11, resize: false, top: 80 },
  { text: " ", nextLine: 11, resize: false, top: 80 },
  { text: "code", nextLine: 11, resize: false, top: 70 },
  { text: "", nextLine: 12, resize: false, top: 200 / 3 },
  { text: "", nextLine: 11, resize: true, top: 70 },
])("aligns a blank separator only before the next block outside resize ($text/$nextLine/$resize)", ({
  text, nextLine, resize, top,
}) => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const { block, editor, editorScroll, preview, workspace } = installBidirectionalSync();
  block.dataset["line"] = "8";
  vi.spyOn(block, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 60, 100, 16));
  const next = document.createElement("div");
  next.className = "preview-block";
  next.dataset["line"] = String(nextLine - 1);
  vi.spyOn(next, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 100, 16));
  block.after(next);
  vi.spyOn(editor.state.doc, "line").mockImplementation((line) => ({ from: line * 10, text }));
  const setTop = vi.spyOn(preview, "scrollTop", "set");
  flushFrames(frames, 0);
  if (resize) {
    workspace.dataset["resizeEpoch"] = "resize";
    editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }));
    editorScroll.scrollTop = 20;
  }
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);

  expect(setTop).toHaveBeenCalledTimes(1);
  expect(preview.scrollTop).toBeCloseTo(top);
});

it.each([
  { label: "unmeasured page edge", skipped: true, height: 0, top: 75, pageReads: 1 },
  { label: "first measured block in a skipped neighbor", skipped: true, height: 30, top: 90, pageReads: 0 },
  { label: "cached page edge", skipped: false, height: 0, top: 75, pageReads: 0 },
  { label: "cached block", skipped: false, height: 30, top: 90, pageReads: 0 },
])("only aligns a blank separator to a rendered block ($label)", async ({ skipped, height, top, pageReads }) => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const { block, editor, editorScroll, preview } = installBidirectionalSync();
  block.dataset["line"] = "8";
  vi.spyOn(block, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 60, 100, 20));

  const adjacentPage = document.createElement("div");
  const adjacentBlock = document.createElement("div");
  adjacentPage.className = "preview-page";
  adjacentBlock.className = "preview-block";
  adjacentBlock.dataset["line"] = "10";
  Object.defineProperty(adjacentBlock, "checkVisibility", { value: () => !skipped });
  const pageRect = vi.spyOn(adjacentPage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 90, 100, 30));
  const blockRect = vi.spyOn(adjacentBlock, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 90, 100, height));
  adjacentPage.append(adjacentBlock);
  preview.append(adjacentPage);
  await Promise.resolve();
  vi.spyOn(editor.state.doc, "line").mockImplementation((line) => ({ from: line * 10, text: "" }));
  flushFrames(frames, 0);
  pageRect.mockClear();
  blockRect.mockClear();

  const write = vi.spyOn(preview, "scrollTop", "set");
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);

  expect(write).toHaveBeenCalledExactlyOnceWith(top);
  expect(pageRect).toHaveBeenCalledTimes(pageReads);
  expect(blockRect).toHaveBeenCalledTimes(skipped ? 1 : 0);
});

it("uses the supplied preview line mapping for preview-to-editor scrolling", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  const blockLine = vi.fn(() => 15);
  const { block, editorScroll, lineBlockAt, preview } = installBidirectionalSync({ blockLine });
  flushFrames(frames, 0);
  preview.dispatchEvent(new MouseEvent("pointerdown"));
  preview.scrollTop = 50;
  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  expect(blockLine).toHaveBeenCalledWith(block);
  expect(lineBlockAt).toHaveBeenNthCalledWith(1, 160);
  expect(editorScroll.scrollTop).toBe(80);
});

it("maps a preview block without a line to the first editor line", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  const { editorScroll, lineBlockAt, preview } = installBidirectionalSync({ missingLine: true });
  flushFrames(frames, 0);
  preview.dispatchEvent(new MouseEvent("pointerdown"));
  preview.scrollTop = 50;
  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  expect(lineBlockAt).toHaveBeenNthCalledWith(1, 10);
  expect(editorScroll.scrollTop).toBe(80);
});

it.each([
  { label: "keeps the preview after a matching geometry update", signal: "geometry", expected: 50 },
  { label: "keeps programmatic scrolling without a geometry update", signal: "none", expected: 0 },
  { label: "clears the snapshot when a transaction precedes geometry", signal: "transaction", expected: 0 },
  { label: "keeps programmatic scrolling when the anchor is unchanged", signal: "unchanged", expected: 0 },
] as const)("$label", ({ signal, expected }) => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const { editor, editorScroll, preview } = installBidirectionalSync();
  const state = EditorState.create({ extensions: syncScrollFeature.editorExtensions });
  const listeners = state.facet(EditorView.updateListener);
  const notify = (geometryChanged: boolean, transaction = false): void => {
    const transactions = transaction ? [state.update({ selection: { anchor: 0 } })] : [];
    for (const listener of listeners) {
      listener({ view: editor, geometryChanged, transactions } as unknown as ViewUpdate);
    }
  };
  flushFrames(frames, 0);
  preview.scrollTop = 50;
  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  expect(editorScroll.scrollTop).toBe(80);

  if (signal === "transaction") notify(false, true);
  if (signal !== "unchanged") editor.lineBlockAt.mockImplementation((from) => ({ top: from === 25 ? 55.4 : 75 }));
  editorScroll.scrollTop = 60;
  if (signal !== "none") notify(true);
  editor.lineAt.mockReturnValue({ number: 1 });
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 32);

  expect(preview.scrollTop).toBe(expected);
});

const hiddenPreviewClass = "has-document-view-two";

it.each(["resizeepochchange", "wheel"] as const)(
  "does not read editor position for hidden %s during a resize epoch",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames = captureFrames();
    const { editorScroll, workspace } = installBidirectionalSync({ hidden: true });
    try {
      flushFrames(frames, 0);
      workspace.dataset["resizeEpoch"] = "active";
      const readPosition = vi.spyOn(editorScroll, "scrollTop", "get");
      const dispatch = (): void => {
        editorScroll.dispatchEvent(kind === "wheel"
          ? new WheelEvent("wheel", { deltaY: 60 })
          : new Event("resizeepochchange"));
      };

      dispatch();
      expect(readPosition).not.toHaveBeenCalled();

      workspace.classList.remove(hiddenPreviewClass);
      await Promise.resolve();
      flushFrames(frames, 16);
      readPosition.mockClear();
      dispatch();
      expect(readPosition).toHaveBeenCalled();
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      workspace.remove();
      vi.useRealTimers();
    }
  },
);

it.each(["wheel", "keydown"] as const)(
  "ignores hidden %s input on both panels and accepts fresh input after reveal",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const frames = captureFrames();
    const { block, editorScroll, lineBlockAt, preview, workspace } = installBidirectionalSync({ hidden: true });
    flushFrames(frames, 0);
    const page = block.parentElement;
    if (page === null) throw new Error("Missing test page");
    preview.dataset["syncScrollOwner"] = "editor";
    const editorWrites = vi.spyOn(editorScroll, "scrollTop", "set");
    const previewWrites = vi.spyOn(preview, "scrollTop", "set");
    workspace.dataset["resizeEpoch"] = "hidden";
    editorScroll.dispatchEvent(new Event("resizeepochchange"));
    for (const pane of [editorScroll, preview]) {
      pane.dispatchEvent(kind === "wheel"
        ? new WheelEvent("wheel", { deltaY: 60 })
        : new KeyboardEvent("keydown", { key: "PageDown" }));
      pane.dispatchEvent(new Event("scroll"));
    }
    block.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
    flushFrames(frames, 16);
    expect(preview.dataset["syncScrollOwner"]).toBe("editor");
    expect(preview.getBoundingClientRect).not.toHaveBeenCalled();
    expect(page.getBoundingClientRect).not.toHaveBeenCalled();
    expect(block.getBoundingClientRect).not.toHaveBeenCalled();
    expect(editorWrites).not.toHaveBeenCalled();
    expect(previewWrites).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    delete workspace.dataset["resizeEpoch"];
    workspace.classList.remove(hiddenPreviewClass);
    await Promise.resolve();
    flushFrames(frames, 32);
    preview.scrollTop = 50;
    preview.dispatchEvent(kind === "wheel"
      ? new WheelEvent("wheel", { deltaY: 60 })
      : new KeyboardEvent("keydown", { key: "PageDown" }));
    preview.dispatchEvent(new Event("scroll"));
    flushFrames(frames, 48);
    expect(lineBlockAt).toHaveBeenCalledWith(100);
    expect(editorScroll.scrollTop).toBe(80);
    editorScroll.dispatchEvent(kind === "wheel"
      ? new WheelEvent("wheel", { deltaY: 60 })
      : new KeyboardEvent("keydown", { key: "PageDown" }));
    editorScroll.scrollTop = 100;
    editorScroll.dispatchEvent(new Event("scroll"));
    flushFrames(frames, 64);
    expect(preview.scrollTop).toBe(0);
  },
);

function captureFrames(): FrameRequestCallback[] {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  return frames;
}

function installColdResizeGeometry(block: HTMLElement, preview: HTMLElement): () => number[] {
  const leading = block.parentElement;
  if (leading === null) throw new Error("Missing leading page");
  const root = document.createElement("div");
  root.className = "preview-document";
  root.append(leading);
  preview.append(root);
  Object.defineProperties(preview, { clientWidth: { value: 780 }, offsetWidth: { value: 800 } });

  function addBlock(page: HTMLElement, line: number, top: number, height: number): HTMLElement {
    const node = document.createElement("div");
    node.className = "preview-block";
    node.dataset["line"] = String(line - 1);
    vi.spyOn(node, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(0, top - preview.scrollTop, 100, height));
    page.append(node);
    return node;
  }

  block.dataset["line"] = "0";
  vi.mocked(block.getBoundingClientRect).mockImplementation(() =>
    new DOMRect(0, -preview.scrollTop, 100, 50));
  vi.mocked(leading.getBoundingClientRect).mockImplementation(() =>
    new DOMRect(0, -preview.scrollTop, 100, 100));
  addBlock(leading, 2, 50, 50);

  function addSkippedPage(top: number): HTMLElement {
    const page = document.createElement("div");
    page.className = "preview-page";
    Object.defineProperty(page, "checkVisibility", { value: () => false });
    vi.spyOn(page, "getBoundingClientRect").mockImplementation(() =>
      new DOMRect(0, top - preview.scrollTop, 100, 100));
    root.append(page);
    return page;
  }

  const next = addSkippedPage(100);
  const empty = addBlock(next, 101, 100, 0);
  const usable = addBlock(next, 102, 150, 10);
  const distant = addBlock(addSkippedPage(200), 201, 200, 50);
  for (const node of [empty, usable, distant]) {
    Object.defineProperty(node, "checkVisibility", { value: () => false });
  }
  return (): number[] => [empty, usable, distant].map(
    (node) => vi.mocked(node.getBoundingClientRect).mock.calls.length,
  );
}

async function installColdResizeSync() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const frames = captureFrames();
  const { block, editor, editorScroll, preview, workspace } = installBidirectionalSync();
  editor.state.doc.lines = 300;
  const writtenLine = vi.spyOn(editor.state.doc, "line");
  const editorWrites = vi.spyOn(editorScroll, "scrollTop", "set");
  const geometryReads = installColdResizeGeometry(block, preview);
  await Promise.resolve();
  const flush = (): void => flushFrames(frames, 16);
  flush();
  const setEpoch = (epoch?: string): void => {
    if (epoch === undefined) delete workspace.dataset["resizeEpoch"];
    else workspace.dataset["resizeEpoch"] = epoch;
    editorScroll.dispatchEvent(new Event("resizeepochchange"));
  };
  const setHidden = async (hidden: boolean): Promise<void> => {
    workspace.classList.toggle(hiddenPreviewClass, hidden);
    await Promise.resolve();
    flush();
  };
  const drag = (): void => {
    preview.scrollTop = 0;
    preview.dispatchEvent(new MouseEvent("pointerdown", { clientX: 790 }));
    preview.scrollTop = 75;
    preview.dispatchEvent(new Event("scroll"));
  };
  return { editorScroll, editorWrites, writtenLine, preview, flush, setEpoch, setHidden, drag, geometryReads, workspace };
}

it.each(["visible", "revealed", "started hidden"].flatMap((visibility) =>
  [true, false].map((closeBeforeFrame) => ({ visibility, closeBeforeFrame }))))(
  "replays the accepted cold resize target ($visibility, close before frame: $closeBeforeFrame)",
  async ({ visibility, closeBeforeFrame }) => {
    const state = await installColdResizeSync();
    if (visibility === "started hidden") await state.setHidden(true);
    state.setEpoch("resize");
    if (visibility === "revealed") await state.setHidden(true);
    if (visibility !== "visible") {
      state.drag();
      state.flush();
      expect(state.editorWrites).not.toHaveBeenCalled();
      expect(state.geometryReads()).toEqual([0, 0, 0]);
      await state.setHidden(false);
    }

    state.drag();
    if (!closeBeforeFrame) state.flush();
    expect(state.editorWrites).not.toHaveBeenCalled();
    expect(state.geometryReads()).toEqual([0, 0, 0]);
    state.setEpoch();
    state.flush();
    await vi.advanceTimersByTimeAsync(1000);
    state.flush();
    expect(state.writtenLine).toHaveBeenCalledExactlyOnceWith(27);
    expect(state.editorWrites).toHaveBeenCalledExactlyOnceWith(80);
    expect(state.geometryReads()).toEqual([1, 1, 0]);

    state.preview.dispatchEvent(new Event("scroll"));
    state.flush();
    expect(state.editorWrites).toHaveBeenCalledExactlyOnceWith(80);
  },
);

it.each(["hidden", "old", "next epoch", "different epoch", "new input"].flatMap((reason) =>
  [true, false].map((closeBeforeFrame) => ({ reason, closeBeforeFrame }))))(
  "does not replay an invalidated resize target ($reason, close before frame: $closeBeforeFrame)",
  async ({ reason, closeBeforeFrame }) => {
    const state = await installColdResizeSync();
    state.setEpoch("resize");
    if (reason === "hidden") await state.setHidden(true);
    if (reason === "next epoch" || reason === "different epoch" || reason === "new input") {
      await state.setHidden(true);
      await state.setHidden(false);
    }
    if (reason === "different epoch") state.workspace.dataset["resizeEpoch"] = "unobserved";
    state.drag();
    if (!closeBeforeFrame) state.flush();
    if (reason === "old") {
      await state.setHidden(true);
      await state.setHidden(false);
    }
    if (reason === "next epoch") state.setEpoch("later");
    state.setEpoch();
    if (reason === "new input") {
      state.editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 60 }));
    }
    state.flush();
    await vi.advanceTimersByTimeAsync(1000);
    state.flush();

    expect(state.editorWrites).not.toHaveBeenCalled();
    expect(state.geometryReads()).toEqual([0, 0, 0]);
  },
);

it("suspends both directions while the second document hides preview", () => {
  const frames = captureFrames();
  const { editorScroll, lineBlockAt, preview } = installBidirectionalSync({ hidden: true });
  preview.scrollTop = 50;
  const previewWrites = vi.spyOn(preview, "scrollTop", "set");
  const editorWrites = vi.spyOn(editorScroll, "scrollTop", "set");
  flushFrames(frames, 0);
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  expect(preview.scrollTop).toBe(50);

  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 32);
  expect(lineBlockAt).not.toHaveBeenCalled();
  expect(preview.getBoundingClientRect).not.toHaveBeenCalled();
  expect(previewWrites).not.toHaveBeenCalled();
  expect(editorWrites).not.toHaveBeenCalled();
});

it.each(["editor", "preview"] as const)(
  "drops a pending %s scroll and preview ownership when visibility changes within a frame",
  async (direction) => {
    const frames = captureFrames();
    const { editorScroll, lineBlockAt, preview, workspace } = installBidirectionalSync();
    flushFrames(frames, 0);
    editorScroll.dispatchEvent(new Event("scroll"));
    flushFrames(frames, 16);
    preview.dataset["syncScrollOwner"] = "editor";
    preview.scrollTop = 50;
    const previewWrites = vi.spyOn(preview, "scrollTop", "set");
    const editorWrites = vi.spyOn(editorScroll, "scrollTop", "set");
    (direction === "editor" ? editorScroll : preview).dispatchEvent(new Event("scroll"));
    workspace.classList.add(hiddenPreviewClass);
    workspace.classList.remove(hiddenPreviewClass);
    await Promise.resolve();
    flushFrames(frames, 32);

    expect(preview.dataset["syncScrollOwner"]).toBeUndefined();
    expect(preview.scrollTop).toBe(50);
    expect(lineBlockAt).not.toHaveBeenCalled();
    expect(previewWrites).not.toHaveBeenCalled();
    expect(editorWrites).not.toHaveBeenCalled();
  },
);

it("ignores queued geometry while hidden and syncs new scrolls against the revealed document", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const frames = captureFrames();
  const { block, editorScroll, lineBlockAt, preview, workspace } = installBidirectionalSync();
  flushFrames(frames, 0);
  preview.scrollTop = 50;
  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  expect(lineBlockAt).toHaveBeenCalledTimes(2);
  lineBlockAt.mockClear();
  block.dispatchEvent(new Event("contentvisibilityautostatechange", { bubbles: true }));
  expect(vi.getTimerCount()).toBe(1);
  workspace.classList.add(hiddenPreviewClass);
  const nextPage = document.createElement("div");
  nextPage.className = "preview-page";
  const nextBlock = block.cloneNode(true) as HTMLElement;
  nextBlock.dataset["line"] = "14";
  nextPage.append(nextBlock);
  preview.replaceChildren(nextPage);
  vi.spyOn(nextPage, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, -preview.scrollTop, 100, 100));
  vi.spyOn(nextBlock, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, -preview.scrollTop, 100, 100));
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  vi.mocked(preview.getBoundingClientRect).mockClear();
  flushFrames(frames, 32);
  expect(preview.getBoundingClientRect).not.toHaveBeenCalled();

  workspace.dataset["viewMode"] = "preview";
  workspace.classList.remove(hiddenPreviewClass);
  await Promise.resolve();
  flushFrames(frames, 48);
  expect(lineBlockAt).not.toHaveBeenCalled();
  workspace.dataset["viewMode"] = "split";
  preview.scrollTop = 60;
  preview.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 64);
  expect(lineBlockAt).toHaveBeenCalledWith(150);

  preview.scrollTop = 60;
  editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 60 }));
  editorScroll.scrollTop = 100;
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 80);
  expect(preview.scrollTop).toBe(0);
});

it("retains a disabled preference through hide and reveal", async () => {
  const frames = captureFrames();
  const { hooks, editorScroll, preview, workspace } = installBidirectionalSync();
  flushFrames(frames, 0);
  hooks.commands?.["view.syncScroll"]?.();
  workspace.classList.add(hiddenPreviewClass);
  await Promise.resolve();
  workspace.classList.remove(hiddenPreviewClass);
  await Promise.resolve();
  flushFrames(frames, 16);
  preview.scrollTop = 50;
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 32);
  expect(preview.scrollTop).toBe(50);
  expect(localStorage.getItem("syncScroll.enabled")).toBe("false");
});

it("stops observing visibility on page disposal", async () => {
  const frames = captureFrames();
  const { editorScroll, workspace, preview } = installBidirectionalSync({ hidden: true });
  window.dispatchEvent(new Event("pagehide"));
  flushFrames(frames, 0);
  workspace.classList.remove(hiddenPreviewClass);
  await Promise.resolve();
  editorScroll.dispatchEvent(new Event("scroll"));
  expect(frames).toHaveLength(0);
  expect(preview.getBoundingClientRect).not.toHaveBeenCalled();
});

it.each([
  { direction: "editor", delivery: "before" },
  { direction: "editor", delivery: "after" },
  { direction: "preview", delivery: "before" },
  { direction: "preview", delivery: "after" },
] as const)(
  "keeps only the fresh $direction scroll when visibility delivery is $delivery it",
  async ({ direction, delivery }) => {
    const frames = captureFrames();
    const { block, editor, editorScroll, lineBlockAt, preview, workspace } = installBidirectionalSync();
    const page = block.parentElement;
    if (page === null) throw new Error("Missing test page");
    const next = block.cloneNode(true) as HTMLElement;
    next.dataset["line"] = "18";
    page.append(next);
    vi.mocked(page.getBoundingClientRect).mockImplementation(() => new DOMRect(0, -preview.scrollTop, 100, 200));
    vi.mocked(block.getBoundingClientRect).mockImplementation(() => new DOMRect(0, -preview.scrollTop, 100, 100));
    vi.spyOn(next, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 100 - preview.scrollTop, 100, 100));
    await Promise.resolve();
    flushFrames(frames, 0);

    const side = direction === "editor" ? editorScroll : preview;
    const destination = direction === "editor" ? preview : editorScroll;
    const writes = vi.spyOn(destination, "scrollTop", "set");
    preview.scrollTop = 20;
    editor.lineAt.mockReturnValue({ number: 12 });
    side.dispatchEvent(new Event("scroll"));
    workspace.classList.add(hiddenPreviewClass);
    workspace.classList.remove(hiddenPreviewClass);
    if (delivery === "before") await Promise.resolve();

    preview.scrollTop = 65;
    writes.mockClear();
    editor.lineAt.mockReturnValue({ number: 18 });
    vi.mocked(preview.getBoundingClientRect).mockClear();
    vi.mocked(page.getBoundingClientRect).mockClear();
    side.dispatchEvent(new Event("scroll"));
    expect(preview.getBoundingClientRect).not.toHaveBeenCalled();
    expect(page.getBoundingClientRect).not.toHaveBeenCalled();

    await Promise.resolve();
    flushFrames(frames, 16);
    flushFrames(frames, 32);

    expect(writes).toHaveBeenCalledTimes(1);
    if (direction === "editor") expect(preview.scrollTop).toBeCloseTo(800 / 9);
    else expect(lineBlockAt).toHaveBeenNthCalledWith(1, 160);

    const sourceWrites = vi.spyOn(side, "scrollTop", "set");
    destination.dispatchEvent(new Event("scroll"));
    flushFrames(frames, 48);
    expect(sourceWrites).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(1);
  },
);
