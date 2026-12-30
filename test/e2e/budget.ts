import { expect } from "@playwright/test";

export const BUDGET_ATTEMPTS = 3;

/**
 * Checks a time budget on a shared CI machine. The machine can stall any single
 * measurement, but it cannot make slow code fast: a real regression is over
 * budget in every attempt, a stall is not. Only the measurement repeats; an
 * error thrown by `measure` fails the test at once. `measure` returns what was
 * over budget, or null when everything was within it.
 */
export async function expectWithinBudget(
  label: string,
  measure: (attempt: number) => Promise<string | null>,
): Promise<void> {
  const overruns: string[] = [];
  for (let attempt = 1; attempt <= BUDGET_ATTEMPTS; attempt += 1) {
    const overrun = await measure(attempt);
    if (overrun === null) return;
    overruns.push(overrun);
    console.log(`${label} over budget in attempt ${String(attempt)}/${String(BUDGET_ATTEMPTS)}: ${overrun}`);
  }
  expect(overruns, `${label} was over budget in every attempt`).toEqual([]);
}
