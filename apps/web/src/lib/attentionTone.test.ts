import { describe, expect, it } from "vitest";
import { calendarDateForInstant } from "@machbar/shared";
import { addIsoCalendarDays } from "./naturalDate";
import { todayTaskEmphasis } from "./attentionTone";

describe("todayTaskEmphasis", () => {
  const now = new Date("2026-08-25T00:30:00.000Z");
  const today = calendarDateForInstant(now.toISOString(), "Europe/Berlin")!;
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
    [4, null, "neutral"],
    [null, null, "neutral"],
  ] as const)(
    "classifies priority %s and deadline %s as %s",
    (priority, dueDate, expected) => {
      expect(
        todayTaskEmphasis({ priority, dueDate }, "Europe/Berlin", now),
      ).toBe(expected);
    },
  );

  it("uses the household calendar date at midnight boundaries", () => {
    const dueInThreeBerlinDays = addIsoCalendarDays(today, 3);

    expect(
      todayTaskEmphasis(
        { priority: 2, dueDate: dueInThreeBerlinDays },
        "Europe/Berlin",
        now,
      ),
    ).toBe("important-urgent");
    expect(
      todayTaskEmphasis(
        { priority: 2, dueDate: dueInThreeBerlinDays },
        "America/Los_Angeles",
        now,
      ),
    ).toBe("important");
  });
});
