import assert from "node:assert/strict";
import { test } from "node:test";

import { correlateResizeTiming } from "./resizeTiming.ts";

const timing = {
  timeOrigin: 1000,
  windowStart: 10,
  windowEnd: 80,
  frameTimes: Array.from({ length: 120 }, (_, index) => 9 + index / 2),
  longTaskEntries: [
    { start: 9, duration: 2 },
    { start: 10, duration: 50 },
    { start: 45, duration: 3 },
    { start: 80, duration: 51 },
    { start: 81, duration: 60 },
  ],
};
const native = { timeOrigin: 1020, requests: [0, 20] };
const probe = {
  timeOrigin: 1005,
  startedAt: 5,
  dropped: 0,
  entries: [["epoch-start", 15], ["finish-resize", 35], ["restore-write", 38], ["epoch-clear", 50]],
};

test("native and epoch markers use renderer-relative time even when raw offsets disagree", () => {
  const result = correlateResizeTiming(timing, native, probe);
  assert.deepEqual(result.markers.map(({ name, at }) => [name, at]), [
    ["native-first", 20], ["epoch-start", 25], ["native-last", 40],
    ["finish-resize", 45], ["restore-write", 48], ["epoch-clear", 60],
  ]);
  assert.equal(result.frames.length, 120);
  assert.deepEqual(result.frames[0], { at: 9, phase: "before-resize" });
  assert.deepEqual(
    result.frames.filter(({ at }) => [20, 25, 40, 45, 48, 60].includes(at))
      .map(({ phase }) => phase),
    ["resize-start", "resize-body", "resize-tail", "resize-end", "restore", "after-epoch"],
  );
  const earlierNative = correlateResizeTiming(timing, { ...native, timeOrigin: 995 }, probe);
  assert.equal(earlierNative.markers[0].at, -5);
  assert.equal(earlierNative.frames[0].phase, "resize-start");
});

test("count uses inclusive window endpoints while task overlap excludes its end", () => {
  const result = correlateResizeTiming(timing, native, probe);
  assert.deepEqual(result.tasks.map(({ counted, phase }) => [counted, phase]), [
    [false, "before-resize"], [true, "before-resize"], [true, "resize-end"],
    [true, "after-epoch"], [false, "after-epoch"],
  ]);
  assert.deepEqual(result.tasks[1].crossed.map(({ name }) => name), [
    "native-first", "epoch-start", "native-last", "finish-resize", "restore-write",
  ]);
  assert.deepEqual(result.tasks[2].crossed.map(({ name }) => name), ["finish-resize"]);
});

test("missing epoch markers do not infer a renderer resize body", () => {
  const result = correlateResizeTiming(timing, native, { ...probe, entries: [] });
  assert.equal(result.frames.find(({ at }) => at === 25).phase, "resize-start");
});

test("a truncated renderer trace preserves phases through its last retained timestamp", () => {
  const sample = {
    ...timing,
    frameTimes: [40, 50, 51, 60],
    longTaskEntries: [{ start: 50, duration: 60 }, { start: 51, duration: 60 }],
  };
  const entries = [["epoch-start", 15], ["pre-resize-anchor", 40]];
  const truncated = correlateResizeTiming(sample, native, { ...probe, entries, dropped: 4 });
  assert.equal(truncated.reliableThrough, 50);
  assert.deepEqual(truncated.frames.map(({ phase }) => phase),
    ["resize-tail", "resize-tail", "unknown", "unknown"]);
  assert.deepEqual(truncated.tasks.map(({ start, duration, counted, phase }) =>
    [start, duration, counted, phase]), [
    [50, 60, true, "resize-tail"], [51, 60, true, "unknown"],
  ]);

  const complete = correlateResizeTiming(sample, native, { ...probe, entries });
  assert.deepEqual(complete.frames.map(({ phase }) => phase), Array(4).fill("resize-tail"));
  assert.deepEqual(complete.tasks.map(({ phase }) => phase), Array(2).fill("resize-tail"));
});

test("trace loss with no retained timestamp leaves every phase unknown", () => {
  const result = correlateResizeTiming(timing, native, { ...probe, entries: [], dropped: 4 });
  assert.equal(result.reliableThrough, null);
  assert.deepEqual(result.frames.map(({ phase }) => phase), Array(120).fill("unknown"));
  assert.deepEqual(result.tasks.map(({ phase }) => phase), Array(5).fill("unknown"));
  assert.deepEqual(result.tasks.map(({ counted }) => counted), [false, true, true, true, false]);
});
