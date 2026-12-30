// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";

import type { RenderResponse } from "../../src/shared/workers/render";
import {
  blockLine,
  wireRenderWorker,
} from "../../src/renderer/features/preview/preview";
import { PreviewExportCache } from "../../src/renderer/features/export/cache";
import { RenderScheduler } from "../../src/renderer/features/preview/renderScheduler";

interface FakeWorker {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent<RenderResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

interface WiringOptions {
  preview?: HTMLElement;
  version?: { docId: string; epoch: number; version: number };
  rewriteHtml?: (html: string) => string;
  rewriteFragment?: (fragment: DocumentFragment) => void;
  now?: () => number;
}

function wiring(options: WiringOptions = {}) {
  const worker: FakeWorker = {
    postMessage: vi.fn(),
    onmessage: null,
    onerror: null,
  };
  const scheduler = new RenderScheduler(() => undefined);
  const preview = options.preview ?? document.createElement("div");
  const showStatus = vi.fn();
  const showError = vi.fn();
  const onResync = vi.fn();
  const rewriteHtml = options.rewriteHtml ?? ((html: string) => html);
  const documents = wireRenderWorker(worker, {
    scheduler,
    preview,
    showStatus,
    showError,
    currentVersion: () => options.version ?? { docId: "doc", epoch: 1, version: 1 },
    onResync,
    rewriteHtml,
    ...(options.rewriteFragment !== undefined
      ? { rewriteFragment: options.rewriteFragment }
      : {}),
    now: options.now ?? (() => 0),
  });
  return { worker, preview, showStatus, showError, onResync, rewriteHtml, documents };
}

function send(worker: FakeWorker, response: RenderResponse): void {
  worker.onmessage?.({ data: response } as unknown as MessageEvent<RenderResponse>);
}

function blocks(preview: HTMLElement): HTMLElement[] {
  return [...preview.querySelectorAll<HTMLElement>(".preview-block")];
}

describe("preview render flow", () => {
  it.each([false, true])("exports sanitized batch blocks in preview order (mixed=%s)", async (mixed) => {
    const { worker, preview } = wiring({
      rewriteFragment: (fragment) => {
        fragment.querySelector("img")?.setAttribute("src", "doc-asset://1/grant/diagram.png");
      },
    });
    const addListener = vi.spyOn(document, "addEventListener");
    const cache = new PreviewExportCache(preview);
    const exportListener = addListener.mock.calls.find(([type]) =>
      type === "solidmd:preview-block-html")?.[1];
    addListener.mockRestore();
    const htmls = [
      '<pre><code>First block</code></pre>',
      ...(mixed ? ['<p data-line="1">Middle text</p>\n'] : []),
      '<p><img src="diagram.png" onerror="bad()">Last block</p>',
    ];
    const renderBlocks = htmls.map((html, index) => ({
      id: String(index), startLine: index, endLine: index + 1, html,
    }));
    vi.stubGlobal("requestAnimationFrame", () => 1);
    try {
      send(worker, {
        id: 1, docId: "doc", epoch: 1, version: 1, ok: true,
        mode: "append", blocks: renderBlocks, fillToken: 7, complete: false,
      });
      await Promise.resolve();
      expect(blocks(preview)).toHaveLength(htmls.length);
      expect(cache.snapshot()).toEqual([
        { id: "0", html: "<pre><code>First block</code></pre>" },
        ...(mixed ? [{ id: "1", html: '<p data-line="1">Middle text</p>\n' }] : []),
        { id: String(htmls.length - 1), html: '<p><img src="diagram.png">Last block</p>' },
      ]);
    } finally {
      if (exportListener !== undefined) {
        document.removeEventListener("solidmd:preview-block-html", exportListener);
      }
      vi.unstubAllGlobals();
    }
  });

  it("applies the same URI policy to a full render and an incremental update", () => {
    const version = { docId: "doc", epoch: 1, version: 1 };
    const { worker, preview } = wiring({ version });
    const block = {
      id: "links", startLine: 0, endLine: 1,
      html: '<p><a href="https://example.test/docs">Docs</a> ' +
        '<a href="fixture-only:reference">Reference</a></p>',
    };
    vi.stubGlobal("requestAnimationFrame", () => 1);
    try {
      send(worker, { id: 1, ...version, ok: true, mode: "replace", blocks: [block], complete: true });
      const fullHtml = blocks(preview)[0]?.innerHTML;
      const [allowed, restricted] = preview.querySelectorAll("a");
      expect(allowed?.getAttribute("href")).toBe("https://example.test/docs");
      expect(restricted?.textContent).toBe("Reference");
      expect(restricted?.hasAttribute("href")).toBe(false);

      version.version = 2;
      send(worker, {
        id: 2, ...version, ok: true, mode: "patch", removed: [], complete: true,
        blocks: [{ after: null, block: { ...block, trusted: true } }],
      });
      expect(blocks(preview)[0]?.innerHTML).toBe(fullHtml);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("AC-PERF-10: a slow clock applies one block in each task", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    let currentTime = 0;
    const { worker, preview } = wiring({
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    const renderedBlocks = Array.from({ length: 3 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${"x".repeat(1_024)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    expect(blocks(preview)).toHaveLength(1);
    expect(frames).toHaveLength(0);
    vi.runOnlyPendingTimers();
    expect(blocks(preview)).toHaveLength(2);
    expect(frames).toHaveLength(0);
    vi.runOnlyPendingTimers();
    expect(blocks(preview)).toHaveLength(3);
    expect(frames).toHaveLength(1);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("yields between live blocks when no shared sanitizer batch was prepared", () => {
    vi.useFakeTimers();
    try {
      let time = 0;
      const { worker, preview, documents } = wiring({
        now: () => {
          const current = time;
          time += 4;
          return current;
        },
        rewriteFragment: vi.fn(),
      });
      const cached = documents.getOrCreate("doc", 1).elements;
      const existing = document.createElement("div");
      for (let index = 0; index < 1_096; index += 1) {
        cached.set(`cached-${String(index)}`, existing);
      }
      const batch = Array.from({ length: 32 }, (_, index) => ({
        id: `live-${String(index)}`,
        startLine: index,
        endLine: index + 1,
        html: `<p data-line="${String(index)}">Block ${String(index)}</p>\n`,
      }));

      send(worker, {
        id: 3, docId: "doc", epoch: 1, version: 1, ok: true,
        mode: "append", blocks: batch, fillToken: 7, complete: false,
      });
      expect(blocks(preview)).toHaveLength(1);
      expect(worker.postMessage).not.toHaveBeenCalled();

      vi.runAllTimers();
      expect(blocks(preview).map((block) => block.dataset["blockId"]))
        .toEqual(batch.map((block) => block.id));
      expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
        op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 7,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("AC-PERF-10: a fast clock applies ordered blocks and acknowledges once", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const { worker, preview } = wiring();
    const renderedBlocks = Array.from({ length: 12 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(renderedBlocks.map((block) => block.id));
    expect(frames).toHaveLength(1);
    expect(worker.postMessage).not.toHaveBeenCalled();
    frames[0]?.(16);
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
      op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 4,
    });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-10: a slow first screen spreads over tasks and sends no fill-ready", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    let currentTime = 0;
    const { worker, preview } = wiring({
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        { id: "b2", startLine: 1, endLine: 2, html: "<p>two</p>" },
        { id: "b3", startLine: 2, endLine: 3, html: "<p>three</p>" },
      ],
      complete: true,
    });

    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(["b1"]);
    expect(preview.dataset["renderComplete"]).toBe("false");
    vi.runOnlyPendingTimers();
    vi.runOnlyPendingTimers();
    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(["b1", "b2", "b3"]);
    expect(preview.dataset["renderComplete"]).toBe("false");
    frames.forEach((frame) => frame(16));
    expect(preview.dataset["renderComplete"]).toBe("true");
    vi.runOnlyPendingTimers();
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-09: render completion waits for the next visual frame", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const { worker, preview } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      complete: true,
    });

    expect(preview.dataset["renderComplete"]).toBe("false");
    expect(frames).toHaveLength(1);
    frames[0]?.(16);
    expect(preview.dataset["renderComplete"]).toBe("true");
    vi.unstubAllGlobals();
  });

  it.each(["another tab", "a newer version"] as const)(
    "does not let an older visual frame complete %s",
    (scenario) => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
      const version = { docId: "alpha", epoch: 1, version: 1 };
      const { worker, preview, documents } = wiring({ version });
      const respond = (id: number): void => send(worker, {
        id, ...version, ok: true, mode: "replace", complete: true,
        blocks: [{ id: "block", startLine: 0, endLine: 1, html: "<p>alpha</p>" }],
      });

      try {
        respond(1);
        expect(preview.dataset["renderComplete"]).toBe("false");

        if (scenario === "another tab") {
          documents.getOrCreate("beta", 1);
          expect(documents.show({ docId: "beta", epoch: 1, version: 1 })).toBe(false);
          frames[0]?.(16);
          expect(preview.dataset["renderComplete"]).toBe("false");
          expect(documents.show(version)).toBe(true);
        } else {
          version.version = 2;
          respond(2);
          frames[0]?.(16);
          expect(preview.dataset["renderComplete"]).toBe("false");
          frames[1]?.(32);
        }

        expect(preview.dataset["renderComplete"]).toBe("true");
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("AC-R4-01: a tab switch caches a pending first screen without displaying it", () => {
    vi.useFakeTimers();
    let currentTime = 0;
    const version = { docId: "beta", epoch: 1, version: 1 };
    const { worker, preview, documents } = wiring({
      version,
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    send(worker, {
      id: 1,
      docId: "beta",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>beta</p>" }],
      complete: true,
    });
    const betaBlock = blocks(preview)[0];
    version.docId = "alpha";
    send(worker, {
      id: 2,
      docId: "alpha",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "a1", startLine: 0, endLine: 1, html: "<p>alpha one</p>" },
        { id: "a2", startLine: 1, endLine: 2, html: "<p>alpha two</p>" },
        { id: "a3", startLine: 2, endLine: 3, html: "<p>alpha three</p>" },
      ],
      complete: true,
    });
    version.docId = "beta";
    expect(documents.show(version)).toBe(true);
    vi.runAllTimers();

    expect(preview.textContent).toBe("beta");
    expect(blocks(preview)[0]?.isSameNode(betaBlock ?? null)).toBe(true);
    version.docId = "alpha";
    expect(documents.show(version)).toBe(true);
    const restored = blocks(preview);
    expect(restored.map((block) => block.dataset["blockId"]))
      .toEqual(["a1", "a2", "a3"]);
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("AC-R4-01: a cached first screen leaves the shown preview's status alone", () => {
    vi.useFakeTimers();
    let currentTime = 0;
    const version = { docId: "beta", epoch: 1, version: 1 };
    const { worker, preview, documents, showStatus, showError } = wiring({
      version,
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    send(worker, {
      id: 1,
      docId: "beta",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>beta</p>" }],
      complete: true,
    });
    version.docId = "alpha";
    send(worker, {
      id: 2,
      docId: "alpha",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "a1", startLine: 0, endLine: 1, html: "<p>alpha one</p>" },
        { id: "a2", startLine: 1, endLine: 2, html: "<p>alpha two</p>" },
      ],
      complete: true,
    });
    version.docId = "beta";
    expect(documents.show(version)).toBe(true);
    const statusCalls = showStatus.mock.calls.length;
    const errorCalls = showError.mock.calls.length;
    vi.runAllTimers();

    expect(showStatus).toHaveBeenCalledTimes(statusCalls);
    expect(showError).toHaveBeenCalledTimes(errorCalls);
    expect(preview.textContent).toBe("beta");
    vi.useRealTimers();
  });

  it("AC-PERF-10: a large preview acknowledges without another frame", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    let currentTime = 0;
    let blockDuration = 0;
    const { worker, preview, documents } = wiring({
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += blockDuration;
        return html;
      },
    });
    const documentPreview = documents.getOrCreate("doc", 1);
    const existing = document.createElement("div");
    for (let index = 0; index < 10_001; index += 1) {
      documentPreview.elements.set(`existing-${String(index)}`, existing);
    }
    blockDuration = 4;
    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [
        { id: "new-1", startLine: 10_001, endLine: 10_002, html: "<p>one</p>" },
        { id: "new-2", startLine: 10_002, endLine: 10_003, html: "<p>two</p>" },
        { id: "new-3", startLine: 10_003, endLine: 10_004, html: "<p>three</p>" },
      ],
      fillToken: 5,
      complete: false,
    });

    expect(documentPreview.elements.has("new-1")).toBe(true);
    expect(documentPreview.elements.has("new-2")).toBe(false);
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    expect(documentPreview.elements.has("new-2")).toBe(true);
    expect(documentPreview.elements.has("new-3")).toBe(false);
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    expect(documentPreview.elements.has("new-3")).toBe(true);
    expect(frames).toHaveLength(0);
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
      op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 5,
    });
    // Completing the fill attaches the deferred section to the preview DOM.
    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [],
      fillToken: 5,
      complete: true,
    });
    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(["new-1", "new-2", "new-3"]);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-10: yields split fill slices through scheduler tasks when available", () => {
    const tasks: Array<() => void> = [];
    const postTask = vi.fn((callback: () => void) => {
      tasks.push(callback);
      return Promise.resolve();
    });
    vi.stubGlobal("scheduler", { postTask });
    let currentTime = 0;
    const { worker, preview, documents } = wiring({
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    const documentPreview = documents.getOrCreate("doc", 1);
    const existing = document.createElement("div");
    for (let index = 0; index < 513; index += 1) {
      documentPreview.elements.set(`existing-${String(index)}`, existing);
    }
    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [
        { id: "new-1", startLine: 513, endLine: 514, html: "<p>one</p>" },
        { id: "new-2", startLine: 514, endLine: 515, html: "<p>two</p>" },
      ],
      fillToken: 6,
      complete: true,
    });

    expect(documentPreview.elements.has("new-1")).toBe(true);
    expect(documentPreview.elements.has("new-2")).toBe(false);
    expect(postTask).toHaveBeenCalledOnce();
    expect(postTask).toHaveBeenCalledWith(expect.any(Function), { priority: "user-visible" });
    tasks.shift()?.();
    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(["new-1", "new-2"]);
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
      op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 6,
    });
    vi.unstubAllGlobals();
  });

  it("AC-PERF-09 AC-SEC-16: uses the fragment sanitizer path and flushes deferred chapters", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const rewriteFragment = vi.fn((fragment: DocumentFragment) => {
      fragment.querySelector("img")?.setAttribute("src", "doc-asset://1/grant/pic.png");
    });
    const { worker, preview, documents } = wiring({
      now: () => 0,
      rewriteFragment,
    });
    const documentPreview = documents.getOrCreate("doc", 1);
    const existing = document.createElement("div");
    for (let index = 0; index < 3_001; index += 1) {
      documentPreview.elements.set(`existing-${String(index)}`, existing);
    }
    const batch = Array.from({ length: 2_000 }, (_, index) => ({
      id: `chap-${String(index)}`,
      startLine: 3_001 + index,
      endLine: 3_002 + index,
      html: index === 0
        ? '<h1 data-line="3001">Heading</h1>\n'
        : index === 1
          ? '<p data-line="3002"><img src="pic.png" onerror="bad()"></p>\n'
          : index < 16
            ? `<p data-line="${String(3_001 + index)}"><code>code</code></p>\n`
            : `<p data-line="${String(3_001 + index)}">plain</p>\n`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: batch,
      fillToken: 7,
      complete: false,
    });

    // A completed deep chapter stays detached until scroll, patch, or completion.
    expect(blocks(preview)).toHaveLength(0);
    expect(documentPreview.layout.pendingChapters).toHaveLength(1);
    expect(rewriteFragment).toHaveBeenCalledOnce();

    preview.scrollTop = 100;
    preview.dispatchEvent(new Event("scroll"));
    expect(blocks(preview)).toHaveLength(2_000);
    expect(documentPreview.layout.pendingChapters).toHaveLength(0);

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [{ id: "chap-tail", startLine: 5_001, endLine: 5_002, html: "<p>tail</p>\n" }],
      fillToken: 8,
      complete: true,
    });

    expect(preview.querySelectorAll(".preview-chapter")).toHaveLength(2);
    expect(blocks(preview)).toHaveLength(2_001);
    expect(documentPreview.layout.pendingChapters).toHaveLength(0);
    expect(preview.dataset["renderComplete"]).toBe("false");
    frames.splice(0).forEach((frame) => frame(16));
    expect(preview.dataset["renderComplete"]).toBe("false");
    frames.splice(0).forEach((frame) => frame(32));
    vi.runOnlyPendingTimers();
    expect(preview.dataset["renderComplete"]).toBe("true");
    expect(preview.querySelector("img")?.getAttribute("src")).toBe("doc-asset://1/grant/pic.png");
    expect(preview.querySelector("img")?.getAttribute("onerror")).toBeNull();

    // Removing the last block in the trailing chapter cleans up its empty wrappers.
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "patch",
      blocks: [],
      removed: ["chap-tail"],
      complete: true,
    });
    expect(preview.querySelectorAll(".preview-chapter")).toHaveLength(1);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-R4-01: a response for another tab preserves deferred preview completion", () => {
    vi.useFakeTimers();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
    const runFrame = (time: number): void => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(time));
    };
    const version = { docId: "alpha", epoch: 1, version: 1 };
    const { worker, preview, documents } = wiring({ version });
    const alpha = documents.getOrCreate("alpha", 1);
    const block = document.createElement("div");
    for (let index = 0; index < 3_001; index += 1) {
      alpha.elements.set(String(index), block);
    }

    try {
      send(worker, {
        id: 1, ...version, ok: true, mode: "append", fillToken: 1, complete: true,
        blocks: [{ id: "alpha-tail", startLine: 0, endLine: 1, html: "<p>alpha</p>" }],
      });
      expect(preview.dataset["renderComplete"]).toBe("false");

      version.docId = "beta";
      send(worker, {
        id: 2, ...version, ok: true, mode: "replace", complete: true,
        blocks: [{ id: "beta-first", startLine: 0, endLine: 1, html: "<p>beta</p>" }],
      });
      runFrame(16);
      expect(alpha.container.dataset["renderComplete"]).toBe("false");
      runFrame(32);
      vi.runOnlyPendingTimers();
      expect(preview.textContent).toBe("beta");

      version.docId = "alpha";
      const messagesBeforeReturn = vi.mocked(worker.postMessage).mock.calls.length;
      expect(documents.show(version)).toBe(true);
      expect(preview.firstChild).toBe(alpha.container);
      expect(preview.dataset["renderComplete"]).toBe("true");
      expect(worker.postMessage).toHaveBeenCalledTimes(messagesBeforeReturn);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("AC-PERF-09: keeps an eight-block fill batch off the frame-paced path", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const { worker, preview } = wiring();
    const renderedBlocks = Array.from({ length: 8 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${"x".repeat(1_024)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    vi.runOnlyPendingTimers();

    expect(blocks(preview)).toHaveLength(8);
    expect(frames).toHaveLength(1);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-10: requests one fill after a split append", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    let currentTime = 0;
    const { worker, preview } = wiring({
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    const renderedBlocks = Array.from({ length: 8 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });

    vi.runAllTimers();
    for (const frame of frames) {
      frame(16);
    }
    vi.runOnlyPendingTimers();

    expect(blocks(preview)).toHaveLength(8);
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
      op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 4,
    });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-10: applies a newer result after the deferred part", () => {
    vi.useFakeTimers();
    const version = { docId: "doc", epoch: 1, version: 1 };
    let currentTime = 0;
    const { worker, preview } = wiring({
      version,
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    const renderedBlocks = Array.from({ length: 12 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    version.version = 2;
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 2,
      ok: true,
      mode: "append",
      blocks: [{ id: "b12", startLine: 12, endLine: 13, html: "<p>12</p>" }],
      fillToken: 5,
      complete: false,
    });
    vi.runAllTimers();

    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual([
        "b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9",
        "b10", "b11", "b12",
      ]);
    vi.useRealTimers();
  });

  it("AC-R4-01 AC-PERF-10: a stale fill is not cached after a document change", () => {
    vi.useFakeTimers();
    const version = { docId: "doc", epoch: 1, version: 1 };
    let currentTime = 0;
    const { worker, preview } = wiring({
      version,
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    const renderedBlocks = Array.from({ length: 8 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    version.docId = "next-doc";
    vi.runOnlyPendingTimers();

    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(["b0"]);
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("AC-PERF-10: a document switch cancels the stale append frame", () => {
    vi.useFakeTimers();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const handle = nextFrame;
      nextFrame += 1;
      frames.set(handle, callback);
      return handle;
    });
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
      frames.delete(handle);
    });
    const version = { docId: "doc", epoch: 1, version: 1 };
    let currentTime = 0;
    const { worker, preview } = wiring({
      version,
      now: () => currentTime,
      rewriteHtml: (html) => {
        currentTime += 4;
        return html;
      },
    });
    const renderedBlocks = Array.from({ length: 12 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    version.docId = "next-doc";
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [],
      fillToken: 5,
      complete: false,
    });
    for (const frame of frames.values()) {
      frame(16);
    }

    expect(blocks(preview).map((block) => block.dataset["blockId"]))
      .toEqual(["b0"]);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-10: applies a batch of four blocks in one task", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const { worker, preview } = wiring();
    const renderedBlocks = Array.from({ length: 4 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });

    expect(blocks(preview)).toHaveLength(4);
    expect(frames).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("AC-PERF-10: records the apply boundary marker names", () => {
    const mark = vi.spyOn(performance, "mark");
    const { worker } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      fillToken: 4,
      complete: false,
    });

    expect(mark.mock.calls.map(([name]) => name)).toEqual([
      "preview-apply-start",
      "preview-apply-end",
    ]);
    mark.mockRestore();
  });

  it("AC-PERF-10: clears the previous apply boundary marks", () => {
    const clearMarks = vi.spyOn(performance, "clearMarks");
    const { worker } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      fillToken: 4,
      complete: false,
    });

    expect(clearMarks.mock.calls.map(([name]) => name)).toEqual([
      "preview-apply-start",
      "preview-apply-end",
    ]);
    clearMarks.mockRestore();
  });

  it("AC-PERF-11: marks each first-preview main-thread phase", () => {
    const mark = vi.spyOn(performance, "mark");
    const { worker } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      complete: true,
    });

    expect(mark.mock.calls.map(([name]) => name)).toEqual([
      "preview-apply-start",
      "preview-sanitize-start",
      "preview-sanitize-end",
      "preview-rewrite-start",
      "preview-rewrite-end",
      "preview-dom-start",
      "preview-dom-end",
      "preview-apply-end",
    ]);
    mark.mockRestore();
  });

  it("AC-PERF-11: marks only the first block of a replace", () => {
    const mark = vi.spyOn(performance, "mark");
    const { worker } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        { id: "b2", startLine: 1, endLine: 2, html: "<p>two</p>" },
      ],
      complete: true,
    });

    expect(mark.mock.calls.map(([name]) => name)).toEqual([
      "preview-apply-start",
      "preview-sanitize-start",
      "preview-sanitize-end",
      "preview-rewrite-start",
      "preview-rewrite-end",
      "preview-dom-start",
      "preview-dom-end",
      "preview-apply-end",
    ]);
    mark.mockRestore();
  });

  it("AC-PERF-11: clears each previous first-preview phase mark", () => {
    const clearMarks = vi.spyOn(performance, "clearMarks");
    const { worker } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      complete: true,
    });

    expect(clearMarks.mock.calls.map(([name]) => name)).toEqual([
      "preview-apply-start",
      "preview-apply-end",
      "preview-sanitize-start",
      "preview-sanitize-end",
      "preview-rewrite-start",
      "preview-rewrite-end",
      "preview-dom-start",
      "preview-dom-end",
    ]);
    clearMarks.mockRestore();
  });

  it("AC-PERF-11: an empty replace does not mark a later patch as first preview", () => {
    const mark = vi.spyOn(performance, "mark");
    const { worker } = wiring();

    send(worker, {
      id: 1, docId: "doc", epoch: 1, version: 1, ok: true,
      mode: "replace", blocks: [], complete: true,
    });
    send(worker, {
      id: 2, docId: "doc", epoch: 1, version: 1, ok: true,
      mode: "patch",
      blocks: [{
        block: { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        after: null,
      }],
      removed: [],
      complete: true,
    });

    expect(mark.mock.calls.map(([name]) => name)).toEqual([
      "preview-apply-start",
      "preview-apply-end",
      "preview-apply-start",
      "preview-apply-end",
    ]);
    mark.mockRestore();
  });

  it("AC-PERF-10: samples one append timing in every 64 batches", () => {
    const clearMeasures = vi.spyOn(performance, "clearMeasures");
    const measure = vi.spyOn(performance, "measure");
    for (let index = 0; index < 128; index += 1) {
      const { worker } = wiring();
      send(worker, {
        id: 1,
        docId: "doc",
        epoch: 1,
        version: 1,
        ok: true,
        mode: "append",
        blocks: [{ id: `b${String(index)}`, startLine: 0, endLine: 1, html: "<p>one</p>" }],
        fillToken: 4,
        complete: false,
      });
    }

    expect(clearMeasures).toHaveBeenCalledTimes(2);
    expect(clearMeasures).toHaveBeenCalledWith("preview-append");
    expect(measure).toHaveBeenCalledTimes(2);
    expect(measure).toHaveBeenCalledWith("preview-append", expect.any(Object));
    clearMeasures.mockRestore();
    measure.mockRestore();
  });

  it.each(["incomplete", "empty"] as const)(
    "keeps the next tab %s after the previous preview's completion frame",
    (next) => {
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        frames.push(callback);
        return frames.length;
      });
      const version = { docId: "a", epoch: 1, version: 1 };
      const { worker, preview, documents } = wiring({ version });
      try {
        if (next === "incomplete") {
          const cached = documents.getOrCreate("b", 1);
          cached.container.dataset["renderComplete"] = "false";
        }
        send(worker, {
          id: 1, docId: "a", epoch: 1, version: 1, ok: true,
          mode: "replace", complete: true,
          blocks: [{ id: "a1", startLine: 1, endLine: 2, html: "<p>A</p>" }],
        });
        expect(preview.dataset["renderComplete"]).toBe("false");
        expect(frames).toHaveLength(1);

        version.docId = "b";
        expect(documents.show(version)).toBe(false);
        const shown = preview.firstChild;
        frames[0]?.(16);

        expect(preview.firstChild).toBe(shown);
        expect(preview.dataset["renderComplete"]).toBe("false");
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("AC-PERF-10: unchanged split completion state mutates the host once", async () => {
    vi.useFakeTimers();
    const preview = document.createElement("div");
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(preview, {
      attributes: true,
      attributeFilter: ["data-render-complete"],
    });
    const { worker } = wiring({ preview });
    const renderedBlocks = Array.from({ length: 8 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: renderedBlocks,
      fillToken: 4,
      complete: false,
    });
    vi.runOnlyPendingTimers();
    await Promise.resolve();

    expect(mutations).toHaveLength(1);
    expect(preview.dataset["renderComplete"]).toBe("false");
    observer.disconnect();
    vi.useRealTimers();
  });

  it("AC-PERF-10: waits for a frame and task before the next fill batch", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const { worker } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      fillToken: 4,
      complete: false,
    });
    expect(worker.postMessage).not.toHaveBeenCalled();
    frames[0]?.(16);
    expect(worker.postMessage).not.toHaveBeenCalled();
    vi.runOnlyPendingTimers();
    expect(worker.postMessage).toHaveBeenCalledWith({
      op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 4,
    });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["frame", "fallback"] as const)(
    "acknowledges a new live fill section once when %s wins",
    (winner) => {
      vi.useFakeTimers();
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
      const { worker, preview, documents } = wiring();
      const doc = documents.getOrCreate("doc", 1);
      const existing = document.createElement("div");
      for (let index = 0; index < 513; index += 1) {
        doc.elements.set(String(index), existing);
      }
      const fill = (id: number): void => send(worker, {
        id, docId: "doc", epoch: 1, version: 1, ok: true, mode: "append",
        blocks: [{ id: `tail-${String(id)}`, startLine: id, endLine: id + 1, html: "<p>tail</p>" }],
        fillToken: id, complete: false,
      });

      try {
        fill(1);
        expect(blocks(preview)).toHaveLength(1);
        expect(worker.postMessage).not.toHaveBeenCalled();
        expect(frames).toHaveLength(1);
        if (winner === "frame") {
          frames[0]?.(16);
          vi.runOnlyPendingTimers();
        } else {
          vi.runOnlyPendingTimers();
          expect(worker.postMessage).toHaveBeenCalledTimes(1);
          frames[0]?.(16);
        }
        expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({
          op: "fill-ready", docId: "doc", epoch: 1, version: 1, token: 1,
        });

        fill(2);
        expect(blocks(preview)).toHaveLength(2);
        expect(worker.postMessage).toHaveBeenCalledTimes(2);
        expect(frames).toHaveLength(1);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    },
  );

  it("AC-PERF-09: limits each visibility section to 100 preview blocks", () => {
    const { worker, preview } = wiring();
    const renderedBlocks = Array.from({ length: 101 }, (_, index) => ({
      id: `b${String(index)}`,
      startLine: index,
      endLine: index + 1,
      html: `<p>${String(index)}</p>`,
    }));

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: renderedBlocks,
      complete: true,
    });

    const sections = [...preview.querySelectorAll(".preview-section")];
    expect(sections).toHaveLength(2);
    expect(sections.map((section) => section.querySelectorAll(".preview-block").length))
      .toEqual([100, 1]);
    expect(sections.map((section) => section.querySelectorAll(".preview-page").length))
      .toEqual([25, 1]);
    expect([...sections[0]?.querySelectorAll(".preview-page") ?? []]
      .map((page) => page.querySelectorAll(".preview-block").length))
      .toEqual(Array.from({ length: 25 }, () => 4));
  });

  it("AC-R1-07: ignores a render result from an older document epoch", () => {
    const preview = document.createElement("div");
    preview.innerHTML = "<p>current preview</p>";
    const { worker, showStatus, onResync } = wiring({ preview });

    send(worker, {
      id: 7,
      docId: "doc-1",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>stale preview</p>" }],
      complete: true,
    });

    expect(preview.innerHTML).toBe("<p>current preview</p>");
    expect(showStatus).not.toHaveBeenCalled();
    expect(onResync).not.toHaveBeenCalled();
  });

  it("AC-R1-07: ignores a result older than the version already shown", () => {
    const preview = document.createElement("div");
    const { worker } = wiring({ preview, version: { docId: "doc", epoch: 1, version: 3 } });

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 3,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>newest</p>" }],
      complete: true,
    });
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 2,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>stale</p>" }],
      complete: true,
    });

    expect(preview.textContent).toBe("newest");
  });

  it("AC-R1-05: applies ordered patches even when the editor has moved on", () => {
    const preview = document.createElement("div");
    const { worker } = wiring({ preview, version: { docId: "doc", epoch: 1, version: 2 } });

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        { id: "b2", startLine: 2, endLine: 3, html: "<p>two</p>" },
      ],
      complete: true,
    });
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 2,
      ok: true,
      mode: "patch",
      blocks: [{
        block: { id: "b3", startLine: 2, endLine: 3, html: "<p>two edited</p>" },
        after: "b1",
      }],
      removed: ["b2"],
      complete: true,
    });

    expect(blocks(preview).map((element) => element.textContent))
      .toEqual(["one", "two edited"]);
  });

  it("AC-R1-07: forwards a resync only for the current document epoch", () => {
    const { worker, onResync } = wiring({
      version: { docId: "doc", epoch: 3, version: 5 },
    });
    const current = { op: "resync", id: 2, docId: "doc", epoch: 3, version: 4 } as const;
    const old = { op: "resync", id: 1, docId: "doc", epoch: 2, version: 4 } as const;

    send(worker, old);
    send(worker, current);

    expect(onResync).toHaveBeenCalledOnce();
    expect(onResync).toHaveBeenCalledWith(current);
  });

  it("AC-SEC-16: sanitises before rewriting and applies the rewritten HTML", () => {
    const rewriteHtml = vi.fn((html: string) =>
      html.replace('src="pic.png"', 'src="doc-asset://1/grant/pic.png"'));
    const { worker, preview } = wiring({ rewriteHtml });

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{
        id: "b1",
        startLine: 0,
        endLine: 1,
        html: '<img src="pic.png" onerror="bad()">',
      }],
      complete: true,
    });

    const rewrittenInput = rewriteHtml.mock.calls[0]?.[0] ?? "";
    expect(rewrittenInput).not.toContain("onerror");
    expect(preview.querySelector("img")?.getAttribute("src"))
      .toBe("doc-asset://1/grant/pic.png");
  });

  it("AC-R1-06: a failed render keeps the last good preview and the next success replaces it", () => {
    const { worker, preview, showStatus, showError } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>good</p>" }],
      complete: true,
    });
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: false,
      message: "render failed",
    });

    expect(preview.textContent).toBe("good");
    expect(showStatus).toHaveBeenLastCalledWith("render failed");
    expect(showError).toHaveBeenLastCalledWith("render failed");

    send(worker, {
      id: 3,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "patch",
      blocks: [{
        block: { id: "b1", startLine: 0, endLine: 1, html: "<p>recovered</p>" },
        after: null,
      }],
      removed: [],
      complete: true,
    });

    expect(preview.textContent).toBe("recovered");
    expect(showStatus).toHaveBeenLastCalledWith();
    expect(showError).toHaveBeenLastCalledWith();
  });

  it("AC-R1-09 AC-R1-11: patches only the changed block and keeps other blocks' DOM nodes", () => {
    const { worker, preview } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        { id: "b2", startLine: 2, endLine: 3, html: "<p>two</p>" },
        { id: "b3", startLine: 4, endLine: 5, html: "<p>three</p>" },
      ],
      complete: true,
    });
    const elements = blocks(preview);

    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "patch",
      blocks: [{
        block: { id: "b3", startLine: 4, endLine: 5, html: "<p>three edited</p>" },
        after: "b2",
      }],
      removed: [],
      complete: true,
    });

    expect(blocks(preview)).toEqual(elements);
    expect(blocks(preview)[2]?.textContent).toBe("three edited");
    expect(blocks(preview)[0]?.textContent).toBe("one");
    expect(blocks(preview)[1]?.textContent).toBe("two");
  });

  it("AC-PERF-08: updates a generated text element without replacing it", () => {
    const { worker, preview } = wiring();
    send(worker, {
      id: 1, docId: "doc", epoch: 1, version: 1, ok: true,
      mode: "replace",
      blocks: [{
        id: "b1", startLine: 4, endLine: 5,
        html: '<p data-line="4">before</p>\n',
      }],
      complete: true,
    });
    const paragraph = preview.querySelector("p");

    send(worker, {
      id: 2, docId: "doc", epoch: 1, version: 1, ok: true,
      mode: "patch",
      blocks: [{
        block: {
          id: "b1", startLine: 4, endLine: 5,
          html: '<p data-line="4">after</p>\n',
        },
        after: null,
      }],
      removed: [],
      complete: true,
    });

    expect(preview.querySelector("p")).toBe(paragraph);
    expect(paragraph?.textContent).toBe("after");
  });

  it("AC-R1-09: inserts a new block after its anchor and removes deleted blocks", () => {
    const { worker, preview } = wiring();

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        { id: "b2", startLine: 2, endLine: 3, html: "<p>two</p>" },
      ],
      complete: true,
    });

    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "patch",
      blocks: [{
        block: { id: "b3", startLine: 4, endLine: 5, html: "<p>three</p>" },
        after: "b1",
      }],
      removed: ["b2"],
      complete: true,
    });

    expect(blocks(preview).map((element) => element.textContent))
      .toEqual(["one", "three"]);
  });

  it("AC-R4-01: a switch back keeps the cached nodes but resumes an unfinished fill", () => {
    const preview = document.createElement("div");
    const { worker, documents } = wiring({
      preview,
      version: { docId: "doc", epoch: 1, version: 1 },
    });

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [{ id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" }],
      complete: false,
    });
    const first = blocks(preview);

    // The fill pass was still running when the window switched away, so the
    // cached preview is incomplete: the switch back must ask for a render.
    expect(documents.show({ docId: "doc", epoch: 1, version: 1 })).toBe(false);

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "append",
      blocks: [{ id: "b2", startLine: 2, endLine: 3, html: "<p>two</p>" }],
      fillToken: 1,
      complete: true,
    });

    expect(documents.show({ docId: "doc", epoch: 1, version: 1 })).toBe(true);
    const shown = blocks(preview);
    expect(shown.map((element) => element.textContent)).toEqual(["one", "two"]);
    expect(shown[0]?.isSameNode(first[0] ?? null)).toBe(true);
  });

  it("AC-R1-04: a block's line follows lines inserted above it after it was rendered", () => {
    const preview = document.createElement("div");
    const { worker } = wiring({
      preview,
      version: { docId: "doc", epoch: 1, version: 2 },
    });

    send(worker, {
      id: 1,
      docId: "doc",
      epoch: 1,
      version: 1,
      ok: true,
      mode: "replace",
      blocks: [
        { id: "b1", startLine: 0, endLine: 1, html: "<p>one</p>" },
        { id: "b2", startLine: 2, endLine: 3, html: "<p>two</p>" },
        { id: "b3", startLine: 4, endLine: 5, html: "<p>three</p>" },
      ],
      complete: true,
    });
    const elements = blocks(preview);

    // Two lines are inserted above: the changed block is re-sent and the
    // blocks after it learn the shift from the ledger, without a re-render.
    send(worker, {
      id: 2,
      docId: "doc",
      epoch: 1,
      version: 2,
      ok: true,
      mode: "patch",
      blocks: [{
        block: { id: "b1", startLine: 2, endLine: 3, html: "<p>one</p>" },
        after: null,
      }],
      removed: [],
      lineShifts: [{ after: "b1", delta: 2 }],
      complete: true,
    });

    expect(elements.map((element) => element.dataset["line"])).toEqual(["2", "2", "4"]);
    expect(elements.map((element) => blockLine(element))).toEqual([2, 4, 6]);
  });

});
