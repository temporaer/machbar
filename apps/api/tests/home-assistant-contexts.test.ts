import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import * as schema from "../src/db/schema.js";
import { ChangeNotifier } from "../src/changeNotifier.js";
import {
  HOME_ASSISTANT_STALE_MS,
  contextAvailabilityForHousehold,
  contextAvailabilityForMember,
} from "../src/integrations/homeAssistant.js";
import { householdToday, householdTimezone } from "../src/domain/householdCalendar.js";
import { dispatchNotificationEvents } from "../src/notifications/delivery.js";
import {
  closeTestContext,
  createTestContext,
  type TestContext,
} from "./helpers.js";

describe("Home Assistant physical contexts", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  async function post(
    url: string,
    payload?: Record<string, unknown>,
    token?: string,
  ) {
    return await ctx.app.inject({
      method: "POST",
      url,
      ...(payload === undefined ? {} : { payload }),
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
  }

  async function connect() {
    const pairing = (
      await post("/api/integrations/home-assistant/pairing-code")
    ).json();
    return (
      await post("/api/integrations/home-assistant/pair", {
        pairingCode: pairing.code,
        protocolVersion: 3,
      })
    ).json() as { token: string };
  }

  it("rejects legacy zone definitions and associations in the boolean namespace without writing", async () => {
    const token = (await connect()).token;
    const observedAt = new Date().toISOString();
    const registrationId = "ca7a9cf4-b363-4f20-9db6-a1197cb10393";
    const externalId = `ha-boolean:${registrationId}`;
    const intake = {
      aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
      calendar: { entityId: null, state: "not_configured" },
    };
    expect((await post("/api/integrations/home-assistant/context", {
      protocolVersion: 4, observedAt, allowTransitionNotifications: false,
      contexts: [], people: [], intake,
      booleanContexts: [{
        registrationId, name: "PV", applicability: "household", personExternalId: null,
        notifyOnAvailable: false, active: true, state: "on", observedAt,
      }],
    }, token)).statusCode).toBe(204);
    const before = ctx.handle.db.select().from(schema.physicalContexts).all();
    for (const [contexts, personContexts] of [
      [[{ externalId, name: "Impostor" }], []],
      [[], [externalId]],
    ] as const) {
      const response = await post("/api/integrations/home-assistant/context", {
        protocolVersion: 3, observedAt, contexts,
        people: [{ externalId: "person.alex", name: "Alex", state: "known", contexts: personContexts }],
        intake,
      }, token);
      expect(response.statusCode).toBe(400);
      expect(ctx.handle.db.select().from(schema.physicalContexts).all()).toEqual(before);
    }
  });

  it("allows all supported poll versions before snapshots while rejecting unsupported versions", async () => {
    const token = (await connect()).token;
    const poll = (version: number, tokenValue = token) =>
      ctx.app.inject({
        method: "GET",
        url: `/api/integrations/home-assistant/requests/next?protocolVersion=${version}&waitSeconds=0`,
        headers: { authorization: ["Bearer", tokenValue].join(" ") },
      });

    expect((await poll(4)).statusCode).toBe(204);
    expect((await poll(3)).statusCode).toBe(204);
    const unsupported = await poll(5);
    expect(unsupported.statusCode).toBe(400);
    expect(unsupported.json().error.code).toBe("unsupported_protocol_version");
    expect((await poll(4, "invalid-token")).statusCode).toBe(401);
  });

  it("does not apply older or duplicate snapshots or refresh their freshness", async () => {
    const token = (await connect()).token;
    const base = Date.now();
    const id = "ca7a9cf4-b363-4f20-9db6-a1197cb10393";
    const snapshot = (time: number, state: "on" | "off") => ({
      protocolVersion: 4, observedAt: new Date(time).toISOString(),
      allowTransitionNotifications: true, contexts: [], people: [],
      booleanContexts: [{
        registrationId: id, name: "PV", applicability: "household",
        personExternalId: null, notifyOnAvailable: true, active: true, state,
        observedAt: new Date(time).toISOString(),
      }],
      intake: { aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
        calendar: { entityId: null, state: "not_configured" } },
    });
    const accepted = await post("/api/integrations/home-assistant/context", snapshot(base, "on"), token);
    expect(accepted.statusCode).toBe(204);
    expect(accepted.headers["x-machbar-snapshot-outcome"]).toBe("accepted");
    const before = ctx.handle.db.select().from(schema.physicalContexts).all();
    const integration = ctx.handle.db.select().from(schema.homeAssistantIntegrations).get()!;
    for (const time of [base - 1000, base]) {
      const replay = await post("/api/integrations/home-assistant/context", snapshot(time, "off"), token);
      expect(replay.statusCode).toBe(204);
      expect(replay.headers["x-machbar-snapshot-outcome"]).toBe("ignored");
      expect(ctx.handle.db.select().from(schema.physicalContexts).all()).toEqual(before);
      expect(ctx.handle.db.select().from(schema.homeAssistantIntegrations).get()!.lastUpdateAt).toBe(integration.lastUpdateAt);
    }
    const partialReplay = snapshot(base + 1000, "off");
    partialReplay.booleanContexts[0]!.observedAt = new Date(base - 1000).toISOString();
    const ignored = await post("/api/integrations/home-assistant/context", partialReplay, token);
    expect(ignored.statusCode).toBe(204);
    expect(ignored.headers["x-machbar-snapshot-outcome"]).toBe("ignored");
    expect(ctx.handle.db.select().from(schema.physicalContexts).all()).toEqual(before);
    const duplicate = snapshot(base + 2000, "on");
    duplicate.booleanContexts.push({
      ...duplicate.booleanContexts[0]!, registrationId: id.toUpperCase(),
    });
    expect((await post("/api/integrations/home-assistant/context", duplicate, token)).statusCode).toBe(400);
    expect(ctx.handle.db.select().from(schema.physicalContexts).all()).toEqual(before);
  });

  it("reports skewed snapshots and accepts a corrected observation without re-pairing", async () => {
    const token = (await connect()).token;
    const base = Date.now();
    const snapshot = (time: number, name: string) => ({
      protocolVersion: 4,
      observedAt: new Date(time).toISOString(),
      allowTransitionNotifications: false,
      contexts: [{ externalId: "zone.home", name, notifyOnAvailable: false }],
      people: [],
      booleanContexts: [],
      intake: {
        aiTask: {
          entityId: null,
          state: "not_configured",
          supportsAttachments: false,
        },
        calendar: { entityId: null, state: "not_configured" },
      },
    });

    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          snapshot(base, "Home"),
          token,
        )
      ).statusCode,
    ).toBe(204);
    const lastUpdateAt = ctx.handle.db
      .select()
      .from(schema.homeAssistantIntegrations)
      .get()!.lastUpdateAt;
    const skewed = await post(
      "/api/integrations/home-assistant/context",
      snapshot(base + 6 * 60_000, "Skewed"),
      token,
    );
    expect(skewed.statusCode).toBe(400);
    expect(skewed.json().error.code).toBe(
      "snapshot_observation_out_of_window",
    );
    expect(
      ctx.handle.db.select().from(schema.homeAssistantIntegrations).get()!
        .lastUpdateAt,
    ).toBe(lastUpdateAt);

    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          snapshot(base + 1000, "Corrected"),
          token,
        )
      ).statusCode,
    ).toBe(204);
    expect(
      ctx.handle.db
        .select()
        .from(schema.physicalContexts)
        .where(eq(schema.physicalContexts.externalId, "zone.home"))
        .get()!.name,
    ).toBe("Corrected");
    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          snapshot(base, "Replay"),
          token,
        )
      ).statusCode,
    ).toBe(204);
    expect(
      ctx.handle.db
        .select()
        .from(schema.physicalContexts)
        .where(eq(schema.physicalContexts.externalId, "zone.home"))
        .get()!.name,
    ).toBe("Corrected");
  });

  it("accepts fresh observations after re-pairing when the previous clock was ahead", async () => {
    const first = await connect();
    const id = "ca7a9cf4-b363-4f20-9db6-a1197cb10393";
    const snapshot = (observedAt: string, state: "on" | "off") => ({
      protocolVersion: 4, observedAt, allowTransitionNotifications: false, contexts: [], people: [],
      booleanContexts: [{
        registrationId: id, name: "PV", applicability: "household", personExternalId: null,
        notifyOnAvailable: false, active: true, state, observedAt,
      }],
      intake: { aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
        calendar: { entityId: null, state: "not_configured" } },
    });
    expect((await post("/api/integrations/home-assistant/context", snapshot(
      new Date(Date.now() + 60_000).toISOString(), "on",
    ), first.token)).statusCode).toBe(204);
    const second = await connect();
    expect((await post("/api/integrations/home-assistant/context", snapshot(
      new Date().toISOString(), "off",
    ), second.token)).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${id}`)).get()!.state).toBe("off");
  });

  it("inherits, overrides, and clears project context requirements", async () => {
    const context = ctx.handle.db
      .insert(schema.physicalContexts)
      .values({
        source: "home_assistant",
        externalId: "zone.home",
        name: "Zuhause",
      })
      .returning()
      .get();
    const project = (
      await post("/api/projects", {
        title: "Garten",
        contextIds: [context.id],
      })
    ).json();
    const parent = (
      await post("/api/tasks", { title: "Planen", projectId: project.id })
    ).json();
    const child = (
      await post(`/api/tasks/${parent.id}/children`, { title: "Einkaufen" })
    ).json();

    expect(parent.effectiveContexts).toEqual([
      expect.objectContaining({ id: context.id }),
    ]);
    expect(child.effectiveContexts).toEqual([
      expect.objectContaining({ id: context.id }),
    ]);

    const explicit = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${child.id}`,
      payload: {
        contextInheritanceMode: "explicit",
        contextIds: [context.id],
        expectedRevision: child.revision,
      },
    });

    expect(explicit.json().explicitContexts).toEqual([
      expect.objectContaining({ id: context.id }),
    ]);

    const cleared = await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${child.id}`,
      payload: {
        contextInheritanceMode: "none",
        contextIds: [],
        expectedRevision: explicit.json().revision,
      },
    });

    expect(cleared.json().effectiveContexts).toEqual([]);
  });

  it("uses a registered household boolean context without requiring a person mapping", async () => {
    const member = (await post("/api/members", { name: "Hannes" })).json() as {
      id: number;
    };
    const pairing = (
      await post("/api/integrations/home-assistant/pairing-code")
    ).json();
    const paired = await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code,
      protocolVersion: 4,
    });
    expect(paired.statusCode).toBe(200);
    const token = paired.json().token as string;
    const registrationId = "ca7a9cf4-b363-4f20-9db6-a1197cb10393";
    let sequence = 0;
    const snapshot = (
      state: "on" | "off" | "unknown",
      active = true,
      allowTransitionNotifications = false,
    ) => {
      const observedAt = new Date(Date.now() + sequence++).toISOString();
      return post(
        "/api/integrations/home-assistant/context",
        {
          protocolVersion: 4,
          observedAt,
          allowTransitionNotifications,
          contexts: [
            {
              externalId: "zone.home",
              name: "Zuhause",
              notifyOnAvailable: false,
            },
          ],
          people: [],
          booleanContexts: [
            {
              registrationId,
              name: "PV surplus",
              applicability: "household",
              personExternalId: null,
              notifyOnAvailable: false,
              active,
              state: active ? state : "unknown",
              observedAt,
            },
          ],
          intake: {
            aiTask: {
              entityId: null,
              state: "not_configured",
              supportsAttachments: false,
            },
            calendar: { entityId: null, state: "not_configured" },
          },
        },
        token,
      );
    };

    expect((await snapshot("off")).statusCode).toBe(204);
    const context = (await ctx.app.inject({
      method: "GET",
      url: "/api/integrations/home-assistant/status",
    }))
      .json()
      .contexts.find(
        (candidate: { externalId: string }) =>
          candidate.externalId === `ha-boolean:${registrationId}`,
      );
    expect(context).toMatchObject({
      kind: "boolean",
      applicability: "household",
      state: "off",
      notifyOnAvailable: false,
    });
    const task = (
      await post("/api/tasks", {
        title: "Laden",
        status: "actionable",
        ownerMemberId: member.id,
        ownerInheritanceMode: "explicit",
        contextInheritanceMode: "explicit",
        contextIds: [context.id],
      })
    ).json();
    expect(
      contextAvailabilityForMember(
        ctx.handle.db,
        task.effectiveContexts,
        member.id,
      ).status,
    ).toBe("unavailable");

    expect((await snapshot("on")).statusCode).toBe(204);
    const updated = (
      await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/home-assistant/status",
      })
    )
      .json()
      .contexts.find(
        (candidate: { externalId: string }) =>
          candidate.externalId === `ha-boolean:${registrationId}`,
      );
    expect(updated.state).toBe("on");
    expect(
      contextAvailabilityForMember(
        ctx.handle.db,
        task.effectiveContexts,
        member.id,
      ).status,
    ).toBe("available");
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual(
      [],
    );
    const contextLink = ctx.handle.db
      .select()
      .from(schema.workItemPhysicalContexts)
      .where(eq(schema.workItemPhysicalContexts.workItemId, task.id))
      .get()!;
    const revision = ctx.handle.db
      .select()
      .from(schema.workItems)
      .where(eq(schema.workItems.id, task.id))
      .get()!.revision;

    const legacy = await post(
      "/api/integrations/home-assistant/context",
      {
        protocolVersion: 3,
        observedAt: new Date().toISOString(),
        contexts: [],
        people: [],
        intake: {
          aiTask: {
            entityId: null,
            state: "not_configured",
            supportsAttachments: false,
          },
          calendar: { entityId: null, state: "not_configured" },
        },
      },
      token,
    );
    expect(legacy.statusCode).toBe(204);
    expect(legacy.headers["x-machbar-snapshot-outcome"]).toBeUndefined();
    const afterLegacy = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.id, context.id))
      .get()!;
    expect(afterLegacy.active).toBe(true);
    expect(afterLegacy.state).toBe("on");
    expect(
      contextAvailabilityForMember(
        ctx.handle.db,
        task.effectiveContexts,
        member.id,
      ).status,
    ).toBe("unknown");

    expect((await snapshot("unknown", false)).statusCode).toBe(204);
    const retired = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.id, context.id))
      .get()!;
    expect(retired).toMatchObject({
      active: false,
      state: "unknown",
      externalId: `ha-boolean:${registrationId}`,
    });
    expect(
      ctx.handle.db
        .select()
        .from(schema.workItemPhysicalContexts)
        .where(eq(schema.workItemPhysicalContexts.workItemId, task.id))
        .get(),
    ).toEqual(contextLink);
    expect(
      ctx.handle.db
        .select()
        .from(schema.workItems)
        .where(eq(schema.workItems.id, task.id))
        .get()!.revision,
    ).toBe(revision);
    expect(
      contextAvailabilityForMember(
        ctx.handle.db,
        task.effectiveContexts,
        member.id,
      ).status,
    ).toBe("unknown");
  });

  it("keeps protocol 3 AI Task capabilities ready while reporting the newer protocol", async () => {
    const pairing = (
      await post("/api/integrations/home-assistant/pairing-code")
    ).json();
    const paired = await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code,
      protocolVersion: 3,
    });
    const token = paired.json().token as string;
    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          {
            protocolVersion: 3,
            observedAt: new Date().toISOString(),
            contexts: [],
            people: [],
            intake: {
              aiTask: {
                entityId: "ai_task.household",
                state: "ok",
                supportsAttachments: false,
              },
              calendar: { entityId: null, state: "not_configured" },
            },
          },
          token,
        )
      ).statusCode,
    ).toBe(204);

    const status = (
      await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/home-assistant/status",
      })
    ).json();
    expect(status.protocolOutdated).toBe(true);
    expect(status.intakeReady).toBe(true);
  });

  it("treats a far-future boolean observation as unknown, not fresh", async () => {
    const member = (await post("/api/members", { name: "Future signal" })).json() as {
      id: number;
    };
    const pairing = (
      await post("/api/integrations/home-assistant/pairing-code")
    ).json();
    const paired = await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code,
      protocolVersion: 4,
    });
    const token = paired.json().token as string;
    const registrationId = "e8f20a5c-5362-4d05-b0e6-730da6c0b878";
    const futureObservedAt = new Date(Date.now() + 6 * 60_000).toISOString();
    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          {
            protocolVersion: 4,
            observedAt: new Date().toISOString(),
            allowTransitionNotifications: false,
            contexts: [],
            people: [],
            booleanContexts: [
              {
                registrationId,
                name: "Future signal",
                applicability: "household",
                personExternalId: null,
                notifyOnAvailable: false,
                active: true,
                state: "on",
                observedAt: futureObservedAt,
              },
            ],
            intake: {
              aiTask: {
                entityId: null,
                state: "not_configured",
                supportsAttachments: false,
              },
              calendar: { entityId: null, state: "not_configured" },
            },
          },
          token,
        )
      ).statusCode,
    ).toBe(204);

    const context = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationId}`))
      .get()!;
    expect(contextAvailabilityForMember(ctx.handle.db, [context], member.id).status)
      .toBe("unknown");
    const status = (
      await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/home-assistant/status",
      })
    ).json();
    expect(
      status.contexts.find(
        (candidate: { id: number }) => candidate.id === context.id,
      ).state,
    ).toBe("unknown");
  });

  it("limits personal boolean contexts to the mapped person and keeps unknown distinct", async () => {
    const alex = (await post("/api/members", { name: "Alex" })).json() as {
      id: number;
    };
    const blair = (await post("/api/members", { name: "Blair" })).json() as {
      id: number;
    };
    const paired = await post("/api/integrations/home-assistant/pair", {
      pairingCode: (await post("/api/integrations/home-assistant/pairing-code")).json()
        .code,
      protocolVersion: 4,
    });
    const token = paired.json().token as string;
    const registrationIds = {
      alex: "d724e9f2-f14b-4bb3-b110-cc5216cf2130",
      blair: "552f868c-f893-4af6-b1ca-2859b03582c9",
      unmapped: "b0ca6f1c-40ee-4be6-b0a2-870f580ab0c2",
    };
    let snapshotSequence = 0;
    const makeSnapshot = (
      alexState: "on" | "off" | "unknown",
      allowTransitionNotifications = false,
      alexLocation: "known" | "unknown" = alexState === "unknown" ? "unknown" : "known",
    ) => {
      const observedAt = new Date(Date.now() + snapshotSequence++).toISOString();
      return {
        protocolVersion: 4,
        observedAt,
        allowTransitionNotifications,
        contexts: [] as Array<{ externalId: string; name: string; notifyOnAvailable: boolean }>,
        people: [
          {
            externalId: "person.alex",
            name: "Alex",
            state: alexLocation,
            contexts: [],
          },
          {
            externalId: "person.blair",
            name: "Blair",
            state: "known",
            contexts: [],
          },
        ],
        booleanContexts: [
          {
            registrationId: registrationIds.alex,
            name: "Alex is in the office",
            applicability: "person",
            personExternalId: "person.alex",
            notifyOnAvailable: false,
            active: true,
            state: alexState,
            observedAt,
          },
          {
            registrationId: registrationIds.blair,
            name: "Blair is in the office",
            applicability: "person",
            personExternalId: "person.blair",
            notifyOnAvailable: false,
            active: true,
            state: "on",
            observedAt,
          },
          {
            registrationId: registrationIds.unmapped,
            name: "Unmapped person office",
            applicability: "person",
            personExternalId: "person.unmapped",
            notifyOnAvailable: false,
            active: true,
            state: "on",
            observedAt,
          },
        ],
        intake: {
          aiTask: {
            entityId: null,
            state: "not_configured",
            supportsAttachments: false,
          },
          calendar: { entityId: null, state: "not_configured" },
        },
      };
    };

    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          makeSnapshot("on"),
          token,
        )
      ).statusCode,
    ).toBe(204);
    for (const [externalId, memberId] of [
      ["person.alex", alex.id],
      ["person.blair", blair.id],
    ] as const) {
      expect(
        (
          await ctx.app.inject({
            method: "PUT",
            url: `/api/integrations/home-assistant/people/${externalId}/mapping`,
            payload: { memberId },
          })
        ).statusCode,
      ).toBe(204);
    }

    const alexContext = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationIds.alex}`))
      .get()!;
    const blairContext = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationIds.blair}`))
      .get()!;
    const unmappedContext = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationIds.unmapped}`))
      .get()!;

    expect(
      contextAvailabilityForMember(ctx.handle.db, [alexContext], alex.id).status,
    ).toBe("available");
    expect(
      contextAvailabilityForMember(ctx.handle.db, [alexContext], blair.id).status,
    ).toBe("unavailable");
    expect(
      contextAvailabilityForMember(ctx.handle.db, [unmappedContext], blair.id).status,
    ).toBe("unknown");
    expect(
      contextAvailabilityForHousehold(ctx.handle.db, [
        alexContext,
        blairContext,
      ]).status,
    ).toBe("unavailable");

    expect((await post("/api/integrations/home-assistant/context", makeSnapshot("off", false, "unknown"), token)).statusCode).toBe(204);
    expect(contextAvailabilityForMember(ctx.handle.db, [alexContext], alex.id).status).toBe("unavailable");
    expect((await post("/api/integrations/home-assistant/context", makeSnapshot("on", false, "unknown"), token)).statusCode).toBe(204);
    expect(contextAvailabilityForMember(ctx.handle.db, [alexContext], alex.id).status).toBe("available");

    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          makeSnapshot("unknown"),
          token,
        )
      ).statusCode,
    ).toBe(204);
    expect(
      contextAvailabilityForMember(
        ctx.handle.db,
        [alexContext],
        alex.id,
      ).status,
    ).toBe("unknown");
    expect(contextAvailabilityForMember(ctx.handle.db, [alexContext], blair.id).status)
      .toBe("unavailable");
    const mixed = makeSnapshot("unknown");
    mixed.contexts.push({ externalId: "zone.home", name: "Home", notifyOnAvailable: false });
    mixed.people[1]!.state = "unknown";
    expect((await post("/api/integrations/home-assistant/context", mixed, token)).statusCode).toBe(204);
    const home = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.home")).get()!;
    expect(contextAvailabilityForMember(ctx.handle.db, [home, alexContext], blair.id).status)
      .toBe("unavailable");
    for (const requirements of [
      [blairContext, alexContext],
      [alexContext, blairContext],
      [home, blairContext],
    ]) {
      ctx.handle.db.update(schema.physicalContexts).set({ state: "off" })
        .where(eq(schema.physicalContexts.id, blairContext.id)).run();
      expect(contextAvailabilityForMember(ctx.handle.db, requirements, blair.id).status)
        .toBe("unavailable");
    }
    ctx.handle.db.update(schema.physicalContexts).set({ active: false })
      .where(eq(schema.physicalContexts.id, alexContext.id)).run();
    expect(contextAvailabilityForMember(ctx.handle.db, [alexContext, blairContext], blair.id).status)
      .toBe("unavailable");
  });

  it("notifies only when an opted-in context completes a known available transition", async () => {
    const member = (await post("/api/members", { name: "Mira" })).json() as {
      id: number;
    };
    const pairing = (
      await post("/api/integrations/home-assistant/pairing-code")
    ).json();
    const paired = await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code,
      protocolVersion: 4,
    });
    const token = paired.json().token as string;
    const registrationId = "c525e3a9-6aed-4ba1-8382-8ebffad4cf2e";
    let sequence = 0;
    const snapshot = (
      signal: "on" | "off" | "unknown",
      personContexts: string[],
      allowTransitionNotifications: boolean,
    ) => {
      const observedAt = new Date(Date.now() + sequence++).toISOString();
      return post(
        "/api/integrations/home-assistant/context",
        {
          protocolVersion: 4,
          observedAt,
          allowTransitionNotifications,
          contexts: [
            {
              externalId: "zone.home",
              name: "Zuhause",
              notifyOnAvailable: false,
            },
            {
              externalId: "zone.shop",
              name: "Laden",
              notifyOnAvailable: true,
            },
          ],
          people: [
            {
              externalId: "person.mira",
              name: "Mira",
              state: "known",
              contexts: personContexts,
            },
          ],
          booleanContexts: [
            {
              registrationId,
              name: "PV surplus",
              applicability: "household",
              personExternalId: null,
              notifyOnAvailable: true,
              active: true,
              state: signal,
              observedAt,
            },
          ],
          intake: {
            aiTask: {
              entityId: null,
              state: "not_configured",
              supportsAttachments: false,
            },
            calendar: { entityId: null, state: "not_configured" },
          },
        },
        token,
      );
    };
    expect((await snapshot("off", ["zone.home"], false)).statusCode).toBe(204);
    await ctx.app.inject({
      method: "PUT",
      url: "/api/integrations/home-assistant/people/person.mira/mapping",
      payload: { memberId: member.id },
    });
    const home = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.home"))
      .get()!;
    const solar = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationId}`))
      .get()!;
    const task = (
      await post("/api/tasks", {
        title: "Laden starten",
        status: "actionable",
        ownerMemberId: member.id,
        ownerInheritanceMode: "explicit",
        contextInheritanceMode: "explicit",
        contextIds: [home.id, solar.id],
      })
    ).json();
    const revision = task.revision;
    const workTask = (
      await ctx.app.inject({ method: "POST", url: "/api/tasks", headers: {
        [ACTIVITY_ACTOR_HEADER]: String(member.id),
      }, payload: {
        title: "Work solar",
        status: "actionable",
        scope: "work",
        ownerMemberId: member.id,
        ownerInheritanceMode: "explicit",
        contextInheritanceMode: "explicit",
        contextIds: [home.id, solar.id],
      } })
    ).json();
    expect(ctx.handle.db.select().from(schema.workItems)
      .where(eq(schema.workItems.id, workTask.id)).get()?.privacyOwnerMemberId).toBeNull();
    const tomorrowDate = new Date(`${householdToday(ctx.handle.db)}T00:00:00.000Z`);
    tomorrowDate.setUTCDate(tomorrowDate.getUTCDate() + 1);
    const futureTask = (await post("/api/tasks", {
      title: "Future solar",
      status: "actionable",
      scheduledDate: tomorrowDate.toISOString().slice(0, 10),
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit",
      contextIds: [home.id, solar.id],
    })).json();
    const timezone = householdTimezone(ctx.handle.db);
    const localParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date());
    const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(
      localParts.find((part) => part.type === "weekday")!.value,
    ) + 1;
    const currentMinute =
      Number(localParts.find((part) => part.type === "hour")!.value) * 60 +
      Number(localParts.find((part) => part.type === "minute")!.value);
    const insideWindow = weekday <= 5 && currentMinute >= 540 && currentMinute < 1020;
    const closedWindowTask = (await post("/api/tasks", {
      title: "Closed-window solar",
      status: "actionable",
      availabilityRule: {
        kind: "weekly",
        match: insideWindow ? "outside" : "inside",
        windows: [{ weekdays: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }],
      },
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit",
      contextIds: [home.id, solar.id],
    })).json();
    const clarificationTask = (await post("/api/tasks", {
      title: "Unclarified solar",
      status: "actionable",
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit",
      contextIds: [home.id, solar.id],
    })).json();
    await ctx.app.inject({
      method: "PATCH",
      url: `/api/tasks/${clarificationTask.id}`,
      payload: {
        needsClarification: true,
        expectedRevision: clarificationTask.revision,
      },
    });
    const containerTask = (await post("/api/tasks", {
      title: "Container solar",
      status: "actionable",
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit",
      contextIds: [home.id, solar.id],
    })).json();
    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${containerTask.id}/children`,
      payload: { title: "Unclarified child", needsClarification: true },
    });

    expect((await snapshot("on", ["zone.home"], true)).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "context_entered",
        recipientMemberId: member.id,
        entityId: task.id,
        entityTitle: "PV surplus: Laden starten",
      }),
      expect.objectContaining({
        kind: "context_entered",
        recipientMemberId: member.id,
        entityId: workTask.id,
      }),
    ]));
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(2);
    const notificationEntityIds = ctx.handle.db
      .select({ entityId: schema.notificationEvents.entityId })
      .from(schema.notificationEvents)
      .all()
      .map(({ entityId }) => entityId);
    expect(notificationEntityIds).not.toContain(futureTask.id);
    expect(notificationEntityIds).not.toContain(closedWindowTask.id);
    expect(notificationEntityIds).not.toContain(clarificationTask.id);
    expect(notificationEntityIds).not.toContain(containerTask.id);
    await snapshot("on", ["zone.home"], true);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()
      .every((event) => event.contextRetiredAt === null)).toBe(true);
    await snapshot("on", ["zone.shop"], true);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()
      .every((event) => event.contextRetiredAt !== null)).toBe(true);
    await snapshot("off", ["zone.shop"], true);
    await snapshot("on", ["zone.shop"], true);
    await snapshot("on", ["zone.home"], true);
    await snapshot("unknown", ["zone.home"], true);
    await snapshot("on", ["zone.home"], true);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(2);
    expect(
      ctx.handle.db
        .select()
        .from(schema.workItems)
        .where(eq(schema.workItems.id, task.id))
        .get()!.revision,
    ).toBe(revision);
  });

  it("retires snapshot opportunities without reviving failed deliveries on re-entry", async () => {
    const member = (await post("/api/members", { name: "Mira" })).json() as { id: number };
    const other = (await post("/api/members", { name: "Alex" })).json() as { id: number };
    const pairing = (await post("/api/integrations/home-assistant/pairing-code")).json();
    const token = (await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code, protocolVersion: 4,
    })).json().token as string;
    const registrationId = "c525e3a9-6aed-4ba1-8382-8ebffad4cf2e";
    let sequence = 0;
    const snapshot = (state: "on" | "off" | "unknown", active = true) => {
      const observedAt = new Date(Date.now() + sequence++).toISOString();
      return post("/api/integrations/home-assistant/context", {
        protocolVersion: 4, observedAt, allowTransitionNotifications: true,
        contexts: [], people: [],
        booleanContexts: [{
          registrationId, name: "PV", applicability: "household",
          personExternalId: null, notifyOnAvailable: true, active, state: active ? state : "unknown", observedAt,
        }],
        intake: {
          aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
          calendar: { entityId: null, state: "not_configured" },
        },
      }, token);
    };
    expect((await snapshot("off")).statusCode).toBe(204);
    const context = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationId}`)).get()!;
    const task = (await post("/api/tasks", {
      title: "Laden", status: "actionable", ownerMemberId: member.id,
      ownerInheritanceMode: "explicit", contextInheritanceMode: "explicit", contextIds: [context.id],
    })).json();
    ctx.handle.db.insert(schema.pushSubscriptions).values([
      { endpoint: "https://push.example/first", memberId: member.id, p256dh: "key", auth: "auth", locale: "de" },
      { endpoint: "https://push.example/second", memberId: member.id, p256dh: "key", auth: "auth", locale: "de" },
      { endpoint: "https://push.example/other", memberId: other.id, p256dh: "key", auth: "auth", locale: "de" },
    ]).run();
    expect((await snapshot("on")).statusCode).toBe(204);
    const first = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).get()!;
    const send = vi.fn(async (subscription: { endpoint: string }) => {
      if (subscription.endpoint.endsWith("/second")) throw new Error("offline");
    });

    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send).toHaveBeenCalledTimes(2);
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()).toHaveLength(1);
    expect((await snapshot("off")).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, first.id)).get()).toMatchObject({
        contextRetiredAt: expect.any(String),
      });
    expect((await snapshot("on")).statusCode).toBe(204);
    send.mockClear();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });
    expect(send).toHaveBeenCalledTimes(2);
    const episodes = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all();
    expect(episodes).toHaveLength(2);
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all())
      .toEqual(expect.arrayContaining([expect.objectContaining({ notificationEventId: first.id })]));
    expect((await snapshot("unknown")).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, episodes[1]!.id)).get()).toMatchObject({
        contextRetiredAt: expect.any(String),
      });
    expect((await snapshot("on")).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all()).toHaveLength(2);
    expect((await snapshot("off")).statusCode).toBe(204);
    expect((await snapshot("on")).statusCode).toBe(204);
    const third = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all()[2]!;
    const racingSend = vi.fn(async () => {
      expect((await snapshot("on", false)).statusCode).toBe(204);
    });
    await dispatchNotificationEvents(ctx.handle.db, { send: racingSend }, { error: vi.fn() });
    expect(racingSend).toHaveBeenCalledTimes(1);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.id, third.id)).get()).toMatchObject({
        contextRetiredAt: expect.any(String),
      });
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all())
      .toEqual(expect.arrayContaining([expect.objectContaining({ notificationEventId: third.id })]));
  });

  it("keeps ordinary zone-entry delivery independent of the Boolean Today-selection gate", async () => {
    const member = (await post("/api/members", { name: "Mira" })).json() as { id: number };
    const pairing = (await post("/api/integrations/home-assistant/pairing-code")).json();
    const token = (await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code,
      protocolVersion: 4,
    })).json().token as string;
    let sequence = 0;
    const snapshot = (personContexts: string[], allowTransitionNotifications: boolean) => {
      const observedAt = new Date(Date.now() + sequence++).toISOString();
      return post("/api/integrations/home-assistant/context", {
        protocolVersion: 4,
        observedAt,
        allowTransitionNotifications,
        contexts: [
          { externalId: "zone.home", name: "Zuhause", notifyOnAvailable: false },
          { externalId: "zone.shop", name: "Laden", notifyOnAvailable: true },
        ],
        people: [{
          externalId: "person.mira",
          name: "Mira",
          state: "known",
          contexts: personContexts,
        }],
        booleanContexts: [],
        intake: {
          aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
          calendar: { entityId: null, state: "not_configured" },
        },
      }, token);
    };
    expect((await snapshot(["zone.home"], false)).statusCode).toBe(204);
    expect((await ctx.app.inject({
      method: "PUT",
      url: "/api/integrations/home-assistant/people/person.mira/mapping",
      payload: { memberId: member.id },
    })).statusCode).toBe(204);
    const shop = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.shop")).get()!;
    const tomorrow = new Date(`${householdToday(ctx.handle.db)}T00:00:00.000Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const task = (await post("/api/tasks", {
      title: "Laden außerhalb Today",
      status: "actionable",
      scheduledDate: tomorrow.toISOString().slice(0, 10),
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit",
      contextIds: [shop.id],
    })).json();
    ctx.handle.db.insert(schema.pushSubscriptions).values({
      endpoint: "https://push.example/zone",
      memberId: member.id,
      p256dh: "key",
      auth: "auth",
      locale: "de",
    }).run();

    expect((await snapshot(["zone.shop"], true)).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).get()).toMatchObject({
        kind: "context_entered",
        recipientMemberId: member.id,
      });
    const send = vi.fn();
    await dispatchNotificationEvents(ctx.handle.db, { send }, { error: vi.fn() });

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retires a shared task opportunity only for the member who leaves its zone", async () => {
    const mira = (await post("/api/members", { name: "Mira" })).json() as { id: number };
    const alex = (await post("/api/members", { name: "Alex" })).json() as { id: number };
    const { token } = await connect();
    let sequence = 0;
    const baseTime = Date.now();
    const snapshot = (miraIn: boolean, alexIn: boolean, time = baseTime + sequence++) => post(
      "/api/integrations/home-assistant/context", {
        protocolVersion: 3, observedAt: new Date(time).toISOString(),
        contexts: [{ externalId: "zone.shop", name: "Shop" }],
        people: [
          { externalId: "person.mira", name: "Mira", state: "known", contexts: miraIn ? ["zone.shop"] : [] },
          { externalId: "person.alex", name: "Alex", state: "known", contexts: alexIn ? ["zone.shop"] : [] },
        ],
        intake: {
          aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
          calendar: { entityId: null, state: "not_configured" },
        },
      }, token,
    );
    expect((await snapshot(false, false)).statusCode).toBe(204);
    for (const [person, member] of [["mira", mira], ["alex", alex]] as const) {
      expect((await ctx.app.inject({
        method: "PUT", url: `/api/integrations/home-assistant/people/person.${person}/mapping`,
        payload: { memberId: member.id },
      })).statusCode).toBe(204);
    }
    const zone = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.shop")).get()!;
    const parent = (await post("/api/tasks", {
      title: "Shopping", status: "actionable",
      contextInheritanceMode: "explicit", contextIds: [zone.id],
    })).json();
    const task = (await post("/api/tasks", {
      title: "Shared shopping", status: "actionable", parentTaskId: parent.id,
    })).json();
    expect((await snapshot(true, true)).statusCode).toBe(204);
    const events = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all();
    expect(events.map((event) => event.recipientMemberId).sort()).toEqual([mira.id, alex.id].sort());
    ctx.handle.db.insert(schema.pushSubscriptions).values([mira, alex].map((member) => ({
      endpoint: `https://push.example/${member.id}`, memberId: member.id,
      p256dh: "key", auth: "auth", locale: "de" as const,
    }))).run();
    await dispatchNotificationEvents(ctx.handle.db, { send: vi.fn().mockResolvedValue(undefined) }, { error: vi.fn() });
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all()
      .every((event) => event.processedAt !== null)).toBe(true);
    expect((await snapshot(false, false, baseTime)).statusCode).toBe(204);
    expect(ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all()
      .every((event) => event.contextRetiredAt === null)).toBe(true);
    expect((await snapshot(false, true)).statusCode).toBe(204);
    const after = ctx.handle.db.select().from(schema.notificationEvents)
      .where(eq(schema.notificationEvents.entityId, task.id)).all();
    expect(after.find((event) => event.recipientMemberId === mira.id)?.contextRetiredAt).toEqual(expect.any(String));
    expect(after.find((event) => event.recipientMemberId === alex.id)?.contextRetiredAt).toBeNull();
    expect(ctx.handle.db.select().from(schema.contextNotificationDeliveries).all()
      .filter((delivery) => events.some((event) => event.id === delivery.notificationEventId))).toHaveLength(2);
  });

  it("retires only the excluded member's shared episode across work scope and back", async () => {
    const mira = (await post("/api/members", { name: "Mira" })).json() as { id: number };
    const alex = (await post("/api/members", { name: "Alex" })).json() as { id: number };
    const db = ctx.handle.db;
    const { token } = await connect();
    const bindings = [mira, alex].map((member) => ({
      endpoint: `https://push.example/scope-${member.id}`, p256dh: "key", auth: "auth", locale: "de",
    }));
    for (const [index, member] of [mira, alex].entries()) {
      const registration = await ctx.app.inject({
        method: "PUT", url: "/api/push/subscription",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) }, payload: bindings[index],
      });
      expect(registration.statusCode).toBe(204);
    }
    let sequence = 0;
    const snapshot = (inside: boolean) => post("/api/integrations/home-assistant/context", {
      protocolVersion: 3, observedAt: new Date(Date.now() + sequence++).toISOString(),
      contexts: [{ externalId: "zone.shop", name: "Shop" }],
      people: [mira, alex].map((member) => ({
        externalId: `person.${member.id}`, name: String(member.id), state: "known",
        contexts: inside ? ["zone.shop"] : [],
      })),
      intake: { aiTask: { entityId: null, state: "not_configured", supportsAttachments: false }, calendar: { entityId: null, state: "not_configured" } },
    }, token);
    expect((await snapshot(false)).statusCode).toBe(204);
    for (const member of [mira, alex]) {
      const mapping = await ctx.app.inject({
        method: "PUT", url: `/api/integrations/home-assistant/people/person.${member.id}/mapping`,
        payload: { memberId: member.id },
      });
      expect(mapping.statusCode).toBe(204);
    }
    const zone = db.select().from(schema.physicalContexts).where(eq(schema.physicalContexts.externalId, "zone.shop")).get()!;
    const root = (await post("/api/tasks", {
      title: "Shared root", status: "actionable", contextInheritanceMode: "explicit", contextIds: [zone.id],
    })).json();
    const child = (await post("/api/tasks", { title: "Shared child", status: "actionable", parentTaskId: root.id })).json();
    const unrelated = (await post("/api/tasks", {
      title: "Other work", status: "actionable", ownerMemberId: alex.id, ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit", contextIds: [zone.id],
    })).json();
    expect((await snapshot(true)).statusCode).toBe(204);
    const events = db.select().from(schema.notificationEvents).where(and(
      eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, child.id),
    )).all();
    const unrelatedEvent = db.select().from(schema.notificationEvents).where(and(
      eq(schema.notificationEvents.kind, "context_entered"), eq(schema.notificationEvents.entityId, unrelated.id),
    )).get()!;
    expect(unrelatedEvent.recipientMemberId).toBe(alex.id);
    expect(events.map((event) => event.recipientMemberId).sort()).toEqual([mira.id, alex.id].sort());
    const send = vi.fn().mockResolvedValue(undefined);
    await dispatchNotificationEvents(db, { send }, { error: vi.fn() });
    expect(send.mock.calls.filter(([, payload]) => JSON.parse(payload).entity?.id === child.id)).toHaveLength(2);
    const receipts = db.select().from(schema.contextNotificationDeliveries).all();
    const durable = db.insert(schema.notificationEvents).values({
      kind: "task_reminder", recipientMemberId: alex.id, entityType: "task", entityId: child.id,
      entityTitle: "Shared child", sourceKey: "scope-durable", processedAt: new Date().toISOString(),
    }).returning().get();
    const validate = async (member: typeof mira) => {
      const event = events.find((row) => row.recipientMemberId === member.id)!;
      const binding = bindings[member.id === mira.id ? 0 : 1]!;
      const response = await ctx.app.inject({
        method: "POST", url: "/api/push/context-validity",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
        payload: { endpoint: binding.endpoint, p256dh: binding.p256dh, auth: binding.auth,
          recipientMemberId: member.id, episodes: [{ id: event.id, taskId: child.id }] },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().validEpisodeIds as number[];
    };
    expect(await validate(mira)).toEqual([events.find((event) => event.recipientMemberId === mira.id)!.id]);
    expect(await validate(alex)).toEqual([events.find((event) => event.recipientMemberId === alex.id)!.id]);
    const work = await ctx.app.inject({
      method: "PATCH", url: `/api/tasks/${root.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(mira.id) },
      payload: { scope: "work", ownerMemberId: mira.id, ownerInheritanceMode: "explicit", expectedRevision: root.revision },
    });
    expect(work.statusCode, work.body).toBe(200);
    const miraEvent = events.find((event) => event.recipientMemberId === mira.id)!;
    const alexEvent = events.find((event) => event.recipientMemberId === alex.id)!;
    const retired = db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, alexEvent.id)).get()!;
    expect(retired.contextRetiredAt).not.toBeNull();
    expect(retired.processedAt).not.toBeNull();
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, miraEvent.id)).get()?.contextRetiredAt).toBeNull();
    expect(await validate(mira)).toEqual([miraEvent.id]);
    expect(await validate(alex)).toEqual([]);
    const hidden = await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(alex.id) } });
    expect(hidden.statusCode).toBe(404);
    const visible = await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(mira.id) } });
    expect(visible.statusCode).toBe(200);
    const restored = await ctx.app.inject({
      method: "PATCH", url: `/api/tasks/${root.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(mira.id) },
      payload: { scope: "household", ownerMemberId: null, ownerInheritanceMode: "none", expectedRevision: work.json().revision },
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(await validate(alex)).toEqual([]);
    expect(await validate(mira)).toEqual([miraEvent.id]);
    const restoredVisibility = await ctx.app.inject({ method: "GET", url: `/api/tasks/${child.id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(alex.id) } });
    expect(restoredVisibility.statusCode).toBe(200);
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, alexEvent.id)).get()).toEqual(retired);
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, unrelatedEvent.id)).get()?.contextRetiredAt).toBeNull();
    expect(db.select().from(schema.contextNotificationDeliveries).all()).toEqual(receipts);
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, durable.id)).get()).toEqual(durable);
  });

  it("retires only mapping-dependent opportunities on same-zone person replacement", async () => {
    const mira = (await post("/api/members", { name: "Mira" })).json() as { id: number };
    const alex = (await post("/api/members", { name: "Alex" })).json() as { id: number };
    const pairing = (await post("/api/integrations/home-assistant/pairing-code")).json();
    const token = (await post("/api/integrations/home-assistant/pair", {
      pairingCode: pairing.code, protocolVersion: 4,
    })).json().token as string;
    let sequence = 0;
    const registrationId = "d47a9cf4-b363-4f20-9db6-a1197cb10393";
    const snapshot = (entered: boolean) => {
      const observedAt = new Date(Date.now() + sequence++).toISOString();
      return post("/api/integrations/home-assistant/context", {
        protocolVersion: 4, observedAt, allowTransitionNotifications: entered,
        contexts: [{ externalId: "zone.shop", name: "Shop", notifyOnAvailable: true }],
        people: [
          { externalId: "person.mira", name: "Mira", state: "known", contexts: entered ? ["zone.shop"] : [] },
          { externalId: "person.alternate", name: "Alternate", state: "known", contexts: ["zone.shop"] },
          { externalId: "person.alex", name: "Alex", state: "known", contexts: entered ? ["zone.shop"] : [] },
        ],
        booleanContexts: [{
          registrationId, name: "Solar", applicability: "household", personExternalId: null,
          notifyOnAvailable: true, active: true, state: entered ? "on" : "off", observedAt,
        }],
        intake: {
          aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
          calendar: { entityId: null, state: "not_configured" },
        },
      }, token);
    };
    const map = (person: string, memberId: number | null) => ctx.app.inject({
      method: "PUT", url: `/api/integrations/home-assistant/people/${person}/mapping`, payload: { memberId },
    });
    expect((await snapshot(false)).statusCode).toBe(204);
    expect((await map("person.mira", mira.id)).statusCode).toBe(204);
    expect((await map("person.alex", alex.id)).statusCode).toBe(204);
    const zone = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.shop")).get()!;
    const solar = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationId}`)).get()!;
    const create = async (title: string, memberId: number, contextId: number) => (await post("/api/tasks", {
      title, status: "actionable", ownerMemberId: memberId, ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit", contextIds: [contextId],
    })).json();
    const miraZone = await create("Mira shop", mira.id, zone.id);
    const alexZone = await create("Alex shop", alex.id, zone.id);
    const miraSolar = await create("Mira solar", mira.id, solar.id);
    expect((await snapshot(true)).statusCode).toBe(204);
    const db = ctx.handle.db;
    const eventFor = (id: number) => db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.entityId, id), eq(schema.notificationEvents.kind, "context_entered"))).get()!;
    const old = eventFor(miraZone.id);
    const other = eventFor(alexZone.id);
    const unrelated = eventFor(miraSolar.id);
    expect([old, other, unrelated].every(Boolean)).toBe(true);
    expect((await map("person.mira", mira.id)).statusCode).toBe(204);
    expect(eventFor(miraZone.id)).toEqual(old);
    expect((await map("person.alternate", mira.id)).statusCode).toBe(204);
    expect(eventFor(miraZone.id).contextRetiredAt).not.toBeNull();
    expect(eventFor(alexZone.id)).toEqual(other);
    expect(eventFor(miraSolar.id)).toEqual(unrelated);
    expect((await map("person.mira", mira.id)).statusCode).toBe(204);
    expect(eventFor(miraZone.id).contextRetiredAt).not.toBeNull();
    expect((await snapshot(false)).statusCode).toBe(204);
    expect((await snapshot(true)).statusCode).toBe(204);
    const episodes = db.select().from(schema.notificationEvents)
      .where(and(eq(schema.notificationEvents.entityId, miraZone.id), eq(schema.notificationEvents.kind, "context_entered"))).all();
    expect(episodes).toHaveLength(2);
    const next = episodes[1]!;
    expect(next.contextRetiredAt).toBeNull();
    expect((await map("person.mira", null)).statusCode).toBe(204);
    expect((await map("person.mira", mira.id)).statusCode).toBe(204);
    expect(db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.id, next.id))
      .get()?.contextRetiredAt).not.toBeNull();
  });

  it("limits the machine token to household task synchronization", async () => {
    const token = await connect();
    const response = await post(
      "/api/integrations/home-assistant/tasks/sync",
      { sourceKey: "api:task", relevant: true, title: "HA-Aufgabe" },
      token.token,
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: "active" });
    expect(ctx.handle.db.select().from(schema.workItems).get()!.scope).toBe(
      "household",
    );
    expect(
      (await post(
        "/api/integrations/home-assistant/tasks/sync",
        { sourceKey: "priority-1", relevant: true, title: "P1", priority: 1 },
        token.token,
      )).statusCode,
    ).toBe(200);
    expect(
      (await post(
        "/api/integrations/home-assistant/tasks/sync",
        {
          sourceKey: "priority-5",
          relevant: true,
          title: "P5",
          priority: 5,
          deadlineReminder: null,
        },
        token.token,
      )).statusCode,
    ).toBe(200);
    expect(
      (await post(
        "/api/integrations/home-assistant/tasks/sync",
        { sourceKey: "priority-0", relevant: true, title: "Invalid", priority: 0 },
        token.token,
      )).statusCode,
    ).toBe(400);
    expect(
      (await post("/api/integrations/home-assistant/tasks/sync", {
        sourceKey: "unauthenticated",
        relevant: true,
        title: "Nein",
      })).statusCode,
    ).toBe(401);
  });

  it("validates and accepts nullable deadline reminders", async () => {
    const token = await connect();
    const valid = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "deadline-valid",
        relevant: true,
        title: "Frist",
        deadlineReminder: {
          daysBefore: 1,
          time: "19:00",
          timezone: "Europe/Berlin",
        },
      },
      token.token,
    );
    expect(valid.statusCode).toBe(200);
    expect(ctx.handle.db.select().from(schema.taskReminders).get()).toMatchObject({
      kind: "deadline_relative",
      daysBefore: 1,
      time: "19:00",
      timezone: "Europe/Berlin",
    });

    const invalid = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "deadline-invalid",
        relevant: true,
        title: "Ungültig",
        deadlineReminder: {
          daysBefore: -1,
          time: "19:00",
          timezone: "Europe/Berlin",
        },
      },
      token.token,
    );
    expect(invalid.statusCode).toBe(400);

    const plural = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "deadline-plural",
        relevant: true,
        title: "Mehrere Fristen",
        deadlineReminders: [
          {
            key: "early",
            daysBefore: 5,
            time: "19:00",
            timezone: "Europe/Berlin",
          },
          {
            key: "eve",
            daysBefore: 1,
            time: "19:00",
            timezone: "Europe/Berlin",
          },
        ],
      },
      token.token,
    );
    expect(plural.statusCode).toBe(200);
    expect(ctx.handle.db.select().from(schema.taskReminders).all()).toHaveLength(3);

    const duplicate = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "deadline-duplicate",
        relevant: true,
        title: "Doppelt",
        deadlineReminders: [
          { key: "same", daysBefore: 1, time: "19:00", timezone: "Europe/Berlin" },
          { key: "same", daysBefore: 2, time: "19:00", timezone: "Europe/Berlin" },
        ],
      },
      token.token,
    );
    expect(duplicate.statusCode).toBe(400);

    const both = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "deadline-both",
        relevant: true,
        title: "Beide",
        deadlineReminder: null,
        deadlineReminders: [],
      },
      token.token,
    );
    expect(both.statusCode).toBe(400);
  });

  it("accepts and clears canonical revisit instants without partial writes", async () => {
    const token = await connect();
    const valid = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "availability-valid",
        relevant: true,
        title: "Bibliothek",
        revisitAt: "2026-10-13T22:00:00.000Z",
      },
      token.token,
    );
    expect(valid.statusCode).toBe(200);
    const task = ctx.handle.db.select().from(schema.workItems).get()!;
    expect(task).toMatchObject({
      revisitAt: "2026-10-13T22:00:00.000Z",
    });

    const incomplete = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "availability-incomplete",
        relevant: true,
        title: "Ungültig",
        revisitAt: "not-a-timestamp",
      },
      token.token,
    );
    expect(incomplete.statusCode).toBe(400);
    expect(ctx.handle.db.select().from(schema.workItems).all()).toHaveLength(1);

    const cleared = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "availability-valid",
        relevant: true,
        revisitAt: null,
      },
      token.token,
    );
    expect(cleared.statusCode).toBe(200);
    expect(ctx.handle.db.select().from(schema.workItems).get()).toMatchObject({
      revisitAt: null,
    });
  });

  it("advertises occurrence support only to the paired HA client and preserves week identity over HTTP", async () => {
    const { token } = await connect();
    const url = "/api/integrations/home-assistant/tasks/sync";
    expect((await ctx.app.inject({ method: "GET", url })).statusCode).toBe(401);
    const capability = await ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
    expect(capability.statusCode).toBe(200);
    expect(capability.json()).toEqual({ occurrenceKeys: true });
    const input = { sourceKey: "example:weekly-check", occurrenceKey: "2026-W46", relevant: true, title: "Weekly check", scheduledDate: "2026-11-10" };
    const first = await post(url, input, token);
    expect(first.statusCode, first.body).toBe(200);
    const repeated = await post(url, { ...input, scheduledDate: "2026-11-11" }, token);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().taskId).toBe(first.json().taskId);
    expect(ctx.handle.db.select().from(schema.workItems).get()).toMatchObject({ scheduledDate: "2026-11-10", dueDate: null });
    const invalid = await post(url, { ...input, occurrenceKey: "2026-W47", reactivateCompleted: true }, token);
    expect(invalid.statusCode).toBe(400);
    expect(ctx.handle.db.select().from(schema.externalTaskOccurrences).all()).toHaveLength(1);
  });

  it("rejects converted routine members through the paired public endpoint without writes", async () => {
    const { token } = await connect();
    const url = "/api/integrations/home-assistant/tasks/sync";
    const input = { sourceKey: "example:converted-routine", occurrenceKey: "2026-W46", relevant: true, title: "Weekly check", scheduledDate: "2026-11-09" };
    const created = await post(url, input, token);
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().taskId;
    const owner = (await post("/api/members", { name: "Owner" })).json();
    const updated = await ctx.app.inject({ method: "PATCH", url: `/api/tasks/${id}`, payload: { ownerMemberId: owner.id, ownerInheritanceMode: "explicit", expectedRevision: 1 } });
    expect(updated.statusCode, updated.body).toBe(200);
    const conversion = await post(`/api/tasks/${id}/convert-to-story`, {
      status: "backlog", expectedRevision: updated.json().revision,
    });
    expect(conversion.statusCode, conversion.body).toBe(201);
    const before = ctx.handle.sqlite.serialize();
    for (const occurrence of [{ occurrenceKey: "2026-W46", scheduledDate: "2026-11-09" }, { occurrenceKey: "2026-W47", scheduledDate: "2026-11-16" }]) {
      const result = await post(url, { ...input, ...occurrence }, token);
      expect(result.statusCode, result.body).toBe(404);
      expect(result.json().error.code).toBe("task_not_found");
      expect(ctx.handle.sqlite.serialize()).toEqual(before);
    }
  });

  it("returns 204 without creating a task for an unknown irrelevant source", async () => {
    const token = await connect();
    const response = await post(
      "/api/integrations/home-assistant/tasks/sync",
      { sourceKey: "unknown-irrelevant", relevant: false },
      token.token,
    );
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    expect(ctx.handle.db.select().from(schema.workItems).all()).toHaveLength(0);
  });

  it("resolves mapped people and rejects unmapped or unknown people", async () => {
    const member = (await post("/api/members", { name: "Hannes" })).json() as {
      id: number;
    };
    const token = await connect();
    await post("/api/integrations/home-assistant/context", {
      protocolVersion: 3,
      observedAt: new Date().toISOString(),
      contexts: [],
      people: [
        { externalId: "person.hannes", name: "Hannes", state: "known", contexts: [] },
        { externalId: "person.unmapped", name: "Unmapped", state: "known", contexts: [] },
      ],
      intake: {
        aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
        calendar: { entityId: null, state: "not_configured" },
      },
    }, token.token);
    await ctx.app.inject({
      method: "PUT",
      url: "/api/integrations/home-assistant/people/person.hannes/mapping",
      payload: { memberId: member.id },
      headers: { authorization: "Bearer " + token.token },
    });

    const mapped = await post(
      "/api/integrations/home-assistant/tasks/sync",
      {
        sourceKey: "mapped-owner",
        relevant: true,
        title: "Assigned task",
        person: "person.hannes",
      },
      token.token,
    );
    expect(mapped.statusCode).toBe(200);
    expect(ctx.handle.db.select().from(schema.workItems).get()?.ownerMemberId)
      .toBe(member.id);

    const unmapped = await post(
      "/api/integrations/home-assistant/tasks/sync",
      { sourceKey: "unmapped-owner", relevant: true, title: "Unmapped", person: "person.unmapped" },
      token.token,
    );
    expect(unmapped.statusCode).toBe(400);
    expect(unmapped.json().error.code).toBe("identifier_invalid");

    const unknown = await post(
      "/api/integrations/home-assistant/tasks/sync",
      { sourceKey: "unknown-owner", relevant: true, title: "Unknown", person: "person.unknown" },
      token.token,
    );
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error.code).toBe("identifier_invalid");
  });

  it("rejects a revoked Home Assistant token for task synchronization", async () => {
    const token = await connect();
    expect((await ctx.app.inject({
      method: "DELETE",
      url: "/api/integrations/home-assistant/connection",
      headers: { authorization: "Bearer " + token.token },
    }))
      .statusCode).toBe(204);
    const response = await post(
      "/api/integrations/home-assistant/tasks/sync",
      { sourceKey: "revoked", relevant: true, title: "Revoked" },
      token.token,
    );
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("integration_token_revoked");
  });

  it("pairs once, stores only hashes, and moves work between Today and Waiting", async () => {
    const member = (
      await post("/api/members", { name: "Mira" })
    ).json() as { id: number };
    const pairing = (
      await post("/api/integrations/home-assistant/pairing-code")
    ).json() as { code: string };
    const paired = (
      await post("/api/integrations/home-assistant/pair", {
        pairingCode: pairing.code,
        protocolVersion: 3,
      })
    ).json() as { token: string };
    expect(
      ctx.handle.db.select().from(schema.homeAssistantPairingCodes).get()
        ?.codeHash,
    ).not.toContain(pairing.code);
    expect(
      ctx.handle.db.select().from(schema.homeAssistantIntegrations).get()
        ?.tokenHash,
    ).not.toContain(paired.token);
    expect(
      (
        await post("/api/integrations/home-assistant/pair", {
          pairingCode: pairing.code,
          protocolVersion: 3,
        })
      ).statusCode,
    ).toBe(401);

    let snapshotSequence = 0;
    const snapshot = (contexts: string[]) =>
      post(
        "/api/integrations/home-assistant/context",
        {
          protocolVersion: 3,
          observedAt: new Date(Date.now() + snapshotSequence++).toISOString(),
          contexts: [
            { externalId: "zone.home", name: "Zuhause" },
            { externalId: "zone.shop", name: "Laden" },
          ],
          people: [
            {
              externalId: "person.mira",
              name: "Mira",
              state: "known",
              contexts,
            },
          ],
          intake: {
            aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
            calendar: { entityId: null, state: "not_configured" },
          },
        },
        paired.token,
      );
    await snapshot([]);
    await ctx.app.inject({
      method: "PUT",
      url: "/api/integrations/home-assistant/people/person.mira/mapping",
      payload: { memberId: member.id },
    });
    const context = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.shop"))
      .get()!;
    const task = (
      await post("/api/tasks", {
        title: "Keller aufräumen",
        status: "actionable",
        ownerMemberId: member.id,
        ownerInheritanceMode: "explicit",
        contextInheritanceMode: "explicit",
        contextIds: [context.id],
      })
    ).json();

    const date = new Date().toISOString().slice(0, 10);
    const unavailableAgenda = (
      await ctx.app.inject({
        method: "GET",
        url: `/api/agenda/today?scope=mine&memberId=${member.id}&date=${date}`,
      })
    ).json();
    expect(unavailableAgenda.unscheduled).toEqual([]);
    const waiting = (
      await ctx.app.inject({
        method: "GET",
        url: `/api/waiting?scope=mine&memberId=${member.id}`,
      })
    ).json();
    expect(waiting[0]).toMatchObject({
      task: { id: task.id },
      reasons: [{ type: "context" }],
    });

    await snapshot(["zone.shop"]);
    const availableAgenda = (
      await ctx.app.inject({
        method: "GET",
        url: `/api/agenda/today?scope=mine&memberId=${member.id}&date=${date}`,
      })
    ).json();
    expect(availableAgenda.unscheduled).toEqual([
      expect.objectContaining({ id: task.id }),
    ]);
    expect(
      (
        await ctx.app.inject({
          method: "GET",
          url: `/api/waiting?scope=mine&memberId=${member.id}`,
        })
      ).json(),
    ).toEqual([]);
    const available = contextAvailabilityForMember(
      ctx.handle.db,
      [context],
      member.id,
    );
    expect(available.status).toBe("available");
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([
      expect.objectContaining({
        kind: "context_entered",
        recipientMemberId: member.id,
        entityId: task.id,
        entityTitle: "Laden: Keller aufräumen",
      }),
    ]);
    const homeContext = ctx.handle.db
      .select()
      .from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.home"))
      .get()!;
    await post("/api/tasks", {
      title: "Zuhause erledigen",
      status: "actionable",
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      contextInheritanceMode: "explicit",
      contextIds: [homeContext.id],
    });
    await snapshot(["zone.home"]);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(1);
    await snapshot(["zone.shop"]);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toHaveLength(2);
    expect(
      contextAvailabilityForMember(
        ctx.handle.db,
        [context],
        member.id,
        new Date(Date.now() + HOME_ASSISTANT_STALE_MS + 1),
      ).status,
    ).toBe("unknown");
  });

  it("keeps snapshot ingestion machine-authenticated in development mode", async () => {
    expect(
      (
        await post("/api/integrations/home-assistant/context", {
          protocolVersion: 3,
          observedAt: new Date().toISOString(),
          contexts: [],
          people: [],
          intake: {
            aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
            calendar: { entityId: null, state: "not_configured" },
          },
        })
      ).statusCode,
    ).toBe(401);
    const { token } = await connect();
    expect(
      (
        await post(
          "/api/integrations/home-assistant/context",
          {
            protocolVersion: 3,
            observedAt: new Date().toISOString(),
            contexts: [],
            people: [],
            intake: {
              aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
              calendar: { entityId: null, state: "not_configured" },
            },
          },
          token,
        )
      ).statusCode,
    ).toBe(204);
  });

  it("reports known empty person context and retains mappings after reconnect", async () => {
    const member = (
      await post("/api/members", { name: "Hannes" })
    ).json() as { id: number };
    await post("/api/members", { name: "Unmapped" });
    const first = await connect();
    const snapshot = async (token: string, contexts: string[]) =>
      await post(
        "/api/integrations/home-assistant/context",
        {
          protocolVersion: 3,
          observedAt: new Date().toISOString(),
          contexts: [{ externalId: "zone.home", name: "Zuhause" }],
          people: [
            {
              externalId: "person.hannes",
              name: "Hannes",
              state: "known",
              contexts,
            },
          ],
          intake: {
            aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
            calendar: { entityId: null, state: "not_configured" },
          },
        },
        token,
      );

    expect((await snapshot(first.token, [])).statusCode).toBe(204);
    await ctx.app.inject({
      method: "PUT",
      url: "/api/integrations/home-assistant/people/person.hannes/mapping",
      payload: { memberId: member.id },
    });
    const home = ctx.handle.db.select().from(schema.physicalContexts)
      .where(eq(schema.physicalContexts.externalId, "zone.home")).get()!;
    expect(contextAvailabilityForHousehold(ctx.handle.db, [home]).status).toBe("unavailable");
    expect(
      (await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/home-assistant/status",
      })).json().people,
    ).toEqual([
      expect.objectContaining({
        externalId: "person.hannes",
        state: "known",
        contexts: [],
        mappedMemberId: member.id,
      }),
    ]);

    const second = await connect();
    expect((await snapshot(second.token, ["zone.home"])).statusCode).toBe(204);
    expect(
      (await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/home-assistant/status",
      })).json().people,
    ).toEqual([
      expect.objectContaining({
        externalId: "person.hannes",
        contexts: [expect.objectContaining({ externalId: "zone.home" })],
        mappedMemberId: member.id,
      }),
    ]);
  });

  it("publishes successful mapping PUT mutations", async () => {
    await closeTestContext(ctx);
    const notifier = new ChangeNotifier();
    const events: Array<{ id: number; originClientId: string | null }> = [];
    notifier.subscribe((event) => events.push(event));
    ctx = createTestContext({ changeNotifier: notifier });
    const member = (
      await post("/api/members", { name: "Mira" })
    ).json() as { id: number };
    const paired = await connect();
    await post(
      "/api/integrations/home-assistant/context",
      {
        protocolVersion: 3,
        observedAt: new Date().toISOString(),
        contexts: [],
        people: [
          {
            externalId: "person.mira",
            name: "Mira",
            state: "known",
            contexts: [],
          },
        ],
        intake: {
          aiTask: { entityId: null, state: "not_configured", supportsAttachments: false },
          calendar: { entityId: null, state: "not_configured" },
        },
      },
      paired.token,
    );
    events.length = 0;

    const response = await ctx.app.inject({
      method: "PUT",
      url: "/api/integrations/home-assistant/people/person.mira/mapping",
      headers: { "x-machbar-client-id": "settings-tab" },
      payload: { memberId: member.id },
    });

    expect(response.statusCode).toBe(204);
    expect(events).toEqual([{ id: expect.any(Number), originClientId: "settings-tab" }]);
  });
});
