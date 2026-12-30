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
