import { describe, expect, it } from "vitest";
import { suggestedCaptureReadiness } from "./taskCapture";

describe("suggested capture readiness", () => {
  const empty = { dueDate: false, scheduledDate: false, owner: false, priority: false, context: false, size: false };

  it.each([
    [{}, "captured"],
    [{ priority: true }, "captured"],
    [{ context: true }, "captured"],
    [{ size: true }, "captured"],
    [{ dueDate: true }, "actionable"],
    [{ scheduledDate: true }, "actionable"],
    [{ owner: true }, "actionable"],
    [{ priority: true, context: true }, "actionable"],
    [{ priority: true, size: true }, "actionable"],
    [{ context: true, size: true }, "actionable"],
  ] as const)("returns the expected suggestion for %o", (changes, expected) => {
    expect(suggestedCaptureReadiness({ ...empty, ...changes })).toBe(expected);
  });
});
