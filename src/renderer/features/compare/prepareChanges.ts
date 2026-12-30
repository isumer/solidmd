import type { CompareState, CompareWorkerRequest } from "../../../shared/workers/compare";
import { applyChangeToRight, createCompareState } from "./state";

export const MAX_PREPARED_COMPARE_TEXT = 4096;
const MAX_PREPARED_CHANGES = 8;
const MAX_PREPARED_ROWS = 512;

// Bound work and retained rows across all alternatives, including repeated lines.
export function prepareCompareChanges(request: CompareWorkerRequest): readonly CompareState[] {
  const { left, right, highlight } = request;
  if (left.length + right.length > MAX_PREPARED_COMPARE_TEXT) return [];
  const lineCount = left.split("\n").length + right.split("\n").length;
  if (lineCount > 128) return [];
  const current = createCompareState(left, right, highlight);
  if (current.limited || current.changeCount > MAX_PREPARED_CHANGES ||
    lineCount * current.changeCount > MAX_PREPARED_ROWS) return [];
  return Array.from({ length: current.changeCount }, (_, index) =>
    createCompareState(left, applyChangeToRight(current, index), highlight));
}
