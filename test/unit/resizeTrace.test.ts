// @vitest-environment jsdom

import { expect, it } from "vitest";

import { startResizeTrace } from "../e2e/resizeTrace";

function panes() {
  document.body.innerHTML = '<main id="workspace"><div id="editor"><div class="cm-scroller"></div></div><div id="preview"></div></main>';
  const editor = document.querySelector<HTMLElement>(".cm-scroller");
  const preview = document.getElementById("preview");
  const workspace = document.getElementById("workspace");
  if (!editor || !preview || !workspace) throw new Error("Missing panes");
  return { editor, preview, workspace };
}

it("bounds the epoch log and disconnects on stop", async () => {
  const { workspace } = panes();
  const trace = startResizeTrace(2);
  try {
    workspace.dataset["resizeEpoch"] = "1";
    await Promise.resolve();
    delete workspace.dataset["resizeEpoch"];
    await Promise.resolve();
    workspace.dataset["resizeEpoch"] = "2";
    await Promise.resolve();
    const { entries, dropped, startedAt, timeOrigin } = trace.read();
    expect(timeOrigin).toBe(performance.timeOrigin);
    expect(startedAt).toBeLessThanOrEqual(performance.now());
    expect(entries.map(([event]) => event)).toEqual(["epoch-start", "epoch-clear"]);
    expect(dropped).toBe(1);
  } finally {
    trace.stop();
  }
  delete workspace.dataset["resizeEpoch"];
  await Promise.resolve();
  expect(trace.read()).toMatchObject({ entries: [], dropped: 0 });
});

it("detects a real editor write after preview correction and removes both probes", async () => {
  const { editor, preview, workspace } = panes();
  const trace = startResizeTrace({ limit: 10, watchScroll: true });
  try {
    workspace.dataset["resizeEpoch"] = "1";
    await Promise.resolve();
    preview.scrollTop = 30;
    preview.scrollTop = 42;
    editor.scrollTop = 20;
    editor.dispatchEvent(new Event("scroll"));
    expect(trace.read().entries.slice(1)).toEqual([
      ["restore-write", expect.any(Number), { target: 30 }],
      ["resize-settle-write", expect.any(Number), { target: 42 }],
      ["editor-write", expect.any(Number), { target: 20 }],
      ["editor-scroll-event", expect.any(Number), { editorTop: 20, previewTop: 42, trusted: false }],
    ]);
  } finally {
    trace.stop();
  }
  for (const pane of [editor, preview]) {
    expect(Object.hasOwn(pane, "scrollTop")).toBe(false);
    pane.scrollTop = 32;
    pane.dispatchEvent(new Event("scroll"));
  }
  expect(trace.read().entries).toEqual([]);
});

it("records effective pane changes in order and ignores repeated values", () => {
  const { editor, preview } = panes();
  const trace = startResizeTrace({ limit: 8, watchScroll: true, sync: true });
  try {
    editor.scrollTop = 80;
    preview.scrollTop = 100;
    editor.scrollTop = 80;
    editor.scrollTop = 81;
    expect(trace.read().entries).toEqual([
      ["editor-change", expect.any(Number), { target: 80 }],
      ["preview-change", expect.any(Number), { target: 100 }],
      ["editor-change", expect.any(Number), { target: 81 }],
    ]);
  } finally {
    trace.stop();
  }
});
