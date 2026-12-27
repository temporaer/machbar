import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import type { Agenda, ProjectAgendaEntry, Task } from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { buildAgenda } from "../domain/agenda.js";
import { createAgendaSelection } from "../domain/agendaSelection.js";
import { addCalendarDays } from "../domain/calendarDate.js";
import { householdToday, householdTimezone } from "../domain/householdCalendar.js";
import { Graph } from "../domain/graph.js";
import { listResponsibilityHandoffs } from "../domain/responsibilityHandoffs.js";
import { reconcileStalePendingResponsibilityHandoffs } from "../repo/responsibilityHandoffRepo.js";

export const INACTIVE_FOREGROUND_THRESHOLD_MS = 24 * 60 * 60 * 1000;
export const NEAR_DEADLINE_DAYS = 3;

type AttentionCategory =
  | "overdue"
  | "today"
  | "overdueProject"
  | "todayProject"
  | "important"
  | "incoming"
  | "declined";

export interface CriticalAttentionCounts {
  overdue: number;
  today: number;
  overdueProject: number;
  todayProject: number;
  important: number;
  incoming: number;
  declined: number;
}

export interface AttentionEntry {
  key: string;
  category: AttentionCategory;
  workItemId: number;
}

function isInactive(db: Db, memberId: number, now: Date): boolean {
  const presence = db.select().from(schema.memberForegroundPresence)
    .where(eq(schema.memberForegroundPresence.memberId, memberId)).get();
  return presence !== undefined &&
    Date.parse(presence.lastForegroundAt) <= now.getTime() - INACTIVE_FOREGROUND_THRESHOLD_MS;
}

function agendaTasks(
  db: Db,
  memberId: number,
  now: Date,
): {
  overdue: Task[];
  dueToday: Task[];
  dueSoon: Task[];
  projects: ProjectAgendaEntry[];
} {
  const nowIso = now.toISOString();
  const timezone = householdTimezone(db);
  const today = householdToday(db, now);
  const graph = Graph.load(db, today, memberId, nowIso);
  const agendas: Agenda[] = (["mine", "work"] as const).map((scope) =>
    buildAgenda(graph, {
      now: nowIso,
      today,
      memberId,
      scope,
      householdTimezone: timezone,
      dueSoonDays: NEAR_DEADLINE_DAYS,
    }),
  );
  const merge = (section: "overdue" | "dueToday" | "dueSoon") =>
    [...new Map(agendas.flatMap((agenda) => agenda[section]).map((task) => [task.id, task])).values()];
  const selections = (["mine", "work"] as const).map((scope) =>
    createAgendaSelection(graph, { now: nowIso, executionDate: today, memberId, scope, householdTimezone: timezone }),
  );
  return {
    overdue: merge("overdue"),
    dueToday: merge("dueToday"),
    dueSoon: graph.allTasks().filter((task) =>
      task.dueDate !== null && task.dueDate > today &&
      task.dueDate <= addCalendarDays(today, NEAR_DEADLINE_DAYS) &&
      selections.some((selection) => selection.isDeadlineAttentionTask(task)),
    ),
    projects: [...new Map(agendas.flatMap((agenda) => agenda.projects)
      .map((entry) => [entry.project.id, entry])).values()],
  };
}

function liveAttentionEntries(db: Db, memberId: number, now: Date): AttentionEntry[] {
  const entries = new Map<string, AttentionEntry>();
  const inactive = isInactive(db, memberId, now);

  if (inactive) {
    const tasks = agendaTasks(db, memberId, now);
    for (const task of tasks.overdue) {
      if (task.dueDate) {
        const key = `task:${task.id}:${task.dueDate}:overdue`;
        entries.set(key, { key, category: "overdue", workItemId: task.id });
      }
    }
    for (const task of tasks.dueToday) {
      if (task.dueDate) {
        const key = `task:${task.id}:${task.dueDate}:today`;
        entries.set(key, { key, category: "today", workItemId: task.id });
      }
    }
    for (const task of tasks.dueSoon) {
      if (task.priority === 1 || task.priority === 2) {
        const key = `task:${task.id}:${task.dueDate}:important`;
        entries.set(key, { key, category: "important", workItemId: task.id });
      }
    }
    for (const project of tasks.projects) {
      if (project.attentionBucket !== "overdue" && project.attentionBucket !== "dueToday") continue;
      const urgency = project.attentionBucket === "overdue" ? "overdue" : "today";
      const category = urgency === "overdue" ? "overdueProject" : "todayProject";
      const key = `project:${project.project.id}:${project.project.dueDate}:${urgency}`;
      entries.set(key, { key, category, workItemId: project.project.id });
    }

    for (const handoff of listResponsibilityHandoffs(db, { actorMemberId: memberId })) {
      if (handoff.needsAttention && handoff.status === "declined") {
        const key = `declined:${handoff.id}`;
        entries.set(key, { key, category: "declined", workItemId: handoff.workItemId });
      }
    }
  }

  reconcileStalePendingResponsibilityHandoffs(db);
  const handoffCutoff = new Date(now.getTime() - INACTIVE_FOREGROUND_THRESHOLD_MS).toISOString();
  const pending = db.select({
    id: schema.responsibilityHandoffs.id,
    workItemId: schema.responsibilityHandoffs.workItemId,
    overduePushCoveredAt: schema.responsibilityHandoffs.overduePushCoveredAt,
  }).from(schema.responsibilityHandoffs).where(and(
    eq(schema.responsibilityHandoffs.recipientMemberId, memberId),
    eq(schema.responsibilityHandoffs.status, "pending"),
    lt(schema.responsibilityHandoffs.requestedAt, handoffCutoff),
  )).all();
  for (const handoff of pending) {
    const key = `incoming:${handoff.id}`;
    entries.set(key, { key, category: "incoming", workItemId: handoff.workItemId });
  }

  return [...entries.values()];
}

export function liveAttentionMap(db: Db, memberId: number, now: Date): Map<string, AttentionEntry> {
  return new Map(liveAttentionEntries(db, memberId, now).map((entry) => [entry.key, entry]));
}

export function countsFor(entries: readonly AttentionEntry[]): CriticalAttentionCounts {
  const distinct = new Map(entries.map((entry) => [entry.key, entry]));
  const priority: Record<AttentionCategory, number> = {
    declined: 0, incoming: 1, overdue: 2, overdueProject: 2,
    today: 3, todayProject: 3, important: 4,
  };
  const byItem = new Map<number, AttentionEntry>();
  for (const entry of distinct.values()) {
    const previous = byItem.get(entry.workItemId);
    if (!previous || priority[entry.category] < priority[previous.category]) {
      byItem.set(entry.workItemId, entry);
    }
  }
  return [...byItem.values()].reduce<CriticalAttentionCounts>((counts, entry) => {
    counts[entry.category] += 1;
    return counts;
  }, {
    overdue: 0,
    today: 0,
    overdueProject: 0,
    todayProject: 0,
    important: 0,
    incoming: 0,
    declined: 0,
  });
}

/** Enqueue one privacy-safe aggregate for newly eligible inactive attention. */
export function enqueueCriticalAttention(db: Db, now = new Date()): number {
  reconcileStalePendingResponsibilityHandoffs(db);
  const recipientIds = [...new Set(db.select({ memberId: schema.pushSubscriptions.memberId })
    .from(schema.pushSubscriptions).all().map((row) => row.memberId))];
  let queued = 0;

  for (const memberId of recipientIds) {
    db.transaction((tx) => {
      const txDb = tx as unknown as Db;
      const entries = liveAttentionEntries(txDb, memberId, now);
      const fallbackEntries = entries.filter((entry) => entry.category !== "incoming");
      if (!fallbackEntries.length) return;
      const uncoveredIncomingIds = new Set(txDb.select({
        id: schema.responsibilityHandoffs.id,
      }).from(schema.responsibilityHandoffs).where(and(
        eq(schema.responsibilityHandoffs.recipientMemberId, memberId),
        eq(schema.responsibilityHandoffs.status, "pending"),
        isNull(schema.responsibilityHandoffs.overduePushCoveredAt),
      )).all().map((row) => row.id));
      const enqueueEntries = entries.filter((entry) =>
        entry.category !== "incoming" ||
        uncoveredIncomingIds.has(Number(entry.key.split(":")[1])),
      );

      const previousCoverage = new Set(txDb.select({
        coverageKey: schema.criticalAttentionCoverage.coverageKey,
      }).from(schema.criticalAttentionCoverage)
        .where(eq(schema.criticalAttentionCoverage.memberId, memberId)).all()
        .map((row) => row.coverageKey));
      const newlyEligible = enqueueEntries.filter((entry) => !previousCoverage.has(entry.key));
      if (!newlyEligible.some((entry) => entry.category !== "incoming")) return;

      const keys = newlyEligible.map((entry) => entry.key).sort();
      const pendingHandoffIds = newlyEligible
        .filter((entry) => entry.category === "incoming")
        .map((entry) => Number(entry.key.split(":")[1]));
      const sourceKey = `critical-attention:${memberId}:${keys.join("|")}`;
      const counts = countsFor(newlyEligible);
      const event = tx.insert(schema.notificationEvents).values({
        kind: "critical_attention_batch",
        recipientMemberId: memberId,
        actorMemberId: null,
        entityType: "task",
        entityId: newlyEligible[0]!.workItemId,
        entityTitle: JSON.stringify(counts),
        sourceKey,
      }).onConflictDoNothing().returning({ id: schema.notificationEvents.id }).get();
      if (!event) return;

      tx.insert(schema.criticalAttentionCoverage).values(keys.map((coverageKey) => ({
        memberId,
        coverageKey,
        notificationEventId: event.id,
        coveredAt: now.toISOString(),
      }))).run();
      if (pendingHandoffIds.length) {
        txDb.update(schema.responsibilityHandoffs)
          .set({ overduePushCoveredAt: now.toISOString() })
          .where(and(
            inArray(schema.responsibilityHandoffs.id, pendingHandoffIds),
            eq(schema.responsibilityHandoffs.status, "pending"),
            isNull(schema.responsibilityHandoffs.overduePushCoveredAt),
          )).run();
      }
      queued += 1;
    });
  }
  return queued;
}

/** Revalidates the event's covered facts before dispatch and on each retry. */
export function criticalAttentionBatchEntries(
  db: Db,
  event: typeof schema.notificationEvents.$inferSelect,
  now = new Date(),
  liveEntries: ReadonlyMap<string, AttentionEntry> = liveAttentionMap(db, event.recipientMemberId, now),
): AttentionEntry[] {
  const covered = db.select({
    coverageKey: schema.criticalAttentionCoverage.coverageKey,
  }).from(schema.criticalAttentionCoverage).where(and(
    eq(schema.criticalAttentionCoverage.memberId, event.recipientMemberId),
    eq(schema.criticalAttentionCoverage.notificationEventId, event.id),
  )).all();
  if (!covered.length) return [];
  const stillEligible = covered
    .map((row) => liveEntries.get(row.coverageKey))
    .filter((entry): entry is AttentionEntry => entry !== undefined);
  return stillEligible;
}
