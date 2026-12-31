import type { startResizeTrace } from "./resizeTrace";

interface MeasurementTiming {
  readonly timeOrigin: number;
  readonly windowStart: number;
  readonly windowEnd: number;
  readonly frameTimes: readonly number[];
  readonly longTaskEntries: readonly { start: number; duration: number }[];
}

interface NativeTiming {
  readonly timeOrigin: number;
  readonly requests: readonly number[];
}

type ResizeProbe = ReturnType<ReturnType<typeof startResizeTrace>["read"]>;
type Phase = "before-resize" | "resize-start" | "resize-body" | "resize-tail" |
  "resize-end" | "restore" | "after-epoch";

const phaseByEvent = new Map<string, Phase>([
  ["epoch-start", "resize-body"],
  ["finish-resize", "resize-end"],
  ["restore-write", "restore"],
  ["epoch-clear", "after-epoch"],
]);

function phaseAt(markers: readonly { at: number; name: string }[], at: number): Phase {
  let phase: Phase = "before-resize";
  for (const marker of markers) {
    if (marker.at > at) break;
    if (marker.name === "native-first" && phase === "before-resize") phase = "resize-start";
    if (marker.name === "native-last" && phase === "resize-body") phase = "resize-tail";
    phase = phaseByEvent.get(marker.name) ?? phase;
  }
  return phase;
}

export function correlateResizeTiming(timing: MeasurementTiming, native: NativeTiming, probe: ResizeProbe) {
  const nativeOffset = native.timeOrigin - timing.timeOrigin;
  const traceOffset = probe.timeOrigin - timing.timeOrigin + probe.startedAt;
  const requests = native.requests.map((request) => nativeOffset + request);
  const markers = probe.entries
    .filter(([name]) => phaseByEvent.has(name) || name === "resize-settle-write")
    .map(([name, elapsed]) => ({ name, at: traceOffset + elapsed }));
  const first = requests[0];
  const last = requests.at(-1);
  if (first !== undefined) markers.push({ name: "native-first", at: first });
  if (last !== undefined) markers.push({ name: "native-last", at: last });
  markers.sort((left, right) => left.at - right.at);
  const lastTrace = probe.entries.at(-1);
  const reliableThrough = probe.dropped > 0 && lastTrace !== undefined
    ? traceOffset + lastTrace[1]
    : null;
  const classify = (at: number) =>
    probe.dropped > 0 && (reliableThrough === null || at > reliableThrough)
      ? "unknown" as const
      : phaseAt(markers, at);
  return {
    reliableThrough,
    timeOrigin: timing.timeOrigin,
    windowStart: timing.windowStart,
    windowEnd: timing.windowEnd,
    requests,
    markers,
    frames: timing.frameTimes.map((at) => ({ at, phase: classify(at) })),
    tasks: timing.longTaskEntries.map(({ start, duration }) => ({
      start,
      duration,
      end: start + duration,
      counted: start >= timing.windowStart && start <= timing.windowEnd,
      phase: classify(start),
      crossed: markers.filter(({ at }) => at >= start && at < start + duration),
    })),
  };
}
