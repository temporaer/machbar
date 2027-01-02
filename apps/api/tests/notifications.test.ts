import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import * as schema from "../src/db/schema.js";
import { createProject, updateProject } from "../src/domain/storyCrud.js";
import { activateProject } from "../src/domain/storyWorkflow.js";
import { createTask, updateTask } from "../src/domain/taskCrud.js";
import { createTaskStepBatchForTask } from "../src/domain/taskStepBatch.js";
import { householdToday } from "../src/domain/householdCalendar.js";
import { addDependency, followUpExternalWait, removeDependency, resolveExternalWait, upsertExternalWait } from "../src/domain/taskCapabilities.js";
import { syncExternalTask } from "../src/domain/externalTaskSync.js";
import { offerResponsibility, resolveResponsibilityHandoff } from "../src/domain/responsibilityHandoffs.js";
import {
  buildNotificationPayload,
  dispatchNotificationEvents,
  type PushTransport,
} from "../src/notifications/delivery.js";
import {
  enqueueDueReminders,
  enqueueNotification,
  hasOpenDescendants,
} from "../src/notifications/outbox.js";
import {
  enqueueCriticalAttention,
  INACTIVE_FOREGROUND_THRESHOLD_MS,
} from "../src/notifications/criticalAttention.js";
import { Graph } from "../src/domain/graph.js";
import { reconcileContextNotificationOpportunities } from "../src/integrations/homeAssistant.js";
import { createSession } from "../src/auth/repository.js";
import { SESSION_COOKIE } from "../src/auth/routes.js";
import { ChangeNotifier } from "../src/changeNotifier.js";
import {
  closeTestContext,
  createTestContext,
  type TestContext,
} from "./helpers.js";

function addMember(ctx: TestContext, name: string) {
  return ctx.handle.db
    .insert(schema.members)
    .values({ name, color: "#123456" })
    .returning()
    .get();
}

describe("notification runner", () => {
  it("retires an expired delivered context event on startup without altering history", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-31T12:10:00.000Z"));
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    const ctx = createTestContext({ pushTransport: { send } });
    try {
      const member = addMember(ctx, "Mira");
      const task = createTask(ctx.handle.db, { title: "Laden" });
      const subscription = ctx.handle.db.insert(schema.pushSubscriptions).values({
        endpoint: "https://push.example/history",
        memberId: member.id,
        p256dh: "key",
        auth: "auth",
        locale: "de",
      }).returning().get();
      const createdAt = "2026-12-31T12:00:00.000Z";
      const processedAt = "2026-12-31T12:01:00.000Z";
      const events = ctx.handle.db.insert(schema.notificationEvents).values([
        {
          kind: "context_entered",
          recipientMemberId: member.id,
          entityType: "task",
          entityId: task.id,
          entityTitle: task.title,
          sourceKey: "runner-context",
          createdAt,
          processedAt,
        },
        {
          kind: "task_reminder",
          recipientMemberId: member.id,
          entityType: "task",
          entityId: task.id,
          entityTitle: task.title,
          sourceKey: "runner-reminder",
          createdAt,
          processedAt,
        },
      ]).returning().all();
      const contextEvent = events[0]!;
      const durableEvent = events[1]!;
      const receipt = ctx.handle.db.insert(schema.contextNotificationDeliveries).values({
        notificationEventId: contextEvent.id,
        pushSubscriptionId: subscription.id,
        deliveredAt: processedAt,
      }).returning().get();

      await ctx.app.ready();

      expect(ctx.handle.db.select().from(schema.notificationEvents)
        .where(eq(schema.notificationEvents.id, contextEvent.id)).get()).toEqual({
          ...contextEvent,
          contextRetiredAt: "2026-12-31T12:10:00.000Z",
        });
      expect(ctx.handle.db.select().from(schema.notificationEvents)
        .where(eq(schema.notificationEvents.id, durableEvent.id)).get()).toEqual(durableEvent);
      expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([receipt]);
      expect(send).not.toHaveBeenCalled();
    } finally {
      await closeTestContext(ctx);
      vi.useRealTimers();
    }
  });
});

async function createLiveContextOpportunity(
  ctx: TestContext,
  memberId: number,
  beforeEntry?: (contextId: number) => void,
) {
  const post = (url: string, payload?: Record<string, unknown>, token?: string) =>
    ctx.app.inject({
      method: "POST",
      url,
      ...(payload === undefined ? {} : { payload }),
      ...(token ? { headers: { authorization: "Bearer " + token } } : {}),
    });
  const pairing = (await post("/api/integrations/home-assistant/pairing-code")).json();
  const paired = await post("/api/integrations/home-assistant/pair", {
    pairingCode: pairing.code,
    protocolVersion: 4,
  });
  const token = paired.json().token as string;
  const registrationId = "ca7a9cf4-b363-4f20-9db6-a1197cb10393";
  let sequence = 0;
  const snapshot = (state: "on" | "off", allowTransitionNotifications: boolean) => {
    const observedAt = new Date(Date.now() + sequence++).toISOString();
    return post(
      "/api/integrations/home-assistant/context",
      {
        protocolVersion: 4,
        observedAt,
        allowTransitionNotifications,
        contexts: [],
        people: [],
        booleanContexts: [{
          registrationId,
          name: "PV surplus",
          applicability: "household",
          personExternalId: null,
          notifyOnAvailable: true,
          active: true,
          state,
          observedAt,
        }],
        intake: {
          aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
          calendar: { entityId: null, state: "not_configured" },
        },
      },
      token,
    );
  };
  expect((await snapshot("off", false)).statusCode).toBe(204);
  const context = ctx.handle.db.select().from(schema.physicalContexts)
    .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationId}`))
    .get();
  if (!context) throw new Error("Expected the accepted Boolean context.");
  const task = createTask(ctx.handle.db, {
    title: "Laden starten",
    status: "actionable",
    ownerMemberId: memberId,
    ownerInheritanceMode: "explicit",
    contextIds: [context.id],
    contextInheritanceMode: "explicit",
  });
  beforeEntry?.(context.id);
  expect((await snapshot("on", true)).statusCode).toBe(204);
  const event = ctx.handle.db.select().from(schema.notificationEvents)
    .where(and(
      eq(schema.notificationEvents.kind, "context_entered"),
      eq(schema.notificationEvents.entityId, task.id),
    ))
    .get();
  if (!event) throw new Error("Expected the accepted availability transition to enqueue.");
  return { task, event, context };
}

describe("Push subscription API", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  const payload = {
    endpoint: "https://push.example/subscription",
    p256dh: "p256dh",
    auth: "auth",
    locale: "de",
    timezone: "Europe/Berlin",
  } as const;

  it("registers, reassociates, and removes a device endpoint", async () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");

    const registered = await ctx.app.inject({
      method: "PUT",
      url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
      payload,
    });
    expect(registered.statusCode).toBe(204);

    const reassociated = await ctx.app.inject({
      method: "PUT",
      url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(sarah.id) },
      payload: { ...payload, locale: "en", timezone: null },
    });
    expect(reassociated.statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.pushSubscriptions).all()).toEqual([
      expect.objectContaining({
        endpoint: payload.endpoint,
        memberId: sarah.id,
        locale: "en",
        timezone: null,
      }),
    ]);

    const removed = await ctx.app.inject({
      method: "DELETE",
      url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(sarah.id) },
      payload: { endpoint: payload.endpoint },
    });
    expect(removed.statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.pushSubscriptions).all()).toEqual([]);
  });

  it("keeps separate browser and phone subscriptions for the same member", async () => {
    const hannes = addMember(ctx, "Hannes");
    const phone = { ...payload, endpoint: "https://push.example/phone" };
    const desktop = { ...payload, endpoint: "https://push.example/desktop" };

    for (const device of [phone, desktop]) {
      const response = await ctx.app.inject({
        method: "PUT",
        url: "/api/push/subscription",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
        payload: device,
      });
      expect(response.statusCode).toBe(204);
    }

    expect(
      ctx.handle.db
        .select()
        .from(schema.pushSubscriptions)
        .where(eq(schema.pushSubscriptions.memberId, hannes.id))
        .all()
        .map((item) => item.endpoint)
        .sort(),
    ).toEqual([desktop.endpoint, phone.endpoint].sort());
  });

  it("stores notification preferences per member with enabled defaults", async () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");

    const defaults = await ctx.app.inject({
      method: "GET",
      url: "/api/push/preferences",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
    });
    expect(defaults.json()).toEqual({
      task_reminder: true,
      context_entered: true,
    });

    ctx.handle.db.insert(schema.pushNotificationPreferences).values({
      memberId: hannes.id,
      projectAssigned: false,
    }).run();

    const preferences = {
      task_reminder: true,
      context_entered: false,
    };
    const updated = await ctx.app.inject({
      method: "PUT",
      url: "/api/push/preferences",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
      payload: preferences,
    });
    expect(updated.json()).toEqual(preferences);

    const reread = await ctx.app.inject({
      method: "GET",
      url: "/api/push/preferences",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
    });
    expect(reread.json()).toEqual(preferences);

    const otherMember = await ctx.app.inject({
      method: "GET",
      url: "/api/push/preferences",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(sarah.id) },
    });
    expect(otherMember.json()).toEqual({
      task_reminder: true,
      context_entered: true,
    });

    expect(
      ctx.handle.db
        .select()
        .from(schema.pushNotificationPreferences)
        .where(eq(schema.pushNotificationPreferences.memberId, hannes.id))
        .get(),
    ).toEqual(
      expect.objectContaining({
        projectAssigned: false,
        taskReminder: true,
        contextEntered: false,
      }),
    );
  });

  it("sends a localized test notification only to the requesting browser", async () => {
    await closeTestContext(ctx);
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    ctx = createTestContext({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "https://machbar.example",
      },
      pushTransport: { send },
    });
    const hannes = addMember(ctx, "Hannes");
    ctx.handle.db
      .insert(schema.pushSubscriptions)
      .values([
        {
          ...payload,
          endpoint: "https://push.example/phone",
          memberId: hannes.id,
        },
        {
          ...payload,
          endpoint: "https://push.example/desktop",
          memberId: hannes.id,
        },
      ])
      .run();

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/push/test",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
      payload: { endpoint: "https://push.example/desktop" },
    });

    expect(response.statusCode).toBe(204);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "https://push.example/desktop" }),
      expect.any(String),
    );
    expect(JSON.parse(send.mock.calls[0]![1])).toEqual(
      expect.objectContaining({
        kind: "test",
        title: "Machbar",
        body: "Benachrichtigungen funktionieren auf diesem Gerät.",
        entity: null,
        recipientMemberId: hannes.id,
        actions: [],
      }),
    );
  });

  it("removes an expired subscription when a test delivery rejects it", async () => {
    await closeTestContext(ctx);
    const send = vi
      .fn<PushTransport["send"]>()
      .mockRejectedValue({ statusCode: 410 });
    ctx = createTestContext({
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "https://machbar.example",
      },
      pushTransport: { send },
    });
    const hannes = addMember(ctx, "Hannes");
    ctx.handle.db
      .insert(schema.pushSubscriptions)
      .values({
        ...payload,
        memberId: hannes.id,
      })
      .run();

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/push/test",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(hannes.id) },
      payload: { endpoint: payload.endpoint },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("push_subscription_missing");
    expect(ctx.handle.db.select().from(schema.pushSubscriptions).all()).toEqual([]);
  });

  it("requires a resolvable current member", async () => {
    const response = await ctx.app.inject({
      method: "PUT",
      url: "/api/push/subscription",
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("push_member_required");
  });

  it("validates only the requesting binding's explicit context episodes without broadcasting", async () => {
    await closeTestContext(ctx);
    const notifier = new ChangeNotifier();
    const changed = vi.fn();
    notifier.subscribe(changed);
    ctx = createTestContext({ changeNotifier: notifier });
    const member = addMember(ctx, "Mira");
    const other = addMember(ctx, "Alex");
    const register = (memberId: number) => ctx.app.inject({
      method: "PUT", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) }, payload,
    });
    expect((await register(member.id)).statusCode).toBe(204);
    const live = await createLiveContextOpportunity(ctx, member.id);
    const otherEvent = ctx.handle.db.insert(schema.notificationEvents).values({
      kind: "context_entered", recipientMemberId: other.id, entityType: "task",
      entityId: live.task.id, entityTitle: "Other", sourceKey: "other-member-event",
    }).returning().get();
    const validate = (memberId: number, body: object) => ctx.app.inject({
      method: "POST", url: "/api/push/context-validity",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) }, payload: body,
    });
    const body = {
      recipientMemberId: member.id,
      endpoint: payload.endpoint, p256dh: payload.p256dh, auth: payload.auth,
      episodes: [live.event.id, otherEvent.id, 999999].map((id) => ({ id, taskId: live.task.id })),
    };
    changed.mockClear();
    const response = await validate(member.id, body);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ validEpisodeIds: [live.event.id] });
    expect(changed).not.toHaveBeenCalled();
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, otherEvent.id)).get()).toEqual(otherEvent);
    expect((await validate(member.id, { ...body, auth: "wrong" })).json()).toEqual({ validEpisodeIds: [] });
    expect((await validate(other.id, body)).statusCode).toBe(204);
    expect((await validate(member.id, { ...body, episodes: [{ id: live.event.id, taskId: 999999 }] })).json()).toEqual({ validEpisodeIds: [] });
    expect((await validate(member.id, { ...body, episodes: [
      { id: live.event.id, taskId: live.task.id }, { id: live.event.id, taskId: 999999 },
    ] })).statusCode).toBe(400);
    expect((await validate(member.id, { ...body, episodes: Array(101).fill({ id: live.event.id, taskId: live.task.id }) })).statusCode).toBe(400);
    expect((await register(other.id)).statusCode).toBe(204);
    expect((await register(member.id)).statusCode).toBe(204);
    expect((await validate(member.id, body)).json()).toEqual({ validEpisodeIds: [] });
    const newEvent = ctx.handle.db.insert(schema.notificationEvents).values({
      kind: "context_entered", recipientMemberId: member.id, entityType: "task",
      entityId: live.task.id, entityTitle: live.task.title, sourceKey: "new-episode",
    }).returning().get();
    const newBody = { ...body, episodes: [{ id: newEvent.id, taskId: live.task.id }] };
    expect((await validate(member.id, newBody)).json()).toEqual({ validEpisodeIds: [newEvent.id] });
    updateTask(ctx.handle.db, live.task.id, { status: "done" });
    expect((await validate(member.id, newBody)).json()).toEqual({ validEpisodeIds: [] });
  });

  it("uses the authenticated session for validity checks, never the selected-member header", async () => {
    await closeTestContext(ctx);
    ctx = createTestContext({
      oidc: {
        issuerUrl: "https://pocket.example", clientId: "client", clientSecret: "secret",
        publicUrl: "https://machbar.example", sessionTtlDays: 30,
      },
    });
    await ctx.app.ready();
    const member = addMember(ctx, "Authenticated");
    const other = addMember(ctx, "Selected");
    const session = createSession(ctx.handle.db, member.id, 30);
    ctx.handle.db.insert(schema.pushSubscriptions).values({ ...payload, memberId: other.id }).run();
    const event = ctx.handle.db.insert(schema.notificationEvents).values({
      kind: "context_entered", recipientMemberId: other.id, entityType: "task",
      entityId: 999999, entityTitle: "Private", sourceKey: "foreign-event",
    }).returning().get();
    const request = (cookie?: string) => ctx.app.inject({
      method: "POST", url: "/api/push/context-validity",
      headers: {
        origin: "https://machbar.example",
        [ACTIVITY_ACTOR_HEADER]: String(other.id),
        ...(cookie ? { cookie } : {}),
      },
      payload: { recipientMemberId: other.id, endpoint: payload.endpoint, p256dh: payload.p256dh, auth: payload.auth, episodes: [{ id: event.id, taskId: event.entityId }] },
    });
    expect((await request()).statusCode).toBe(401);
    const response = await request(`${SESSION_COOKIE}=${session.token}`);
    expect(response.statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(event);
  });

  it("prefers an authenticated member over the selected-member header", async () => {
    await closeTestContext(ctx);
    const transport: PushTransport = { send: vi.fn().mockResolvedValue(undefined) };
    ctx = createTestContext({
      oidc: {
        issuerUrl: "https://pocket.example",
        clientId: "client",
        clientSecret: "secret",
        publicUrl: "https://machbar.example",
        sessionTtlDays: 30,
      },
      push: {
        publicKey: "public",
        privateKey: "private",
        subject: "https://machbar.example",
      },
      pushTransport: transport,
    });
    const authenticated = addMember(ctx, "Authenticated");
    const selected = addMember(ctx, "Selected");
    const session = createSession(ctx.handle.db, authenticated.id, 30);
    const config = await ctx.app.inject({
      method: "GET",
      url: "/api/push/config",
      headers: { cookie: `${SESSION_COOKIE}=${session.token}` },
    });
    expect(config.json()).toEqual({ enabled: true, publicKey: "public" });
    expect(config.body).not.toContain("private");

    const response = await ctx.app.inject({
      method: "PUT",
      url: "/api/push/subscription",
      headers: {
        cookie: `${SESSION_COOKIE}=${session.token}`,
        origin: "https://machbar.example",
        [ACTIVITY_ACTOR_HEADER]: String(selected.id),
      },
      payload,
    });
    expect(response.statusCode).toBe(204);
    expect(
      ctx.handle.db.select().from(schema.pushSubscriptions).get()?.memberId,
    ).toBe(authenticated.id);
  });
});

describe("notification event creation", () => {
  let ctx: TestContext;
  beforeEach(() => {
    ctx = createTestContext();
  });
  afterEach(async () => {
    await closeTestContext(ctx);
  });

  it("does not notify when another member assigns a task", () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    const task = createTask(
      ctx.handle.db,
      { title: "Paket abholen" },
      { actorMemberId: sarah.id },
    );
    updateTask(
      ctx.handle.db,
      task.id,
      { ownerMemberId: hannes.id, ownerInheritanceMode: "explicit" },
      { actorMemberId: sarah.id },
    );
    createTask(
      ctx.handle.db,
      {
        title: "Paket abholen",
        ownerMemberId: hannes.id,
        ownerInheritanceMode: "explicit",
      },
      { actorMemberId: sarah.id },
    );
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
  });

  it("does not emit project assignment pushes when assigning a project", () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    const project = createProject(ctx.handle.db, { title: "Kinderzimmer" });
    ctx.handle.db.delete(schema.notificationEvents).run();

    updateProject(
      ctx.handle.db,
      project.id,
      { scope: "work", ownerMemberId: hannes.id },
      { actorMemberId: sarah.id },
    );
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
  });

  it("does not emit project assignment pushes on reassignment", () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    const project = createProject(ctx.handle.db, {
      title: "Kinderzimmer",
      scope: "work",
      ownerMemberId: sarah.id,
    });
    createTask(ctx.handle.db, { title: "Streichen", projectId: project.id });
    createTask(ctx.handle.db, { title: "Möbel", projectId: project.id });
    ctx.handle.db.delete(schema.notificationEvents).run();
    updateProject(
      ctx.handle.db,
      project.id,
      { ownerMemberId: hannes.id },
      { actorMemberId: sarah.id },
    );
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
  });

  it("does not emit project assignment pushes when activation supplies the driver", () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    const project = createProject(ctx.handle.db, { title: "Kinderzimmer" });
    createTask(ctx.handle.db, {
      title: "Next action",
      projectId: project.id,
      status: "actionable",
    });
    activateProject(
      ctx.handle.db,
      project.id,
      { ownerMemberId: hannes.id },
      { actorMemberId: sarah.id },
    );
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
  });
});

describe("reminders and Push delivery", () => {
  let ctx: TestContext;
  beforeEach(() => {
    ctx = createTestContext();
  });
  afterEach(async () => {
    await closeTestContext(ctx);
  });

  it("fires multiple absolute reminders for one task independently and dedupes repeated passes", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Paket abholen",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [
        { kind: "absolute", at: "2026-08-30T08:00:00.000Z" },
        { kind: "absolute", at: "2026-09-01T08:00:00.000Z" },
      ],
    });
    expect(task.reminders).toHaveLength(2);
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-08-30T09:00:00Z"))).toBe(1);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-08-30T09:00:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z"))).toBe(1);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z"))).toBe(0);
  });

  it("delivers an explicit reminder for a captured action", async () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Noch klären",
      status: "captured",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [{ kind: "absolute", at: "2026-09-01T08:00:00.000Z" }],
    });
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/captured",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z"))).toBe(1);
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![1])).toEqual(
      expect.objectContaining({
        kind: "task_reminder",
        entity: { type: "task", id: task.id },
      }),
    );
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });

  it("does not fire an absolute reminder when the task is done or cancelled", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Später",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [{ kind: "absolute", at: "2026-09-01T08:00:00.000Z" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();
    updateTask(ctx.handle.db, task.id, { status: "done", completedOn: "2026-08-30" });
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-02T09:00:00Z"))).toBe(0);
  });

  it("fires multiple deadline-relative reminders for one deadline independently, at their own local targets", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Steuererklärung",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-20",
      reminders: [
        { kind: "deadline_relative", daysBefore: 2, time: "09:00", timezone: "Europe/Berlin" },
        { kind: "deadline_relative", daysBefore: 0, time: "08:00", timezone: "Europe/Berlin" },
      ],
    });
    expect(task.reminders).toHaveLength(2);
    ctx.handle.db.delete(schema.notificationEvents).run();

    // 2026-09-18T09:00 Europe/Berlin (CEST, UTC+2) = 07:00Z.
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-18T06:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-18T07:00:00Z"))).toBe(1);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-18T07:00:00Z"))).toBe(0);

    // 2026-09-20T08:00 Europe/Berlin (CEST) = 06:00Z.
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T05:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T06:00:00Z"))).toBe(1);
  });

  it("supports daysBefore: 0 (reminds on the deadline day itself)", () => {
    const hannes = addMember(ctx, "Hannes");
    createTask(ctx.handle.db, {
      title: "Geburtstag",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-20",
      reminders: [{ kind: "deadline_relative", daysBefore: 0, time: "08:00", timezone: "UTC" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T07:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T08:00:00Z"))).toBe(1);
  });

  it("keeps a deadline-relative reminder dormant while the task has no deadline, and reactivates/repositions it once a deadline is (re)set", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Anmeldung",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-20",
      reminders: [{ kind: "deadline_relative", daysBefore: 1, time: "09:00", timezone: "UTC" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    updateTask(ctx.handle.db, task.id, { dueDate: null });
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-19T09:00:00Z"))).toBe(0);

    updateTask(ctx.handle.db, task.id, { dueDate: "2026-09-25" });
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-19T09:00:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-24T09:00:00Z"))).toBe(1);
  });

  it("produces a new occurrence when the deadline moves after a previous relative reminder already fired", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Abgabe",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-20",
      reminders: [{ kind: "deadline_relative", daysBefore: 0, time: "09:00", timezone: "UTC" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T09:00:00Z"))).toBe(1);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T09:00:00Z"))).toBe(0);

    updateTask(ctx.handle.db, task.id, { dueDate: "2026-09-27" });
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-20T09:00:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-27T09:00:00Z"))).toBe(1);
  });

  it("does not move an absolute reminder when the deadline changes", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Rechnung",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-20",
      reminders: [{ kind: "absolute", at: "2026-09-15T08:00:00.000Z" }],
    });
    const updated = updateTask(ctx.handle.db, task.id, { dueDate: "2026-10-01" });
    expect(updated.reminders).toEqual([
      expect.objectContaining({ kind: "absolute", at: "2026-09-15T08:00:00.000Z" }),
    ]);
    ctx.handle.db.delete(schema.notificationEvents).run();
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-15T09:00:00Z"))).toBe(1);
  });

  it("handles a DST spring-forward nonexistent local wall time by firing once local time has advanced past it", () => {
    const hannes = addMember(ctx, "Hannes");
    // Europe/Berlin jumps 02:00 CET -> 03:00 CEST at 2026-03-29T01:00Z; 02:30 never
    // occurs on the local wall clock that day.
    createTask(ctx.handle.db, {
      title: "Uhrenumstellung",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-03-30",
      reminders: [{ kind: "deadline_relative", daysBefore: 1, time: "02:30", timezone: "Europe/Berlin" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-03-29T00:30:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-03-29T01:05:00Z"))).toBe(1);
  });

  it("handles a DST fall-back duplicated local wall time without duplicating the reminder", () => {
    const hannes = addMember(ctx, "Hannes");
    // Europe/Berlin falls back 03:00 CEST -> 02:00 CET at 2026-10-25T01:00Z; 02:30
    // occurs twice on the local wall clock that day.
    createTask(ctx.handle.db, {
      title: "Uhrenumstellung",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-10-26",
      reminders: [{ kind: "deadline_relative", daysBefore: 1, time: "02:30", timezone: "Europe/Berlin" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-10-25T00:30:00Z"))).toBe(1);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-10-25T01:30:00Z"))).toBe(0);
  });

  it("keeps reminder ids stable when editing one reminder alongside unrelated ones", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Mehrere Erinnerungen",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [
        { kind: "absolute", at: "2026-09-01T08:00:00.000Z" },
        { kind: "absolute", at: "2026-09-02T08:00:00.000Z" },
      ],
    });

    const [first, second] = task.reminders;
    const firstAt = first && first.kind === "absolute" ? first.at : "";
    const updated = updateTask(ctx.handle.db, task.id, {
      reminders: [
        { id: first!.id, kind: "absolute", at: firstAt },
        { id: second!.id, kind: "absolute", at: "2026-09-02T09:30:00.000Z" },
      ],
    });
    expect(updated.reminders.map((r) => r.id).sort()).toEqual([first!.id, second!.id].sort());
    expect(
      ctx.handle.db.select().from(schema.taskReminders).where(eq(schema.taskReminders.taskId, task.id)).all(),
    ).toHaveLength(2);
  });

  it("moves a Home Assistant managed reminder with the deadline and clears stale pending delivery", () => {
    const hannes = addMember(ctx, "Hannes");
    const integrationId = ctx.handle.db.insert(schema.homeAssistantIntegrations)
      .values({
        instanceId: "notifications",
        tokenHash: "token",
        protocolVersion: 3,
        connectedAt: new Date().toISOString(),
      })
      .returning({ id: schema.homeAssistantIntegrations.id }).get().id;
    const created = syncExternalTask(ctx.handle.db, integrationId, {
      sourceKey: "notification-deadline",
      relevant: true,
      title: "Abgabe",
      dueDate: "2026-09-20",
      person: null,
      deadlineReminder: {
        daysBefore: 1,
        time: "09:00",
        timezone: "Europe/Berlin",
      },
    })!;
    updateTask(ctx.handle.db, created.taskId, {
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-19T06:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-19T07:00:00Z"))).toBe(1);

    syncExternalTask(ctx.handle.db, integrationId, {
      sourceKey: "notification-deadline",
      relevant: true,
      dueDate: "2026-09-25",
    });
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(and(
        eq(schema.notificationEvents.kind, "task_reminder"),
        isNull(schema.notificationEvents.processedAt),
      )).all()).toEqual([]);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-19T07:00:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-24T06:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-24T07:00:00Z"))).toBe(1);
  });

  it("delivers keyed Home Assistant reminders five days before and on the eve of a deadline", () => {
    const hannes = addMember(ctx, "Hannes");
    const integrationId = ctx.handle.db.insert(schema.homeAssistantIntegrations)
      .values({
        instanceId: "notifications-keyed",
        tokenHash: "token-keyed",
        protocolVersion: 3,
        connectedAt: new Date().toISOString(),
      })
      .returning({ id: schema.homeAssistantIntegrations.id }).get().id;
    const created = syncExternalTask(ctx.handle.db, integrationId, {
      sourceKey: "notification-keyed",
      relevant: true,
      title: "Abgabe",
      dueDate: "2026-10-10",
      person: null,
      deadlineReminders: [
        { key: "early", daysBefore: 5, time: "19:00", timezone: "Europe/Berlin" },
        { key: "eve", daysBefore: 1, time: "19:00", timezone: "Europe/Berlin" },
      ],
    })!;
    updateTask(ctx.handle.db, created.taskId, {
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-10-05T16:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-10-05T17:00:00Z"))).toBe(1);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-10-09T16:59:00Z"))).toBe(0);
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-10-09T17:00:00Z"))).toBe(1);
  });

  it("deleting a reminder removes its still-pending notification", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Löschen",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [{ kind: "absolute", at: "2026-09-01T08:00:00.000Z" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z"))).toBe(1);
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(and(eq(schema.notificationEvents.kind, "task_reminder"), isNull(schema.notificationEvents.processedAt)))
        .all(),
    ).toHaveLength(1);

    updateTask(ctx.handle.db, task.id, { reminders: [] });
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(and(eq(schema.notificationEvents.kind, "task_reminder"), isNull(schema.notificationEvents.processedAt)))
        .all(),
    ).toEqual([]);
  });

  it("prevents stale delivery of an already-enqueued reminder once the task is completed or cancelled", async () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Fertig davor",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [{ kind: "absolute", at: "2026-09-01T08:00:00.000Z" }],
    });
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    ctx.handle.db.delete(schema.notificationEvents).run();
    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z"))).toBe(1);

    updateTask(ctx.handle.db, task.id, { status: "done", completedOn: "2026-09-01" });
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).not.toHaveBeenCalled();
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });

  it("notifies every member (Gemeinsam) when an ownerless task's reminder is due", () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    createTask(ctx.handle.db, {
      title: "Gemeinsame Aufgabe",
      status: "actionable",
      reminders: [{ kind: "absolute", at: "2026-09-01T08:00:00.000Z" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();

    expect(enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z"))).toBe(2);
    const recipients = ctx.handle.db
      .select({ recipientMemberId: schema.notificationEvents.recipientMemberId })
      .from(schema.notificationEvents)
      .all()
      .map((row) => row.recipientMemberId)
      .sort();
    expect(recipients).toEqual([hannes.id, sarah.id].sort());
  });

  it("clears a pending reminder event and re-resolves the recipient when effective ownership changes", () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    const task = createTask(ctx.handle.db, {
      title: "Zuständigkeit ändert sich",
      status: "actionable",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
      reminders: [{ kind: "absolute", at: "2026-09-01T08:00:00.000Z" }],
    });
    ctx.handle.db.delete(schema.notificationEvents).run();
    const now = new Date("2026-09-01T09:00:00Z");
    expect(enqueueDueReminders(ctx.handle.db, now)).toBe(1);
    expect(
      ctx.handle.db.select().from(schema.notificationEvents).all()[0]!.recipientMemberId,
    ).toBe(hannes.id);

    updateTask(ctx.handle.db, task.id, { ownerMemberId: sarah.id });
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);

    expect(enqueueDueReminders(ctx.handle.db, now)).toBe(1);
    expect(
      ctx.handle.db.select().from(schema.notificationEvents).all()[0]!.recipientMemberId,
    ).toBe(sarah.id);
  });

  it("localizes context-entry notifications", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, { title: "Paket abholen" });
    enqueueNotification(ctx.handle.db, {
      kind: "context_entered",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: task.id,
      entityTitle: `Post: ${task.title}`,
      sourceKey: "context-entry",
    });
    const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    expect(buildNotificationPayload(ctx.handle.db, event, "de")).toEqual(
      expect.objectContaining({
        kind: "context_entered",
        title: "Hier machbar",
        body: "Post: Paket abholen",
        tag: `member:${hannes.id}:task:${task.id}:context`,
        context: {
          episodeId: event.id,
          expiresAt: new Date(Date.parse(event.createdAt) + 5 * 60_000).toISOString(),
        },
        actions: [{ action: "open", title: "Öffnen" }],
      }),
    );
  });

  it("offers quick-complete for a reminder when the only open descendant is reference material", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Zug buchen",
      status: "actionable",
    });
    createTask(ctx.handle.db, {
      title: "Fahrplan",
      kind: "reference",
      parentTaskId: task.id,
    });
    expect(hasOpenDescendants(ctx.handle.db, task.id)).toBe(false);

    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: task.id,
      entityTitle: task.title,
      sourceKey: "reference-only-child",
    });
    const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    const reminderPayload = buildNotificationPayload(ctx.handle.db, event, "de");
    expect(reminderPayload).toEqual(
      expect.objectContaining({
        kind: "task_reminder",
        tag: "reference-only-child",
        actions: expect.arrayContaining([
          expect.objectContaining({ action: "complete" }),
          expect.objectContaining({ action: "open" }),
        ]),
        taskRevision: task.revision,
        recurringTask: false,
      }),
    );
    expect(reminderPayload).not.toHaveProperty("context");
  });

  it("does not offer quick-complete when an open action sits under a reference descendant", () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, {
      title: "Urlaub organisieren",
      status: "actionable",
    });
    const reference = createTask(ctx.handle.db, {
      title: "Unterkunft",
      kind: "reference",
      parentTaskId: task.id,
    });
    createTask(ctx.handle.db, {
      title: "Hotel buchen",
      status: "actionable",
      parentTaskId: reference.id,
    });
    expect(hasOpenDescendants(ctx.handle.db, task.id)).toBe(true);

    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: task.id,
      entityTitle: task.title,
      sourceKey: "nested-action-under-reference",
    });
    const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    expect(buildNotificationPayload(ctx.handle.db, event, "de")).toEqual(
      expect.objectContaining({
        kind: "task_reminder",
        actions: [{ action: "open", title: "Öffnen" }],
      }),
    );
  });

  it("never offers quick-complete for a reference reminder payload itself", () => {
    const hannes = addMember(ctx, "Hannes");
    const reference = createTask(ctx.handle.db, {
      title: "Fahrplan",
      kind: "reference",
    });

    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: reference.id,
      entityTitle: reference.title,
      sourceKey: "reference-reminder",
    });
    const event = ctx.handle.db.select().from(schema.notificationEvents).get()!;
    expect(buildNotificationPayload(ctx.handle.db, event, "de")).toEqual(
      expect.objectContaining({
        kind: "task_reminder",
        actions: [{ action: "open", title: "Öffnen" }],
      }),
    );
  });

  it("does not enqueue reminders for corrupt reference reminder rows", () => {
    const reference = createTask(ctx.handle.db, {
      title: "Fahrplan",
      kind: "reference",
    });
    ctx.handle.db.insert(schema.taskReminders).values({
      taskId: reference.id,
      kind: "absolute",
      at: "2026-09-01T08:00:00.000Z",
    }).run();

    expect(
      enqueueDueReminders(ctx.handle.db, new Date("2026-09-01T09:00:00Z")),
    ).toBe(0);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
  });

  it("consumes stale reference reminder events without delivery or retry", async () => {
    const hannes = addMember(ctx, "Hannes");
    const reference = createTask(ctx.handle.db, {
      title: "Fahrplan",
      kind: "reference",
    });
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: reference.id,
      entityTitle: reference.title,
      sourceKey: "stale-reference-reminder",
    });
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).not.toHaveBeenCalled();
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });

  it("consumes historical assignment events without delivery or retry", async () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, { title: "Paket abholen" });
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    ctx.handle.db.insert(schema.notificationEvents).values([
      {
        kind: "project_assigned",
        recipientMemberId: hannes.id,
        actorMemberId: null,
        entityType: "project",
        entityId: task.id,
        entityTitle: task.title,
        sourceKey: "historical-project-assignment",
      },
      {
        kind: "task_assigned",
        recipientMemberId: hannes.id,
        actorMemberId: null,
        entityType: "task",
        entityId: task.id,
        entityTitle: task.title,
        sourceKey: "historical-task-assignment",
      },
    ]).run();
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).not.toHaveBeenCalled();
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });

  it("sends durable reminders with the explicit 7-day TTL", async () => {
    const hannes = addMember(ctx, "Hannes");
    const task = createTask(ctx.handle.db, { title: "Paket abholen" });
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: task.id,
      entityTitle: task.title,
      sourceKey: "ttl-check",
    });
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      { ttl: 7 * 24 * 60 * 60 },
    );
  });

  it("does not delete an A→B→A replacement when an earlier send returns 410", async () => {
    const member = addMember(ctx, "Mira");
    const otherMember = addMember(ctx, "Alex");
    const payload = {
      endpoint: "https://push.example/aba",
      p256dh: "key",
      auth: "auth",
      locale: "de",
    };
    const register = (memberId: number) => ctx.app.inject({
      method: "PUT", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) }, payload,
    });
    expect((await register(member.id)).statusCode).toBe(204);
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    const send = vi.fn<PushTransport["send"]>(async () => {
      expect((await register(otherMember.id)).statusCode).toBe(204);
      expect((await register(member.id)).statusCode).toBe(204);
      throw { statusCode: 410 };
    });

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![1])).toMatchObject({
      tag: `member:${member.id}:task:${task.id}:context`,
      context: {
        episodeId: event.id,
        expiresAt: new Date(Date.parse(event.createdAt) + 5 * 60_000).toISOString(),
      },
    });
    expect(ctx.handle.db.select().from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.endpoint, payload.endpoint)).get()).toMatchObject({
        memberId: member.id,
        p256dh: payload.p256dh,
        auth: payload.auth,
      });
  });

    it.each([
      ["rebind", "success"],
      ["rebind", "gone"],
      ["rebind", "not-found"],
      ["rebind", "transient"],
      ["delete", "success"],
      ["delete", "gone"],
      ["delete", "transient"],
    ] as const)("preserves context send ownership after %s with %s", async (change, outcome) => {
      const member = addMember(ctx, "Mira");
      const otherMember = addMember(ctx, "Alex");
      const payload = { endpoint: "https://push.example/changed", p256dh: "key", auth: "auth", locale: "de" };
      const register = (memberId: number, values = payload) => ctx.app.inject({
        method: "PUT", url: "/api/push/subscription",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) }, payload: values,
      });
      expect((await register(member.id)).statusCode).toBe(204);
      expect((await register(member.id, { ...payload, endpoint: "https://push.example/other" })).statusCode).toBe(204);
      const original = ctx.handle.db.select().from(schema.pushSubscriptions)
        .where(eq(schema.pushSubscriptions.endpoint, payload.endpoint)).get()!;
      const { task, event } = await createLiveContextOpportunity(ctx, member.id);
      const send = vi.fn<PushTransport["send"]>(async (subscription) => {
        if (subscription.endpoint !== payload.endpoint) return;
        if (change === "rebind") {
          expect((await register(otherMember.id)).statusCode).toBe(204);
        } else {
          expect((await ctx.app.inject({
            method: "DELETE", url: "/api/push/subscription",
            headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
            payload: { endpoint: payload.endpoint },
          })).statusCode).toBe(204);
        }
        expect((await register(member.id)).statusCode).toBe(204);
        if (outcome === "gone") throw { statusCode: 410 };
        if (outcome === "not-found") throw { statusCode: 404 };
        if (outcome === "transient") throw new Error("offline");
      });
      const logger = { error: vi.fn() };
      await dispatchNotificationEvents(ctx.handle.db, { send }, logger);
      expect(send.mock.calls.map(([subscription]) => subscription.endpoint))
        .toEqual([payload.endpoint, "https://push.example/other"]);
      expect(logger.error).not.toHaveBeenCalled();
      const replacement = ctx.handle.db.select().from(schema.pushSubscriptions)
        .where(eq(schema.pushSubscriptions.endpoint, payload.endpoint)).get()!;
      expect(replacement.memberId).toBe(member.id);
      expect(replacement.contextEventCutoff).toBeGreaterThanOrEqual(event.id);
      const receipts = ctx.handle.db.select().from(schema.contextNotificationDeliveries)
        .where(eq(schema.contextNotificationDeliveries.notificationEventId, event.id)).all();
      expect(receipts.some((receipt) => receipt.pushSubscriptionId === original.id)).toBe(outcome === "success");
      expect(receipts).toHaveLength(outcome === "success" ? 2 : 1);
      expect(ctx.handle.db.select().from(schema.notificationEvents)
        .where(eq(schema.notificationEvents.id, event.id)).get()?.processedAt).not.toBeNull();

      enqueueNotification(ctx.handle.db, {
        kind: "context_entered", recipientMemberId: member.id, actorMemberId: null,
        entityType: "task", entityId: task.id, entityTitle: task.title, sourceKey: "fresh-binding-episode",
      });
      send.mockReset();
      send.mockResolvedValue(undefined);
      await dispatchNotificationEvents(ctx.handle.db, { send }, logger);
      expect(send.mock.calls.map(([subscription]) => subscription.endpoint).sort())
        .toEqual([payload.endpoint, "https://push.example/other"].sort());
      expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries)
        .where(eq(schema.contextNotificationDeliveries.notificationEventId, event.id)).all()).toEqual(receipts);
    });

    it("preserves retirement time and accepted receipt when the final send completes late", async () => {
      const member = addMember(ctx, "Mira");
      const { task, event } = await createLiveContextOpportunity(ctx, member.id);
      const subscription = ctx.handle.db.insert(schema.pushSubscriptions).values({
        endpoint: "https://push.example/late", memberId: member.id, p256dh: "key", auth: "auth", locale: "de",
      }).returning().get();
      let retiredAt: string | null = null;
      const send = vi.fn<PushTransport["send"]>(async () => {
        updateTask(ctx.handle.db, task.id, { status: "someday" });
        retiredAt = ctx.handle.db.select().from(schema.notificationEvents)
          .where(eq(schema.notificationEvents.id, event.id)).get()!.processedAt;
      });
      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
      expect(retiredAt).not.toBeNull();
      expect(ctx.handle.db.select().from(schema.notificationEvents)
        .where(eq(schema.notificationEvents.id, event.id)).get()?.processedAt).toBe(retiredAt);
      expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([
        expect.objectContaining({ notificationEventId: event.id, pushSubscriptionId: subscription.id }),
      ]);
    });

  it("retains a processed context receipt after deleting and re-registering its subscription", async () => {
    const member = addMember(ctx, "Mira");
    const payload = { endpoint: "https://push.example/processed", p256dh: "key", auth: "auth", locale: "de" };
    const register = () => ctx.app.inject({
      method: "PUT", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) }, payload,
    });
    expect((await register()).statusCode).toBe(204);
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    await dispatchNotificationEvents(ctx.handle.db, { send: vi.fn().mockResolvedValue(undefined) }, { error: vi.fn() });
    const receipts = ctx.handle.db.select().from(schema.contextNotificationDeliveries).all();
    const processed = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get();
    expect(receipts).toHaveLength(1);
    expect(processed?.processedAt).not.toBeNull();
    expect((await ctx.app.inject({
      method: "DELETE", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
      payload: { endpoint: payload.endpoint },
    })).statusCode).toBe(204);
    expect((await register()).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual(receipts);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(processed);
  });

  it.each(["success", "gone"] as const)("handles %s after the in-flight event is deleted", async (outcome) => {
    const member = addMember(ctx, "Mira");
    const otherMember = addMember(ctx, "Alex");
    const payload = { endpoint: "https://push.example/removed-event", p256dh: "key", auth: "auth", locale: "de" };
    const register = (memberId: number) => ctx.app.inject({
      method: "PUT", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) }, payload,
    });
    expect((await register(member.id)).statusCode).toBe(204);
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    const send = vi.fn<PushTransport["send"]>(async () => {
      ctx.handle.db.delete(schema.notificationEvents).where(eq(schema.notificationEvents.id, event.id)).run();
      expect((await register(otherMember.id)).statusCode).toBe(204);
      expect((await register(member.id)).statusCode).toBe(204);
      if (outcome === "gone") throw { statusCode: 410 };
    });
    await expect(dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() })).resolves.toBe(1);
    expect(ctx.handle.db.select().from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.endpoint, payload.endpoint)).get()?.memberId).toBe(member.id);
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([]);
  });

  it("keeps a metadata refresh eligible but excludes a newly registered binding from an old episode", async () => {
    const member = addMember(ctx, "Mira");
    const payload = { endpoint: "https://push.example/existing", p256dh: "key", auth: "auth", locale: "de" };
    const register = (values: object) => ctx.app.inject({
      method: "PUT", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) }, payload: values,
    });
    expect((await register(payload)).statusCode).toBe(204);
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    expect((await register({ ...payload, locale: "en", timezone: "Europe/Berlin" })).statusCode).toBe(204);
    expect((await register({ ...payload, endpoint: "https://push.example/new" })).statusCode).toBe(204);
    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder", recipientMemberId: member.id, actorMemberId: null,
      entityType: "task", entityId: task.id, entityTitle: task.title, sourceKey: "durable-before-dispatch",
    });
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    const contextCalls = send.mock.calls.filter((call) => JSON.parse(call[1]).kind === "context_entered");
    const reminderCalls = send.mock.calls.filter((call) => JSON.parse(call[1]).kind === "task_reminder");
    expect(contextCalls.map(([subscription]) => subscription.endpoint)).toEqual([payload.endpoint]);
    expect(reminderCalls.map(([subscription]) => subscription.endpoint).sort())
      .toEqual([payload.endpoint, "https://push.example/new"].sort());
    expect(reminderCalls.every((call) => call[2]?.ttl === 7 * 24 * 60 * 60)).toBe(true);
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries)
      .where(eq(schema.contextNotificationDeliveries.notificationEventId, event.id)).all()).toHaveLength(1);
    expect(ctx.handle.db.select().from(schema.notificationDeliveries).all()).toHaveLength(2);
  });

  it("does not deliver an old pending episode after key replacement, while another device remains eligible", async () => {
    const member = addMember(ctx, "Mira");
    const payload = { endpoint: "https://push.example/replaced", p256dh: "key", auth: "auth", locale: "de" };
    const register = (values: object) => ctx.app.inject({
      method: "PUT", url: "/api/push/subscription",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) }, payload: values,
    });
    expect((await register(payload)).statusCode).toBe(204);
    expect((await register({ ...payload, endpoint: "https://push.example/unaffected" })).statusCode).toBe(204);
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    expect((await register({ ...payload, p256dh: "replacement" })).statusCode).toBe(204);
    expect((await register(payload)).statusCode).toBe(204);
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send.mock.calls.map(([subscription]) => subscription.endpoint))
      .toEqual(["https://push.example/unaffected"]);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it("bounds context retries and each device by the original five-minute deadline", async () => {
    const member = addMember(ctx, "Mira");
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    const subscriptions = ["first", "retry", "late"].map((name) =>
      ctx.handle.db.insert(schema.pushSubscriptions).values({
        endpoint: `https://push.example/${name}`, memberId: member.id,
        p256dh: "key", auth: "auth", locale: "de",
      }).returning().get(),
    );
    const createdAt = new Date();
    ctx.handle.db.update(schema.notificationEvents)
      .set({ createdAt: createdAt.toISOString() })
      .where(eq(schema.notificationEvents.id, event.id)).run();
    let wallTime = createdAt.getTime();
    const clock = vi.spyOn(performance, "now").mockImplementation(() => wallTime);
    const send = vi.fn<PushTransport["send"]>(async (subscription) => {
      if (subscription.endpoint.endsWith("/first")) {
        wallTime += 120_000;
      } else if (wallTime < createdAt.getTime() + 240_000) {
        throw new Error("offline");
      } else {
        wallTime += 60_000;
      }
    });
    try {
      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, createdAt);
      expect(send.mock.calls.map((call) => call[2]?.ttl)).toEqual([300, 180, 180]);
      expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([
        expect.objectContaining({ notificationEventId: event.id, pushSubscriptionId: subscriptions[0]!.id }),
      ]);
      expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.processedAt).toBeNull();

      wallTime = createdAt.getTime() + 240_000;
      send.mockClear();
      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, new Date(wallTime));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0].endpoint).toBe(subscriptions[1]!.endpoint);
      expect(send.mock.calls[0]![2]).toEqual({ ttl: 60 });
      expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([
        expect.objectContaining({ notificationEventId: event.id, pushSubscriptionId: subscriptions[0]!.id }),
        expect.objectContaining({ notificationEventId: event.id, pushSubscriptionId: subscriptions[1]!.id }),
      ]);
      expect(ctx.handle.db.select().from(schema.notificationEvents).get()?.processedAt).not.toBeNull();

      send.mockClear();
      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, new Date(wallTime));
      expect(send).not.toHaveBeenCalled();
      expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("expires pending context events at the deadline and retains their delivery evidence", async () => {
    const member = addMember(ctx, "Mira");
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    const subscription = ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device", memberId: member.id,
      p256dh: "key", auth: "auth", locale: "de",
    }).returning().get();
    const createdAt = new Date(event.createdAt);
    ctx.handle.db.insert(schema.contextNotificationDeliveries).values({
      notificationEventId: event.id, pushSubscriptionId: subscription.id,
      deliveredAt: createdAt.toISOString(),
    }).run();
    const send = vi.fn<PushTransport["send"]>();
    const deadline = new Date(createdAt.getTime() + 300_000);
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() }, deadline);
    } finally {
      clock.mockRestore();
    }
    expect(send).not.toHaveBeenCalled();
    expect(ctx.handle.db.select().from(schema.notificationEvents).get()).toMatchObject({
      id: event.id, processedAt: deadline.toISOString(),
    });
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([
      expect.objectContaining({ notificationEventId: event.id, pushSubscriptionId: subscription.id }),
    ]);
  });

  it("passes zero TTL during the last fractional second rather than extending it", async () => {
    const member = addMember(ctx, "Mira");
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device", memberId: member.id,
      p256dh: "key", auth: "auth", locale: "de",
    }).run();
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    const now = new Date();
    ctx.handle.db.update(schema.notificationEvents)
      .set({ createdAt: new Date(now.getTime() - 299_500).toISOString() })
      .where(eq(schema.notificationEvents.id, event.id)).run();
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    await dispatchNotificationEvents(
      ctx.handle.db, { send }, { error: vi.fn() }, now,
    );
    expect(send).toHaveBeenCalledWith(expect.anything(), expect.any(String), { ttl: 0 });
  });

  it("preserves a current opportunity when a task is scheduled for today and unscheduled", async () => {
    const member = addMember(ctx, "Mira");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    updateTask(ctx.handle.db, task.id, { scheduledDate: householdToday(ctx.handle.db) });
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).toBeNull();
    updateTask(ctx.handle.db, task.id, { scheduledDate: null });
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it.each([
    ["defer", { status: "someday" }, { status: "actionable" }],
    ["wait", { externalWait: { waitingFor: "Supplier" } }, { externalWait: null }],
    ["context", { contextInheritanceMode: "none", contextIds: [] }, null],
    ["reschedule", { scheduledDate: "2099-01-02" }, { scheduledDate: null }],
  ] as const)("retires an episode across task %s and restoration", async (_name, invalid, restore) => {
    const member = addMember(ctx, "Mira");
    const { task, event, context } = await createLiveContextOpportunity(ctx, member.id);
    const db = ctx.handle.db;
    const patch = (payload: object) => ctx.app.inject({
      method: "PATCH", url: `/api/tasks/${task.id}`, payload,
    });

    const unchanged = await patch({ title: "Laden starten updated" });
    expect(unchanged.statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).toBeNull();
    expect((await patch(invalid)).statusCode).toBe(200);
    expect((await patch(restore ?? { contextInheritanceMode: "explicit", contextIds: [context.id] })).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/task-update", memberId: member.id,
      p256dh: "key", auth: "auth", locale: "de",
    }).run();
    await dispatchNotificationEvents(db, { send }, { error: vi.fn() });
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["complete", "cancel"] as const)("retires a recurring task's old occurrence on %s", async (action) => {
    const member = addMember(ctx, "Mira");
    const today = new Date().toISOString().slice(0, 10);
    let recurringId = 0;
    await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      recurringId = createTask(ctx.handle.db, {
        title: "Routine", status: "actionable", ownerMemberId: member.id,
        ownerInheritanceMode: "explicit", contextIds: [contextId], contextInheritanceMode: "explicit",
        repeatAfterDays: 1, allowedDeviationDays: 0, scheduledDate: today,
      }).id;
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, recurringId))).get()!;
    expect(event).toBeDefined();
    const task = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${recurringId}` })).json();
    const response = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${recurringId}/${action}`,
      payload: { expectedRevision: task.revision, ...(action === "complete" ? { completedOn: today } : {}) },
    });
    expect(response.statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires an inherited context episode when a project context is removed and restored", async () => {
    const member = addMember(ctx, "Mira");
    let projectId = 0;
    let childId = 0;
    const { context } = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const project = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] });
      projectId = project.id;
      childId = createTask(ctx.handle.db, {
        title: "Laden", projectId, status: "actionable",
        ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event).toBeDefined();
    const patch = (contextIds: number[]) => ctx.app.inject({
      method: "PATCH", url: `/api/projects/${projectId}`, payload: { contextIds },
    });
    expect((await patch([])).statusCode).toBe(200);
    expect((await patch([context.id])).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires only the opted-out member's episode before opt-in resumes", async () => {
    const member = addMember(ctx, "Mira");
    const other = addMember(ctx, "Alex");
    let otherId = 0;
    const { event } = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      otherId = createTask(ctx.handle.db, {
        title: "Other", status: "actionable", ownerMemberId: other.id,
        ownerInheritanceMode: "explicit", contextIds: [contextId], contextInheritanceMode: "explicit",
      }).id;
    });
    const db = ctx.handle.db;
    const otherEvent = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, otherId))).get()!;
    expect(otherEvent).toBeDefined();
    const set = (enabled: boolean) => ctx.app.inject({
      method: "PUT", url: "/api/push/preferences",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
      payload: { task_reminder: true, context_entered: enabled },
    });
    expect((await set(false)).statusCode).toBe(200);
    expect((await set(true)).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, otherEvent.id)).get()).toEqual(otherEvent);
  });

  it("retires a live opportunity when the Home Assistant connection is revoked", async () => {
    const member = addMember(ctx, "Mira");
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    const response = await ctx.app.inject({ method: "DELETE", url: "/api/integrations/home-assistant/connection" });
    expect(response.statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it.each(["dependency", "external-wait"] as const)("retires an episode across adding and removing a %s", async (kind) => {
    const member = addMember(ctx, "Mira");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    const blocker = createTask(ctx.handle.db, { title: "Blocker", status: "actionable" });
    const url = `/api/tasks/${task.id}/${kind === "dependency" ? "dependencies" : "external-wait"}`;
    const added = await ctx.app.inject({
      method: kind === "dependency" ? "POST" : "PUT", url,
      payload: kind === "dependency" ? { dependsOnTaskId: blocker.id } : { waitingFor: "Supplier" },
    });
    expect(added.statusCode).toBe(kind === "dependency" ? 201 : 200);
    expect((await ctx.app.inject({
      method: "DELETE", url: kind === "dependency" ? `${url}/${blocker.id}` : url,
    })).statusCode).toBe(200);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires an inherited context episode across a move and move back", async () => {
    const member = addMember(ctx, "Mira");
    let parentId = 0;
    let childId = 0;
    await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      parentId = createTask(ctx.handle.db, {
        title: "Context parent", status: "actionable", contextIds: [contextId], contextInheritanceMode: "explicit",
      }).id;
      childId = createTask(ctx.handle.db, {
        title: "Child", status: "actionable", parentTaskId: parentId,
        ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event).toBeDefined();
    const move = async (parentTaskId: number | null) => {
      const task = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${childId}` })).json();
      return ctx.app.inject({
        method: "POST", url: `/api/tasks/${childId}/move`,
        payload: { parentTaskId, projectId: null, expectedRevision: task.revision },
      });
    };
    expect((await move(null)).statusCode).toBe(200);
    expect((await move(parentId)).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires an inherited task episode when its project is archived", async () => {
    const member = addMember(ctx, "Mira");
    let projectId = 0;
    let childId = 0;
    await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      childId = createTask(ctx.handle.db, {
        title: "Laden", projectId, status: "actionable",
        ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event).toBeDefined();
    expect((await ctx.app.inject({ method: "POST", url: `/api/projects/${projectId}/archive`, payload: {} })).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires a selected Boolean episode when an earlier project task reopens", async () => {
    const member = addMember(ctx, "Mira");
    let firstId = 0;
    let selectedId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      firstId = createTask(ctx.handle.db, {
        title: "First", projectId, status: "done", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      selectedId = createTask(ctx.handle.db, {
        title: "Second", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, selectedId))).get()!;
    expect(event).toBeDefined();
    const post = (action: string) => ctx.app.inject({ method: "POST", url: `/api/tasks/${firstId}/${action}`, payload: {} });
    expect((await post("reopen")).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
    expect((await post("complete")).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires a displaced Boolean episode when an earlier task's owner is deleted", async () => {
    const member = addMember(ctx, "Mira");
    const removed = addMember(ctx, "Alex");
    let firstId = 0;
    let selectedId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      firstId = createTask(ctx.handle.db, {
        title: "First", projectId, status: "actionable", ownerMemberId: removed.id, ownerInheritanceMode: "explicit",
      }).id;
      selectedId = createTask(ctx.handle.db, {
        title: "Second", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, selectedId))).get()!;
    expect(event).toBeDefined();
    const durable = db.insert(schema.notificationEvents).values({
      kind: "task_reminder", recipientMemberId: member.id, entityType: "task",
      entityId: selectedId, entityTitle: "Second", sourceKey: "member-deletion-reminder",
    }).returning().get();
    expect((await ctx.app.inject({ method: "DELETE", url: `/api/members/${removed.id}` })).statusCode).toBe(204);
    const retired = db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()!;
    expect(retired.contextRetiredAt).not.toBeNull();
    expect((await ctx.app.inject({ method: "POST", url: `/api/tasks/${firstId}/complete`, payload: {} })).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(retired);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, durable.id)).get()).toEqual(durable);
  });

  it("retires an inherited owner opportunity across owner A→B→A", async () => {
    const member = addMember(ctx, "Mira");
    const otherMember = addMember(ctx, "Alex");
    let parentId = 0;
    let childId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      parentId = createTask(ctx.handle.db, {
        title: "Parent", status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
        contextIds: [contextId], contextInheritanceMode: "explicit",
      }).id;
      childId = createTask(ctx.handle.db, { title: "Child", status: "actionable", parentTaskId: parentId }).id;
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event).toBeDefined();
    expect(event.recipientMemberId).toBe(member.id);
    updateTask(db, parentId, { ownerMemberId: otherMember.id });
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    updateTask(db, parentId, { ownerMemberId: member.id });
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it("retires an inherited opportunity across accepted handoffs and reversal", async () => {
    const member = addMember(ctx, "Mira");
    const other = addMember(ctx, "Alex");
    let parentId = 0;
    let childId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      parentId = createTask(ctx.handle.db, {
        title: "Parent", status: "actionable", ownerMemberId: member.id,
        ownerInheritanceMode: "explicit", contextIds: [contextId], contextInheritanceMode: "explicit",
      }).id;
      childId = createTask(ctx.handle.db, { title: "Child", status: "actionable", parentTaskId: parentId }).id;
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event.recipientMemberId).toBe(member.id);
    const durable = db.insert(schema.notificationEvents).values({
      kind: "task_reminder", recipientMemberId: member.id, entityType: "task",
      entityId: childId, entityTitle: "Child", sourceKey: "handoff-durable",
    }).returning().get();
    const parent = db.select().from(schema.workItems).where(eq(schema.workItems.id, parentId)).get()!;
    const offer = offerResponsibility(db, "task", parentId, other.id, parent.revision, { actorMemberId: member.id });
    resolveResponsibilityHandoff(db, offer.id, "accept", { actorMemberId: other.id });
    const retired = db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, event.id)).get()!;
    expect(retired.contextRetiredAt).not.toBeNull();
    const transferred = db.select().from(schema.workItems).where(eq(schema.workItems.id, parentId)).get()!;
    const reverse = offerResponsibility(db, "task", parentId, member.id, transferred.revision, { actorMemberId: other.id });
    resolveResponsibilityHandoff(db, reverse.id, "accept", { actorMemberId: member.id });
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(retired);
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, durable.id)).get()).toEqual(durable);
  });

  it("retires a selected Boolean episode when a successor is inserted earlier", async () => {
    const member = addMember(ctx, "Mira");
    let predecessorId = 0;
    let selectedId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      predecessorId = createTask(ctx.handle.db, {
        title: "Finished", projectId, status: "done", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      selectedId = createTask(ctx.handle.db, {
        title: "Selected", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, selectedId))).get()!;
    expect(event).toBeDefined();
    const response = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${predecessorId}/successors`,
      payload: { title: "New earlier step", ownerMemberId: member.id, ownerInheritanceMode: "explicit" },
    });
    expect(response.statusCode).toBe(201);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect((await ctx.app.inject({ method: "DELETE", url: `/api/tasks/${response.json().id}` })).statusCode).toBe(204);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it("retires a selected Boolean episode when siblings reorder and restore", async () => {
    const member = addMember(ctx, "Mira");
    let firstId = 0;
    let secondId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      firstId = createTask(ctx.handle.db, {
        title: "First", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      secondId = createTask(ctx.handle.db, {
        title: "Second", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, firstId))).get()!;
    expect(event).toBeDefined();
    const move = async (position: number) => {
      const task = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${secondId}` })).json();
      return ctx.app.inject({
        method: "POST", url: `/api/tasks/${secondId}/move`,
        payload: { position, expectedRevision: task.revision },
      });
    };
    expect((await move(0)).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect((await move(1)).statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it.each(["single", "batch"] as const)("retires a parent Boolean episode after %s child creation and deletion", async (mode) => {
    const member = addMember(ctx, "Mira");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    const child = mode === "single"
      ? createTask(ctx.handle.db, { title: "Child", parentTaskId: task.id, status: "actionable" })
      : createTaskStepBatchForTask(ctx.handle.db, task.id, {
          expectedRevision: task.revision, steps: [{ title: "Child" }],
        }).tasks[0]!;
    const db = ctx.handle.db;
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect((await ctx.app.inject({ method: "DELETE", url: `/api/tasks/${child.id}` })).statusCode).toBe(204);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires an additional Boolean next action when its selection flag is removed and restored", async () => {
    const member = addMember(ctx, "Mira");
    let selectedId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      createTask(ctx.handle.db, {
        title: "First", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      });
      selectedId = createTask(ctx.handle.db, {
        title: "Additional", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      updateTask(ctx.handle.db, selectedId, { additionalNextAction: true });
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, selectedId))).get()!;
    expect(event).toBeDefined();
    updateTask(db, selectedId, { additionalNextAction: false });
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    updateTask(db, selectedId, { additionalNextAction: true });
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it("retires a selected Boolean episode when an earlier sibling is unblocked and blocked again", async () => {
    const member = addMember(ctx, "Mira");
    let firstId = 0;
    let blockerId = 0;
    let selectedId = 0;
    const unrelated = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      blockerId = createTask(ctx.handle.db, { title: "Blocker", status: "actionable" }).id;
      firstId = createTask(ctx.handle.db, {
        title: "First", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      selectedId = createTask(ctx.handle.db, {
        title: "Second", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      addDependency(ctx.handle.db, firstId, blockerId);
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, selectedId))).get()!;
    expect(event).toBeDefined();
    removeDependency(db, firstId, blockerId);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    addDependency(db, firstId, blockerId);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, unrelated.event.id)).get()?.contextRetiredAt).toBeNull();
  });

  it.each(["resolve", "follow-up"] as const)("retires a selected Boolean episode when an earlier sibling's wait resolves via %s", async (mode) => {
    const member = addMember(ctx, "Mira");
    let firstId = 0;
    let selectedId = 0;
    await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      const projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      firstId = createTask(ctx.handle.db, {
        title: "First", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      selectedId = createTask(ctx.handle.db, {
        title: "Second", projectId, status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      upsertExternalWait(ctx.handle.db, firstId, { waitingFor: "Response" });
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, selectedId))).get()!;
    expect(event).toBeDefined();
    if (mode === "resolve") resolveExternalWait(db, firstId);
    else followUpExternalWait(db, firstId, { action: "resolve", content: "Resolved" });
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
    upsertExternalWait(db, firstId, { waitingFor: "Response" });
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires an episode across task-to-project conversion and reversal", async () => {
    const member = addMember(ctx, "Mira");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    const convert = await ctx.app.inject({
      method: "POST", url: `/api/tasks/${task.id}/convert-to-story`,
      payload: { status: "backlog", expectedRevision: task.revision },
    });
    expect(convert.statusCode).toBe(201);
    const project = (await ctx.app.inject({ method: "GET", url: `/api/projects/${task.id}` })).json();
    expect((await ctx.app.inject({
      method: "POST", url: `/api/projects/${task.id}/convert-to-task`,
      payload: { expectedRevision: project.revision },
    })).statusCode).toBe(201);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it("retires an opportunity when the task is deleted", async () => {
    const member = addMember(ctx, "Mira");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    expect((await ctx.app.inject({ method: "DELETE", url: `/api/tasks/${task.id}` })).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it.each([false, true])("retires inherited episodes on project deletion (delete tasks: %s)", async (deleteTasks) => {
    const member = addMember(ctx, "Mira");
    let projectId = 0;
    let childId = 0;
    await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      projectId = createProject(ctx.handle.db, { title: "Solar", contextIds: [contextId] }).id;
      childId = createTask(ctx.handle.db, {
        title: "Laden", projectId, status: "actionable",
        ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      }).id;
      activateProject(ctx.handle.db, projectId, { ownerMemberId: member.id });
    });
    const db = ctx.handle.db;
    const event = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event).toBeDefined();
    expect((await ctx.app.inject({
      method: "DELETE", url: `/api/projects/${projectId}?deleteTasks=${deleteTasks}`,
    })).statusCode).toBe(204);
    expect(db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.contextRetiredAt).not.toBeNull();
  });

  it.each([
    ["complete", false],
    ["complete", true],
    ["cancel", false],
    ["cancel", true],
  ] as const)("retires a %s episode before reopening (delivered: %s)", async (transition, delivered) => {
    const member = addMember(ctx, "Mira");
    const other = addMember(ctx, "Alex");
    let otherTaskId = 0;
    const { task, event } = await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      otherTaskId = createTask(ctx.handle.db, {
        title: "Andere Aufgabe", status: "actionable", ownerMemberId: other.id,
        ownerInheritanceMode: "explicit", contextIds: [contextId], contextInheritanceMode: "explicit",
      }).id;
    });
    const subscription = ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/lifecycle", memberId: member.id,
      p256dh: "key", auth: "auth", locale: "de",
    }).returning().get();
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    if (delivered) {
      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
      expect(send).toHaveBeenCalledTimes(1);
    }
    const original = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()!;
    const otherEvent = ctx.handle.db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, otherTaskId))).get()!;
    expect(otherEvent).toBeDefined();
    const receipts = ctx.handle.db.select().from(schema.contextNotificationDeliveries).all();
    expect(receipts).toHaveLength(delivered ? 1 : 0);
    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder", recipientMemberId: member.id, actorMemberId: null,
      entityType: "task", entityId: task.id, entityTitle: task.title, sourceKey: "lifecycle-reminder",
    });
    const durable = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.sourceKey, "lifecycle-reminder")).get()!;
    const post = (action: string, payload: object = {}) => ctx.app.inject({
      method: "POST", url: `/api/tasks/${task.id}/${action}`, payload,
    });

    expect((await post(transition, { expectedRevision: task.revision + 1 })).statusCode).toBe(409);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(original);
    expect((await post(transition)).statusCode).toBe(200);
    const retired = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()!;
    expect(retired.contextRetiredAt).not.toBeNull();
    if (delivered) expect(retired.processedAt).toBe(original.processedAt);
    expect((await post("reopen")).statusCode).toBe(200);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(retired);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, otherEvent.id)).get()).toEqual(otherEvent);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, durable.id)).get()).toEqual(durable);
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual(receipts);

    send.mockClear();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send.mock.calls.every((call) => JSON.parse(call[1]).kind !== "context_entered")).toBe(true);
    expect(subscription.memberId).toBe(member.id);
  });

  it.each([
    ["complete", "complete_children"],
    ["complete", "cancel_children"],
    ["cancel", "complete_children"],
    ["cancel", "cancel_children"],
    ["complete", "leave_open"],
    ["cancel", "leave_open"],
  ] as const)("respects %s descendant policy %s for live episodes", async (transition, policy) => {
    const member = addMember(ctx, "Mira");
    let parentId = 0;
    let childId = 0;
    await createLiveContextOpportunity(ctx, member.id, (contextId) => {
      parentId = createTask(ctx.handle.db, { title: "Parent", status: "actionable" }).id;
      childId = createTask(ctx.handle.db, {
        title: "Child", status: "actionable", parentTaskId: parentId,
        ownerMemberId: member.id, ownerInheritanceMode: "explicit",
        contextIds: [contextId], contextInheritanceMode: "explicit",
      }).id;
    });
    const event = ctx.handle.db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, childId))).get()!;
    expect(event).toBeDefined();
    const post = (id: number, action: string, payload: object = {}) => ctx.app.inject({
      method: "POST", url: `/api/tasks/${id}/${action}`, payload,
    });
    expect((await post(parentId, transition)).statusCode).toBe(409);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(event);
    expect((await post(parentId, transition, { descendantsPolicy: policy })).statusCode).toBe(200);
    const after = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()!;
    if (policy === "leave_open") {
      expect(after).toEqual(event);
    } else {
      expect(after.contextRetiredAt).not.toBeNull();
      expect((await post(childId, "reopen")).statusCode).toBe(200);
      expect(ctx.handle.db.select().from(schema.notificationEvents)
        .where(eq(schema.notificationEvents.id, event.id)).get()).toEqual(after);
    }
  });

  it.each([
    {
      change: "completion",
      update: (taskId: number, otherMemberId: number) =>
        updateTask(ctx.handle.db, taskId, {
          status: "done",
          completedOn: new Date().toISOString().slice(0, 10),
        }),
    },
    {
      change: "deferral",
      update: (taskId: number, otherMemberId: number) =>
        updateTask(ctx.handle.db, taskId, { status: "someday" }),
    },
    {
      change: "owner handoff",
      update: (taskId: number, otherMemberId: number) =>
        updateTask(ctx.handle.db, taskId, { ownerMemberId: otherMemberId }),
    },
  ])("retires a failed context retry after $change", async ({ update }) => {
    const member = addMember(ctx, "Mira");
    const otherMember = addMember(ctx, "Alex");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/retry",
      memberId: member.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    const send = vi.fn<PushTransport["send"]>().mockRejectedValue(new Error("offline"));

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send).toHaveBeenCalledTimes(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()?.processedAt).toBeNull();

    update(task.id, otherMember.id);
    send.mockClear();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).not.toHaveBeenCalled();
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toMatchObject({
        processedAt: expect.any(String),
        contextRetiredAt: expect.any(String),
      });
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries)
      .where(eq(schema.contextNotificationDeliveries.notificationEventId, event.id)).all()).toEqual([]);
  });

  it("retires an opportunity when context freshness becomes unknown without another transition", async () => {
    const member = addMember(ctx, "Mira");
    const { event } = await createLiveContextOpportunity(ctx, member.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/stale",
      memberId: member.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    ctx.handle.db.update(schema.homeAssistantIntegrations)
      .set({ lastUpdateAt: new Date(Date.now() - 31 * 60_000).toISOString() })
      .run();
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).not.toHaveBeenCalled();
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toMatchObject({
        processedAt: expect.any(String),
        contextRetiredAt: expect.any(String),
      });
  });

  it("rechecks the executable-work selection for a Boolean-triggered episode", async () => {
      const member = addMember(ctx, "Mira");
      const { task } = await createLiveContextOpportunity(ctx, member.id);
      const tomorrow = new Date();
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      updateTask(ctx.handle.db, task.id, {
        scheduledDate: tomorrow.toISOString().slice(0, 10),
      });
      ctx.handle.db.insert(schema.pushSubscriptions).values({
        endpoint: "https://push.example/future",
        memberId: member.id,
        p256dh: "key",
        auth: "auth",
        locale: "de",
      }).run();
      const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);

      await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

      expect(send).not.toHaveBeenCalled();
      expect(ctx.handle.db.select().from(schema.notificationEvents).get()).toMatchObject({
        contextRetiredAt: expect.any(String),
        processedAt: expect.any(String),
      });
  });

  it("retires expired delivered episodes without projecting unbounded history", async () => {
    const member = addMember(ctx, "Mira");
    const { task, event } = await createLiveContextOpportunity(ctx, member.id);
    const oldCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const priorProcessedAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const subscription = ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/history",
      memberId: member.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).returning().get();
    ctx.handle.db.update(schema.notificationEvents)
      .set({ createdAt: oldCreatedAt, processedAt: priorProcessedAt })
      .where(eq(schema.notificationEvents.id, event.id)).run();
    ctx.handle.db.insert(schema.contextNotificationDeliveries).values({
      notificationEventId: event.id,
      pushSubscriptionId: subscription.id,
      deliveredAt: priorProcessedAt,
    }).run();
    ctx.handle.db.insert(schema.notificationEvents).values(
      Array.from({ length: 25 }, (_, index) => ({
        kind: "context_entered" as const,
        recipientMemberId: member.id,
        actorMemberId: null,
        entityType: "task" as const,
        entityId: task.id,
        entityTitle: task.title,
        sourceKey: `historical-context-${index}`,
        createdAt: oldCreatedAt,
        processedAt: priorProcessedAt,
      })),
    ).run();
    const graphLoad = vi.spyOn(Graph, "load");

    reconcileContextNotificationOpportunities(ctx.handle.db, new Date());

    expect(graphLoad).not.toHaveBeenCalled();
    graphLoad.mockRestore();
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()
      .every((row) => row.contextRetiredAt !== null)).toBe(true);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, event.id)).get()).toMatchObject({
        processedAt: priorProcessedAt,
        contextRetiredAt: expect.any(String),
      });
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toEqual([
      expect.objectContaining({
        notificationEventId: event.id,
        pushSubscriptionId: subscription.id,
        deliveredAt: priorProcessedAt,
      }),
    ]);
  });

  it("honors an opt-out changed during an earlier device send", async () => {
    const member = addMember(ctx, "Mira");
    await createLiveContextOpportunity(ctx, member.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values([
      {
        endpoint: "https://push.example/first",
        memberId: member.id,
        p256dh: "first-key",
        auth: "first-auth",
        locale: "de",
      },
      {
        endpoint: "https://push.example/second",
        memberId: member.id,
        p256dh: "second-key",
        auth: "second-auth",
        locale: "de",
      },
    ]).run();
    const send = vi.fn<PushTransport["send"]>(async (subscription) => {
      if (subscription.endpoint.endsWith("/first")) {
        const response = await ctx.app.inject({
          method: "PUT",
          url: "/api/push/preferences",
          headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
          payload: { task_reminder: true, context_entered: false },
        });
        expect(response.statusCode).toBe(200);
      }
    });

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].endpoint).toBe("https://push.example/first");
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toHaveLength(1);
  });

  it("does not send to a subscription rebound to another member during a device send", async () => {
    const member = addMember(ctx, "Mira");
    const otherMember = addMember(ctx, "Alex");
    await createLiveContextOpportunity(ctx, member.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/first",
      memberId: member.id,
      p256dh: "first-key",
      auth: "first-auth",
      locale: "de",
    }).run();
    const second = ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/rebound",
      memberId: member.id,
      p256dh: "old-key",
      auth: "old-auth",
      locale: "de",
    }).returning().get();
    const send = vi.fn<PushTransport["send"]>(async (subscription) => {
      if (subscription.endpoint.endsWith("/first")) {
        const response = await ctx.app.inject({
          method: "PUT",
          url: "/api/push/subscription",
          headers: { [ACTIVITY_ACTOR_HEADER]: String(otherMember.id) },
          payload: {
            endpoint: second.endpoint,
            p256dh: "new-key",
            auth: "new-auth",
            locale: "en",
            timezone: null,
          },
        });
        expect(response.statusCode).toBe(204);
      }
    });

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].endpoint).toBe("https://push.example/first");
    expect(ctx.handle.db.select().from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.id, second.id)).get()).toMatchObject({
        memberId: otherMember.id,
        p256dh: "new-key",
      });
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toHaveLength(1);
  });

  it("revalidates the critical-attention projection after an awaited device send", async () => {
    const hannes = addMember(ctx, "Hannes");
    ctx.handle.db.insert(schema.householdSettings)
      .values({ key: "timezone", value: "UTC" })
      .onConflictDoUpdate({
        target: schema.householdSettings.key,
        set: { value: "UTC" },
      }).run();
    ctx.handle.db.insert(schema.memberForegroundPresence)
      .values({
        memberId: hannes.id,
        lastForegroundAt: new Date(
          new Date("2026-04-02T12:00:00.000Z").getTime() - INACTIVE_FOREGROUND_THRESHOLD_MS,
        ).toISOString(),
      }).run();
    ctx.handle.db.insert(schema.pushSubscriptions).values([
      {
        endpoint: "https://push.example/first",
        memberId: hannes.id,
        p256dh: "key",
        auth: "auth",
        locale: "en",
      },
      {
        endpoint: "https://push.example/second",
        memberId: hannes.id,
        p256dh: "key",
        auth: "auth",
        locale: "en",
      },
    ]).run();
    const task = createTask(ctx.handle.db, {
      title: "Revalidated deadline",
      status: "actionable",
      dueDate: "2026-04-01",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
    });

    expect(enqueueCriticalAttention(
      ctx.handle.db,
      new Date("2026-04-02T12:00:00.000Z"),
    )).toBe(1);

    const sent: string[] = [];
    await dispatchNotificationEvents(ctx.handle.db, {
      send: async (subscription) => {
        sent.push(subscription.endpoint);
        if (subscription.endpoint.endsWith("/first")) {
          ctx.handle.db.update(schema.workItems)
            .set({ status: "done" })
            .where(eq(schema.workItems.id, task.id)).run();
        }
      },
    }, { error: vi.fn() }, new Date("2026-04-02T12:00:00.000Z"));

    expect(sent).toEqual(["https://push.example/first"]);
  });

  it("keeps critical-attention projection work bounded for a batch of pending events", async () => {
    const hannes = addMember(ctx, "Hannes");
    ctx.handle.db.insert(schema.householdSettings)
      .values({ key: "timezone", value: "UTC" })
      .onConflictDoUpdate({
        target: schema.householdSettings.key,
        set: { value: "UTC" },
      }).run();
    ctx.handle.db.insert(schema.memberForegroundPresence)
      .values({
        memberId: hannes.id,
        lastForegroundAt: new Date(
          new Date("2026-04-02T12:00:00.000Z").getTime() - INACTIVE_FOREGROUND_THRESHOLD_MS,
        ).toISOString(),
      }).run();
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/batch",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "en",
    }).run();
    const tasks = Array.from({ length: 20 }, (_, index) => createTask(ctx.handle.db, {
      title: `Batch deadline ${index}`,
      status: "actionable",
      dueDate: "2026-04-01",
      ownerMemberId: hannes.id,
      ownerInheritanceMode: "explicit",
    }));

    const events = tasks.map((task, index) =>
      ctx.handle.db.insert(schema.notificationEvents).values({
        kind: "critical_attention_batch",
        recipientMemberId: hannes.id,
        actorMemberId: null,
        entityType: "task",
        entityId: task.id,
        entityTitle: JSON.stringify({
          overdue: 1, today: 0, overdueProject: 0, todayProject: 0,
          important: 0, incoming: 0, declined: 0,
        }),
        sourceKey: `critical-attention-batch-test:${index}`,
      }).returning({ id: schema.notificationEvents.id }).get(),
    );
    ctx.handle.db.insert(schema.criticalAttentionCoverage).values(
      events.map((event, index) => ({
        memberId: hannes.id,
        coverageKey: `task:${tasks[index]!.id}:2026-04-01:overdue`,
        notificationEventId: event.id,
        coveredAt: "2026-04-02T12:00:00.000Z",
      })),
    ).run();

    const graphLoad = vi.spyOn(Graph, "load");
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);
    await dispatchNotificationEvents(
      ctx.handle.db,
      { send },
      { error: vi.fn() },
      new Date("2026-04-02T12:00:00.000Z"),
    );

    expect(send).toHaveBeenCalledTimes(1);
    // Two live-attention validation points, not 20 event-by-event projections.
    expect(graphLoad).toHaveBeenCalledTimes(4);
    graphLoad.mockRestore();
  });

  it("retries a transiently-failed subscription on a later pass without resending to one that already succeeded, while a 404/410 subscription is removed permanently", async () => {
    const hannes = addMember(ctx, "Hannes");
    const sarah = addMember(ctx, "Sarah");
    const { event } = await createLiveContextOpportunity(ctx, hannes.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values([
      {
        endpoint: "https://push.example/ok",
        memberId: hannes.id,
        p256dh: "key",
        auth: "auth",
        locale: "de",
      },
      {
        endpoint: "https://push.example/dead",
        memberId: hannes.id,
        p256dh: "key",
        auth: "auth",
        locale: "en",
      },
      {
        endpoint: "https://push.example/fail",
        memberId: hannes.id,
        p256dh: "key",
        auth: "auth",
        locale: "de",
      },
      {
        endpoint: "https://push.example/other-member",
        memberId: sarah.id,
        p256dh: "key",
        auth: "auth",
        locale: "de",
      },
    ]).run();
    let failShouldSucceed = false;
    const send = vi.fn(async (subscription: { endpoint: string }) => {
      if (subscription.endpoint.endsWith("/dead")) {
        throw { statusCode: 410 };
      }
      if (subscription.endpoint.endsWith("/fail") && !failShouldSucceed) {
        throw new Error("temporary");
      }
    });
    const logger = { error: vi.fn() };

    await dispatchNotificationEvents(ctx.handle.db, { send }, logger);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "https://push.example/other-member" }),
      expect.any(String),
      expect.anything(),
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(
      ctx.handle.db
        .select()
        .from(schema.pushSubscriptions)
        .where(eq(schema.pushSubscriptions.endpoint, "https://push.example/dead"))
        .get(),
    ).toBeUndefined();
    // The event as a whole is not yet processed: the "/fail" subscription
    // still needs a retry pass.
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toHaveLength(1);

    send.mockClear();
    failShouldSucceed = true;
    await dispatchNotificationEvents(ctx.handle.db, { send }, logger);
    // Only the still-outstanding "/fail" subscription is retried; "/ok"
    // already has a delivery record and must not be sent to again.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "https://push.example/fail" }),
      expect.any(String),
      expect.anything(),
    );
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });

  it("marks a single-subscription event processed once a 404/410 permanently removes it", async () => {
    const hannes = addMember(ctx, "Hannes");
    await createLiveContextOpportunity(ctx, hannes.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/dead",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    const send = vi.fn().mockRejectedValue({ statusCode: 404 });
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(
      ctx.handle.db.select().from(schema.pushSubscriptions).all(),
    ).toEqual([]);
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });

  it("suppresses disabled notification types without affecting other types", async () => {
    const hannes = addMember(ctx, "Hannes");
    const { task } = await createLiveContextOpportunity(ctx, hannes.id);
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/device",
      memberId: hannes.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();
    ctx.handle.db.insert(schema.pushNotificationPreferences).values({
      memberId: hannes.id,
      contextEntered: false,
    }).run();
    enqueueNotification(ctx.handle.db, {
      kind: "task_reminder",
      recipientMemberId: hannes.id,
      actorMemberId: null,
      entityType: "task",
      entityId: task.id,
      entityTitle: task.title,
      sourceKey: "enabled-reminder",
    });
    const send = vi.fn<PushTransport["send"]>().mockResolvedValue(undefined);

    await dispatchNotificationEvents(
      ctx.handle.db,
      { send },
      { error: vi.fn() },
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![1])).toEqual(
      expect.objectContaining({ kind: "task_reminder" }),
    );
    expect(
      ctx.handle.db
        .select()
        .from(schema.notificationEvents)
        .where(isNull(schema.notificationEvents.processedAt))
        .all(),
    ).toEqual([]);
  });
});
