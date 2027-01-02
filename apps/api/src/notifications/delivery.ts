import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type {
  PushNotificationAction,
  PushNotificationPayload,
} from "@machbar/shared";
import webpush from "web-push";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import type { VapidConfig } from "../env.js";
import {
  CONTEXT_OPPORTUNITY_TTL_MS,
  contextOpportunityIsCurrent,
} from "../integrations/homeAssistant.js";
import { hasOpenDescendants, pendingResponsibilityHandoffBatchEntries } from "./outbox.js";
import { notificationCatalog } from "./locales.js";
import {
  countsFor,
  criticalAttentionBatchEntries,
  liveAttentionMap,
  type AttentionEntry,
} from "./criticalAttention.js";

export interface PushSendOptions {
  /** Web Push TTL in seconds — how long the push service should retain an
   * undelivered notification for the browser to pick up. Applied to real
   * notification events (see `dispatchNotificationEvents`), not the
   * interactive test-push send in `routes/push.ts`. */
  ttl?: number;
}

export interface PushTransport {
  send(
    subscription: webpush.PushSubscription,
    payload: string,
    options?: PushSendOptions,
  ): Promise<void>;
}

export interface PushLogger {
  error(message: string, context?: Record<string, unknown>): void;
}

/** Durable notifications may be retained by the push service for a week. */
const NOTIFICATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function createWebPushTransport(config: VapidConfig): PushTransport {
  webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
  return {
    async send(subscription, payload, options) {
      await webpush.sendNotification(
        subscription,
        payload,
        options?.ttl !== undefined ? { TTL: options.ttl } : undefined,
      );
    },
  };
}

function tagFor(
  event: typeof schema.notificationEvents.$inferSelect,
): string {
  if (event.kind === "task_reminder") {
    return event.sourceKey;
  }
  if (event.kind === "context_entered") {
    return `member:${event.recipientMemberId}:task:${event.entityId}:context`;
  }
  if (event.kind === "responsibility_handoff_batch") {
    return `responsibility-handoff:${event.recipientMemberId}`;
  }
  if (event.kind === "critical_attention_batch") {
    return `critical-attention:${event.recipientMemberId}`;
  }
  return `${event.entityType}:${event.entityId}:assigned`;
}

export function buildNotificationPayload(
  db: Db,
  event: typeof schema.notificationEvents.$inferSelect,
  locale: typeof schema.pushSubscriptions.$inferSelect.locale,
): PushNotificationPayload {
  const catalog = notificationCatalog(locale);
  const copy = catalog.notifications[event.kind];
  const actorName =
    event.actorMemberId === null
      ? null
      : (db
          .select({ name: schema.members.name })
          .from(schema.members)
          .where(eq(schema.members.id, event.actorMemberId))
          .get()?.name ?? null);
  const actionKinds: PushNotificationAction[] = ["open"];
  let taskRevision: number | undefined;
  let recurringTask: boolean | undefined;

  if (event.kind === "task_reminder") {
    const task = db
      .select({
        id: schema.workItems.id,
        revision: schema.workItems.revision,
        repeatAfterDays: schema.workItems.repeatAfterDays,
        status: schema.workItems.status,
        taskKind: schema.workItems.taskKind,
      })
      .from(schema.workItems)
      .where(and(eq(schema.workItems.id, event.entityId), eq(schema.workItems.role, "task")))
      .get();
    if (
      task &&
      (task.taskKind === null || task.taskKind === "action") &&
      task.status !== "done" &&
      task.status !== "cancelled" &&
      task.repeatAfterDays === null &&
      !hasOpenDescendants(db, task.id)
    ) {
      actionKinds.unshift("complete");
      taskRevision = task.revision;
      recurringTask = false;
    }
  } else if (event.kind === "task_assigned") {
    const task = db
      .select({
        revision: schema.workItems.revision,
        repeatAfterDays: schema.workItems.repeatAfterDays,
      })
      .from(schema.workItems)
      .where(and(eq(schema.workItems.id, event.entityId), eq(schema.workItems.role, "task")))
      .get();
    if (task) {
      taskRevision = task.revision;
      recurringTask = task.repeatAfterDays !== null;
      if (!recurringTask) actionKinds.unshift("today");
    }
  }

  const common = {
    version: 1,
    title: copy.title,
    body: copy.body(actorName, event.entityTitle),
    tag: tagFor(event),
    recipientMemberId: event.recipientMemberId,
    actions: actionKinds.map((action) => ({
      action,
      title: catalog.actions[action],
    })),
    ...(taskRevision !== undefined ? { taskRevision } : {}),
    ...(recurringTask !== undefined ? { recurringTask } : {}),
  } as const;
  if (event.kind === "context_entered") {
    return {
      ...common,
      kind: event.kind,
      entity: { type: "task", id: event.entityId },
      context: {
        episodeId: event.id,
        expiresAt: new Date(Date.parse(event.createdAt) + CONTEXT_OPPORTUNITY_TTL_MS).toISOString(),
      },
    };
  }
  return {
    ...common,
    kind: event.kind,
    entity: event.kind === "responsibility_handoff_batch" || event.kind === "critical_attention_batch"
      ? null
      : { type: event.entityType, id: event.entityId },
  };
}

export function buildTestNotificationPayload(
  recipientMemberId: number,
  locale: typeof schema.pushSubscriptions.$inferSelect.locale,
): PushNotificationPayload {
  const copy = notificationCatalog(locale).test;
  return {
    version: 1,
    kind: "test",
    title: copy.title,
    body: copy.body,
    tag: "machbar-push-test",
    entity: null,
    recipientMemberId,
    actions: [],
  };
}

export function webPushStatusCode(error: unknown): number | null {
  if (
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    typeof error.statusCode === "number"
  ) {
    return error.statusCode;
  }
  return null;
}

async function dispatchAttentionGroup(
  db: Db,
  recipientMemberId: number,
  transport: PushTransport,
  logger: PushLogger,
  now: Date,
): Promise<void> {
  // Coalescing is recipient-wide: two compatible pending rows must form one
  // push and preserve their per-device receipts, even if one row is beyond
  // the outer dispatch limit. Bounding this query per row would break the
  // no-duplicate coalescing contract.
  const events = db.select().from(schema.notificationEvents).where(and(
    eq(schema.notificationEvents.recipientMemberId, recipientMemberId),
    isNull(schema.notificationEvents.processedAt),
    inArray(schema.notificationEvents.kind, ["critical_attention_batch", "responsibility_handoff_batch"]),
  )).orderBy(asc(schema.notificationEvents.id)).all();
  const subscriptions = db.select().from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.memberId, recipientMemberId)).all();
  const hasCriticalEvents = events.some((event) => event.kind === "critical_attention_batch");
  let liveEntries = hasCriticalEvents
    ? liveAttentionMap(db, recipientMemberId, now)
    : null;
  let handoffEntries = new Map<string, AttentionEntry[]>();
  const entriesFor = (event: typeof events[number], currentLiveEntries: Map<string, AttentionEntry> | null): AttentionEntry[] => {
    if (event.kind === "critical_attention_batch") {
      return criticalAttentionBatchEntries(db, event, now, currentLiveEntries ?? liveAttentionMap(db, recipientMemberId, now));
    }
    if (!handoffEntries.has(event.sourceKey)) {
      handoffEntries.set(event.sourceKey, pendingResponsibilityHandoffBatchEntries(db, recipientMemberId, event.sourceKey)
        .map((handoff) => ({ key: `incoming:${handoff.id}`, category: "incoming", workItemId: handoff.workItemId })));
    }
    return handoffEntries.get(event.sourceKey)!;
  };

  for (const subscription of subscriptions) {
    const current = db.select().from(schema.pushSubscriptions).where(and(
      eq(schema.pushSubscriptions.id, subscription.id),
      eq(schema.pushSubscriptions.memberId, recipientMemberId),
    )).get();
    if (!current) continue;
    const delivered = new Set(db.select({ eventId: schema.notificationDeliveries.notificationEventId })
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.pushSubscriptionId, current.id)).all().map((row) => row.eventId));
    const participants = events.filter((event) => !delivered.has(event.id))
      .map((event) => ({ event, entries: entriesFor(event, liveEntries) }))
      .filter((item) => item.entries.length > 0);
    if (!participants.length) continue;
    const entries = participants.flatMap((item) => item.entries);
    const first = participants[0]!.event;
    const onlyHandoffs = participants.every((item) => item.event.kind === "responsibility_handoff_batch");
    const deliveryEvent = onlyHandoffs
      ? { ...first, kind: "responsibility_handoff_batch" as const, entityTitle: String(new Set(entries.map((entry) => entry.key)).size) }
      : { ...first, kind: "critical_attention_batch" as const, entityTitle: JSON.stringify(countsFor(entries)) };
    try {
      await transport.send(
        { endpoint: current.endpoint, keys: { p256dh: current.p256dh, auth: current.auth } },
        JSON.stringify(buildNotificationPayload(db, deliveryEvent, current.locale)),
        { ttl: NOTIFICATION_TTL_SECONDS },
      );
      db.transaction((tx) => {
        for (const { event } of participants) {
          tx.insert(schema.notificationDeliveries).values({
            notificationEventId: event.id,
            pushSubscriptionId: current.id,
            deliveredAt: now.toISOString(),
          }).onConflictDoNothing().run();
        }
      });
    } catch (error) {
      const code = webPushStatusCode(error);
      if (code === 404 || code === 410) {
        db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, current.id)).run();
      } else {
        logger.error("Web Push delivery failed.", { notificationEventId: first.id, subscriptionId: current.id, error });
      }
    }
    if (hasCriticalEvents) {
      liveEntries = liveAttentionMap(db, recipientMemberId, now);
    }
    handoffEntries.clear();
  }
  handoffEntries.clear();
  for (const event of events) {
    const live = entriesFor(event, liveEntries);
    const remaining = db.select({ id: schema.pushSubscriptions.id }).from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.memberId, recipientMemberId)).all();
    const delivered = new Set(db.select({ id: schema.notificationDeliveries.pushSubscriptionId })
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.notificationEventId, event.id)).all().map((row) => row.id));
    if (!live.length || remaining.every((subscription) => delivered.has(subscription.id))) {
      db.update(schema.notificationEvents).set({ processedAt: now.toISOString() })
        .where(and(eq(schema.notificationEvents.id, event.id), isNull(schema.notificationEvents.processedAt))).run();
    }
  }
}

export async function dispatchNotificationEvents(
  db: Db,
  transport: PushTransport,
  logger: PushLogger,
  now = new Date(),
  limit = 50,
): Promise<number> {
  const startedAt = performance.now();
  const currentTime = () => now.getTime() + Math.max(0, performance.now() - startedAt);
  const events = db
    .select()
    .from(schema.notificationEvents)
    .where(isNull(schema.notificationEvents.processedAt))
    .orderBy(asc(schema.notificationEvents.id))
    .limit(limit)
    .all();

  const dispatchedAttentionRecipients = new Set<number>();
  for (const event of events) {
    const contextDeadline = event.kind === "context_entered"
      ? Date.parse(event.createdAt) + CONTEXT_OPPORTUNITY_TTL_MS
      : null;
    if (event.kind === "responsibility_handoff_batch" || event.kind === "critical_attention_batch") {
      if (!dispatchedAttentionRecipients.has(event.recipientMemberId)) {
        dispatchedAttentionRecipients.add(event.recipientMemberId);
        await dispatchAttentionGroup(db, event.recipientMemberId, transport, logger, now);
      }
      continue;
    }
    let deliveryEvent = event;
    if (event.kind === "project_assigned" || event.kind === "task_assigned") {
      db.update(schema.notificationEvents)
        .set({ processedAt: now.toISOString() })
        .where(eq(schema.notificationEvents.id, event.id))
        .run();
      continue;
    }
    if (event.kind === "task_reminder") {
      const task = db
        .select({
          status: schema.workItems.status,
          taskKind: schema.workItems.taskKind,
        })
        .from(schema.workItems)
        .where(
          and(
            eq(schema.workItems.id, event.entityId),
            eq(schema.workItems.role, "task"),
          ),
        )
        .get();
      // The task became done/cancelled (or was deleted) after this
      // reminder was enqueued: the reminder is intentionally moot, not a
      // delivery failure, so mark it processed without sending or
      // retrying.
      if (
        !task ||
        (task.taskKind !== null && task.taskKind !== "action") ||
        task.status === "done" ||
        task.status === "cancelled"
      ) {
        db.update(schema.notificationEvents)
          .set({ processedAt: now.toISOString() })
          .where(eq(schema.notificationEvents.id, event.id))
          .run();
        continue;
      }
    }
    const preferences = deliveryEvent.kind === "context_entered"
      ? undefined
      : db
          .select()
          .from(schema.pushNotificationPreferences)
          .where(
            eq(
              schema.pushNotificationPreferences.memberId,
              deliveryEvent.recipientMemberId,
            ),
          )
          .get();
    const disabled =
      (deliveryEvent.kind === "task_reminder" &&
        preferences?.taskReminder === false) ||
      (deliveryEvent.kind === "context_entered" &&
        preferences?.contextEntered === false);
    // The recipient opted out: also not a delivery failure, so mark
    // processed immediately rather than retrying.
    if (disabled) {
      db.update(schema.notificationEvents)
        .set({ processedAt: now.toISOString() })
        .where(eq(schema.notificationEvents.id, event.id))
        .run();
      continue;
    }
    if (
      contextDeadline !== null &&
      !contextOpportunityIsCurrent(
        db,
        event.id,
        new Date(currentTime()),
      )
    ) {
      continue;
    }
    const subscriptions = db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.memberId, deliveryEvent.recipientMemberId))
      .all();
    const receipts = contextDeadline === null
      ? db.select({ subscriptionId: schema.notificationDeliveries.pushSubscriptionId })
        .from(schema.notificationDeliveries)
        .where(eq(schema.notificationDeliveries.notificationEventId, event.id)).all()
      : db.select({ subscriptionId: schema.contextNotificationDeliveries.pushSubscriptionId })
        .from(schema.contextNotificationDeliveries)
        .where(eq(schema.contextNotificationDeliveries.notificationEventId, event.id)).all();
    const alreadyDelivered = new Set(receipts.map((row) => row.subscriptionId));
    let hadTransientFailure = false;
    let contextExpired = false;
    let contextRetired = false;
    for (const subscription of subscriptions) {
      // Idempotent retry: a subscription that already has a delivery
      // record succeeded on a prior pass and must not be sent to again,
      // even though the event as a whole is still pending because a
      // different subscription is still failing.
      if (alreadyDelivered.has(subscription.id)) continue;
      let activeSubscription = subscription;
      if (contextDeadline !== null) {
        if (!contextOpportunityIsCurrent(
          db,
          event.id,
          new Date(currentTime()),
        )) {
          contextRetired = true;
          break;
        }
        const currentSubscription = db.select()
          .from(schema.pushSubscriptions)
          .where(eq(schema.pushSubscriptions.id, subscription.id))
          .get();
        if (
          !currentSubscription ||
          currentSubscription.memberId !== deliveryEvent.recipientMemberId ||
          event.id <= currentSubscription.contextEventCutoff
        ) {
          continue;
        }
        activeSubscription = currentSubscription;
        const currentPreferences = db.select()
          .from(schema.pushNotificationPreferences)
          .where(eq(
            schema.pushNotificationPreferences.memberId,
            deliveryEvent.recipientMemberId,
          ))
          .get();
        if (currentPreferences?.contextEntered === false) continue;
      }
      const remainingMs = contextDeadline === null ? null : contextDeadline - currentTime();
      if (remainingMs !== null && !(remainingMs > 0)) {
        contextExpired = true;
        contextOpportunityIsCurrent(db, event.id, new Date(currentTime()));
        break;
      }
      const ttl = remainingMs === null
        ? NOTIFICATION_TTL_SECONDS
        : Math.min(
            CONTEXT_OPPORTUNITY_TTL_MS / 1000,
            Math.floor(remainingMs / 1000),
          );
      const payload = buildNotificationPayload(db, deliveryEvent, activeSubscription.locale);
      try {
        await transport.send(
          {
            endpoint: activeSubscription.endpoint,
            keys: {
              p256dh: activeSubscription.p256dh,
              auth: activeSubscription.auth,
            },
          },
          JSON.stringify(payload),
          { ttl },
        );
        if (contextDeadline !== null) {
          if (db.select({ id: schema.notificationEvents.id }).from(schema.notificationEvents)
            .where(eq(schema.notificationEvents.id, event.id)).get()) {
            db.insert(schema.contextNotificationDeliveries)
              .values({
                notificationEventId: event.id,
                pushSubscriptionId: subscription.id,
                deliveredAt: now.toISOString(),
              })
              .onConflictDoNothing({
                target: [
                  schema.contextNotificationDeliveries.notificationEventId,
                  schema.contextNotificationDeliveries.pushSubscriptionId,
                ],
              }).run();
          }
        } else db.insert(schema.notificationDeliveries)
          .values({
            notificationEventId: event.id,
            pushSubscriptionId: subscription.id,
            deliveredAt: now.toISOString(),
          })
          .onConflictDoNothing({
            target: [
              schema.notificationDeliveries.notificationEventId,
              schema.notificationDeliveries.pushSubscriptionId,
            ],
          })
          .run();
      } catch (error) {
        if (contextDeadline !== null) {
          const currentBinding = db.select({ id: schema.pushSubscriptions.id })
            .from(schema.pushSubscriptions)
            .where(and(
              eq(schema.pushSubscriptions.id, subscription.id),
              eq(schema.pushSubscriptions.memberId, deliveryEvent.recipientMemberId),
              eq(schema.pushSubscriptions.contextEventCutoff, activeSubscription.contextEventCutoff),
            )).get();
          if (!currentBinding || !contextOpportunityIsCurrent(db, event.id, new Date(currentTime()))) {
            continue;
          }
        }
        const code = webPushStatusCode(error);
        if (code === 404 || code === 410) {
          // Permanently resolved: the subscription is gone, so there is
          // nothing left to retry for it.
          db.delete(schema.pushSubscriptions)
            .where(contextDeadline === null
              ? eq(schema.pushSubscriptions.id, subscription.id)
              : and(
                  eq(schema.pushSubscriptions.id, subscription.id),
                  eq(
                    schema.pushSubscriptions.memberId,
                    deliveryEvent.recipientMemberId,
                  ),
                  eq(schema.pushSubscriptions.endpoint, activeSubscription.endpoint),
                  eq(schema.pushSubscriptions.p256dh, activeSubscription.p256dh),
                  eq(schema.pushSubscriptions.auth, activeSubscription.auth),
                  eq(schema.pushSubscriptions.contextEventCutoff, activeSubscription.contextEventCutoff),
                ))
            .run();
        } else {
          // Transient/network/5xx failure: leave the event unprocessed so
          // a later runner pass retries this subscription (and only this
          // one — see the `alreadyDelivered` check above).
          hadTransientFailure = true;
          logger.error("Web Push delivery failed.", {
            notificationEventId: event.id,
            subscriptionId: subscription.id,
            error,
          });
        }
      }
    }
    if (contextDeadline !== null && !(contextDeadline > currentTime())) {
      contextExpired = true;
      contextOpportunityIsCurrent(db, event.id, new Date(currentTime()));
    }
    if (contextExpired || contextRetired) continue;
    if (!hadTransientFailure) {
      db.update(schema.notificationEvents)
        .set({ processedAt: now.toISOString() })
        .where(contextDeadline === null
          ? eq(schema.notificationEvents.id, event.id)
          : and(eq(schema.notificationEvents.id, event.id), isNull(schema.notificationEvents.processedAt)))
        .run();
    }
  }
  return events.length;
}
