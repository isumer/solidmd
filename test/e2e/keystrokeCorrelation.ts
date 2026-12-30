export interface RenderStamp {
  readonly id: number;
  readonly start: number;
}

export interface KeystrokeMeasure extends RenderStamp {
  readonly duration: number;
}

export interface ApplyStamp extends RenderStamp {
  readonly end: number;
}

export interface KeystrokeRecords {
  readonly renders: readonly RenderStamp[];
  readonly responses: readonly RenderStamp[];
  readonly applies: readonly ApplyStamp[];
}

export function correlateKeystroke(
  measure: KeystrokeMeasure,
  records: KeystrokeRecords,
) {
  const end = measure.start + measure.duration;
  const render = records.renders.find(({ id }) => id === measure.id);
  if (render === undefined) throw new Error("missed the render request");
  const response = records.responses.find(({ id, start }) =>
    id === measure.id && start >= render.start && start >= measure.start && start <= end);
  if (response === undefined) throw new Error("missed the matching response");
  const apply = records.applies.find(({ id, start, end: applyEnd }) =>
    id === measure.id && start >= response.start && start <= end && applyEnd >= end);
  if (apply === undefined) throw new Error("missed the measured apply interval");
  return { render, response, apply };
}
