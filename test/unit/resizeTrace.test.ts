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
    const { entries, dropped } = trace.read();
    expect(entries).toEqual([
      ["epoch-start", expect.any(Number), undefined],
      ["restore-write", expect.any(Number), { target: 120 }],
    ]);
    expect(dropped).toBe(1);
  } finally {
    trace.stop();
  }

  expect(window.recordResizeTrace).toBeUndefined();
  expect(trace.read()).toEqual({ entries: [], dropped: 0 });
  const next = startResizeTrace(2);
  try {
    expect(next.read()).toEqual({ entries: [], dropped: 0 });
  } finally {
    next.stop();
  }
});
