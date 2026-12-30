import { describe, expect, it } from "vitest";

import { correlateKeystroke } from "../e2e/keystrokeCorrelation";

describe("AC-PERF-02 render correlation", () => {
  it.each([
    { platform: "macOS", id: 9, start: 933.7, end: 978.3, sent: 933.6, reply: 977.8, applied: 978.4 },
    { platform: "Ubuntu", id: 11, start: 651.3, end: 657, sent: 651.2, reply: 656.8, applied: 657 },
    { platform: "Windows", id: 19, start: 982.6, end: 987.6, sent: 982.5, reply: 987.4, applied: 987.6 },
  ])("matches the $platform sample when send precedes the measured start", ({
    id, start, end, sent, reply, applied,
  }) => {
    const render = { id, start: sent };
    const response = { id, start: reply };
    const apply = { id, start: reply, end: applied };
    expect(correlateKeystroke({ id, start, duration: end - start }, {
      renders: [render], responses: [response], applies: [apply],
    })).toEqual({ render, response, apply });
  });

  it("rejects a nearby render whose request ID did not produce the measure", () => {
    expect(() => correlateKeystroke({ id: 9, start: 100, duration: 10 }, {
      renders: [{ id: 10, start: 100.1 }],
      responses: [{ id: 10, start: 109 }],
      applies: [{ id: 10, start: 109, end: 111 }],
    })).toThrow("missed the render request");
  });

  it("rejects a different response or apply interval even if its timestamps overlap", () => {
    const measure = { id: 9, start: 100, duration: 10 };
    const renders = [{ id: 9, start: 100 }];
    const response = { id: 9, start: 109 };
    const apply = { id: 9, start: 109, end: 111 };
    expect(() => correlateKeystroke(measure, {
      renders, responses: [{ ...response, id: 10 }], applies: [apply],
    })).toThrow("missed the matching response");
    expect(() => correlateKeystroke(measure, {
      renders, responses: [response], applies: [{ ...apply, id: 10 }],
    })).toThrow("missed the measured apply interval");
  });
});
