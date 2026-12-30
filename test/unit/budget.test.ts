// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { BUDGET_ATTEMPTS, expectWithinBudget } from "../e2e/budget";

describe("time budgets on a shared machine", () => {
  it("passes when a later attempt is within the budget", async () => {
    const measure = vi.fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("stalled")
      .mockResolvedValue(null);
    await expectWithinBudget("sample", measure);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it("fails when every attempt is over the budget", async () => {
    const measure = vi.fn(async () => "too slow");
    await expect(expectWithinBudget("sample", measure)).rejects.toThrow("every attempt");
    expect(measure).toHaveBeenCalledTimes(BUDGET_ATTEMPTS);
  });

  it("does not repeat a measurement that threw", async () => {
    const measure = vi.fn(async () => Promise.reject(new Error("crashed")));
    await expect(expectWithinBudget("sample", measure)).rejects.toThrow("crashed");
    expect(measure).toHaveBeenCalledOnce();
  });
});
