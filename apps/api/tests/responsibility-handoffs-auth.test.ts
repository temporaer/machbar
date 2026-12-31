import { afterEach, describe, expect, it } from "vitest";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import { createSession } from "../src/auth/repository.js";
import { SESSION_COOKIE } from "../src/auth/routes.js";
import { getActivityDigest } from "../src/activity/digest.js";
import * as schema from "../src/db/schema.js";
import { offerResponsibility, resolveResponsibilityHandoff } from "../src/domain/responsibilityHandoffs.js";
import { deleteTask } from "../src/domain/taskCrud.js";
import { getActivityPage, recordActivity } from "../src/repo/activityRepo.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";

describe("authenticated responsibility handoff routes", () => {
  let ctx: TestContext;
  afterEach(async () => closeTestContext(ctx));

  it.each(["task", "project"] as const)("requires a session for all work %s handoff transitions", async (type) => {
    ctx = createTestContext();
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const sender = member("Sender");
    const recipient = member("Recipient");
    const other = member("Other");
    await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${sender}` });
    const shared = insertTestTask(ctx.handle.db, { title: "Ordinary household activity" });
    recordActivity(ctx.handle.db, {
      kind: "task_updated", entityType: "task", entityTitle: shared.title, taskId: shared.id,
      actorMemberId: sender, metadata: { scope: "household", changedFields: ["notes"] },
    });
    const makeItem = () => type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Work secret", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Work secret", scope: "work", status: "active", ownerMemberId: sender });
    const offer = (item: ReturnType<typeof makeItem>, to = recipient) =>
      offerResponsibility(ctx.handle.db, type, item.id, to, item.revision, { actorMemberId: sender });
    const pending = makeItem();
    offer(pending);
    const declined = offer(makeItem());
    resolveResponsibilityHandoff(ctx.handle.db, declined.id, "decline", { actorMemberId: recipient });
    const withdrawn = offer(makeItem());
    resolveResponsibilityHandoff(ctx.handle.db, withdrawn.id, "withdraw", { actorMemberId: sender });
    const replaced = makeItem();
    offer(replaced);
    offer(replaced, other);
    const staleItem = makeItem();
    const stale = offer(staleItem);
    ctx.handle.sqlite.prepare("UPDATE work_items SET revision = revision + 1 WHERE id = ?").run(staleItem.id);
    resolveResponsibilityHandoff(ctx.handle.db, stale.id, "accept", { actorMemberId: recipient });

    const transitions = ctx.handle.db.select().from(schema.activityEvents).all().filter(event =>
      (event.metadata as { changedFields?: string[] }).changedFields?.some(field => field.startsWith("responsibility_handoff_")));
    expect(transitions.flatMap(event => (event.metadata as { changedFields: string[] }).changedFields)).toEqual(
      expect.arrayContaining(["responsibility_handoff_offered", "responsibility_handoff_declined", "responsibility_handoff_withdrawn", "responsibility_handoff_superseded", "responsibility_handoff_stale"]),
    );
    for (const options of [
      { url: "/api/activity" },
      { url: `/api/activity?memberId=${sender}` },
      { url: "/api/activity", headers: { [ACTIVITY_ACTOR_HEADER]: String(sender) } },
      { url: `/api/activity?memberId=${sender}`, headers: { cookie: `${SESSION_COOKIE}=forged` } },
    ]) {
      const response = await ctx.app.inject({ method: "GET", ...options });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("Ordinary household activity");
      expect(response.body).not.toContain("responsibility_handoff_");
      expect(response.body).not.toContain("Work secret");
    }
    const digest = await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${sender}` });
    expect(digest.statusCode).toBe(200);
    expect(digest.body).not.toContain("Work secret");
    expect(digest.body).not.toContain("responsibility_handoff_");
    expect(JSON.stringify(getActivityPage(ctx.handle.db, { limit: 50 }))).not.toContain("responsibility_handoff_");
    expect(JSON.stringify(getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: sender }))).not.toContain("responsibility_handoff_");
    const visible = getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: sender, authenticatedMemberId: sender });
    expect(visible.items.filter(event => event.metadata.changedFields?.some(field => field.startsWith("responsibility_handoff_")))).toHaveLength(transitions.length);
    expect(JSON.stringify(getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: sender, authenticatedMemberId: other }))).not.toContain("responsibility_handoff_");

    const { id: _id, ...event } = transitions[0]!;
    for (let i = 0; i < 51; i++) ctx.handle.db.insert(schema.activityEvents).values(event).run();
    const page = getActivityPage(ctx.handle.db, { limit: 1, viewerMemberId: sender });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.entity.title).toBe("Ordinary household activity");
  });

  it.each(["task", "project"] as const)("excludes hidden %s handoff events from grouped legacy digests", async (type) => {
    ctx = createTestContext();
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const sender = member("Sender");
    const recipient = member("Recipient");
    const item = type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Work item", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Work item", scope: "work", status: "active", ownerMemberId: sender });
    await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${sender}` });
    offerResponsibility(ctx.handle.db, type, item.id, recipient, item.revision, { actorMemberId: sender });
    const handoffEvent = ctx.handle.db.select().from(schema.activityEvents).all().at(-1)!;
    const date = (offset: number) => {
      const value = new Date();
      value.setUTCDate(value.getUTCDate() + offset);
      return value.toISOString().slice(0, 10);
    };
    const ordinary = ctx.handle.db.insert(schema.activityEvents).values({
      kind: type === "task" ? "task_updated" : "project_updated",
      entityType: type, entityId: item.id, entityTitle: item.title, actorMemberId: recipient,
      metadata: {
        scope: "work", changedFields: ["dueDate"], affectedWorkItemId: item.id,
        before: { dueDate: date(10), effectiveOwnerId: sender },
        after: { dueDate: date(3), effectiveOwnerId: sender },
      },
    }).returning().get();
    const response = await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${sender}` });
    expect(response.statusCode).toBe(200);
    const ids = response.json().entries.flatMap((entry: { eventIds: number[] }) => entry.eventIds);
    expect(ids).toContain(ordinary.id);
    expect(ids).not.toContain(handoffEvent.id);
    const authenticated = getActivityDigest(ctx.handle.db, sender, "UTC", sender);
    expect(authenticated.entries.flatMap(entry => entry.eventIds)).toContain(handoffEvent.id);
  });

  it.each(["current", "before", "after"] as const)("excludes household handoffs with %s privacy before digest grouping", async (privacy) => {
    ctx = createTestContext();
    const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get().id;
    const actor = ctx.handle.db.insert(schema.members).values({ name: "Actor", color: "#abcdef" }).returning().get().id;
    await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${owner}` });
    const item = privacy === "current" ? insertTestTask(ctx.handle.db, {
      title: "Grouped household item", privacyOwnerMemberId: owner,
      ownerMemberId: owner, ownerInheritanceMode: "explicit",
    }) : null;
    const date = (offset: number) => {
      const value = new Date();
      value.setUTCDate(value.getUTCDate() + offset);
      return value.toISOString().slice(0, 10);
    };
    const snapshot = {
      scope: "household" as const,
      affectedWorkItemId: item?.id ?? 999,
      before: { dueDate: date(10), effectiveOwnerId: owner, ...(privacy === "before" ? { privacyOwnerMemberId: owner } : {}) },
      after: { dueDate: date(3), effectiveOwnerId: owner, ...(privacy === "after" ? { privacyOwnerMemberId: owner } : {}) },
    };
    const [handoff, ordinary] = ctx.handle.db.insert(schema.activityEvents).values([
      {
        kind: "task_updated", entityType: "task", entityId: item?.id ?? null,
        entityTitle: "Grouped household item", actorMemberId: actor,
        metadata: { ...snapshot, changedFields: ["responsibility_handoff_withdrawn"] },
      },
      {
        kind: "task_updated", entityType: "task", entityId: item?.id ?? null,
        entityTitle: "Grouped household item", actorMemberId: actor,
        metadata: { ...snapshot, changedFields: ["dueDate"] },
      },
    ]).returning().all();
    const response = await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${owner}` });
    expect(response.statusCode).toBe(200);
    const anonymousIds = response.json().entries.flatMap((entry: { eventIds: number[] }) => entry.eventIds);
    expect(anonymousIds).toContain(ordinary!.id);
    expect(anonymousIds).not.toContain(handoff!.id);
    const authenticatedIds = getActivityDigest(ctx.handle.db, owner, "UTC", owner).entries.flatMap(entry => entry.eventIds);
    expect(authenticatedIds).toContain(ordinary!.id);
    expect(authenticatedIds).toContain(handoff!.id);
  });

  it.each(["task", "project"] as const)("hides %s acceptance provenance without a session when OIDC is disabled", async (type) => {
    ctx = createTestContext();
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const sender = member("Sender");
    const recipient = member("Recipient");
    const item = type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Work secret", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Work secret", scope: "work", status: "active", ownerMemberId: sender });
    for (const id of [sender, recipient]) {
      expect((await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${id}` })).statusCode).toBe(200);
    }
    const shared = insertTestTask(ctx.handle.db, { title: "Ordinary household activity" });
    recordActivity(ctx.handle.db, {
      kind: "task_updated", entityType: "task", entityTitle: shared.title, taskId: shared.id,
      actorMemberId: sender, metadata: { scope: "household", changedFields: ["notes"] },
    });
    const offer = offerResponsibility(ctx.handle.db, type, item.id, recipient, item.revision, { actorMemberId: sender });
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "accept", { actorMemberId: recipient });
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
    const anonymous = await ctx.app.inject({ method: "GET", url: "/api/activity" });
    expect(anonymous.statusCode).toBe(200);
    expect(anonymous.body).toContain("Ordinary household activity");
    const responses = [];
    responses.push(anonymous.body);
    for (const id of [sender, recipient]) {
      for (const path of ["/api/activity", "/api/activity/digest"]) {
        for (const options of [
          { url: `${path}?memberId=${id}` },
          { url: path, headers: { [ACTIVITY_ACTOR_HEADER]: String(id) } },
          { url: `${path}?memberId=${id}`, headers: { cookie: `${SESSION_COOKIE}=forged` } },
        ]) {
          const response = await ctx.app.inject({ method: "GET", ...options });
          expect(response.statusCode, response.body).toBe(200);
          responses.push(response.body);
        }
      }
    }
    responses.push(JSON.stringify(getActivityPage(ctx.handle.db, { limit: 50 })));
    for (const body of responses) {
      expect(body).not.toContain("responsibilityHandoffId");
      expect(body).not.toContain("responsibility_handoff_accepted");
      expect(body).not.toContain(`handoff-accepted:${offer.id}`);
    }
    const acceptance = ctx.handle.db.select().from(schema.activityEvents).all().find(event =>
      (event.metadata as { responsibilityHandoffId?: number }).responsibilityHandoffId === offer.id)!;
    for (let i = 0; i < 51; i++) {
      const { id: _id, ...event } = acceptance;
      ctx.handle.db.insert(schema.activityEvents).values(event).run();
    }
    const page = getActivityPage(ctx.handle.db, { limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain("responsibilityHandoffId");
  });

  it.each(["task", "project"] as const)("uses the session for %s handoff reads and decisions", async (type) => {
    ctx = createTestContext({ oidc: { issuerUrl: "https://id.example", clientId: "test", clientSecret: "test", publicUrl: "https://app.example", sessionTtlDays: 30 } });
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const sender = member("Sender");
    const recipient = member("Recipient");
    const other = member("Other");
    const headers = (id: number, spoof: number) => ({
      cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, id, 30).token}`,
      origin: "https://app.example",
      [ACTIVITY_ACTOR_HEADER]: String(spoof),
    });
    const senderHeaders = headers(sender, recipient);
    const recipientHeaders = headers(recipient, sender);
    const otherHeaders = headers(other, sender);
    const makeItem = () => type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Work secret", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Work secret", scope: "work", status: "active", ownerMemberId: sender });
    const item = makeItem();
    const offer = async (workItemId: number, revision: number) => ctx.app.inject({
      method: "POST",
      url: "/api/responsibility-handoffs",
      headers: senderHeaders,
      payload: { entityType: type, workItemId, recipientMemberId: recipient, expectedRevision: revision },
    });
    const resolve = async (id: number, decision: string, requestHeaders: typeof senderHeaders) => ctx.app.inject({
      method: "POST", url: `/api/responsibility-handoffs/${id}/resolve`, headers: requestHeaders, payload: { decision },
    });
    const snapshot = () => ({
      items: ctx.handle.db.select().from(schema.workItems).all(),
      handoffs: ctx.handle.db.select().from(schema.responsibilityHandoffs).all(),
      activity: ctx.handle.db.select().from(schema.activityEvents).all(),
      notifications: ctx.handle.db.select().from(schema.notificationEvents).all(),
    });

    const beforeUnauthorized = snapshot();
    const unauthorizedOffer = await ctx.app.inject({
      method: "POST", url: "/api/responsibility-handoffs", headers: otherHeaders,
      payload: { entityType: type, workItemId: item.id, recipientMemberId: recipient, expectedRevision: item.revision },
    });
    expect(unauthorizedOffer.statusCode, unauthorizedOffer.body).toBe(404);
    expect(snapshot()).toEqual(beforeUnauthorized);
    const created = await offer(item.id, item.revision);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({ requesterMemberId: sender, recipientMemberId: recipient, status: "pending" });
    const pendingActivity = await ctx.app.inject({ method: "GET", url: "/api/activity", headers: senderHeaders });
    expect(pendingActivity.body).toContain("responsibility_handoff_offered");
    const otherActivity = await ctx.app.inject({ method: "GET", url: "/api/activity", headers: otherHeaders });
    expect(otherActivity.body).not.toContain("responsibility_handoff_offered");
    const id = created.json().id as number;
    const senderList = await ctx.app.inject({ method: "GET", url: "/api/responsibility-handoffs", headers: senderHeaders });
    const recipientList = await ctx.app.inject({ method: "GET", url: "/api/responsibility-handoffs", headers: recipientHeaders });
    const otherList = await ctx.app.inject({ method: "GET", url: "/api/responsibility-handoffs", headers: otherHeaders });
    expect(senderList.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id, item: expect.objectContaining({ title: "Work secret" }) })]));
    expect(recipientList.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id, item: null })]));
    expect(recipientList.body).not.toContain("Work secret");
    expect(otherList.json()).toEqual([]);

    for (const [decision, requestHeaders, expected] of [
      ["accept", senderHeaders, 403], ["decline", senderHeaders, 403],
      ["withdraw", recipientHeaders, 403], ["retain", recipientHeaders, 403],
      ["accept", otherHeaders, 403], ["decline", otherHeaders, 403],
      ["withdraw", otherHeaders, 403], ["retain", otherHeaders, 403],
      ["retain", senderHeaders, 409],
    ] as const) {
      const before = snapshot();
      const rejected = await resolve(id, decision, requestHeaders);
      expect(rejected.statusCode, rejected.body).toBe(expected);
      expect(rejected.json().error.code).toBe(expected === 403 ? "handoff_participant_required" : "handoff_already_resolved");
      expect(snapshot()).toEqual(before);
    }
    const beforeMissing = snapshot();
    const missing = await resolve(id + 10000, "accept", recipientHeaders);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("handoff_not_found");
    expect(snapshot()).toEqual(beforeMissing);

    const accepted = await resolve(id, "accept", recipientHeaders);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().status).toBe("accepted");
    expect(ctx.handle.db.select().from(schema.workItems).all().find(row => row.id === item.id)?.ownerMemberId).toBe(recipient);
    const beforeReplay = snapshot();
    const repeated = await resolve(id, "accept", recipientHeaders);
    expect(repeated.statusCode).toBe(409);
    expect(repeated.json().error.code).toBe("handoff_already_resolved");
    expect(snapshot()).toEqual(beforeReplay);
    const afterList = await ctx.app.inject({ method: "GET", url: "/api/responsibility-handoffs", headers: senderHeaders });
    expect(afterList.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id, item: null, status: "accepted" })]));
    expect(afterList.body).not.toContain("Work secret");

    const declinedItem = makeItem();
    const declinedOffer = await offer(declinedItem.id, declinedItem.revision);
    expect(declinedOffer.statusCode, declinedOffer.body).toBe(201);
    const declinedId = declinedOffer.json().id as number;
    expect((await resolve(declinedId, "decline", recipientHeaders)).json().status).toBe("declined");
    const retained = await resolve(declinedId, "retain", senderHeaders);
    expect(retained.statusCode, retained.body).toBe(200);
    expect(retained.json()).toMatchObject({ status: "declined", attentionAcknowledgedAt: expect.any(String) });
    const retainedSnapshot = snapshot();
    expect((await resolve(declinedId, "retain", senderHeaders)).json().attentionAcknowledgedAt).toBe(retained.json().attentionAcknowledgedAt);
    expect(snapshot()).toEqual(retainedSnapshot);

    const withdrawnItem = makeItem();
    const withdrawnOffer = await offer(withdrawnItem.id, withdrawnItem.revision);
    expect(withdrawnOffer.statusCode, withdrawnOffer.body).toBe(201);
    const withdrawnId = withdrawnOffer.json().id as number;
    expect((await resolve(withdrawnId, "withdraw", senderHeaders)).json().status).toBe("withdrawn");
    const resolvedActivity = await ctx.app.inject({ method: "GET", url: "/api/activity", headers: senderHeaders });
    expect(resolvedActivity.body).toContain("responsibility_handoff_declined");
    expect(resolvedActivity.body).toContain("responsibility_handoff_withdrawn");
    const withdrawnSnapshot = snapshot();
    expect((await resolve(withdrawnId, "decline", recipientHeaders)).statusCode).toBe(409);
    expect(snapshot()).toEqual(withdrawnSnapshot);

    const staleItem = makeItem();
    const staleOffer = await offer(staleItem.id, staleItem.revision);
    expect(staleOffer.statusCode, staleOffer.body).toBe(201);
    ctx.handle.sqlite.prepare("UPDATE work_items SET revision = revision + 1 WHERE id = ?").run(staleItem.id);
    const stale = await resolve(staleOffer.json().id, "accept", recipientHeaders);
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().status).toBe("stale");
    expect(ctx.handle.db.select().from(schema.workItems).all().find(row => row.id === staleItem.id)?.ownerMemberId).toBe(sender);
    const staleSnapshot = snapshot();
    expect((await resolve(staleOffer.json().id, "accept", recipientHeaders)).statusCode).toBe(409);
    expect(snapshot()).toEqual(staleSnapshot);
  });

  it.each(["task", "project"] as const)("shows a privacy-safe %s acceptance activity to both participants", async (type) => {
    ctx = createTestContext({ oidc: { issuerUrl: "https://id.example", clientId: "test", clientSecret: "test", publicUrl: "https://app.example", sessionTtlDays: 30 } });
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const sender = member("Sender");
    const recipient = member("Recipient");
    const other = member("Other");
    const headers = (id: number) => ({
      cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, id, 30).token}`,
      origin: "https://app.example",
    });
    const participants = [headers(sender), headers(recipient)];
    const outsider = headers(other);
    const item = type === "task"
      ? insertTestTask(ctx.handle.db, { title: "Original secret", scope: "work", ownerMemberId: sender, ownerInheritanceMode: "explicit" })
      : insertTestProject(ctx.handle.db, { title: "Original secret", scope: "work", status: "active", ownerMemberId: sender });
    for (const h of [...participants, outsider]) {
      expect((await ctx.app.inject({ method: "GET", url: "/api/activity/digest", headers: h })).statusCode).toBe(200);
    }
    const offered = await ctx.app.inject({
      method: "POST", url: "/api/responsibility-handoffs", headers: participants[0],
      payload: { entityType: type, workItemId: item.id, recipientMemberId: recipient, expectedRevision: item.revision },
    });
    expect(offered.statusCode, offered.body).toBe(201);
    const id = offered.json().id as number;
    const accepted = await ctx.app.inject({ method: "POST", url: `/api/responsibility-handoffs/${id}/resolve`, headers: participants[1], payload: { decision: "accept" } });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
    for (const stage of ["accepted", "renamed", "private"] as const) {
      if (stage === "renamed") {
        const current = ctx.handle.db.select().from(schema.workItems).all().find(row => row.id === item.id)!;
        const updated = await ctx.app.inject({
          method: "PATCH", url: `/api/${type === "task" ? "tasks" : "projects"}/${item.id}`, headers: participants[1],
          payload: { title: "Later secret", expectedRevision: current.revision },
        });
        expect(updated.statusCode, updated.body).toBe(200);
      }
      if (stage === "private") {
        ctx.handle.sqlite.prepare("UPDATE work_items SET privacy_owner_member_id = ? WHERE id = ?").run(recipient, item.id);
      }
      for (const [index, h] of participants.entries()) {
        const feed = await ctx.app.inject({ method: "GET", url: "/api/activity", headers: h });
        expect(feed.statusCode, feed.body).toBe(200);
        const event = feed.json().items.find((entry: { metadata: { responsibilityHandoffId?: number } }) => entry.metadata.responsibilityHandoffId === id);
        expect(event).toMatchObject({ entity: { type, title: "", taskId: null, projectId: null }, metadata: { responsibilityHandoffId: id } });
        expect(JSON.stringify(event)).not.toContain("secret");
        if (stage !== "accepted" && index === 0) expect(feed.body).not.toContain("Later secret");
        if (stage !== "accepted" && index === 1) expect(feed.body).toContain("Later secret");
        const digest = await ctx.app.inject({ method: "GET", url: "/api/activity/digest", headers: h });
        expect(digest.statusCode, digest.body).toBe(200);
        const entry = digest.json().entries.find((entry: { kind: string }) => entry.kind === "responsibility_handoff_accepted");
        expect(entry).toMatchObject({ primary: null, project: null, params: {} });
        expect(JSON.stringify(entry)).not.toContain("secret");
        if (stage !== "accepted" && index === 0) expect(digest.body).not.toContain("Later secret");
      }
    }
    const otherFeed = await ctx.app.inject({ method: "GET", url: "/api/activity", headers: outsider });
    const otherDigest = await ctx.app.inject({ method: "GET", url: "/api/activity/digest", headers: outsider });
    expect(otherFeed.body).not.toContain("responsibilityHandoffId");
    expect(otherDigest.body).not.toContain("responsibility_handoff_accepted");
    expect(otherFeed.body + otherDigest.body).not.toContain("secret");
    for (const path of ["/api/activity", "/api/activity/digest"]) {
      const spoofed = await ctx.app.inject({ method: "GET", url: `${path}?memberId=${sender}`, headers: outsider });
      expect(spoofed.statusCode).toBe(200);
      expect(spoofed.body).not.toContain("responsibilityHandoffId");
      expect(spoofed.body).not.toContain("responsibility_handoff_accepted");
      expect(spoofed.body).not.toContain("secret");
      const anonymous = await ctx.app.inject({ method: "GET", url: `${path}?memberId=${sender}` });
      expect(anonymous.statusCode).toBe(401);
      const forged = await ctx.app.inject({ method: "GET", url: `${path}?memberId=${sender}`, headers: { cookie: `${SESSION_COOKIE}=forged` } });
      expect(forged.statusCode).toBe(401);
    }
    expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual([]);
    const oldOwnerRead = await ctx.app.inject({ method: "GET", url: `/api/${type === "task" ? "tasks" : "projects"}/${item.id}`, headers: participants[0] });
    expect(oldOwnerRead.statusCode).toBe(404);
  });

  it("does not expose handoff provenance in ordinary household activity", async () => {
    ctx = createTestContext({ oidc: { issuerUrl: "https://id.example", clientId: "test", clientSecret: "test", publicUrl: "https://app.example", sessionTtlDays: 30 } });
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const sender = member("Sender");
    const recipient = member("Recipient");
    const other = member("Other");
    const headers = (id: number) => ({
      cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, id, 30).token}`,
      origin: "https://app.example",
    });
    const item = insertTestTask(ctx.handle.db, { title: "Shared task", ownerMemberId: sender, ownerInheritanceMode: "explicit" });
    const offered = await ctx.app.inject({
      method: "POST", url: "/api/responsibility-handoffs", headers: headers(sender),
      payload: { entityType: "task", workItemId: item.id, recipientMemberId: recipient, expectedRevision: item.revision },
    });
    expect(offered.statusCode, offered.body).toBe(201);
    const accepted = await ctx.app.inject({
      method: "POST", url: `/api/responsibility-handoffs/${offered.json().id}/resolve`, headers: headers(recipient),
      payload: { decision: "accept" },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const feed = await ctx.app.inject({ method: "GET", url: "/api/activity", headers: headers(other) });
    const event = feed.json().items.find((entry: { metadata: { changedFields?: string[] } }) =>
      entry.metadata.changedFields?.includes("responsibility_handoff_accepted"));
    expect(event.entity.title).toBe("Shared task");
    expect(event.metadata).not.toHaveProperty("responsibilityHandoffId");
  });

  it("keeps household handoff activity private after moving under a private parent and withdrawing", async () => {
    ctx = createTestContext();
    const member = (name: string) => ctx.handle.db.insert(schema.members).values({ name, color: "#123456" }).returning().get().id;
    const owner = member("Owner");
    const recipient = member("Recipient");
    const other = member("Other");

    for (const id of [owner, other]) {
      const digest = await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${id}` });
      expect(digest.statusCode, digest.body).toBe(200);
    }

    const privateParent = insertTestTask(ctx.handle.db, {
      title: "Private parent",
      privacyOwnerMemberId: owner,
      ownerMemberId: owner,
      ownerInheritanceMode: "explicit",
    });
    const subtree = insertTestTask(ctx.handle.db, {
      title: "Shared subtree",
      scope: "household",
      ownerMemberId: owner,
      ownerInheritanceMode: "explicit",
    });
    const item = insertTestTask(ctx.handle.db, {
      title: "Moved household child",
      scope: "household",
      parentTaskId: subtree.id,
      ownerMemberId: owner,
      ownerInheritanceMode: "explicit",
    });
    const ordinary = insertTestTask(ctx.handle.db, {
      title: "Ordinary household activity",
      scope: "household",
      ownerMemberId: other,
      ownerInheritanceMode: "explicit",
    });
    const date = (offset: number) => {
      const value = new Date();
      value.setUTCDate(value.getUTCDate() + offset);
      return value.toISOString().slice(0, 10);
    };
    const ordinaryEventId = recordActivity(ctx.handle.db, {
      kind: "task_updated",
      entityType: "task",
      entityTitle: ordinary.title,
      taskId: ordinary.id,
      actorMemberId: recipient,
      metadata: {
        scope: "household",
        changedFields: ["dueDate"],
        before: { dueDate: date(10), effectiveOwnerId: other },
        after: { dueDate: date(3), effectiveOwnerId: other },
      },
    });

    const offer = offerResponsibility(ctx.handle.db, "task", item.id, recipient, item.revision, { actorMemberId: owner });
    const moved = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${subtree.id}/move`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(owner) },
      payload: { parentTaskId: privateParent.id, expectedRevision: subtree.revision },
    });
    expect(moved.statusCode, moved.body).toBe(409);
    expect(moved.json().error.code).toBe("scope_mismatch");
    // Recreate an older database in which this move was permitted.
    ctx.handle.sqlite.prepare("UPDATE work_items SET parent_id = ? WHERE id = ?").run(privateParent.id, subtree.id);
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "withdraw", { actorMemberId: owner });

    const events = ctx.handle.db.select().from(schema.activityEvents).all();
    const offeredEvent = events.find(event => event.entityId === item.id &&
      (event.metadata as { changedFields?: string[] }).changedFields?.includes("responsibility_handoff_offered"))!;
    const withdrawnEvent = events.find(event => event.entityId === item.id &&
      (event.metadata as { changedFields?: string[] }).changedFields?.includes("responsibility_handoff_withdrawn"))!;
    expect(withdrawnEvent.metadata).toMatchObject({ after: { privacyOwnerMemberId: owner } });

    const ownerFeed = getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: owner, authenticatedMemberId: owner });
    const otherFeed = getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: other, authenticatedMemberId: other });
    expect(ownerFeed.items.map(event => event.id)).toEqual(expect.arrayContaining([offeredEvent.id, withdrawnEvent.id]));
    expect(otherFeed.items.map(event => event.id)).not.toContain(offeredEvent.id);
    expect(otherFeed.items.map(event => event.id)).not.toContain(withdrawnEvent.id);
    expect(otherFeed.items.map(event => event.id)).toContain(ordinaryEventId);

    const ownerDigest = getActivityDigest(ctx.handle.db, owner, "UTC", owner);
    const otherDigest = getActivityDigest(ctx.handle.db, other, "UTC", other);
    expect(JSON.stringify(otherDigest)).not.toContain("Moved household child");
    expect(ownerDigest.entries.flatMap(entry => entry.eventIds)).toContain(ordinaryEventId);
    expect(otherDigest.entries.flatMap(entry => entry.eventIds)).toContain(ordinaryEventId);

    const anonymousSpoofedFeed = await ctx.app.inject({ method: "GET", url: `/api/activity?memberId=${owner}` });
    const headerSpoofedFeed = await ctx.app.inject({
      method: "GET", url: "/api/activity", headers: { [ACTIVITY_ACTOR_HEADER]: String(owner) },
    });
    const anonymousSpoofedDigest = await ctx.app.inject({ method: "GET", url: `/api/activity/digest?memberId=${owner}` });
    for (const response of [anonymousSpoofedFeed, headerSpoofedFeed, anonymousSpoofedDigest]) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain("Moved household child");
      expect(response.body).toContain("Ordinary household activity");
    }

    deleteTask(ctx.handle.db, privateParent.id, { actorMemberId: owner, viewerMemberId: owner });
    const ownerAfterDeletion = getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: owner, authenticatedMemberId: owner });
    const otherAfterDeletion = getActivityPage(ctx.handle.db, { limit: 50, viewerMemberId: other, authenticatedMemberId: other });
    expect(ownerAfterDeletion.items.map(event => event.id)).toContain(withdrawnEvent.id);
    expect(otherAfterDeletion.items.map(event => event.id)).not.toContain(withdrawnEvent.id);
  });

  it("uses the authenticated identity for private household handoff feed and digest reads", async () => {
    ctx = createTestContext({ oidc: { issuerUrl: "https://id.example", clientId: "test", clientSecret: "test", publicUrl: "https://app.example", sessionTtlDays: 30 } });
    const owner = ctx.handle.db.insert(schema.members).values({ name: "Owner", color: "#123456" }).returning().get().id;
    const other = ctx.handle.db.insert(schema.members).values({ name: "Other", color: "#abcdef" }).returning().get().id;
    const headers = (id: number) => ({ cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, id, 30).token}` });
    const ownerHeaders = headers(owner);
    const otherHeaders = headers(other);
    for (const h of [ownerHeaders, otherHeaders]) {
      expect((await ctx.app.inject({ method: "GET", url: "/api/activity/digest", headers: h })).statusCode).toBe(200);
    }
    const item = insertTestTask(ctx.handle.db, {
      title: "Private household handoff", scope: "household", privacyOwnerMemberId: owner,
      ownerMemberId: owner, ownerInheritanceMode: "explicit",
    });
    const date = (offset: number) => {
      const value = new Date();
      value.setUTCDate(value.getUTCDate() + offset);
      return value.toISOString().slice(0, 10);
    };
    const base = {
      kind: "task_updated" as const, entityType: "task" as const, entityId: item.id,
      entityTitle: item.title, actorMemberId: other,
      metadata: {
        scope: "household" as const, affectedWorkItemId: item.id,
        before: { dueDate: date(10), effectiveOwnerId: owner },
        after: { dueDate: date(3), effectiveOwnerId: owner, privacyOwnerMemberId: owner },
      },
    };
    const [handoff] = ctx.handle.db.insert(schema.activityEvents).values([
      { ...base, metadata: { ...base.metadata, changedFields: ["responsibility_handoff_withdrawn"] } },
      { ...base, metadata: { ...base.metadata, changedFields: ["dueDate"] } },
    ]).returning().all();
    for (const path of ["/api/activity", "/api/activity/digest"]) {
      const ownerResponse = await ctx.app.inject({ method: "GET", url: `${path}?memberId=${other}`, headers: ownerHeaders });
      const otherResponse = await ctx.app.inject({ method: "GET", url: `${path}?memberId=${owner}`, headers: otherHeaders });
      expect(ownerResponse.statusCode).toBe(200);
      expect(otherResponse.statusCode).toBe(200);
      expect(ownerResponse.body).toContain("Private household handoff");
      expect(otherResponse.body).not.toContain("Private household handoff");
      const entries = path.endsWith("digest") ? ownerResponse.json().entries : ownerResponse.json().items;
      const ids = path.endsWith("digest")
        ? entries.flatMap((entry: { eventIds: number[] }) => entry.eventIds)
        : entries.map((entry: { id: number }) => entry.id);
      expect(ids).toContain(handoff!.id);
    }
  });
});
