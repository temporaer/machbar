import type { Task } from "@machbar/shared";
import { addIsoCalendarDays } from "./naturalDate";

/**
 * Presentation-only emphasis for compiled Today rows. Ordinary task and
 * project views keep their existing status/classification styling.
 */
export type AttentionTone =
  | "planned"
  | "missed-plan"
  | "overdue"
  | "due-today"
  | "due-soon"
  | "revisit"
  | "available";

export type TodayTaskEmphasis =
  | "important-urgent"
  | "urgent"
  | "important"
  | "low"
  | "neutral";

export function todayTaskEmphasis(
  task: Pick<Task, "priority" | "dueDate">,
  agendaDate: string | undefined,
): TodayTaskEmphasis {
  const urgent = Boolean(
    task.dueDate &&
      agendaDate &&
      task.dueDate <= addIsoCalendarDays(agendaDate, 3),
  );
  const important = task.priority !== null && task.priority <= 2;

  if (urgent && important) return "important-urgent";
  if (urgent) return "urgent";
  if (important) return "important";
  if (task.priority === 4 || task.priority === 5) return "low";
  return "neutral";
}
