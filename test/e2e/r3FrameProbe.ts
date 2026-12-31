export const R3_FRAME_TIMESTAMP_COUNT = 62;
const R3_FRAME_SAMPLE_COUNT = 30;

export interface R3FrameProbe {
  frameTimestamps: number[];
  editorFrames: number[];
  previewFrames: number[];
  editorInitialTop: number;
  editorFinalTop: number;
  previewInitialTop: number;
  previewFinalTop: number;
}

export function r3FrameProbeFailureReasons(probe: R3FrameProbe): string[] {
  const failures: string[] = [];
  const frameWaitFailure = frameWaitFailureReason(probe);
  if (frameWaitFailure !== undefined) failures.push(frameWaitFailure);
  const timestampFailure = timestampFailureReason(probe);
  if (timestampFailure !== undefined) failures.push(timestampFailure);
  const editorMovementFailure = panelMovementFailureReason(
    probe.editorInitialTop,
    probe.editorFinalTop,
    "editor must start at zero and move forward by a finite positive amount",
  );
  if (editorMovementFailure !== undefined) failures.push(editorMovementFailure);
  const previewMovementFailure = panelMovementFailureReason(
    probe.previewInitialTop,
    probe.previewFinalTop,
    "preview must start at zero and move forward by a finite positive amount",
  );
  if (previewMovementFailure !== undefined) failures.push(previewMovementFailure);
  return failures;
}

function frameWaitFailureReason(probe: R3FrameProbe): string | undefined {
  const frameDurations = [...probe.editorFrames, ...probe.previewFrames];
  if (probe.editorFrames.length !== R3_FRAME_SAMPLE_COUNT ||
      probe.previewFrames.length !== R3_FRAME_SAMPLE_COUNT ||
      frameDurations.some((duration) => !Number.isFinite(duration) || duration < 0 || duration > 32)) {
    return "both frame wait sequences must have 30 finite durations at or below 32 ms";
  }
  return undefined;
}

function timestampFailureReason(probe: R3FrameProbe): string | undefined {
  const timestamps = [...probe.frameTimestamps];
  if (timestamps.length !== R3_FRAME_TIMESTAMP_COUNT ||
      timestamps.some((timestamp) => !Number.isFinite(timestamp))) {
    return "rAF timestamp sequence must contain 62 finite values";
  }

  let previousTimestamp: number | undefined;
  for (const timestamp of timestamps) {
    if (previousTimestamp !== undefined) {
      const interval = timestamp - previousTimestamp;
      if (interval < 0 || interval > 32) {
        return "rAF timestamps must not go backwards or exceed 32 ms per interval";
      }
    }
    previousTimestamp = timestamp;
  }
  return undefined;
}

function panelMovementFailureReason(
  initialTop: number,
  finalTop: number,
  failureReason: string,
): string | undefined {
  if (initialTop !== 0 || !Number.isFinite(finalTop) || finalTop <= initialTop) return failureReason;
  return undefined;
}
