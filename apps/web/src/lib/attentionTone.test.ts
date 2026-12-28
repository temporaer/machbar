import { describe, expect, it } from "vitest";
import { addIsoCalendarDays } from "./naturalDate";
import { todayTaskEmphasis } from "./attentionTone";

describe("todayTaskEmphasis", () => {
  const today = "2026-08-24";
  const overdue = addIsoCalendarDays(today, -1);
  const soon = addIsoCalendarDays(today, 3);
  const far = addIsoCalendarDays(today, 4);

  it.each([
    [1, overdue, "important-urgent"],
    [2, today, "important-urgent"],
    [2, soon, "important-urgent"],
    [3, overdue, "urgent"],
    [4, today, "urgent"],
    [5, soon, "urgent"],
    [null, today, "urgent"],
    [1, far, "important"],
    [2, null, "important"],
    [3, far, "neutral"],
    [4, null, "low"],
    [5, far, "low"],
    [null, null, "neutral"],
  ] as const)(
    "classifies priority %s and deadline %s as %s",
    (priority, dueDate, expected) => {
      expect(
        todayTaskEmphasis({ priority, dueDate }, today),
      ).toBe(expected);
    },
  );

  it.each([1, 2, 3, 4, 5, null] as const)(
    "uses the real deadline boundary for priority %s",
    priority => {
      const important = priority === 1 || priority === 2;
      const low = priority === 4 || priority === 5;
      for (const dueDate of [overdue, today, soon]) {
        expect(todayTaskEmphasis({ priority, dueDate }, today))
          .toBe(important ? "important-urgent" : "urgent");
      }
      for (const dueDate of [far, null]) {
        expect(todayTaskEmphasis({ priority, dueDate }, today))
          .toBe(important ? "important" : low ? "low" : "neutral");
      }
    },
  );

  it("uses only the captured agenda date across differing browser and household timezones", () => {
    const householdLocalDate = "2026-08-25";
    expect(
      todayTaskEmphasis(
        { priority: 2, dueDate: "2026-08-27" },
        today,
      ),
    ).toBe("important-urgent");
    expect(
      todayTaskEmphasis(
        { priority: 2, dueDate: "2026-08-28" },
        today,
      ),
    ).toBe("important");
    expect(
      todayTaskEmphasis(
        { priority: 2, dueDate: "2026-08-28" },
        householdLocalDate,
      ),
    ).toBe("important-urgent");
  });
});
