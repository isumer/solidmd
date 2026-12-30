// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { probeResizePosition } from "../e2e/resizePosition";

function fixture() {
  const preview = document.createElement("div");
  const documentRoot = document.createElement("div");
  documentRoot.className = "preview-document";
  const block = document.createElement("div");
  block.className = "preview-block";
  documentRoot.append(block);
  preview.append(documentRoot);
  for (const element of [preview, documentRoot, block]) {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 490, 30));
  }
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  return {
    preview,
    show(id: string, line: string) {
      block.dataset["blockId"] = id;
      block.dataset["line"] = line;
    },
    async frame(now: number, timestamp = now) {
      clock.mockReturnValue(now);
      const callback = frames.shift();
      if (!callback) throw new Error("Preview probe did not request a frame");
      callback(timestamp);
      await Promise.resolve();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("takes the pre-resize baseline after the setup scroll stops changing blocks", async () => {
  const { preview, show, frame } = fixture();
  show("block-1086", "7644");
  const baseline = probeResizePosition(preview, null);

  await frame(20);
  show("block-1085", "7633");
  await frame(30);
  await frame(40);

  await expect(baseline).resolves.toEqual({
    phase: "baseline",
    position: { blockId: "block-1085", line: "7633" },
    geometry: {
      blockId: "block-1085",
      line: "7633",
      width: 490,
      viewportTop: 0,
      blockTop: 0,
      scrollTop: 0,
    },
    sampledAt: 40,
  });
});

it.each([true, false])("keeps the first resize deviation even when the block recovers (initial=%s)",
  async (initial) => {
    const { preview, show, frame } = fixture();
    const expected = { blockId: "block-1085", line: "7633" };
    show(initial ? "block-1086" : expected.blockId, initial ? "7644" : expected.line);
    const settle = probeResizePosition(preview, expected);

    show(initial ? expected.blockId : "block-1086", initial ? expected.line : "7644");
    await frame(11, 9.966);
    show(expected.blockId, expected.line);
    await frame(760);

    await expect(settle).resolves.toMatchObject({
      phase: "settle",
      changed: true,
      final: expected,
      firstDeviation: {
        elapsedMs: initial ? 0 : 1,
        sample: { blockId: "block-1086", line: "7644" },
      },
    });
  });
