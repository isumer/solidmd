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
    documentTop: 0,
    lineAt,
    lineBlockAt,
    lineBlockAtHeight: () => ({ from: 90 }),
    scrollDOM,
    scrollSnapshot,
    state: { doc: { line: (line: number) => ({ from: line * 10 }), lineAt, lines: 20 } },
  };
}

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
  const editor = editorDouble(editorScroll);
  syncScrollFeature.create({
    editor,
    preview,
    workspace,
    ...(options.blockLine === undefined ? {} : { previewBlockLine: options.blockLine }),
  } as unknown as Parameters<typeof syncScrollFeature.create>[0]);
  return { block, editor, editorScroll, lineBlockAt: editor.lineBlockAt, preview };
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
