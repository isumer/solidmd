// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { syncScrollFeature } from "../../src/renderer/features/list";

beforeEach(() => {
  localStorage.clear();
  document.body.replaceChildren();
});

afterEach(() => {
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

function installBidirectionalSync(options: { missingLine?: boolean; blockLine?: (element: HTMLElement) => number } = {}) {
  const editorScroll = document.createElement("div");
  const preview = document.createElement("div");
  const workspace = document.createElement("main");
  workspace.dataset["viewMode"] = "split";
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
  type Measure = { read: () => boolean; write: (match: boolean) => void };
  const measures: Measure[] = [];
  const sourceLine = vi.fn(() => ({ number: 10 }));
  const lineBlockAtHeight = vi.fn(() => ({ from: 90 }));
  vi.spyOn(editorScroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 34, 800, 600));
  const lineBlockAt = vi.fn(() => ({ top: 75 }));
  syncScrollFeature.create({
    editor: {
      documentPadding: { top: 5 },
      get documentTop() { return 34 + 5 - editorScroll.scrollTop; },
      lineBlockAt,
      lineBlockAtHeight,
      requestMeasure: (measure: Measure) => measures.push(measure),
      scrollDOM: editorScroll,
      state: {
        doc: {
          line: (line: number) => ({ from: line * 10 }),
          lineAt: sourceLine,
          lines: 20,
        },
      },
    },
    preview,
    workspace,
    ...(options.blockLine === undefined ? {} : { previewBlockLine: options.blockLine }),
  } as unknown as Parameters<typeof syncScrollFeature.create>[0]);
  return { block, editorScroll, lineBlockAt, lineBlockAtHeight, preview, measures, sourceLine };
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
  expect(lineBlockAt).toHaveBeenCalledWith(100);
  expect(editorScroll.scrollTop).toBe(80);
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
  expect(lineBlockAt).toHaveBeenCalledWith(160);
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
  expect(lineBlockAt).toHaveBeenCalledWith(10);
  expect(editorScroll.scrollTop).toBe(80);
});

it("AC-R3-01: the tab bar does not shift the source line at the top of the editor", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const { editorScroll, lineBlockAtHeight } = installBidirectionalSync();
  flushFrames(frames, 0);
  editorScroll.scrollTop = 200;
  editorScroll.dispatchEvent(new Event("scroll"));
  flushFrames(frames, 16);
  expect(lineBlockAtHeight).toHaveBeenCalledExactlyOnceWith(195);
});

it.each(["layout", "wheel", "new-scroll"] as const)(
  "AC-R3-03: only the measured editor adjustment is suppressed (%s)",
  async (mode) => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const { preview, editorScroll, measures, sourceLine } = installBidirectionalSync();
    flushFrames(frames, 0);
    preview.scrollTop = 50;
    preview.dispatchEvent(new Event("scroll"));
    flushFrames(frames, 16);
    expect(editorScroll.scrollTop).toBe(80);
    sourceLine.mockReturnValue({ number: 18 });
    if (mode === "new-scroll") editorScroll.scrollTop = 120;
    for (const measure of measures) measure.write(measure.read());
    if (mode === "wheel") editorScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 5 }));
    if (mode !== "new-scroll") editorScroll.scrollTop = 63;
    await Promise.resolve();
    editorScroll.dispatchEvent(new Event("scroll"));
    flushFrames(frames, 32);
    expect(preview.scrollTop).toBe(mode === "layout" ? 50 : 0);
  },
);
