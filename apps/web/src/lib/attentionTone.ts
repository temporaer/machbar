import { calendarDateForInstant, type Task } from "@machbar/shared";
import { addIsoCalendarDays } from "./naturalDate";

/**
 * Presentation-only emphasis for compiled Today rows. Ordinary task and
 * project views keep their existing status/classification styling.
 */
export type AttentionTone =
  | "planned"
  | "overdue"
  | "due-today"
  | "due-soon"
  | "revisit"
  | "available";

export type TodayTaskEmphasis =
  | "important-urgent"
  | "urgent"
  | "important"
  | "neutral";

export function todayTaskEmphasis(
  task: Pick<Task, "priority" | "dueDate">,
  timezone: string,
  now = new Date(),
): TodayTaskEmphasis {
  const today = calendarDateForInstant(now.toISOString(), timezone);
  const urgent = Boolean(
    task.dueDate &&
      today &&
      task.dueDate <= addIsoCalendarDays(today, 3),
  );
  const important = task.priority !== null && task.priority <= 2;

  if (urgent && important) return "important-urgent";
  if (urgent) return "urgent";
  if (important) return "important";
  return "neutral";
}
