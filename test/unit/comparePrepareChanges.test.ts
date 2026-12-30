import { expect, it } from "vitest";

import { prepareCompareChanges } from "../../src/renderer/features/compare/prepareChanges";
import { applyChangeToRight, createCompareState } from "../../src/renderer/features/compare/state";

it.each(["words", "characters", "lines", "none"] as const)(
  "prepares canonical alignments for every applicable chunk with %s highlighting",
  (highlight) => {
    const left = "B\nB\n";
    const right = "A\nB\nB\nA\nB\n";
    const initial = createCompareState(left, right, highlight);
    expect(initial.changeCount).toBeGreaterThan(1);
    expect(prepareCompareChanges({ id: 1, left, right, highlight })).toEqual(
      Array.from({ length: initial.changeCount }, (_, index) =>
        createCompareState(left, applyChangeToRight(initial, index), highlight)),
    );
  },
);

it("leaves large or high-work comparisons on the regular worker path", () => {
  const request = { id: 7, left: "old", right: "new", highlight: "words" } as const;
  expect(prepareCompareChanges({ ...request, left: "x".repeat(4097) })).toEqual([]);
  expect(prepareCompareChanges({ ...request, left: "x\n".repeat(129) })).toEqual([]);
  const shared = Array.from({ length: 12 }, (_, index) => `equal ${index}`);
  expect(prepareCompareChanges({
    ...request,
    left: shared.map((line) => `old\n${line}`).join("\n"),
    right: shared.map((line) => `new\n${line}`).join("\n"),
  })).toEqual([]);
});
