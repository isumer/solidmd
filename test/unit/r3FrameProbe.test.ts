import { describe, expect, it } from "vitest";

import {
  R3_FRAME_TIMESTAMP_COUNT,
  r3FrameProbeFailureReasons,
  type R3FrameProbe,
} from "../e2e/r3FrameProbe";

function validProbe(): R3FrameProbe {
  return {
    frameTimestamps: Array.from({ length: R3_FRAME_TIMESTAMP_COUNT }, (_, index) => index * 16),
    editorFrames: Array.from({ length: 30 }, () => 16),
    previewFrames: Array.from({ length: 30 }, () => 16),
    editorInitialTop: 0,
    editorFinalTop: 240,
    previewInitialTop: 0,
    previewFinalTop: 240,
  };
}

describe("AC-R3-05 frame probe", () => {
  it("accepts 30+30 finite waits, 62 monotonic timestamps and positive motion in both panes", () => {
    expect(r3FrameProbeFailureReasons(validProbe())).toEqual([]);
  });

  it("accepts an exact 32 ms rAF interval", () => {
    const probe = validProbe();
    let timestamp = 0;
    probe.frameTimestamps = Array.from({ length: R3_FRAME_TIMESTAMP_COUNT }, (_, index) => {
      if (index > 0) timestamp += index === 1 ? 32 : 16;
      return timestamp;
    });
    expect(r3FrameProbeFailureReasons(probe)).toEqual([]);
  });

  it.each(["editorFrames", "previewFrames"] as const)(
    "rejects one 40 ms wait in an exact 30-sample %s phase",
    (phase) => {
      const probe = validProbe();
      probe[phase] = Array.from({ length: 30 }, (_, index) => index === 17 ? 40 : 16);
      expect(probe[phase]).toHaveLength(30);
      expect(r3FrameProbeFailureReasons(probe)).toContain(
        "both frame wait sequences must have 30 finite durations at or below 32 ms",
      );
    },
  );

  it.each([
    ["29 editor durations", (probe: R3FrameProbe) => { probe.editorFrames = probe.editorFrames.slice(1); }],
    ["zero preview durations", (probe: R3FrameProbe) => { probe.previewFrames = []; }],
    ["NaN duration", (probe: R3FrameProbe) => { probe.editorFrames[4] = Number.NaN; }],
    ["negative duration", (probe: R3FrameProbe) => { probe.previewFrames[4] = -1; }],
  ])("rejects %s", (_name, mutate) => {
    const probe = validProbe();
    mutate(probe);
    expect(r3FrameProbeFailureReasons(probe)).toContain(
      "both frame wait sequences must have 30 finite durations at or below 32 ms",
    );
  });

  it.each([
    ["missing timestamp", (probe: R3FrameProbe) => { probe.frameTimestamps = probe.frameTimestamps.slice(1); }],
    ["NaN timestamp", (probe: R3FrameProbe) => { probe.frameTimestamps[10] = Number.NaN; }],
    ["deleted first timestamp", (probe: R3FrameProbe) => { delete probe.frameTimestamps[0]; }],
    ["fully sparse timestamp array", (probe: R3FrameProbe) => { probe.frameTimestamps = Array<number>(62); }],
  ])("rejects %s", (_name, mutate) => {
    const probe = validProbe();
    mutate(probe);
    expect(r3FrameProbeFailureReasons(probe)).toContain("rAF timestamp sequence must contain 62 finite values");
  });

  it.each([
    ["backwards timestamp", (probe: R3FrameProbe) => { probe.frameTimestamps[20] = 19 * 16 - 1; }],
    ["33 ms final interval", (probe: R3FrameProbe) => { probe.frameTimestamps[61] = 60 * 16 + 33; }],
  ])("rejects %s", (_name, mutate) => {
    const probe = validProbe();
    mutate(probe);
    expect(r3FrameProbeFailureReasons(probe)).toContain(
      "rAF timestamps must not go backwards or exceed 32 ms per interval",
    );
  });

  it.each([
    ["editor stationary", (probe: R3FrameProbe) => { probe.editorFinalTop = 0; }, "editor must start at zero and move forward by a finite positive amount"],
    ["preview stationary", (probe: R3FrameProbe) => { probe.previewFinalTop = 0; }, "preview must start at zero and move forward by a finite positive amount"],
    ["editor non-finite movement", (probe: R3FrameProbe) => { probe.editorFinalTop = Number.NaN; }, "editor must start at zero and move forward by a finite positive amount"],
    ["preview non-finite movement", (probe: R3FrameProbe) => { probe.previewFinalTop = Number.POSITIVE_INFINITY; }, "preview must start at zero and move forward by a finite positive amount"],
    ["editor starts away from zero", (probe: R3FrameProbe) => { probe.editorInitialTop = 1; }, "editor must start at zero and move forward by a finite positive amount"],
    ["preview starts away from zero", (probe: R3FrameProbe) => { probe.previewInitialTop = 1; }, "preview must start at zero and move forward by a finite positive amount"],
    ["editor moves backwards", (probe: R3FrameProbe) => { probe.editorFinalTop = -1; }, "editor must start at zero and move forward by a finite positive amount"],
    ["preview moves backwards", (probe: R3FrameProbe) => { probe.previewFinalTop = -1; }, "preview must start at zero and move forward by a finite positive amount"],
  ])("rejects %s", (_name, mutate, expectedReason) => {
    const probe = validProbe();
    mutate(probe);
    expect(r3FrameProbeFailureReasons(probe)).toContain(expectedReason);
  });
});
