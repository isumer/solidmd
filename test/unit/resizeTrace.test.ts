// @vitest-environment jsdom

import { expect, it } from "vitest";

import { startResizeTrace } from "../e2e/resizeTrace";

it("records only the opted-in resize session and clears its bounded buffer", () => {
  expect(window.recordResizeTrace).toBeUndefined();
  const trace = startResizeTrace(2);
  try {
    window.recordResizeTrace?.("epoch-start");
    window.recordResizeTrace?.("restore-write", { target: 120 });
    window.recordResizeTrace?.("epoch-clear");
    const { entries, dropped, startedAt, timeOrigin } = trace.read();
    expect(timeOrigin).toBe(performance.timeOrigin);
    expect(startedAt).toBeLessThanOrEqual(performance.now());
    expect(entries).toEqual([
      ["epoch-start", expect.any(Number), undefined],
      ["restore-write", expect.any(Number), { target: 120 }],
    ]);
    expect(dropped).toBe(1);
  } finally {
    trace.stop();
  }

  expect(window.recordResizeTrace).toBeUndefined();
  expect(trace.read()).toMatchObject({ entries: [], dropped: 0 });
  const next = startResizeTrace(2);
  try {
    expect(next.read()).toMatchObject({ entries: [], dropped: 0 });
  } finally {
    next.stop();
  }
});

it("records both panel positions and detaches scroll listeners after stop", () => {
  document.body.innerHTML = '<div class="cm-scroller"></div><div id="preview"></div>';
  const editor = document.querySelector<HTMLElement>(".cm-scroller")!;
  const preview = document.querySelector<HTMLElement>("#preview")!;
  const trace = startResizeTrace({ limit: 2, watchScroll: true });
  try {
    editor.scrollTop = 20;
    preview.scrollTop = 30;
    editor.dispatchEvent(new Event("scroll"));
    expect(trace.read().entries).toEqual([
      ["editor-scroll-event", expect.any(Number), { editorTop: 20, previewTop: 30, trusted: false }],
    ]);
  } finally {
    trace.stop();
  }
  preview.dispatchEvent(new Event("scroll"));
  expect(trace.read().entries).toEqual([]);
  expect(window.recordScrollPositionTrace).toBeUndefined();
});
