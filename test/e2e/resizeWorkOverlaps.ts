import type { ResizeWorkSnapshot } from "../../src/shared/diagnostics/resizeWork";

type Task = readonly [start: number, duration: number];

interface Measurement {
  readonly timeOrigin: number;
  readonly windowStart: number;
  readonly windowEnd: number;
  readonly longTaskDropped: number;
  readonly longTaskEntries: readonly Task[];
}

function overlap(start: number, end: number, from: number, to: number): number {
  return Math.max(0, Math.min(end, to) - Math.max(start, from));
}

function frameOverlaps(frame: ResizeWorkSnapshot["frames"][number], start: number, end: number) {
  const [frameStart, duration, renderStart, layoutStart, scripts] = frame;
  const frameEnd = frameStart + duration;
  const render = renderStart > 0 && renderStart >= frameStart && renderStart <= frameEnd;
  const layout = render && layoutStart >= renderStart && layoutStart <= frameEnd;
  return {
    span: overlap(start, end, frameStart, frameEnd),
    beforeRender: render ? overlap(start, end, frameStart, renderStart) : null,
    renderBeforeLayout: layout ? overlap(start, end, renderStart, layoutStart) : null,
    layoutToFrameEnd: layout ? overlap(start, end, layoutStart, frameEnd) : null,
    scripts: scripts?.map(([scriptStart, scriptDuration]) =>
      overlap(start, end, scriptStart, scriptStart + scriptDuration)) ?? null,
  };
}

export function summarizeResizeWork(measurement: Measurement, snapshot: ResizeWorkSnapshot | null) {
  const { timeOrigin, windowStart, windowEnd, longTaskEntries, longTaskDropped } = measurement;
  const work = snapshot?.timeOrigin === timeOrigin ? snapshot : null;
  const tasks = longTaskEntries.filter(([start]) => start >= windowStart && start <= windowEnd)
    .map(([start, duration]) => {
      const end = start + duration;
      const covered = work !== null && work.startedAt !== null && work.startedAt <= start && end <= work.readAt;
      const idle = work?.idle.flatMap(([id, kind, from, to], index) => {
        const ms = overlap(start, end, from, to);
        return ms > 0 ? [{ index, id, kind, ms }] : [];
      }) ?? [];
      const frames = work?.frames.flatMap((frame, index) => {
        const timings = frameOverlaps(frame, start, end);
        return timings.span > 0 ? [{ index, ...timings }] : [];
      }) ?? [];
      return {
        start, duration, idle, frames,
        idleCovered: Number(covered && work.idleSupported === 1 && work.idlePreexistingUnknown === 0),
        framesCovered: Number(covered && work.frameSupported === 1 && work.frameDropped === 0),
      };
    });
  return { timeOrigin, windowStart, windowEnd, longTaskDropped, work, tasks };
}

export async function attachResizeWork(
  measurement: Measurement,
  read: () => Promise<ResizeWorkSnapshot | null>,
  attach: (body: string) => Promise<void>,
): Promise<void> {
  let snapshot: ResizeWorkSnapshot | null = null;
  try {
    snapshot = await read();
  } catch {
    console.log("resize-work-diagnostic", 2);
  }
  try {
    await attach(JSON.stringify(summarizeResizeWork(measurement, snapshot)));
  } catch {
    console.log("resize-work-diagnostic", 3);
  }
}
