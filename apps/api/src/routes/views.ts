import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { Graph } from "../domain/graph.js";
import { buildAgenda } from "../domain/agenda.js";
import { buildAgendaInterventionFocus } from "../domain/agendaInterventions.js";
import { buildWeekAgenda } from "../domain/weekAgenda.js";
import { buildWaitingEntries } from "../domain/waiting.js";
import { createAgendaSelection } from "../domain/agendaSelection.js";
import { getMemberOrThrow } from "../domain/members.js";
import { AppError } from "../errors.js";
import { validationDetails } from "../validation.js";
import { isTaskInWorkingSystem } from "../domain/workEligibility.js";
import { buildReviewItems } from "../domain/reviewItems.js";
import {
  contextAvailabilityForHousehold,
  contextAvailabilityForMember,
} from "../integrations/homeAssistant.js";
import { calendarDateForInstant, DEFAULT_HOUSEHOLD_TIMEZONE } from "@machbar/shared";

function householdTimezone(db: Db): string {
  return (
    db
      .select({ value: schema.householdSettings.value })
      .from(schema.householdSettings)
      .where(eq(schema.householdSettings.key, "timezone"))
      .get()?.value ?? DEFAULT_HOUSEHOLD_TIMEZONE
  );
}

const agendaQuerySchema = z.object({
  memberId: z.coerce.number().int().positive().optional(),
  scope: z.enum(["mine", "all", "work"]).optional(),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => {
      const [year, month, day] = value.split("-").map(Number);
      const parsed = new Date(Date.UTC(year!, month! - 1, day));
      return (
        parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month! - 1 &&
        parsed.getUTCDate() === day
      );
    }, "Invalid calendar date")
    .optional(),
});

const waitingQuerySchema = z.object({
  memberId: z.coerce.number().int().positive().optional(),
  scope: z.enum(["mine", "all", "work"]).optional(),
});

const weekQuerySchema = z.object({
  memberId: z.coerce.number().int().positive().optional(),
  scope: z.enum(["mine", "all", "work"]).optional(),
  start: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => {
      const [year, month, day] = value.split("-").map(Number);
      const parsed = new Date(Date.UTC(year!, month! - 1, day));
      return (
        parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month! - 1 &&
        parsed.getUTCDate() === day
      );
    }, "Invalid calendar date"),
  // `today` overrides the real wall-clock date used to clamp overdue
  // attention forward. Intended for tests; production clients omit it and
  // the server uses the actual current date.
  today: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

/**
 * Parses and validates the Today agenda query. `memberId` remains available
 * to local/development clients, while authenticated browsers use the session
 * member unless they explicitly request the read-only household scope.
 * Leaving both fields out preserves the endpoint's original unfiltered
 * response outside authenticated mode.
 */
function parseAgendaQuery(query: unknown): z.infer<typeof agendaQuerySchema> {
  const result = agendaQuerySchema.safeParse(query);
  if (!result.success) {
    throw AppError.badRequest(
      "agenda_query_invalid",
      "The agenda query parameters are invalid.",
      validationDetails(result.error),
    );
  }
  return result.data;
}

export function registerViewRoutes(app: FastifyInstance, db: Db) {
  const getTimezone = () => householdTimezone(db);
  app.get("/api/views/more-counts", async () => {
    // Deliberately household-only: Review has no scope toggle, so pass an
    // explicit (always-absent) viewer to keep every "work" item excluded
    // rather than defaulting to `Graph.load`'s unrestricted internal mode.
    const graph = Graph.load(db, undefined, undefined);
    return {
      review: buildReviewItems(graph, { householdTimezone: getTimezone() }).length,
    };
  });

  app.get("/api/review", async () => {
    return buildReviewItems(Graph.load(db, undefined, undefined), {
      householdTimezone: getTimezone(),
    });
  });

  app.get("/api/agenda/today", async (request) => {
    const {
      memberId: requestedMemberId,
      scope,
      date,
    } = parseAgendaQuery(request.query);
    const viewerMemberId =
      request.authMember?.id ?? requestedMemberId ?? request.activityActor?.id;
    if (scope === "work" && viewerMemberId === undefined) {
      throw AppError.badRequest(
        "agenda_query_invalid",
        "The work scope requires a known member.",
      );
    }
    const memberId = scope === "all" ? undefined : viewerMemberId;
    if (memberId !== undefined) {
      getMemberOrThrow(db, memberId);
    }
    const now = new Date().toISOString();
    const graph = Graph.load(db, now, viewerMemberId);
    const householdTimezone = getTimezone();
    const agendaScope: "mine" | "all" | "work" =
      scope === "work" ? "work" : memberId === undefined ? "all" : "mine";
    const today =
      date ?? calendarDateForInstant(now, householdTimezone) ?? now.slice(0, 10);
    return buildAgenda(graph, {
      now,
      memberId,
      today: date,
      scope: agendaScope,
      includeProjectDriverDeadlines: true,
      householdTimezone,
      interventions: buildAgendaInterventionFocus(db, {
        ...(memberId !== undefined ? { memberId } : {}),
        scope: agendaScope,
        today,
      }),
      contextAvailability: (task, target) =>
        target === "household"
          ? contextAvailabilityForHousehold(db, task.effectiveContexts)
          : contextAvailabilityForMember(db, task.effectiveContexts, target),
    });
  });

  app.get("/api/agenda/week", async (request) => {
    const result = weekQuerySchema.safeParse(request.query);
    if (!result.success) {
      throw AppError.badRequest(
        "agenda_query_invalid",
        "The agenda query parameters are invalid.",
        validationDetails(result.error),
      );
    }
    const { memberId: requestedMemberId, scope, start, today } = result.data;
    const viewerMemberId =
      request.authMember?.id ?? requestedMemberId ?? request.activityActor?.id;
    if (scope === "work" && viewerMemberId === undefined) {
      throw AppError.badRequest(
        "agenda_query_invalid",
        "The work scope requires a known member.",
      );
    }
    const memberId = scope === "all" ? undefined : viewerMemberId;
    if (memberId !== undefined) getMemberOrThrow(db, memberId);
    return buildWeekAgenda(Graph.load(db, start, viewerMemberId), {
      start,
      today,
      memberId,
      scope: scope === "work" ? "work" : memberId === undefined ? "all" : "mine",
      includeProjectDriverDeadlines: true,
      householdTimezone: getTimezone(),
      contextAvailability: (task, target) =>
        target === "household"
          ? contextAvailabilityForHousehold(db, task.effectiveContexts)
          : contextAvailabilityForMember(db, task.effectiveContexts, target),
    });
  });

  app.get("/api/inbox", async (request) => {
    const parsed = waitingQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw AppError.badRequest(
        "inbox_query_invalid",
        "The inbox query parameters are invalid.",
        validationDetails(parsed.error),
      );
    }
    const viewerMemberId =
      request.authMember?.id ??
      parsed.data.memberId ??
      request.activityActor?.id;
    if (parsed.data.scope === "work" && viewerMemberId === undefined) {
      throw AppError.badRequest(
        "inbox_query_invalid",
        "The work scope requires a known member.",
      );
    }
    const memberId = parsed.data.scope === "all" ? undefined : viewerMemberId;
    if (memberId !== undefined) getMemberOrThrow(db, memberId);
    const scope =
      parsed.data.scope === "work"
        ? "work"
        : memberId === undefined
          ? "all"
          : "mine";
    // Mine/Household/Work toggle, matching Today/Week/Waiting: a resolved
    // viewer sees their own household clarification items (captured or
    // explicitly requested again; or, in Work scope, only their own private
    // items). Unlike Review and
    // /more-counts (which have no scope selector at all and stay
    // unconditionally household-only, see their comments above), Inbox
    // needs a real viewer so a private work item is reachable by its own
    // owner instead of vanishing everywhere.
    const graph = Graph.load(db, undefined, viewerMemberId);
    const selection = createAgendaSelection(graph, { memberId, scope });
    const householdToday = calendarDateForInstant(
      new Date().toISOString(),
      householdTimezone(db),
    ) ?? new Date().toISOString().slice(0, 10);
    const projectStatusById = new Map(
      [...graph.projectsById.values()].map((project) => [
        project.id,
        project.status,
      ]),
    );
    const clarificationTasks = graph
      .allTasks()
      .filter(
        (task) =>
          task.kind === "action" &&
          (task.status === "captured" || task.needsClarification) &&
          task.status !== "done" &&
          task.status !== "cancelled" &&
          // "Später klären" is an explicit revisit, not a sheet dismissal.
          // It hides the item from this clarification queue until that time,
          // while leaving its lifecycle/agenda commitments untouched.
          !(task.clarificationRevisitDate && task.clarificationRevisitDate > householdToday) &&
          !(task.revisitAt && Date.parse(task.revisitAt) > Date.now()) &&
          ((!graph.isEffectivelyDeferred(task.id) &&
            isTaskInWorkingSystem(task, projectStatusById)) ||
            (task.clarificationRevisitDate !== null &&
              task.clarificationRevisitDate <= householdToday &&
              (task.projectId === null ||
                !["completed", "archived"].includes(
                  projectStatusById.get(task.projectId) ?? "",
                )))) &&
          selection.matchesScope(task) &&
          selection.matchesOwner(task),
      );
    const clarificationIds = new Set(clarificationTasks.map((task) => task.id));
    const cloneClarificationTask = (task: (typeof clarificationTasks)[number]): (typeof clarificationTasks)[number] => ({
      ...task,
      children: task.children
        .filter((child) => clarificationIds.has(child.id))
        .map(cloneClarificationTask),
    });

    return clarificationTasks
      .filter(
        (task) =>
          task.parentTaskId === null || !clarificationIds.has(task.parentTaskId),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(cloneClarificationTask);
  });

  app.get("/api/waiting", async (request) => {
    const parsed = waitingQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw AppError.badRequest(
        "waiting_query_invalid",
        "The waiting-list query parameters are invalid.",
        validationDetails(parsed.error),
      );
    }
    const viewerMemberId =
      request.authMember?.id ??
      parsed.data.memberId ??
      request.activityActor?.id;
    if (parsed.data.scope === "work" && viewerMemberId === undefined) {
      throw AppError.badRequest(
        "waiting_query_invalid",
        "The work scope requires a known member.",
      );
    }
    const memberId = parsed.data.scope === "all" ? undefined : viewerMemberId;
    if (memberId !== undefined) getMemberOrThrow(db, memberId);
    const scope =
      parsed.data.scope === "work"
        ? "work"
        : memberId === undefined
          ? "all"
          : "mine";
    return buildWaitingEntries(Graph.load(db, undefined, viewerMemberId), {
      memberId,
      scope,
      contextAvailability: (task, target) =>
        target === "household"
          ? contextAvailabilityForHousehold(db, task.effectiveContexts)
          : contextAvailabilityForMember(db, task.effectiveContexts, target),
    });
  });

  // Besprechen is a quiet shared nomination, not a workflow/review signal.
  // Resolve visibility only from authenticated/request activity identity;
  // a query-string member id must never expose another member's private work.
  app.get("/api/discussion", async (request) => {
    const viewerMemberId = request.authMember?.id ?? request.activityActor?.id;
    const graph = Graph.load(db, undefined, viewerMemberId);
    const tasks = graph.allTasks().filter((task) => task.discussionRequested);
    const taskIds = new Set(tasks.map((task) => task.id));
    const cloneTask = (task: (typeof tasks)[number]): (typeof tasks)[number] => ({
      ...task,
      children: task.children.filter((child) => taskIds.has(child.id)).map(cloneTask),
    });
    const projects = [...graph.projectsById.values()]
      .filter((project) => project.discussionRequested)
      .sort((a, b) => a.title.localeCompare(b.title));
    return {
      tasks: tasks
        .filter((task) => task.parentTaskId === null || !taskIds.has(task.parentTaskId))
        .sort((a, b) => a.title.localeCompare(b.title))
        .map(cloneTask),
      projects,
    };
  });
}
