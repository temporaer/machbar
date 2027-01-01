import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import * as schema from "../src/db/schema.js";
import { createSession } from "../src/auth/repository.js";
import { SESSION_COOKIE } from "../src/auth/routes.js";
import { createMachbarMcpServer } from "../src/mcp/tools.js";
import { Graph } from "../src/domain/graph.js";
import {
  closeTestContext,
  createTestContext,
  insertTestProject,
  insertTestTask,
  type TestContext,
} from "./helpers.js";

describe("MCP integration", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  it("uses the requested timezone for local reminders and availability", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);

    const reminder = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: insertTestTask(ctx.handle.db, {
          title: "New York reminder",
          ownerMemberId: member.id,
          ownerInheritanceMode: "explicit",
        }).id,
        expectedRevision: 1,
        operation: "add",
        at: "2026-10-09T08:00",
        timezone: "America/New_York",
      },
    });
    expect(reminder.structuredContent).toEqual({
      result: expect.objectContaining({
        reminders: [expect.objectContaining({
          kind: "absolute",
          at: "2026-10-09T12:00:00.000Z",
        })],
      }),
    });

    const created = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "New York availability",
        activateIfReady: true,
        notBeforeDate: "2026-10-09",
        timezone: "America/New_York",
      },
    });
    expect(created.structuredContent).toEqual({
      result: expect.objectContaining({
        revisitAt: "2026-10-09T04:00:00.000Z",
      }),
    });

    const invalid = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: (
          reminder.structuredContent as { result: { id: number; revision: number } }
        ).result.id,
        expectedRevision: (
          reminder.structuredContent as { result: { revision: number } }
        ).result.revision,
        operation: "add",
        at: "2026-10-09T08:00",
        timezone: "Not/A_Timezone",
      },
    });
    expect(invalid.isError).toBe(true);

    await client.close();
    await server.close();
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  it("keeps work-scope task ownership on the authenticated member", async () => {
    const authenticated = await createMember();
    const other = await createMember("Alex");
    const task = insertTestTask(ctx.handle.db, {
      title: "Work ownership",
      scope: "work",
      ownerMemberId: authenticated.id,
      ownerInheritanceMode: "explicit",
    });
    const { client, server } = await connectMcp(authenticated.id, "work");

    const byName = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: task.id,
        expectedRevision: task.revision,
        ownerName: other.name,
      },
    });
    expect(byName.structuredContent).toEqual({
      result: expect.objectContaining({ effectiveOwnerId: authenticated.id }),
    });
    expect(
      ctx.handle.db.select({ ownerMemberId: schema.workItems.ownerMemberId })
        .from(schema.workItems)
        .where(eq(schema.workItems.id, task.id))
        .get()?.ownerMemberId,
    ).toBe(authenticated.id);

    const byId = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: task.id,
        expectedRevision: (
          byName.structuredContent as { result: { revision: number } }
        ).result.revision,
        ownerMemberId: other.id,
      },
    });
    expect(byId.structuredContent).toEqual({
      result: expect.objectContaining({ effectiveOwnerId: authenticated.id }),
    });

    const omitted = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: task.id,
        expectedRevision: (
          byId.structuredContent as { result: { revision: number } }
        ).result.revision,
        title: "Still owned by authenticated member",
      },
    });
    expect(omitted.structuredContent).toEqual({
      result: expect.objectContaining({ effectiveOwnerId: authenticated.id }),
    });

    await client.close();
    await server.close();
  });

  it("rejects delegated creation under a durable private parent without classifying it or publishing effects", async () => {
    const owner = await createMember("Private owner");
    const other = await createMember("Delegate");
    const db = ctx.handle.db;
    const parent = insertTestTask(db, {
      title: "Private capture", status: "captured", taskKind: "action",
      ownerMemberId: owner.id, ownerInheritanceMode: "explicit", privacyOwnerMemberId: owner.id,
    });
    const snapshot = () => ({
      items: db.select().from(schema.workItems).all(),
      activity: db.select().from(schema.activityEvents).all(),
      notifications: db.select().from(schema.notificationEvents).all(),
    });
    const before = snapshot();
    const { client, server } = await connectMcp(owner.id);
    try {
      const create = (ownerMemberId: number) => client.callTool({
        name: "machbar_create_task",
        arguments: { title: "Action", parentTaskId: parent.id, ownerMemberId, activateIfReady: true },
      });
      const rejected = await create(other.id);
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).not.toContain(parent.title);
      expect(snapshot()).toEqual(before);
      expect((await create(owner.id)).structuredContent).toMatchObject({ result: { effectiveOwnerId: owner.id } });
      expect(db.select().from(schema.workItems).where(eq(schema.workItems.parentId, parent.id)).get())
        .toMatchObject({ privacyOwnerMemberId: owner.id });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("matches household owner names before placeholder handling", async () => {
    const authenticated = await createMember();
    const noneMember = await createMember("None");
    const punctuationMember = await createMember("...");
    const task = insertTestTask(ctx.handle.db, {
      title: "Household ownership",
    });
    const { client, server } = await connectMcp(authenticated.id);

    const named = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: task.id,
        expectedRevision: task.revision,
        ownerName: "None",
      },
    });
    expect(named.structuredContent).toEqual({
      result: expect.objectContaining({ effectiveOwnerId: noneMember.id }),
    });

    const punctuationNamed = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: task.id,
        expectedRevision: (
          named.structuredContent as { result: { revision: number } }
        ).result.revision,
        ownerName: "...",
      },
    });
    expect(punctuationNamed.structuredContent).toEqual({
      result: expect.objectContaining({ effectiveOwnerId: punctuationMember.id }),
    });

    const absent = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: task.id,
        expectedRevision: (
          punctuationNamed.structuredContent as { result: { revision: number } }
        ).result.revision,
        ownerName: ".",
      },
    });
    expect(absent.structuredContent).toEqual({
      result: expect.objectContaining({ effectiveOwnerId: null }),
    });

    await client.close();
    await server.close();
  });

  async function createMember(name = "Mira") {
    return (
      await ctx.app.inject({
        method: "POST",
        url: "/api/members",
        payload: { name },
      })
    ).json() as { id: number; name: string };
  }

  async function connectMcp(memberId: number, scope: "household" | "work" = "household", grants?: { canRead: boolean; canWrite: boolean }) {
    const server = createMachbarMcpServer({
      db: ctx.handle.db,
      memberId,
      scope,
      ...(grants ? { ...grants, credentialType: "pocket_id" as const } : {}),
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, server };
  }

  it("keeps work-scope project ownership on the authenticated MCP member", async () => {
    const owner = await createMember("Owner");
    const other = await createMember("Other");
    const project = insertTestProject(ctx.handle.db, { title: "Work project", scope: "work", ownerMemberId: owner.id });
    const { client, server } = await connectMcp(owner.id, "work");
    try {
      const result = await client.callTool({
        name: "machbar_update_project",
        arguments: { projectId: project.id, expectedRevision: project.revision, ownerMemberId: other.id },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ result: { ownerMemberId: owner.id } });
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get())
        .toMatchObject({ ownerMemberId: owner.id, revision: project.revision });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(["project", "task"] as const)("limits inherited metadata across a hidden %s for API and scoped MCP", async (parentKind) => {
    const owner = await createMember("Hidden owner");
    const viewer = await createMember("Viewer");
    const db = ctx.handle.db;
    const tag = db.insert(schema.tags).values({ name: "Hidden area", kind: "area" }).returning().get();
    const localTag = db.insert(schema.tags).values({ name: "Visible tag", kind: "actor" }).returning().get();
    const context = db.insert(schema.physicalContexts).values({
      source: "home_assistant", externalId: "hidden", name: "Hidden location",
    }).returning().get();
    const parent = parentKind === "project"
      ? insertTestProject(db, { title: "Hidden work project", scope: "work", ownerMemberId: owner.id })
      : insertTestTask(db, { title: "Hidden work task", scope: "work", ownerMemberId: owner.id,
          ownerInheritanceMode: "explicit", physicalContextInheritanceMode: "explicit" });
    db.insert(schema.workItemTags).values({ workItemId: parent.id, tagId: tag.id }).run();
    db.insert(schema.workItemPhysicalContexts).values({ workItemId: parent.id, contextId: context.id }).run();
    const child = insertTestTask(db, {
      title: "Visible child", parentTaskId: parentKind === "task" ? parent.id : null,
      projectId: parentKind === "project" ? parent.id : null,
    });
    const grandchild = insertTestTask(db, { title: "Visible grandchild", parentTaskId: child.id });
    const workChild = insertTestTask(db, { title: "Work descendant", parentTaskId: child.id, scope: "work" });
    db.insert(schema.workItemTags).values({ workItemId: child.id, tagId: localTag.id }).run();
    const before = db.select().from(schema.workItems).all();
    const { client, server } = await connectMcp(owner.id);
    const workMcp = await connectMcp(owner.id, "work");
    try {
      for (const id of [child.id, grandchild.id]) {
        const expected = {
          effectiveOwnerId: null, effectiveOwnerSource: "none", inheritedOwnerId: null,
          inheritedTags: id === child.id ? [] : [expect.objectContaining({ id: localTag.id })],
          effectiveTags: [expect.objectContaining({ id: localTag.id })],
          effectiveAreaTags: [], inheritedContexts: [], effectiveContexts: [],
        };
        for (const memberId of [viewer.id, undefined]) {
          const response = await ctx.app.inject({
            method: "GET", url: `/api/tasks/${id}`,
            ...(memberId ? { headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) } } : {}),
          });
          expect(response.statusCode).toBe(200);
          expect(response.json()).toMatchObject(expected);
        }
        const mcpResult = await client.callTool({ name: "machbar_get_task", arguments: { taskId: id } });
        expect(mcpResult.structuredContent).toMatchObject({ result: expected });
        expect(JSON.stringify(mcpResult)).not.toContain("Hidden location");
        const ownerResponse = await ctx.app.inject({
          method: "GET", url: `/api/tasks/${id}`, headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
        });
        expect(ownerResponse.json()).toMatchObject({
          effectiveOwnerId: owner.id, effectiveTags: expect.arrayContaining([expect.objectContaining({ id: tag.id })]),
          effectiveContexts: [expect.objectContaining({ id: context.id })],
        });
      }
      for (const compact of [false, true]) {
        const search = await ctx.app.inject({
          method: "GET", url: `/api/search?includeTerminal=true&compact=${compact}`,
          headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id) },
        });
        expect(search.statusCode).toBe(200);
        const result = search.json<Array<{ id: number }>>().find((task) => task.id === child.id);
        expect(result).toMatchObject({
          effectiveOwnerId: null, effectiveOwnerSource: "none", inheritedOwnerId: null,
          inheritedTags: [], effectiveTags: [expect.objectContaining({ id: localTag.id })],
          inheritedContexts: [], effectiveContexts: [],
        });
      }
      const ownerWorkRead = await ctx.app.inject({
        method: "GET", url: `/api/tasks/${workChild.id}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(owner.id) },
      });
      expect(ownerWorkRead.statusCode).toBe(200);
      expect(ownerWorkRead.json()).toMatchObject({ effectiveOwnerId: owner.id });
      const otherWorkRead = await ctx.app.inject({
        method: "GET", url: `/api/tasks/${workChild.id}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(viewer.id) },
      });
      expect(otherWorkRead.statusCode).toBe(404);
      const scopedWorkRead = await workMcp.client.callTool({
        name: "machbar_get_task", arguments: { taskId: workChild.id },
      });
      expect(scopedWorkRead.structuredContent).toMatchObject({
        result: {
          effectiveOwnerId: null, effectiveOwnerSource: "none", inheritedOwnerId: null,
          inheritedTags: [], effectiveTags: [], inheritedContexts: [], effectiveContexts: [],
        },
      });
      expect(db.select().from(schema.workItems).all()).toEqual(before);
    } finally {
      await client.close();
      await server.close();
      await workMcp.client.close();
      await workMcp.server.close();
    }
  });

  it.each([
    ["complete", false],
    ["cancel", false],
    ["complete", true],
    ["cancel", true],
  ] as const)(
    "keeps %s cascades within the MCP member and scope for legacy trees (machine=%s)",
    async (command, machine) => {
      const owner = await createMember("Owner");
      const other = await createMember("Other");
      const parent = insertTestTask(ctx.handle.db, { title: "Work parent", taskKind: "action", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" });
      const visible = insertTestTask(ctx.handle.db, { title: "Visible child", taskKind: "action", parentTaskId: parent.id, scope: "work", ownerInheritanceMode: "inherit" });
      const hidden = insertTestTask(ctx.handle.db, { title: "Other work", taskKind: "action", parentTaskId: parent.id, scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit" });
      const otherScope = insertTestTask(ctx.handle.db, { title: "Household", taskKind: "action", parentTaskId: parent.id, scope: "household" });
      const before = ctx.handle.db.select().from(schema.workItems).all();
      const { client, server } = await connectMcp(owner.id, "work", machine ? { canRead: true, canWrite: true } : undefined);
      try {
        const response = await client.callTool({
          name: `machbar_${command}_task`,
          arguments: { taskId: parent.id, expectedRevision: parent.revision, descendantsPolicy: "cancel_children" },
        });
        expect(response.isError, JSON.stringify(response)).not.toBe(true);
        const after = ctx.handle.db.select().from(schema.workItems).all();
        expect(after.find((item) => item.id === visible.id)?.status).toBe("cancelled");
        for (const id of [hidden.id, otherScope.id]) {
          expect(after.find((item) => item.id === id)).toEqual(before.find((item) => item.id === id));
        }
      } finally {
        await client.close();
        await server.close();
      }
    },
  );

  it("authorizes project completion branches and cascades by both member and credential scope", async () => {
    const { db } = ctx.handle;
    const owner = await createMember("Owner");
    const other = await createMember("Other");
    const project = insertTestProject(db, { title: "Work project", status: "active", scope: "work", ownerMemberId: owner.id });
    const branch = insertTestTask(db, { title: "Visible", projectId: project.id, scope: "work", ownerInheritanceMode: "inherit" });
    const hidden = insertTestTask(db, { title: "Other work", parentTaskId: branch.id, scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit" });
    const gap = insertTestTask(db, { title: "Household", parentTaskId: branch.id });
    const detached = insertTestTask(db, { title: "Own work", parentTaskId: gap.id, scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit" });
    const before = db.select().from(schema.workItems).all();
    const { client, server } = await connectMcp(owner.id, "work");
    try {
      const detail = await client.callTool({ name: "machbar_get_project", arguments: { projectId: project.id } });
      expect(detail.isError).not.toBe(true);
      expect(JSON.stringify(detail)).not.toMatch(/Other work|Household|Own work/);
      const response = await client.callTool({
        name: "machbar_project_lifecycle_command",
        arguments: {
          projectId: project.id, action: "complete", expectedRevision: project.revision,
          expectedTaskRevisions: [{ taskId: branch.id, revision: branch.revision }],
          descendantResolutions: [{ taskId: branch.id, action: "cancel", expectedRevision: branch.revision }],
        },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const after = db.select().from(schema.workItems).all();
      expect(after.find((row) => row.id === branch.id)?.status).toBe("cancelled");
      for (const { id } of [hidden, gap, detached]) {
        expect(after.find((row) => row.id === id)).toEqual(before.find((row) => row.id === id));
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("creates and edits SEPA details via task MCP tools and only exposes them in authorized task reads", async () => {
    const member = await createMember();
    const workOwner = await createMember("Work owner");
    const bankAndAccount = "000000000000000000";
    const numeric = `${bankAndAccount}DE00`.replace(/[A-Z]/g, (letter) =>
      String(letter.charCodeAt(0) - 55),
    );
    const remainder = [...numeric].reduce(
      (value, digit) => (value * 10 + Number(digit)) % 97,
      0,
    );
    const iban = `DE${String(98 - remainder).padStart(2, "0")}${bankAndAccount}`;
    const payment = {
      recipient: "Synthetic MCP recipient",
      iban,
      amountCents: 7400,
      remittance: "MCP invoice SYN-2",
    };
    const household = await connectMcp(member.id);
    try {
      const created = await household.client.callTool({
        name: "machbar_create_task",
        arguments: { title: "Pay synthetic invoice", activateIfReady: true, sepaTransfer: payment },
      });
      expect(created.isError).not.toBe(true);
      const taskId = (created.structuredContent as { result: { id: number } }).result.id;
      const read = await household.client.callTool({
        name: "machbar_get_task",
        arguments: { taskId },
      });
      expect(read.structuredContent).toEqual({
        result: expect.objectContaining({ sepaTransfer: payment }),
      });
      const revision = (read.structuredContent as {
        result: { revision: number };
      }).result.revision;

      for (const invalidPayment of [
        { ...payment, iban: "DE58A00000000000000000" },
        { ...payment, iban: "DE00000000000000000066" },
        { ...payment, bic: "TESTZZXX" },
      ]) {
        const invalidCreate = await household.client.callTool({
          name: "machbar_create_task",
          arguments: { title: "Invalid synthetic payment", sepaTransfer: invalidPayment },
        });
        expect(invalidCreate.isError).toBe(true);
        const invalidUpdate = await household.client.callTool({
          name: "machbar_update_task",
          arguments: { taskId, expectedRevision: revision, sepaTransfer: invalidPayment },
        });
        expect(invalidUpdate.isError).toBe(true);
        const unchanged = await household.client.callTool({ name: "machbar_get_task", arguments: { taskId } });
        expect(unchanged.structuredContent).toEqual({
          result: expect.objectContaining({ revision, sepaTransfer: payment }),
        });
      }

      const update = await household.client.callTool({
        name: "machbar_update_task",
        arguments: {
          taskId,
          expectedRevision: revision,
          sepaTransfer: { ...payment, amountCents: 7401 },
        },
      });
      expect(update.isError).not.toBe(true);
      const updatedRead = await household.client.callTool({
        name: "machbar_get_task",
        arguments: { taskId },
      });
      expect(updatedRead.structuredContent).toEqual({
        result: expect.objectContaining({
          sepaTransfer: { ...payment, amountCents: 7401 },
        }),
      });
      const stale = await household.client.callTool({
        name: "machbar_update_task",
        arguments: { taskId, expectedRevision: revision, sepaTransfer: payment },
      });
      expect(stale.isError).toBe(true);
      expect(JSON.stringify(stale)).not.toContain(payment.iban);

      const otherScopeTask = insertTestTask(ctx.handle.db, {
        title: "Work scope payment",
        scope: "work",
        ownerMemberId: workOwner.id,
        ownerInheritanceMode: "explicit",
      });
      ctx.handle.db.update(schema.workItems)
        .set({ sepaTransfer: JSON.stringify(payment) })
        .where(eq(schema.workItems.id, otherScopeTask.id))
        .run();
      const denied = await household.client.callTool({
        name: "machbar_get_task",
        arguments: { taskId: otherScopeTask.id },
      });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain(payment.iban);
      const beforeDenied = ctx.handle.db.select().from(schema.workItems)
        .where(eq(schema.workItems.id, otherScopeTask.id)).get()!;
      const deniedWrite = await household.client.callTool({
        name: "machbar_update_task",
        arguments: { taskId: otherScopeTask.id, expectedRevision: beforeDenied.revision, sepaTransfer: null },
      });
      expect(deniedWrite.isError).toBe(true);
      expect(JSON.stringify(deniedWrite)).not.toContain(payment.iban);
      const deniedHttp = await ctx.app.inject({
        method: "PATCH",
        url: `/api/tasks/${otherScopeTask.id}`,
        headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
        payload: { expectedRevision: beforeDenied.revision, sepaTransfer: null },
      });
      expect(deniedHttp.statusCode).toBe(404);
      expect(ctx.handle.db.select().from(schema.workItems)
        .where(eq(schema.workItems.id, otherScopeTask.id)).get())
        .toMatchObject({ sepaTransfer: JSON.stringify(payment), revision: beforeDenied.revision });
      const readOnly = await connectMcp(member.id, "household", { canRead: true, canWrite: false });
      try {
        const deniedReadOnly = await readOnly.client.callTool({
          name: "machbar_update_task",
          arguments: {
            taskId,
            expectedRevision: (updatedRead.structuredContent as { result: { revision: number } }).result.revision,
            sepaTransfer: null,
          },
        });
        expect(deniedReadOnly.isError).toBe(true);
        const stillPresent = await household.client.callTool({ name: "machbar_get_task", arguments: { taskId } });
        expect(stillPresent.structuredContent).toEqual({ result: expect.objectContaining({ sepaTransfer: { ...payment, amountCents: 7401 } }) });
      } finally {
        await readOnly.client.close();
        await readOnly.server.close();
      }
    } finally {
      await household.client.close();
      await household.server.close();
    }
  });

  it("does not revise legacy MCP payment details when remittance is omitted", async () => {
    const member = await createMember();
    const payment = {
      recipient: "Synthetic MCP recipient",
      iban: "DE36000000000000000000",
      amountCents: 7400,
      remittance: "",
    };
    const task = insertTestTask(ctx.handle.db, {
      title: "Pay synthetic invoice",
      sepaTransfer: JSON.stringify(payment),
    });
    const household = await connectMcp(member.id);
    try {
      const before = ctx.handle.db.select().from(schema.workItems)
        .where(eq(schema.workItems.id, task.id)).get()!;
      const activityCount = ctx.handle.db.select().from(schema.activityEvents).all().length;
      const update = await household.client.callTool({
        name: "machbar_update_task",
        arguments: {
          taskId: task.id,
          expectedRevision: before.revision,
          sepaTransfer: {
            recipient: payment.recipient,
            iban: payment.iban,
            amountCents: payment.amountCents,
          },
        },
      });
      expect(update.isError).not.toBe(true);

      const after = ctx.handle.db.select().from(schema.workItems)
        .where(eq(schema.workItems.id, task.id)).get()!;
      expect(after.revision).toBe(before.revision);
      expect(after.updatedAt).toBe(before.updatedAt);
      expect(after.sepaTransfer).toBe(JSON.stringify(payment));
      expect(ctx.handle.db.select().from(schema.activityEvents).all()).toHaveLength(activityCount);
      const read = await household.client.callTool({
        name: "machbar_get_task",
        arguments: { taskId: task.id },
      });
      expect(read.structuredContent).toEqual({
        result: expect.objectContaining({
          revision: before.revision,
          sepaTransfer: payment,
        }),
      });
    } finally {
      await household.client.close();
      await household.server.close();
    }
  });

  it("replaces and clears notes without losing other content or accepting stale revisions", async () => {
    const member = await createMember();
    const task = insertTestTask(ctx.handle.db, { title: "Material", taskKind: "reference", notes: "Original" });
    const project = insertTestProject(ctx.handle.db, { title: "Project", notes: "Original" });
    const refs = [task.id, project.id].map((workItemId) => ctx.handle.db.insert(schema.externalWorkItemRefs).values({
      workItemId, source: "test", externalId: `ref-${workItemId}`, metadataJson: "{}", createdAt: "2026-01-01T00:00:00.000Z",
    }).returning().get());
    const { client, server } = await connectMcp(member.id);
    try {
      for (const [name, idField, item] of [
        ["machbar_update_task", "taskId", task],
        ["machbar_update_project", "projectId", project],
      ] as const) {
        const args = { [idField]: item.id, expectedRevision: item.revision };
        const updated = await client.callTool({ name, arguments: { ...args, notes: "## Grüße 🏡\n- [x] Fertig" } });
        expect(updated.isError).not.toBe(true);
        const current = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()!;
        expect(current.notes).toBe("## Grüße 🏡\n- [x] Fertig");
        expect(current.title).toBe(item.title);
        const noOp = await client.callTool({ name, arguments: { ...args, expectedRevision: current.revision } });
        expect(noOp.isError).not.toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()!.revision).toBe(current.revision);
        const stale = await client.callTool({ name, arguments: { ...args, notes: "" } });
        expect(stale.isError).toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()!.notes).toBe(current.notes);
        const cleared = await client.callTool({ name, arguments: { ...args, expectedRevision: current.revision, notes: "" } });
        expect(cleared.isError).not.toBe(true);
        const afterClear = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()!;
        expect(afterClear.notes).toBe("");
        const clearedWithNull = await client.callTool({ name, arguments: {
          ...args, expectedRevision: afterClear.revision, notes: null,
        } });
        expect(clearedWithNull.isError).not.toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()!.notes).toBe("");
      }
      expect(ctx.handle.db.select().from(schema.externalWorkItemRefs).all()).toEqual(refs);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not replace or clear Paperless Markdown links embedded in notes", async () => {
    const member = await createMember();
    const originalNotes = [
      "Keep the normal prose and these attachments.",
      "[Invoice](paperless:42)",
      "![Scan](paperless:43)",
      "[Manual][manual]",
      "[manual]: paperless:44",
      "[manual]: https://example.invalid/ignored",
    ].join("\n\n");
    const replacementNotes = [
      "Updated prose around the retained attachments.",
      "[Invoice](paperless:42)",
      "![Scan](paperless:43)",
      "[Manual][manual]",
      "[manual]: paperless:44",
      "[manual]: https://example.invalid/ignored",
    ].join("\n\n");
    const withoutReferenceDefinition = [
      "Updated prose around the retained attachments.",
      "[Invoice](paperless:42)",
      "![Scan](paperless:43)",
    ].join("\n\n");
    const withoutImage = [
      "Updated prose around the retained attachments.",
      "[Invoice](paperless:42)",
      "[Manual][manual]",
      "[manual]: paperless:44",
      "[manual]: https://example.invalid/ignored",
    ].join("\n\n");
    const withoutReferenceUse = [
      "Updated prose around the retained attachments.",
      "[Invoice](paperless:42)",
      "![Scan](paperless:43)",
      "[manual]: paperless:44",
      "[manual]: https://example.invalid/ignored",
    ].join("\n\n");
    const task = insertTestTask(ctx.handle.db, {
      title: "Reference with Paperless content",
      taskKind: "reference",
      notes: originalNotes,
    });
    const project = insertTestProject(ctx.handle.db, { title: "Project with Paperless content", notes: originalNotes });
    const { client, server } = await connectMcp(member.id);
    try {
      for (const [name, idField, item] of [
        ["machbar_update_task", "taskId", task],
        ["machbar_update_project", "projectId", project],
      ] as const) {
        const current = ctx.handle.db.select().from(schema.workItems)
          .where(eq(schema.workItems.id, item.id)).get()!;
        const omitted = await client.callTool({ name, arguments: { [idField]: item.id, expectedRevision: current.revision } });
        expect(omitted.isError).not.toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get()?.notes)
          .toBe(originalNotes);
        const afterOmitted = ctx.handle.db.select().from(schema.workItems)
          .where(eq(schema.workItems.id, item.id)).get()!;

        const preserved = await client.callTool({ name, arguments: {
          [idField]: item.id, expectedRevision: afterOmitted.revision, notes: replacementNotes,
        } });
        expect(preserved.isError).not.toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ notes: replacementNotes, revision: afterOmitted.revision + 1 });

        const afterReplace = ctx.handle.db.select().from(schema.workItems)
          .where(eq(schema.workItems.id, item.id)).get()!;
        const stale = await client.callTool({ name, arguments: {
          [idField]: item.id, expectedRevision: current.revision, notes: "Stale prose without attachments",
        } });
        expect(stale.isError).toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ notes: replacementNotes, revision: afterReplace.revision });
        for (const notes of ["", null, withoutReferenceDefinition, withoutReferenceUse, withoutImage]) {
          const denied = await client.callTool({ name, arguments: {
            [idField]: item.id, expectedRevision: afterReplace.revision, notes,
          } });
          expect(denied.isError).toBe(true);
          expect(JSON.stringify(denied)).not.toContain("Invoice");
          expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get())
            .toMatchObject({ notes: replacementNotes, revision: afterReplace.revision });
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("preserves standalone Paperless definitions in task and project notes", async () => {
    const member = await createMember();
    const originalNotes = "Reference for later.\n\n[m]: paperless:44";
    const retainedNotes = "Updated guidance.\n\n[m]: paperless:44";
    const task = insertTestTask(ctx.handle.db, { title: "Task", notes: originalNotes });
    const project = insertTestProject(ctx.handle.db, { title: "Project", notes: originalNotes });
    const { client, server } = await connectMcp(member.id);
    try {
      for (const [name, idField, item] of [
        ["machbar_update_task", "taskId", task],
        ["machbar_update_project", "projectId", project],
      ] as const) {
        for (const notes of [null, "", "Replacement prose"]) {
          const rejected = await client.callTool({ name, arguments: {
            [idField]: item.id, expectedRevision: item.revision, notes,
          } });
          expect(rejected.isError).toBe(true);
          expect(ctx.handle.db.select().from(schema.workItems)
            .where(eq(schema.workItems.id, item.id)).get())
            .toMatchObject({ notes: originalNotes, revision: item.revision });
        }
        const accepted = await client.callTool({ name, arguments: {
          [idField]: item.id, expectedRevision: item.revision, notes: retainedNotes,
        } });
        expect(accepted.isError).not.toBe(true);
        const stale = await client.callTool({ name, arguments: {
          [idField]: item.id, expectedRevision: item.revision, notes: null,
        } });
        expect(stale.isError).toBe(true);
        expect(JSON.stringify(stale)).toContain("This item was changed by another client");
        expect(ctx.handle.db.select().from(schema.workItems)
          .where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ notes: retainedNotes, revision: item.revision + 1 });
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects a shadowing empty first reference definition for tasks and projects", async () => {
    const member = await createMember();
    const originalNotes = "[Manual][m]\n\n[m]: paperless:44";
    const shadowedNotes = "[Manual][m]\n\n[m]: <>\n\n[m]: paperless:44";
    const retainedNotes = "Updated guidance.\n\n[Guide][m]\n\n[m]: paperless:44";
    const task = insertTestTask(ctx.handle.db, {
      title: "Reference with attachment",
      taskKind: "reference",
      notes: originalNotes,
    });
    const project = insertTestProject(ctx.handle.db, {
      title: "Project with attachment",
      notes: originalNotes,
    });
    const { client, server } = await connectMcp(member.id);
    try {
      for (const [name, idField, item] of [
        ["machbar_update_task", "taskId", task],
        ["machbar_update_project", "projectId", project],
      ] as const) {
        const rejected = await client.callTool({ name, arguments: {
          [idField]: item.id,
          expectedRevision: item.revision,
          notes: shadowedNotes,
        } });
        expect(rejected.isError).toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems)
          .where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ notes: originalNotes, revision: item.revision });

        const accepted = await client.callTool({ name, arguments: {
          [idField]: item.id,
          expectedRevision: item.revision,
          notes: retainedNotes,
        } });
        expect(accepted.isError).not.toBe(true);
        expect(ctx.handle.db.select().from(schema.workItems)
          .where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ notes: retainedNotes, revision: item.revision + 1 });
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("edits dependencies and project criteria through revision-bound targeted commands", async () => {
    const member = await createMember();
    const task = insertTestTask(ctx.handle.db, { title: "Action", status: "actionable" });
    const dependency = insertTestTask(ctx.handle.db, { title: "Before", status: "actionable" });
    const project = insertTestProject(ctx.handle.db, { title: "Outcome" });
    const { client, server } = await connectMcp(member.id);
    try {
      const add = await client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: task.id, dependsOnTaskId: dependency.id, expectedRevision: task.revision, operation: "add",
      } });
      expect(add.isError).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(1);
      const stale = await client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: task.id, dependsOnTaskId: dependency.id, expectedRevision: task.revision, operation: "remove",
      } });
      expect(stale.isError).toBe(true);
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(1);
      const readTask = await client.callTool({ name: "machbar_get_task", arguments: { taskId: task.id } });
      expect(readTask.structuredContent).toEqual({ result: expect.objectContaining({ blocked: true }) });
      const cycle = await client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: dependency.id, dependsOnTaskId: task.id, expectedRevision: dependency.revision, operation: "add",
      } });
      expect(cycle.isError).toBe(true);
      const taskNow = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()!;
      const removed = await client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: task.id, dependsOnTaskId: dependency.id, expectedRevision: taskNow.revision, operation: "remove",
      } });
      expect(removed.isError).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(0);
      const criterion = await client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: project.revision, operation: "add", text: "Outcome",
      } });
      expect(criterion.isError).not.toBe(true);
      const rows = ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all();
      expect(rows).toHaveLength(1);
      const projectNow = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!;
      const checked = await client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: projectNow.revision, operation: "check", criterionId: rows[0]!.id, checked: true,
      } });
      expect(checked.isError).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()[0]!.checked).toBe(true);
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!.status).toBe("backlog");
      const afterCheck = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!;
      const staleEdit = await client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: projectNow.revision, operation: "edit", criterionId: rows[0]!.id, text: "Stale",
      } });
      expect(staleEdit.isError).toBe(true);
      const unknown = await client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: afterCheck.revision, operation: "remove", criterionId: rows[0]!.id + 1000,
      } });
      expect(unknown.isError).toBe(true);
      expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()[0]!.text).toBe("Outcome");
      const edited = await client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: afterCheck.revision, operation: "edit", criterionId: rows[0]!.id, text: "Updated",
      } });
      expect(edited.isError).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()[0]).toMatchObject({ text: "Updated", checked: true });
      const currentProject = () => ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!;
      const invoke = (args: Record<string, unknown>) => client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: currentProject().revision, ...args,
      } });
      expect((await invoke({ operation: "add", text: "Second" })).isError).not.toBe(true);
      expect((await invoke({ operation: "check", criterionId: rows[0]!.id, checked: false })).isError).not.toBe(true);
      const criteria = ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all().sort((a, b) => a.position - b.position);
      expect(criteria.map(({ text, checked }) => ({ text, checked }))).toEqual([
        { text: "Updated", checked: false }, { text: "Second", checked: false },
      ]);
      expect((await invoke({ operation: "remove", criterionId: rows[0]!.id })).isError).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toMatchObject([{ id: criteria[1]!.id, text: "Second", position: 0 }]);
      expect(currentProject().status).toBe("backlog");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("restricts new writes by visibility, credential scope and operation permission", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const task = insertTestTask(ctx.handle.db, { title: "Visible", status: "actionable" });
    const hidden = insertTestTask(ctx.handle.db, { title: "Private", status: "actionable", privacyOwnerMemberId: other.id });
    const work = insertTestTask(ctx.handle.db, { title: "Work", status: "actionable", scope: "work", ownerMemberId: member.id, ownerInheritanceMode: "explicit" });
    const { client, server } = await connectMcp(member.id);
    try {
      for (const target of [hidden.id, work.id, 999999, task.id]) {
        const denied = await client.callTool({ name: "machbar_manage_dependency", arguments: {
          taskId: task.id, dependsOnTaskId: target, expectedRevision: task.revision, operation: "add",
        } });
        expect(denied.isError).toBe(true);
      }
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
    const readOnly = await connectMcp(member.id, "household", { canRead: true, canWrite: false });
    try {
      const names = (await readOnly.client.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain("machbar_manage_dependency");
      expect(names).not.toContain("machbar_manage_project_criterion");
      const denied = await readOnly.client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: task.id, dependsOnTaskId: work.id, expectedRevision: task.revision, operation: "add",
      } });
      expect(denied.isError).toBe(true);
    } finally {
      await readOnly.client.close();
      await readOnly.server.close();
    }
  });

  it("isolates notes, dependency removals, and criterion IDs across fixed scope and members", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const householdTask = insertTestTask(ctx.handle.db, { title: "Household sentinel", notes: "Household notes" });
    const privateTask = insertTestTask(ctx.handle.db, {
      title: "Private sentinel", notes: "Private notes", privacyOwnerMemberId: other.id,
    });
    const ownWorkTask = insertTestTask(ctx.handle.db, {
      title: "Own work sentinel", scope: "work", ownerMemberId: member.id,
      ownerInheritanceMode: "explicit", notes: "Own work notes",
    });
    const otherWorkTask = insertTestTask(ctx.handle.db, {
      title: "Other work sentinel", scope: "work", ownerMemberId: other.id,
      ownerInheritanceMode: "explicit", notes: "Other work notes",
    });
    const ownWorkProject = insertTestProject(ctx.handle.db, {
      title: "Own work project", scope: "work", ownerMemberId: member.id, notes: "Own project notes",
    });
    const otherWorkProject = insertTestProject(ctx.handle.db, {
      title: "Other work project sentinel", scope: "work", ownerMemberId: other.id, notes: "Other project notes",
    });
    const householdProject = insertTestProject(ctx.handle.db, {
      title: "Household project sentinel", notes: "Household project notes",
    });
    const privateProject = insertTestProject(ctx.handle.db, {
      title: "Private project sentinel", notes: "Private project notes", privacyOwnerMemberId: other.id,
    });
    const visibleSource = insertTestTask(ctx.handle.db, { title: "Visible source" });
    const hiddenSource = insertTestTask(ctx.handle.db, {
      title: "Hidden source sentinel", privacyOwnerMemberId: other.id,
    });
    const visibleTarget = insertTestTask(ctx.handle.db, { title: "Visible target" });
    const hiddenTarget = insertTestTask(ctx.handle.db, {
      title: "Hidden target sentinel", privacyOwnerMemberId: other.id,
    });
    const inaccessibleSourceEdge = ctx.handle.db.insert(schema.taskDependencies).values({
      taskId: hiddenSource.id, dependsOnTaskId: visibleTarget.id,
    }).returning().get()!;
    const inaccessibleTargetEdge = ctx.handle.db.insert(schema.taskDependencies).values({
      taskId: visibleSource.id, dependsOnTaskId: hiddenTarget.id,
    }).returning().get()!;
    const project = insertTestProject(ctx.handle.db, { title: "Criterion owner" });
    const otherProject = insertTestProject(ctx.handle.db, { title: "Foreign criterion owner" });
    const foreignCriterion = ctx.handle.db.insert(schema.workItemAcceptanceCriteria)
      .values({ workItemId: otherProject.id, text: "Foreign criterion sentinel", position: 0 })
      .returning().get();

    const household = await connectMcp(member.id, "household");
    try {
      for (const [name, idField, item, sentinel] of [
        ["machbar_update_task", "taskId", privateTask, "Private sentinel"],
        ["machbar_update_task", "taskId", ownWorkTask, "Own work sentinel"],
        ["machbar_update_project", "projectId", privateProject, "Private project sentinel"],
        ["machbar_update_project", "projectId", ownWorkProject, "Own work project"],
      ] as const) {
        const response = await household.client.callTool({ name, arguments: {
          [idField]: item.id, expectedRevision: item.revision, notes: "Unauthorized replacement",
        } });
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response)).not.toContain(sentinel);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ revision: item.revision, notes: item.notes });
      }
      const inaccessibleRemovals: Array<[number, number]> = [
        [hiddenSource.id!, visibleTarget.id!],
        [visibleSource.id!, hiddenTarget.id!],
      ];
      for (const [taskId, dependsOnTaskId] of inaccessibleRemovals) {
        const source = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, taskId)).get()!;
        const response = await household.client.callTool({ name: "machbar_manage_dependency", arguments: {
          taskId, dependsOnTaskId, expectedRevision: source.revision, operation: "remove",
        } });
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response)).not.toContain("Hidden source sentinel");
        expect(JSON.stringify(response)).not.toContain("Hidden target sentinel");
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, taskId)).get()!.revision).toBe(source.revision);
      }
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, inaccessibleSourceEdge.id!)).get()).toBeDefined();
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, inaccessibleTargetEdge.id!)).get()).toBeDefined();

      const currentProject = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!;
      const foreign = await household.client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: currentProject.revision, operation: "edit",
        criterionId: foreignCriterion.id, text: "Unauthorized criterion edit",
      } });
      expect(foreign.isError).toBe(true);
      expect(JSON.stringify(foreign)).not.toContain("Foreign criterion sentinel");
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!.revision).toBe(currentProject.revision);
      expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).where(eq(schema.workItemAcceptanceCriteria.id, foreignCriterion.id)).get())
        .toMatchObject({ workItemId: otherProject.id, text: "Foreign criterion sentinel" });
    } finally {
      await household.client.close();
      await household.server.close();
    }

    const work = await connectMcp(member.id, "work");
    try {
      const ownTask = await work.client.callTool({ name: "machbar_update_task", arguments: {
        taskId: ownWorkTask.id, expectedRevision: ownWorkTask.revision, notes: "Updated own work notes",
      } });
      const ownProject = await work.client.callTool({ name: "machbar_update_project", arguments: {
        projectId: ownWorkProject.id, expectedRevision: ownWorkProject.revision, notes: "Updated own project notes",
      } });
      expect(ownTask.isError).not.toBe(true);
      expect(ownProject.isError).not.toBe(true);
      for (const [name, idField, item, sentinel] of [
        ["machbar_update_task", "taskId", otherWorkTask, "Other work sentinel"],
        ["machbar_update_task", "taskId", householdTask, "Household sentinel"],
        ["machbar_update_project", "projectId", otherWorkProject, "Other work project sentinel"],
        ["machbar_update_project", "projectId", householdProject, "Household project sentinel"],
      ] as const) {
        const response = await work.client.callTool({ name, arguments: {
          [idField]: item.id, expectedRevision: item.revision, notes: "Unauthorized replacement",
        } });
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response)).not.toContain(sentinel);
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, item.id)).get())
          .toMatchObject({ revision: item.revision, notes: item.notes });
      }
    } finally {
      await work.client.close();
      await work.server.close();
    }
  });

  it.each(["complete", "cancel"])("resolves a household dependency after %s in the member's work scope without exposing work details", async (command) => {
    const owner = await createMember("Owner");
    const other = await createMember("Other");
    const db = ctx.handle.db;
    const task = insertTestTask(db, { title: "Household action", taskKind: "action" });
    const prerequisite = insertTestTask(db, {
      title: "Work sentinel", taskKind: "action", scope: "work",
      ownerMemberId: owner.id, ownerInheritanceMode: "explicit", scheduledDate: "2035-01-02",
    });
    db.insert(schema.taskDependencies).values({ taskId: task.id, dependsOnTaskId: prerequisite.id }).run();
    const household = await connectMcp(owner.id);
    const work = await connectMcp(owner.id, "work");
    const outsider = await connectMcp(other.id);
    const check = async (client: Client, blocked: boolean) => {
      const read = await client.callTool({ name: "machbar_get_task", arguments: { taskId: task.id } });
      expect(read.structuredContent).toMatchObject({ result: {
        blocked, executable: !blocked, dependencies: [], blockers: [], nextBlockerAttentionDate: null,
      } });
      expect(JSON.stringify(read)).not.toContain(prerequisite.title);
    };
    try {
      await check(household.client, true);
      const response = await work.client.callTool({
        name: `machbar_${command}_task`,
        arguments: { taskId: prerequisite.id, expectedRevision: prerequisite.revision },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      await check(outsider.client, true);
      await check(household.client, false);
    } finally {
      for (const { client, server } of [household, work, outsider]) {
        await client.close();
        await server.close();
      }
    }
  });

  it("uses only member-authorized prerequisite status for scoped deferred project actions", async () => {
    const owner = await createMember("Owner");
    const other = await createMember("Other");
    const db = ctx.handle.db;
    const project = insertTestProject(db, { title: "Shared project", status: "active", ownerMemberId: owner.id });
    const task = insertTestTask(db, {
      title: "Deferred action", taskKind: "action", projectId: project.id, revisitAt: "2999-01-01T00:00:00.000Z",
    });
    const prerequisite = insertTestTask(db, {
      title: "Work prerequisite", taskKind: "action", status: "done", scope: "work",
      ownerMemberId: owner.id, ownerInheritanceMode: "explicit",
    });
    db.insert(schema.taskDependencies).values({ taskId: task.id, dependsOnTaskId: prerequisite.id }).run();
    const before = ctx.handle.sqlite.serialize();
    const own = await connectMcp(owner.id);
    const outsider = await connectMcp(other.id);
    try {
      const readOwn = await own.client.callTool({ name: "machbar_get_project", arguments: { projectId: project.id } });
      const readOther = await outsider.client.callTool({ name: "machbar_get_project", arguments: { projectId: project.id } });
      expect(readOwn.structuredContent).toMatchObject({ result: { deferredNextAction: { id: task.id } } });
      expect(readOther.structuredContent).toMatchObject({ result: { deferredNextAction: null } });
      expect(JSON.stringify(readOwn.structuredContent)).not.toContain(prerequisite.title);
      expect(JSON.stringify(readOther.structuredContent)).not.toContain(prerequisite.title);
      expect(ctx.handle.sqlite.serialize().equals(before)).toBe(true);
    } finally {
      for (const { client, server } of [own, outsider]) {
        await client.close();
        await server.close();
      }
    }
  });

  it("uses domain behavior for terminal dependencies and terminal projects", async () => {
    const member = await createMember();
    const task = insertTestTask(ctx.handle.db, { title: "Action", status: "actionable" });
    const done = insertTestTask(ctx.handle.db, { title: "Done", status: "done" });
    const reference = insertTestTask(ctx.handle.db, { title: "Reference", taskKind: "reference" });
    const project = insertTestProject(ctx.handle.db, { title: "Completed", status: "completed" });
    const { client, server } = await connectMcp(member.id);
    try {
      const add = await client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: task.id, dependsOnTaskId: done.id, expectedRevision: task.revision, operation: "add",
      } });
      expect(add.isError).not.toBe(true);
      const read = await client.callTool({ name: "machbar_get_task", arguments: { taskId: task.id } });
      expect(read.structuredContent).toEqual({ result: expect.objectContaining({
        blocked: false, dependencies: [expect.objectContaining({ resolved: true })],
      }) });
      const currentTask = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()!;
      const invalid = await client.callTool({ name: "machbar_manage_dependency", arguments: {
        taskId: task.id, dependsOnTaskId: reference.id, expectedRevision: currentTask.revision, operation: "add",
      } });
      expect(invalid.isError).toBe(true);
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(1);
      const criterion = await client.callTool({ name: "machbar_manage_project_criterion", arguments: {
        projectId: project.id, expectedRevision: project.revision, operation: "add", text: "Later criterion",
      } });
      expect(criterion.isError).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()!.status).toBe("done");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("allows only one concurrent dependency or criterion write for the same revision", async () => {
    const member = await createMember();
    const task = insertTestTask(ctx.handle.db, { title: "Action" });
    const first = insertTestTask(ctx.handle.db, { title: "First" });
    const second = insertTestTask(ctx.handle.db, { title: "Second" });
    const project = insertTestProject(ctx.handle.db, { title: "Project" });
    const { client, server } = await connectMcp(member.id);
    try {
      const dependencies = await Promise.all([first.id, second.id].map((dependsOnTaskId) =>
        client.callTool({ name: "machbar_manage_dependency", arguments: {
          taskId: task.id, dependsOnTaskId, expectedRevision: task.revision, operation: "add",
        } }),
      ));
      expect(dependencies.filter((response) => !response.isError)).toHaveLength(1);
      expect(dependencies.filter((response) => response.isError)).toHaveLength(1);
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toHaveLength(1);
      const criteria = await Promise.all(["First", "Second"].map((text) =>
        client.callTool({ name: "machbar_manage_project_criterion", arguments: {
          projectId: project.id, expectedRevision: project.revision, operation: "add", text,
        } }),
      ));
      expect(criteria.filter((response) => !response.isError)).toHaveLength(1);
      expect(criteria.filter((response) => response.isError)).toHaveLength(1);
      expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("converts standalone tasks without losing commitments or private visibility", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const captured = insertTestTask(ctx.handle.db, { title: "Captured", status: "captured" });
    const committed = insertTestTask(ctx.handle.db, {
      title: "Private commitment",
      status: "actionable",
      scope: "household",
      privacyOwnerMemberId: member.id,
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      scheduledDate: "2027-01-02",
    });
    const { client, server } = await connectMcp(member.id);
    try {
      const backlog = await client.callTool({
        name: "machbar_convert_task_to_project",
        arguments: { taskId: captured.id, expectedRevision: captured.revision, status: "backlog", expectedDescendantRevisions: [] },
      });
      expect(backlog.structuredContent).toEqual({ result: { projectId: captured.id, revision: captured.revision + 1, preservedTaskId: null } });

      const active = await client.callTool({
        name: "machbar_convert_task_to_project",
        arguments: { taskId: committed.id, expectedRevision: committed.revision, status: "active", expectedDescendantRevisions: [], driverMemberId: member.id, progressDecision: "retain_existing" },
      });
      const result = (active.structuredContent as { result: { projectId: number; revision: number; preservedTaskId: number } }).result;
      expect(result).toEqual({ projectId: committed.id, revision: committed.revision + 1, preservedTaskId: expect.any(Number) });
      const preserved = ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, result.preservedTaskId)).get();
      expect(preserved).toMatchObject({ parentId: committed.id, scheduledDate: "2027-01-02", privacyOwnerMemberId: member.id });
      const otherMcp = await connectMcp(other.id);
      try {
        const hidden = await otherMcp.client.callTool({ name: "machbar_get_task", arguments: { taskId: result.preservedTaskId } });
        expect(hidden.isError).toBe(true);
      } finally {
        await otherMcp.client.close();
        await otherMcp.server.close();
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects stale, nested, and unconfirmed activation without partial conversion", async () => {
    const member = await createMember();
    const root = insertTestTask(ctx.handle.db, { title: "Root", status: "captured" });
    const child = insertTestTask(ctx.handle.db, { title: "Child", status: "captured", parentTaskId: root.id });
    const unready = insertTestTask(ctx.handle.db, { title: "Unready", status: "captured", ownerMemberId: member.id, ownerInheritanceMode: "explicit" });
    const terminal = insertTestTask(ctx.handle.db, { title: "Done", status: "done" });
    const reference = insertTestTask(ctx.handle.db, { title: "Reference", status: "captured", taskKind: "reference" });
    const activityBefore = ctx.handle.db.select().from(schema.activityEvents).all();
    const notificationsBefore = ctx.handle.db.select().from(schema.notificationEvents).all();
    const itemsBefore = ctx.handle.db.select().from(schema.workItems).all();
    const { client, server } = await connectMcp(member.id);
    try {
      for (const args of [
        { taskId: root.id, expectedRevision: root.revision + 1, status: "backlog", expectedDescendantRevisions: [{ taskId: child.id, revision: child.revision }] },
        { taskId: root.id, expectedRevision: root.revision, status: "backlog", expectedDescendantRevisions: [] },
        { taskId: child.id, expectedRevision: child.revision, status: "backlog", expectedDescendantRevisions: [] },
        { taskId: root.id, expectedRevision: root.revision, status: "active", expectedDescendantRevisions: [{ taskId: child.id, revision: child.revision }] },
        { taskId: unready.id, expectedRevision: unready.revision, status: "active", expectedDescendantRevisions: [], driverMemberId: member.id, progressDecision: "retain_existing" },
        { taskId: unready.id, expectedRevision: unready.revision, status: "active", expectedDescendantRevisions: [], driverMemberId: member.id + 100, progressDecision: "retain_existing" },
        { taskId: terminal.id, expectedRevision: terminal.revision, status: "backlog", expectedDescendantRevisions: [] },
        { taskId: reference.id, expectedRevision: reference.revision, status: "backlog", expectedDescendantRevisions: [] },
      ]) {
        const response = await client.callTool({ name: "machbar_convert_task_to_project", arguments: args });
        expect(response.isError).toBe(true);
      }
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get()).toMatchObject({ role: "task", revision: root.revision });
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get()).toMatchObject({ role: "task", revision: child.revision });
      for (const task of [unready, terminal, reference]) {
        expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, task.id)).get()).toMatchObject({ role: "task", revision: task.revision });
      }
      expect(ctx.handle.db.select().from(schema.workItems).all()).toEqual(itemsBefore);
      expect(ctx.handle.db.select().from(schema.activityEvents).all()).toEqual(activityBefore);
      expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual(notificationsBefore);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("preserves waits, reminders, dependencies, references, and retry identity", async () => {
    const member = await createMember();
    const task = insertTestTask(ctx.handle.db, { title: "Committed", status: "actionable", scheduledDate: "2027-01-02" });
    const prerequisite = insertTestTask(ctx.handle.db, { title: "Prerequisite" });
    const dependent = insertTestTask(ctx.handle.db, { title: "Dependent" });
    ctx.handle.db.insert(schema.taskExternalWaits).values({ taskId: task.id, waitingFor: "Reply" }).run();
    const reminder = ctx.handle.db.insert(schema.taskReminders).values({ taskId: task.id, kind: "absolute", at: "2030-01-01T09:00:00.000Z" }).returning().get();
    const outgoing = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: task.id, dependsOnTaskId: prerequisite.id }).returning().get();
    const incoming = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: dependent.id, dependsOnTaskId: task.id }).returning().get();
    const reference = ctx.handle.db.insert(schema.externalWorkItemRefs).values({ workItemId: task.id, source: "test", externalId: "ref", metadataJson: "{}", createdAt: "2026-01-01T00:00:00.000Z" }).returning().get();
    const { client, server } = await connectMcp(member.id);
    const args = { taskId: task.id, expectedRevision: task.revision, status: "backlog", expectedDescendantRevisions: [] };
    try {
      const converted = await client.callTool({ name: "machbar_convert_task_to_project", arguments: args });
      const result = (converted.structuredContent as { result: { preservedTaskId: number } }).result;
      expect(result.preservedTaskId).toEqual(expect.any(Number));
      expect(ctx.handle.db.select().from(schema.taskExternalWaits).all()).toEqual([expect.objectContaining({ taskId: result.preservedTaskId, waitingFor: "Reply" })]);
      expect(ctx.handle.db.select().from(schema.taskReminders).where(eq(schema.taskReminders.id, reminder.id)).get()).toMatchObject({ taskId: result.preservedTaskId });
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, outgoing.id)).get()).toMatchObject({ taskId: result.preservedTaskId, dependsOnTaskId: prerequisite.id });
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, incoming.id)).get()).toMatchObject({ taskId: dependent.id, dependsOnTaskId: result.preservedTaskId });
      expect(ctx.handle.db.select().from(schema.externalWorkItemRefs).where(eq(schema.externalWorkItemRefs.id, reference.id)).get()).toMatchObject({ workItemId: task.id });
      const before = ctx.handle.db.select().from(schema.workItems).all();
      const retry = await client.callTool({ name: "machbar_convert_task_to_project", arguments: args });
      expect(retry.isError).toBe(true);
      expect(ctx.handle.db.select().from(schema.workItems).all()).toEqual(before);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("enforces tool grants and scope for direct conversion calls", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const work = insertTestTask(ctx.handle.db, { title: "Work", status: "actionable", scope: "work", ownerMemberId: member.id, ownerInheritanceMode: "explicit" });
    const privateTask = insertTestTask(ctx.handle.db, { title: "Other private", status: "captured", privacyOwnerMemberId: other.id });
    const readOnly = await connectMcp(member.id, "work", { canRead: true, canWrite: false });
    const writeOnly = await connectMcp(member.id, "work", { canRead: false, canWrite: true });
    const household = await connectMcp(member.id);
    const args = { taskId: work.id, expectedRevision: work.revision, status: "backlog", expectedDescendantRevisions: [] };
    try {
      expect((await readOnly.client.listTools()).tools.map(({ name }) => name)).not.toContain("machbar_convert_task_to_project");
      expect((await readOnly.client.callTool({ name: "machbar_convert_task_to_project", arguments: args })).isError).toBe(true);
      expect((await household.client.callTool({ name: "machbar_convert_task_to_project", arguments: args })).isError).toBe(true);
      expect((await household.client.callTool({ name: "machbar_convert_task_to_project", arguments: { ...args, taskId: privateTask.id, expectedRevision: privateTask.revision } })).isError).toBe(true);
      expect((await writeOnly.client.listTools()).tools.map(({ name }) => name)).toContain("machbar_convert_task_to_project");
      expect((await writeOnly.client.callTool({ name: "machbar_convert_task_to_project", arguments: args })).structuredContent).toEqual({ result: { ok: true } });
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, work.id)).get()).toMatchObject({ role: "story", ownerMemberId: member.id });
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, privateTask.id)).get()).toMatchObject({ role: "task" });
    } finally {
      for (const connection of [readOnly, writeOnly, household]) {
        await connection.client.close();
        await connection.server.close();
      }
    }
  });

  it("uses the reviewed outline and canonical dependency mapping, and retains recurrence history", async () => {
    const member = await createMember();
    const root = insertTestTask(ctx.handle.db, { title: "Outline", status: "actionable" });
    const child = insertTestTask(ctx.handle.db, { title: "Step", taskKind: "action", parentTaskId: root.id });
    const blocker = insertTestTask(ctx.handle.db, { title: "Blocker" });
    const dependency = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: root.id, dependsOnTaskId: blocker.id }).returning().get();
    const recurring = insertTestTask(ctx.handle.db, { title: "Routine", status: "actionable", repeatAfterDays: 7, dueDate: "2027-01-01" });
    const occurrence = ctx.handle.db.insert(schema.taskRecurrenceOccurrences).values({
      taskId: recurring.id, scheduledDate: "2026-01-01", deadlineDate: "2026-01-01",
      completedOn: "2026-01-01", completedAt: "2026-01-01T09:00:00.000Z", result: "hit",
    }).returning().get();
    const { client, server } = await connectMcp(member.id);
    try {
      const converted = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
        taskId: root.id, expectedRevision: root.revision, status: "backlog",
        expectedDescendantRevisions: [{ taskId: child.id, revision: child.revision }],
        dependencyMappings: [{ dependencyId: dependency.id, targetTaskId: child.id, sourceEndpoint: "task" }],
      } });
      expect(converted.isError, JSON.stringify(converted)).not.toBe(true);
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, dependency.id)).get()).toMatchObject({ taskId: child.id, dependsOnTaskId: blocker.id });
      const routine = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
        taskId: recurring.id, expectedRevision: recurring.revision, status: "backlog", expectedDescendantRevisions: [],
      } });
      const preservedId = (routine.structuredContent as { result: { preservedTaskId: number } }).result.preservedTaskId;
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, preservedId)).get()).toMatchObject({ repeatAfterDays: 7, dueDate: "2027-01-01" });
      expect(ctx.handle.db.select().from(schema.taskRecurrenceOccurrences).where(eq(schema.taskRecurrenceOccurrences.id, occurrence.id)).get()).toMatchObject({ taskId: preservedId });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(["household", "work"] as const)("only permits visible, in-scope dependency overrides for %s conversion", async (scope) => {
    const member = await createMember();
    const other = await createMember("Other");
    const ownership = scope === "work" ? { scope, ownerMemberId: member.id, ownerInheritanceMode: "explicit" as const } : { scope };
    const root = insertTestTask(ctx.handle.db, { title: "Shared source", status: "actionable", taskKind: "action", ...ownership });
    const first = insertTestTask(ctx.handle.db, { title: "First", taskKind: "action", parentTaskId: root.id, ...ownership });
    const second = insertTestTask(ctx.handle.db, { title: "Second", taskKind: "action", parentTaskId: root.id, ...ownership });
    const visible = insertTestTask(ctx.handle.db, { title: "Visible dependent", taskKind: "action", ...ownership });
    const hidden = insertTestTask(ctx.handle.db, {
      title: "Private dependent", taskKind: "action", scope,
      ownerMemberId: other.id, ownerInheritanceMode: "explicit", privacyOwnerMemberId: other.id,
    });
    const hiddenPrerequisite = insertTestTask(ctx.handle.db, {
      title: "Private prerequisite", taskKind: "action", scope,
      ownerMemberId: other.id, ownerInheritanceMode: "explicit", privacyOwnerMemberId: other.id,
    });
    const crossScope = insertTestTask(ctx.handle.db, {
      title: "Other scope", taskKind: "action", scope: scope === "work" ? "household" : "work",
      ownerMemberId: member.id, ownerInheritanceMode: "explicit",
    });
    const visibleEdge = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: visible.id, dependsOnTaskId: root.id }).returning().get();
    const hiddenEdge = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: hidden.id, dependsOnTaskId: root.id }).returning().get();
    const hiddenOutgoing = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: root.id, dependsOnTaskId: hiddenPrerequisite.id }).returning().get();
    const crossScopeEdge = ctx.handle.db.insert(schema.taskDependencies).values({ taskId: crossScope.id, dependsOnTaskId: root.id }).returning().get();
    const { client, server } = await connectMcp(member.id, scope);
    const args = {
      taskId: root.id, expectedRevision: root.revision, status: "backlog",
      expectedDescendantRevisions: [{ taskId: first.id, revision: first.revision }, { taskId: second.id, revision: second.revision }],
    };
    try {
      const before = {
        items: ctx.handle.db.select().from(schema.workItems).all(),
        edges: ctx.handle.db.select().from(schema.taskDependencies).all(),
        activity: ctx.handle.db.select().from(schema.activityEvents).all(),
        notifications: ctx.handle.db.select().from(schema.notificationEvents).all(),
        contributions: ctx.handle.db.select().from(schema.contributionEvents).all(),
      };
      const denied: string[] = [];
      for (const [dependencyId, sourceEndpoint] of [
        [hiddenEdge.id, "dependsOnTask"], [hiddenOutgoing.id, "task"],
        [crossScopeEdge.id, "dependsOnTask"], [visibleEdge.id, "task"], [999999, "dependsOnTask"],
      ] as const) {
        const response = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
          ...args, dependencyMappings: [{ dependencyId, targetTaskId: second.id, sourceEndpoint }],
        } });
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response)).not.toContain("Private dependent");
        denied.push(JSON.stringify(response.content));
      }
      expect(denied.every((content) => content === denied[0])).toBe(true);
      expect(ctx.handle.db.select().from(schema.workItems).all()).toEqual(before.items);
      expect(ctx.handle.db.select().from(schema.taskDependencies).all()).toEqual(before.edges);
      expect(ctx.handle.db.select().from(schema.activityEvents).all()).toEqual(before.activity);
      expect(ctx.handle.db.select().from(schema.notificationEvents).all()).toEqual(before.notifications);
      expect(ctx.handle.db.select().from(schema.contributionEvents).all()).toEqual(before.contributions);

      const converted = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
        ...args, dependencyMappings: [{ dependencyId: visibleEdge.id, targetTaskId: first.id, sourceEndpoint: "dependsOnTask" }],
      } });
      expect(converted.isError, JSON.stringify(converted)).not.toBe(true);
      const preservedId = (converted.structuredContent as { result: { preservedTaskId: number } }).result.preservedTaskId;
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, visibleEdge.id)).get()).toMatchObject({ dependsOnTaskId: first.id });
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, hiddenEdge.id)).get()).toMatchObject({ taskId: hidden.id, dependsOnTaskId: preservedId });
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, hiddenOutgoing.id)).get()).toMatchObject({ taskId: preservedId, dependsOnTaskId: hiddenPrerequisite.id });
      expect(ctx.handle.db.select().from(schema.taskDependencies).where(eq(schema.taskDependencies.id, crossScopeEdge.id)).get()).toMatchObject({ dependsOnTaskId: preservedId });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("matches the existing conversion route for a planned actionable task", async () => {
    const member = await createMember();
    const makeTask = () => insertTestTask(ctx.handle.db, {
      title: "Same commitment", taskKind: "action", status: "actionable",
      ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      scheduledDate: "2027-01-02", dueDate: "2027-01-03",
    });
    const mcpTask = makeTask();
    const routeTask = makeTask();
    const { client, server } = await connectMcp(member.id);
    try {
      const mcp = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
        taskId: mcpTask.id, expectedRevision: mcpTask.revision, status: "backlog", expectedDescendantRevisions: [],
      } });
      expect(mcp.isError, JSON.stringify(mcp)).not.toBe(true);
      const route = await ctx.app.inject({ method: "POST", url: `/api/tasks/${routeTask.id}/convert-to-story`, payload: { status: "backlog", expectedRevision: routeTask.revision } });
      expect(route.statusCode, route.body).toBe(201);
      const projectFields = (id: number) => ctx.handle.db.select({
        role: schema.workItems.role, status: schema.workItems.status,
        ownerMemberId: schema.workItems.ownerMemberId, dueDate: schema.workItems.dueDate,
        scheduledDate: schema.workItems.scheduledDate, revision: schema.workItems.revision,
      }).from(schema.workItems).where(eq(schema.workItems.id, id)).get();
      const childFields = (id: number) => ctx.handle.db.select({
        role: schema.workItems.role, status: schema.workItems.status,
        ownerMemberId: schema.workItems.ownerMemberId, ownerInheritanceMode: schema.workItems.ownerInheritanceMode,
        dueDate: schema.workItems.dueDate, scheduledDate: schema.workItems.scheduledDate,
      }).from(schema.workItems).where(eq(schema.workItems.parentId, id)).all();
      expect(projectFields(mcpTask.id)).toEqual(projectFields(routeTask.id));
      expect(childFields(mcpTask.id)).toEqual(childFields(routeTask.id));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses conversion when the outline includes an inaccessible descendant", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const root = insertTestTask(ctx.handle.db, { title: "Shared root", status: "captured" });
    const hidden = insertTestTask(ctx.handle.db, { title: "Hidden", parentTaskId: root.id, privacyOwnerMemberId: other.id });
    const { client, server } = await connectMcp(member.id);
    try {
      const response = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
        taskId: root.id, expectedRevision: root.revision, status: "backlog", expectedDescendantRevisions: [],
      } });
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response)).not.toContain("Hidden");
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, root.id)).get()).toMatchObject({ role: "task", revision: root.revision });
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, hidden.id)).get()).toMatchObject({ role: "task", parentId: root.id });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not mistake a task with an invisible parent for a standalone task", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const parent = insertTestTask(ctx.handle.db, { title: "Other work", scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit" });
    const child = insertTestTask(ctx.handle.db, { title: "My step", scope: "work", parentTaskId: parent.id, ownerMemberId: member.id, ownerInheritanceMode: "explicit" });
    const { client, server } = await connectMcp(member.id, "work");
    try {
      const response = await client.callTool({ name: "machbar_convert_task_to_project", arguments: {
        taskId: child.id, expectedRevision: child.revision, status: "backlog", expectedDescendantRevisions: [],
      } });
      expect(response.isError).toBe(true);
      expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, child.id)).get()).toMatchObject({ role: "task", parentId: parent.id, revision: child.revision });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps every supported tool available to legacy agents", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);
    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(45);
      expect(tools.tools.map(({ name }) => name)).toContain("machbar_convert_task_to_project");
      expect(tools.tools.map(({ name }) => name)).toContain(
        "machbar_project_lifecycle_command",
      );
      expect(tools.tools.map(({ name }) => name)).toContain(
        "machbar_assess_intervention",
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("creates a scoped token, stores only its hash, and revokes it", async () => {
    const member = await createMember();
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
      payload: { name: "Copilot work", scope: "work" },
    });

    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      token: string;
      endpoint: string;
      agent: { id: number; memberId: number; scope: string };
    };
    expect(body).toMatchObject({
      endpoint: "/api/mcp",
      agent: { memberId: member.id, scope: "work" },
    });
    const stored = ctx.handle.db.select().from(schema.mcpAgents).get()!;
    expect(stored.tokenHash).not.toContain(body.token);

    const initialized = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        authorization: `Bearer ${body.token}`,
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      },
    });
    expect(initialized.statusCode).toBe(200);
    expect(initialized.json().result.serverInfo.name).toBe("machbar");

    const project = insertTestProject(ctx.handle.db, { title: "Work project", scope: "work", ownerMemberId: member.id });
    const write = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: { authorization: "Bearer " + body.token, accept: "application/json, text/event-stream" },
      payload: {
        jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "machbar_manage_project_criterion", arguments: { projectId: project.id, expectedRevision: project.revision, operation: "add", text: "Outcome" } },
      },
    });
    expect(write.json().result.isError).not.toBe(true);
    expect(ctx.handle.db.select().from(schema.workItemAcceptanceCriteria).all()).toHaveLength(1);

    const revoked = await ctx.app.inject({
      method: "DELETE",
      url: `/api/integrations/mcp/agents/${body.agent.id}`,
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
    });
    expect(revoked.statusCode).toBe(204);
    expect(
      (
        await ctx.app.inject({
          method: "POST",
          url: "/api/mcp",
          headers: {
            authorization: "Bearer " + body.token,
            accept: "application/json, text/event-stream",
          },
          payload: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("never advertises client reset, even when Pocket ID MCP OAuth is enabled", async () => {
    const listEligibleMapping = async (
      mcpOAuth: {
        resourceUrl: string;
        requiredScope: "machbar:mcp:household";
      } | null,
    ) => {
      await closeTestContext(ctx);
      ctx = createTestContext({
        oidc: {
          issuerUrl: "https://id.example",
          clientId: "machbar",
          clientSecret: "test-secret",
          publicUrl: "https://machbar.example",
          sessionTtlDays: 30,
        },
        mcpOAuth,
      });
      const member = ctx.handle.db.insert(schema.members)
        .values({ name: "OAuth eligibility member", color: "" })
        .returning()
        .get();
      ctx.handle.db.insert(schema.mcpClientReservations).values({
        issuerUrl: "https://id.example",
        clientId: "oauth-eligibility-client",
        ownerMemberId: member.id,
        lastObservedAt: Math.floor(Date.now() / 1000) - 1,
      }).run();
      ctx.handle.db.insert(schema.mcpAgents).values({
        name: "Revoked Pocket ID",
        memberId: member.id,
        scope: "work",
        credentialType: "pocket_id",
        issuerUrl: "https://id.example",
        clientId: "oauth-eligibility-client",
        revokedAt: "2026-09-16T08:00:00.000Z",
      }).run();

      const listed = await ctx.app.inject({
        method: "GET",
        url: "/api/integrations/mcp/agents",
        headers: {
          cookie: `${SESSION_COOKIE}=${createSession(ctx.handle.db, member.id, 30).token}`,
          origin: "https://machbar.example",
        },
      });
      expect(listed.statusCode).toBe(200);
      return listed.json();
    };

    const oauthEnabled = await listEligibleMapping({
      resourceUrl: "https://machbar.example/api/mcp",
      requiredScope: "machbar:mcp:household",
    });
    expect(oauthEnabled).toEqual([
      expect.objectContaining({ canReregister: false }),
    ]);

    const oauthDisabled = await listEligibleMapping(null);
    expect(oauthDisabled).toEqual([
      expect.objectContaining({ canReregister: false }),
    ]);
    const body = { token: "unissued" };
    expect(
      (
        await ctx.app.inject({
          method: "POST",
          url: "/api/mcp",
          headers: {
            authorization: `Bearer ${body.token}`,
            accept: "application/json, text/event-stream",
          },
          payload: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          },
        })
      ).statusCode,
    ).toBe(401);
  });

  it("authenticates before parsing MCP bodies and bounds authenticated requests", async () => {
    const missingCredentialMalformed = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(missingCredentialMalformed.statusCode).toBe(401);
    expect(missingCredentialMalformed.json().error.code).toBe(
      "integration_authentication_required",
    );

    const invalidCredential = "not-a-valid-mcp-token";
    const invalidCredentialMalformed = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        authorization: "Bearer " + invalidCredential,
        "content-type": "application/json",
      },
      payload: "{",
    });
    expect(invalidCredentialMalformed.statusCode).toBe(401);
    expect(JSON.stringify(invalidCredentialMalformed.json())).not.toContain(
      invalidCredential,
    );

    const missingCredentialOversized = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ body: "x".repeat(1024 * 1024) }),
    });
    expect(missingCredentialOversized.statusCode).toBe(401);

    const member = await createMember();
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
      payload: { name: "Boundary test", scope: "household" },
    });
    const token = created.json().token as string;
    const authorization = "Bearer " + token;
    const authenticatedOversized = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        authorization,
        accept: "application/json, text/event-stream",
      },
      payload: { body: "x".repeat(1024 * 1024) },
    });
    expect(authenticatedOversized.statusCode).toBe(413);
    expect(JSON.stringify(authenticatedOversized.json())).not.toContain(token);

    const initialized = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        authorization,
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "boundary-test", version: "1.0.0" },
        },
      },
    });
    expect(initialized.statusCode).toBe(200);
    expect(initialized.json().result.serverInfo.name).toBe("machbar");

    const discovery = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      headers: {
        authorization,
        accept: "application/json, text/event-stream",
      },
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    });
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json().result.tools.length).toBeGreaterThan(0);
  });

  it("applies the MCP boundary and sanitization to encoded route paths", async () => {
    for (const url of ["/api/%6dcp?source=test", "/%61pi/mcp"]) {
      const unauthenticated = await ctx.app.inject({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        payload: "{",
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json().error.code).toBe("integration_authentication_required");
    }

    const member = await createMember();
    const agent = await ctx.app.inject({
      method: "POST",
      url: "/api/integrations/mcp/agents",
      headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
      payload: { name: "Encoded route", scope: "household" },
    });
    const malformed = await ctx.app.inject({
      method: "POST",
      url: "/api/%6dcp",
      headers: {
        authorization: "Bearer " + agent.json().token,
        "content-type": "application/json",
      },
      payload: "{",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error).toEqual({
      code: "malformed_request",
      message: "The request could not be processed.",
    });
  });

  it("preserves the OAuth challenge for malformed unauthenticated MCP requests", async () => {
    const oauthContext = createTestContext({
      oidc: {
        issuerUrl: "https://pocket.example",
        clientId: "machbar",
        clientSecret: "client-secret",
        publicUrl: "https://machbar.example",
        sessionTtlDays: 30,
      },
      mcpOAuth: {
        resourceUrl: "https://machbar.example/api/mcp",
        requiredScope: "machbar:mcp:household",
      },
    });
    try {
      const response = await oauthContext.app.inject({
        method: "POST",
        url: "/api/%6dcp",
        headers: { "content-type": "application/json" },
        payload: "{",
      });
      expect(response.statusCode).toBe(401);
      expect(response.headers["www-authenticate"]).toContain(
        'resource_metadata="https://machbar.example/.well-known/oauth-protected-resource/api/mcp"',
      );
      expect(response.headers["www-authenticate"]).not.toContain("error=");
      expect(response.json().error.code).toBe(
        "integration_authentication_required",
      );
    } finally {
      await closeTestContext(oauthContext);
    }
  });

  it("applies per-source and per-source-agent rate limits at the MCP route", async () => {
    const member = await createMember();
    const createAgent = async (name: string) => {
      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/integrations/mcp/agents",
        headers: { [ACTIVITY_ACTOR_HEADER]: String(member.id) },
        payload: { name, scope: "household" },
      });
      return response.json().token as string;
    };
    const firstAuthorization = "Bearer " + await createAgent("Rate test one");
    const secondAuthorization = "Bearer " + await createAgent("Rate test two");
    const initialize = (authorization: string, id: number) =>
      ctx.app.inject({
        method: "POST",
        url: "/api/mcp",
        headers: {
          authorization,
          accept: "application/json, text/event-stream",
        },
        payload: {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "rate-test", version: "1.0.0" },
          },
        },
      });

    for (let id = 1; id <= 60; id += 1) {
      expect((await initialize(firstAuthorization, id)).statusCode).toBe(200);
    }
    const overAgentLimit = await initialize(firstAuthorization, 61);
    expect(overAgentLimit.statusCode).toBe(429);
    expect(overAgentLimit.json().error.code).toBe("mcp_rate_limit_exceeded");
    expect(overAgentLimit.headers["retry-after"]).toBeDefined();

    expect((await initialize(secondAuthorization, 62)).statusCode).toBe(200);

    for (let id = 1; id <= 58; id += 1) {
      expect(
        (
          await ctx.app.inject({
            method: "POST",
            url: id % 2 === 0 ? "/api/%6dcp" : "/api/mcp",
            payload: { invalid: true },
          })
        ).statusCode,
      ).toBe(401);
    }
    const overSourceLimit = await ctx.app.inject({
      method: "POST",
      url: "/api/mcp",
      payload: { invalid: true },
    });
    expect(overSourceLimit.statusCode).toBe(429);
    expect(overSourceLimit.json().error.code).toBe("mcp_rate_limit_exceeded");
  });

  it("enforces the agent scope for reads, creates, and mutations", async () => {
    const member = await createMember();
    const otherMember = await createMember("Alex");
    const householdTask = insertTestTask(ctx.handle.db, {
      title: "Clean kitchen",
    });
    const workTask = insertTestTask(ctx.handle.db, {
      title: "Prepare report",
      scope: "work",
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
    });

    const server = createMachbarMcpServer({
      db: ctx.handle.db,
      memberId: member.id,
      scope: "work",
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const search = await client.callTool({
      name: "machbar_search",
      arguments: { includeTerminal: true },
    });
    expect(search.structuredContent).toEqual({
      result: {
        items: [
          expect.objectContaining({
            id: workTask.id,
            effectiveOwnerId: member.id,
          }),
        ],
        returned: 1,
        truncated: false,
      },
    });

    const created = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Work-only task",
        activateIfReady: true,
        ownerMemberId: otherMember.id,
      },
    });
    expect(created.structuredContent).toEqual({
      result: expect.objectContaining({
        effectiveOwnerId: member.id,
      }),
    });

    const cancelled = await client.callTool({
      name: "machbar_cancel_task",
      arguments: {
        taskId: workTask.id,
        expectedRevision: workTask.revision,
      },
    });
    expect(cancelled.structuredContent).toEqual({
      result: expect.objectContaining({
        id: workTask.id,
        status: "cancelled",
      }),
    });

    const forbidden = await client.callTool({
      name: "machbar_complete_task",
      arguments: {
        taskId: householdTask.id,
        expectedRevision: householdTask.revision,
      },
    });
    expect(forbidden.isError).toBe(true);
    const unchanged = (
      await ctx.app.inject({
        method: "GET",
        url: `/api/tasks/${householdTask.id}`,
      })
    ).json();
    expect(unchanged.status).toBe("actionable");

    await client.close();
    await server.close();
  });

  it("selects the initial task status without exposing the status enum", async () => {
    const authenticated = await createMember();
    const project = insertTestProject(ctx.handle.db, {
      title: "Metadata project",
    });
    const context = ctx.handle.db
      .insert(schema.physicalContexts)
      .values({
        source: "home_assistant",
        externalId: "zone.home",
        name: "Home",
        active: true,
      })
      .returning()
      .get();
    const { client, server } = await connectMcp(authenticated.id);

    const listed = await client.listTools();
    const createTool = listed.tools.find(
      ({ name }) => name === "machbar_create_task",
    );
    expect(createTool).toBeDefined();
    const properties = createTool!.inputSchema.properties as Record<
      string,
      { type?: string }
    >;
    expect(properties.activateIfReady).toMatchObject({
      type: ["boolean", "null"],
    });
    expect(createTool!.inputSchema.required ?? []).not.toContain(
      "activateIfReady",
    );
    expect(properties.status).toBeUndefined();
    const activateSchema = JSON.stringify(properties.activateIfReady);
    expect(activateSchema).not.toContain("oneOf");
    expect(activateSchema).not.toContain("anyOf");

    const omitted = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Inbox by default" },
    });
    expect(omitted.structuredContent).toEqual({
      result: expect.objectContaining({ status: "captured" }),
    });

    const explicitFalse = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Inbox explicitly", activateIfReady: false },
    });
    expect(explicitFalse.structuredContent).toEqual({
      result: expect.objectContaining({ status: "captured" }),
    });

    const actionable = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Buy milk",
        activateIfReady: true,
        projectId: project.id,
        dueDate: "2026-09-21",
        contextIds: [context.id],
        activationResolution: {
          expectedProjects: [{ projectId: project.id, revision: project.revision }],
          drivers: [{ projectId: project.id, ownerMemberId: authenticated.id }],
        },
      },
    });
    const actionableTask = (
      actionable.structuredContent as {
        result: {
          id: number;
          status: string;
          projectId: number | null;
          dueDate: string | null;
        };
      }
    ).result;
    expect(actionableTask).toMatchObject({
      status: "actionable",
      projectId: project.id,
      dueDate: "2026-09-21",
    });

    const detailed = await client.callTool({
      name: "machbar_get_task",
      arguments: { taskId: actionableTask.id },
    });
    expect(detailed.structuredContent).toEqual({
      result: expect.objectContaining({
        status: "actionable",
        projectId: project.id,
        dueDate: "2026-09-21",
        explicitContexts: [
          expect.objectContaining({ id: context.id, name: "Home" }),
        ],
      }),
    });

    const recurringParent = insertTestTask(ctx.handle.db, {
      title: "Recurring parent",
      repeatAfterDays: 7,
      scheduledDate: "2026-09-20",
      dueDate: "2026-09-21",
    });
    const rejected = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Must not be created under recurring parent",
        parentTaskId: recurringParent.id,
        activateIfReady: true,
      },
    });
    expect(rejected.isError).toBe(true);

    const afterRejected = await client.callTool({
      name: "machbar_search",
      arguments: {
        text: "Must not be created under recurring parent",
        includeTerminal: true,
      },
    });
    const afterRejectedItems = (
      afterRejected.structuredContent as {
        result: { items: Array<{ id: number; title: string }> };
      }
    ).result.items;
    expect(
      afterRejectedItems.find(
        (item) => item.title === "Must not be created under recurring parent",
      ),
    ).toBeUndefined();
    expect(afterRejectedItems.filter((item) => item.id === recurringParent.id)).toHaveLength(1);

    await client.close();
    await server.close();
  });

  it("normalizes tolerant mutation inputs at the MCP validation boundary", async () => {
    const member = await createMember();
    const owner = await createMember("Alex");
    const context = ctx.handle.db
      .insert(schema.physicalContexts)
      .values({
        source: "home_assistant",
        externalId: "zone.home",
        name: "Home",
        active: true,
      })
      .returning()
      .get();
    const tag = ctx.handle.db
      .insert(schema.tags)
      .values({ name: "errand" })
      .returning()
      .get();
    const { client, server } = await connectMcp(owner.id, "work");

    const nullReminders = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Null reminders", reminders: null },
    });
    expect(nullReminders.isError).not.toBe(true);
    expect(
      (await client.callTool({
        name: "machbar_get_task",
        arguments: {
          taskId: (nullReminders.structuredContent as { result: { id: number } }).result.id,
        },
      })).structuredContent,
    ).toEqual({ result: expect.objectContaining({ reminders: [] }) });

    const emptyReminders = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Empty reminders", reminders: [] },
    });
    expect(emptyReminders.isError).not.toBe(true);
    expect(emptyReminders.structuredContent).toEqual({
      result: expect.objectContaining({ reminders: [] }),
    });

    const nullBoolean = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Null boolean", activateIfReady: null },
    });
    const explicitFalse = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "False boolean", activateIfReady: false },
    });
    const explicitTrue = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "True boolean", activateIfReady: true },
    });
    expect((nullBoolean.structuredContent as { result: { status: string } }).result.status)
      .toBe("captured");
    expect((explicitFalse.structuredContent as { result: { status: string } }).result.status)
      .toBe("captured");
    expect((explicitTrue.structuredContent as { result: { status: string } }).result.status)
      .toBe("actionable");

    const original = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Preserve metadata",
        ownerMemberId: owner.id,
        dueDate: "2026-10-12",
        scheduledDate: "2026-10-15",
        tagIds: [tag.id],
        contextIds: [context.id],
      },
    });
    const originalTask = (
      original.structuredContent as { result: { id: number; revision: number } }
    ).result;

    const nullCollections = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: originalTask.revision,
        tagIds: null,
        contextIds: null,
      },
    });
    const preserved = (
      nullCollections.structuredContent as {
        result: { id: number; revision: number; effectiveOwnerId: number | null };
      }
    ).result;
    expect(preserved.effectiveOwnerId).toBe(owner.id);
    const preservedDetail = await client.callTool({
      name: "machbar_get_task",
      arguments: { taskId: originalTask.id },
    });
    expect(preservedDetail.structuredContent).toEqual({
      result: expect.objectContaining({
        dueDate: "2026-10-12",
        scheduledDate: "2026-10-15",
        explicitTags: [expect.objectContaining({ id: tag.id })],
        explicitContexts: [expect.objectContaining({ id: context.id })],
      }),
    });

    const cleared = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: preserved.revision,
        tagIds: [],
        contextIds: [],
      },
    });
    const clearedDetail = await client.callTool({
      name: "machbar_get_task",
      arguments: { taskId: (cleared.structuredContent as { result: { id: number } }).result.id },
    });
    expect(clearedDetail.structuredContent).toEqual({
      result: expect.objectContaining({
        explicitTags: [],
        explicitContexts: [],
      }),
    });

    const omittedPreserve = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (cleared.structuredContent as { result: { revision: number } }).result.revision,
        title: "Still preserves dates",
      },
    });
    expect(omittedPreserve.structuredContent).toEqual({
      result: expect.objectContaining({
        dueDate: "2026-10-12",
        scheduledDate: "2026-10-15",
        effectiveOwnerId: owner.id,
      }),
    });

    const clearedNullableMetadata = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (
          omittedPreserve.structuredContent as { result: { revision: number } }
        ).result.revision,
        dueDate: ".",
        scheduledDate: "none",
        notBeforeAt: ".",
        notBeforeDate: ".",
        ownerName: ".",
      },
    });
    expect(clearedNullableMetadata.structuredContent).toEqual({
      result: expect.objectContaining({
        dueDate: null,
        scheduledDate: null,
        revisitAt: null,
        effectiveOwnerId: owner.id,
      }),
    });

    const falseNextAction = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (
          clearedNullableMetadata.structuredContent as { result: { revision: number } }
        ).result.revision,
        additionalNextAction: false,
      },
    });
    expect(falseNextAction.structuredContent).toEqual({
      result: expect.objectContaining({ revision: expect.any(Number) }),
    });
    const trueNextAction = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (
          falseNextAction.structuredContent as { result: { revision: number } }
        ).result.revision,
        additionalNextAction: true,
      },
    });
    expect(trueNextAction.structuredContent).toEqual({
      result: expect.objectContaining({ revision: expect.any(Number) }),
    });
    const trueNextActionDetail = await client.callTool({
      name: "machbar_get_task",
      arguments: { taskId: originalTask.id },
    });
    expect(trueNextActionDetail.structuredContent).toEqual({
      result: expect.objectContaining({ additionalNextAction: true }),
    });
    const nullNextAction = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (
          trueNextAction.structuredContent as { result: { revision: number } }
        ).result.revision,
        additionalNextAction: null,
      },
    });
    const nullNextActionDetail = await client.callTool({
      name: "machbar_get_task",
      arguments: { taskId: originalTask.id },
    });
    expect(nullNextActionDetail.structuredContent).toEqual({
      result: expect.objectContaining({ additionalNextAction: true }),
    });

    const wrongBoolean = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (
          nullNextAction.structuredContent as { result: { revision: number } }
        ).result.revision,
        additionalNextAction: "false",
      },
    });
    expect(wrongBoolean.isError).toBe(true);

    const unknownOwner = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Unknown owner", ownerName: "Nobody" },
    });
    expect(unknownOwner.isError).not.toBe(true);
    expect(unknownOwner.structuredContent).toMatchObject({
      result: { effectiveOwnerId: owner.id },
    });

    const invalidReminder = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: originalTask.id,
        expectedRevision: (
          nullNextAction.structuredContent as { result: { revision: number } }
        ).result.revision,
        operation: "add",
        at: ".",
      },
    });
    expect(invalidReminder.isError).toBe(true);

    const invalidType = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Wrong type", activateIfReady: 0 },
    });
    expect(invalidType.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("normalizes timezone-aware local availability and retains DST diagnostics", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);

    const dateOnly = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Tokyo availability",
        revisitAt: "2026-10-14T00:00:00",
        timezone: "Asia/Tokyo",
      },
    });
    expect(dateOnly.structuredContent).toEqual({
      result: expect.objectContaining({
        revisitAt: "2026-10-13T15:00:00.000Z",
      }),
    });

    const ambiguous = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Ambiguous availability",
        revisitAt: "2026-10-25T02:30",
        timezone: "Europe/Berlin",
      },
    });
    expect(ambiguous.isError).toBe(true);
    const nonexistent = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Nonexistent availability",
        revisitAt: "2026-03-29T02:30",
        timezone: "Europe/Berlin",
      },
    });
    expect(nonexistent.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("normalizes empty availability placeholders before MCP callbacks", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);
    const placeholders = ["", "  ", ".", "none", "null"];

    for (const [index, placeholder] of placeholders.entries()) {
      const created = await client.callTool({
        name: "machbar_create_task",
        arguments: {
          title: `No availability ${index}`,
          notBeforeAt: placeholder,
        },
      });
      expect(created.structuredContent).toEqual({
        result: expect.objectContaining({
          revisitAt: null,
        }),
      });
    }

    const existing = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Clear availability",
        notBeforeAt: "2026-10-14T08:00:00Z",
        notBeforeDate: "2026-10-14",
      },
    });
    const existingTask = (
      existing.structuredContent as { result: { id: number; revision: number } }
    ).result;
    const cleared = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: existingTask.id,
        expectedRevision: existingTask.revision,
        notBeforeAt: "",
      },
    });
    expect(cleared.structuredContent).toEqual({
      result: expect.objectContaining({
        revisitAt: null,
      }),
    });

    const invalid = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Invalid availability",
        notBeforeAt: "not-a-timestamp",
      },
    });
    expect(invalid.isError).toBe(true);

    const emptyReminderAtCreate = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Empty reminder timestamp",
        reminders: [{ at: "" }],
      },
    });
    expect(emptyReminderAtCreate.isError).toBe(true);

    const reminderTask = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Reminder target" },
    });
    const reminderTarget = (
      reminderTask.structuredContent as { result: { id: number; revision: number } }
    ).result;
    const emptyReminderAtManage = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: reminderTarget.id,
        expectedRevision: reminderTarget.revision,
        operation: "add",
        at: "",
      },
    });
    expect(emptyReminderAtManage.isError).toBe(true);

    const listed = await client.listTools();
    const createProperties = listed.tools.find(
      ({ name }) => name === "machbar_create_task",
    )!.inputSchema.properties as Record<string, { type?: unknown; description?: string }>;
    const updateProperties = listed.tools.find(
      ({ name }) => name === "machbar_update_task",
    )!.inputSchema.properties as Record<string, { type?: unknown; description?: string }>;
    expect(createProperties.notBeforeAt).toMatchObject({
      type: ["string", "null"],
    });
    expect(updateProperties.notBeforeAt).toMatchObject({
      type: ["string", "null"],
    });
    expect(createProperties.notBeforeAt?.description).toMatch(
      /local or offset timestamps.*null.*absence placeholder.*paired availability/i,
    );
    expect(createProperties.reminders?.description).toMatch(
      /null means omitted.*\[\].*empty collection/i,
    );
    expect(createProperties.tagIds?.description).toMatch(
      /null means omitted.*\[\].*empty collection/i,
    );
    expect(updateProperties.contextIds?.description).toMatch(
      /null means omitted.*preserves existing values.*\[\].*clears/i,
    );
    expect(createProperties.activateIfReady?.description).toMatch(
      /null means omitted.*false.*true/i,
    );
    expect(updateProperties.additionalNextAction?.description).toMatch(
      /null means omitted.*false.*true/i,
    );

    await client.close();
    await server.close();
  });

  it("preserves project metadata on omitted and null collection updates", async () => {
    const owner = await createMember("Alex");
    const context = ctx.handle.db
      .insert(schema.physicalContexts)
      .values({
        source: "home_assistant",
        externalId: "zone.office",
        name: "Office",
        active: true,
      })
      .returning()
      .get();
    const { client, server } = await connectMcp(owner.id, "work");

    const created = await client.callTool({
      name: "machbar_create_project",
      arguments: {
        title: "Project metadata",
        ownerMemberId: owner.id,
        contextIds: [context.id],
      },
    });
    const project = (
      created.structuredContent as { result: { id: number; revision: number } }
    ).result;
    ctx.handle.db.update(schema.workItems)
      .set({ dueDate: "2026-10-20" })
      .where(eq(schema.workItems.id, project.id))
      .run();

    const preserved = await client.callTool({
      name: "machbar_update_project",
      arguments: {
        projectId: project.id,
        expectedRevision: project.revision,
        contextIds: null,
      },
    });
    const preservedResult = (
      preserved.structuredContent as { result: { revision: number; ownerMemberId: number | null } }
    ).result;
    expect(preservedResult.ownerMemberId).toBe(owner.id);
    expect(preserved.structuredContent).toEqual({
      result: expect.objectContaining({
        dueDate: "2026-10-20",
        ownerMemberId: owner.id,
      }),
    });

    const cleared = await client.callTool({
      name: "machbar_update_project",
      arguments: {
        projectId: project.id,
        expectedRevision: preservedResult.revision,
        contextIds: [],
        dueDate: ".",
        scheduledDate: "none",
        ownerName: ".",
      },
    });
    expect(cleared.structuredContent).toEqual({
      result: expect.objectContaining({
        dueDate: null,
        scheduledDate: null,
        ownerMemberId: owner.id,
      }),
    });

    const unsupportedTaskFields = await client.callTool({
      name: "machbar_create_project",
      arguments: {
        title: "Narrow project schema",
        reminders: [{ at: "2026-10-20T08:00:00Z" }],
        notBeforeDate: "2026-10-20",
      },
    });
    expect(unsupportedTaskFields.isError).not.toBe(true);
    expect(unsupportedTaskFields.structuredContent).toEqual({
      result: expect.objectContaining({ title: "Narrow project schema" }),
    });

    await client.close();
    await server.close();
  });

  it("creates dated projects in backlog and preserves task and project revisit metadata on edits", async () => {
    const owner = await createMember();
    const { client, server } = await connectMcp(owner.id, "work");
    const input = {
      title: "Datiertes Projekt",
      ownerMemberId: owner.id,
      dueDate: "2026-12-01",
    };
    const first = await client.callTool({ name: "machbar_create_project", arguments: input });
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({
      result: { title: "Datiertes Projekt", status: "backlog", dueDate: "2026-12-01" },
    });
    const project = insertTestProject(ctx.handle.db, { title: "Later project", scope: "work", ownerMemberId: owner.id, revisitAt: "2027-01-01T10:00:00.000Z" });
    const task = insertTestTask(ctx.handle.db, { title: "Later task", status: "someday", scope: "work", ownerMemberId: owner.id, ownerInheritanceMode: "explicit", revisitAt: "2027-01-02T10:00:00.000Z" });
    const updatedProject = await client.callTool({ name: "machbar_update_project", arguments: { projectId: project.id, expectedRevision: project.revision, title: "Renamed project" } });
    const updatedTask = await client.callTool({ name: "machbar_update_task", arguments: { taskId: task.id, expectedRevision: task.revision, title: "Renamed task" } });
    expect(updatedProject.isError).not.toBe(true);
    expect(updatedTask.isError).not.toBe(true);
    expect(ctx.handle.sqlite.prepare("SELECT revisit_at AS revisitAt, status FROM work_items WHERE id = ?").get(project.id)).toMatchObject({ revisitAt: "2027-01-01T10:00:00.000Z", status: "backlog" });
    expect(ctx.handle.sqlite.prepare("SELECT revisit_at AS revisitAt, status FROM work_items WHERE id = ?").get(task.id)).toMatchObject({ revisitAt: "2027-01-02T10:00:00.000Z", status: "backlog" });
    await client.close();
    await server.close();
  });

  it("bounds broad MCP responses and keeps drill-down details explicit", async () => {
    const member = await createMember();
    const project = insertTestProject(ctx.handle.db, {
      title: "Compact project",
      notes: "Project notes should only appear in drill-down.",
      status: "active",
    });
    const { client, server } = await connectMcp(member.id);

    for (let index = 0; index < 12; index += 1) {
      insertTestTask(ctx.handle.db, {
        title: `Compact task ${index}`,
        notes: "Task notes should only appear in drill-down.",
        projectId: project.id,
        dueDate: "2026-09-15",
      });
    }

    const defaultSearch = await client.callTool({
      name: "machbar_search",
      arguments: { text: "Compact task", includeTerminal: true },
    });
    const defaultSearchResult = (
      defaultSearch.structuredContent as {
        result: {
          items: Array<{ id: number; revision: number } & Record<string, unknown>>;
          returned: number;
          truncated: boolean;
        };
      }
    ).result;
    expect(defaultSearchResult.returned).toBe(10);
    expect(defaultSearchResult.truncated).toBe(true);
    expect(defaultSearchResult.items[0]).not.toHaveProperty("notes");
    expect(defaultSearchResult.items[0]).not.toHaveProperty("reminders");
    expect(defaultSearchResult.items[0]).not.toHaveProperty("ancestors");
    expect(defaultSearchResult.items[0]).not.toHaveProperty("blockers");
    expect(defaultSearchResult.items[0]).not.toHaveProperty("children");
    expect(defaultSearchResult.items[0]).not.toHaveProperty("effectiveTags");

    const limitedSearch = await client.callTool({
      name: "machbar_search",
      arguments: { text: "Compact task", limit: 3 },
    });
    expect(
      (limitedSearch.structuredContent as {
        result: { items: unknown[]; returned: number; truncated: boolean };
      }).result,
    ).toMatchObject({ returned: 3, truncated: true });
    expect(
      (limitedSearch.structuredContent as {
        result: { items: unknown[] };
      }).result.items,
    ).toHaveLength(3);

    insertTestTask(ctx.handle.db, { title: "LexicalLimit" });
    const strongest = insertTestTask(ctx.handle.db, {
      title: "LexicalLimit exact phrase",
    });
    const rankedLimitedSearch = await client.callTool({
      name: "machbar_search",
      arguments: { text: "LexicalLimit exact phrase", limit: 1 },
    });
    expect(
      (
        rankedLimitedSearch.structuredContent as {
          result: { items: Array<{ id: number }> };
        }
      ).result.items,
    ).toEqual([expect.objectContaining({ id: strongest.id })]);

    const invalidLimit = await client.callTool({
      name: "machbar_search",
      arguments: { limit: 26 },
    });
    expect(invalidLimit.isError).toBe(true);

    const projects = await client.callTool({
      name: "machbar_list_projects",
      arguments: {},
    });
    const projectSummary = (
      projects.structuredContent as {
        result: { items: Array<Record<string, unknown>> };
      }
    ).result.items[0]!;
    expect(projectSummary).toMatchObject({
      id: project.id,
      title: "Compact project",
    });
    expect(projectSummary).not.toHaveProperty("tasks");
    expect(projectSummary).not.toHaveProperty("childStories");
    expect(projectSummary).not.toHaveProperty("notes");
    expect(projectSummary).not.toHaveProperty("ancestors");

    insertTestProject(ctx.handle.db, { title: "Another compact project" });
    const limitedProjects = await client.callTool({
      name: "machbar_list_projects",
      arguments: { limit: 1 },
    });
    expect(
      (limitedProjects.structuredContent as {
        result: { items: unknown[]; truncated: boolean };
      }).result,
    ).toMatchObject({ truncated: true });
    expect(
      (limitedProjects.structuredContent as {
        result: { items: unknown[] };
      }).result.items,
    ).toHaveLength(1);
    const invalidProjectLimit = await client.callTool({
      name: "machbar_list_projects",
      arguments: { limit: 51 },
    });
    expect(invalidProjectLimit.isError).toBe(true);

    const today = await client.callTool({
      name: "machbar_today",
      arguments: { date: "2026-09-15" },
    });
    const todayResult = (today.structuredContent as {
      result: { dueToday: Array<Record<string, unknown>> };
    }).result;
    expect(todayResult.dueToday[0]).not.toHaveProperty("notes");
    expect(todayResult.dueToday[0]).not.toHaveProperty("reminders");
    expect(todayResult.dueToday[0]).not.toHaveProperty("ancestors");

    const taskId = defaultSearchResult.items[0]!.id;
    const waitingMutation = await client.callTool({
      name: "machbar_set_waiting",
      arguments: {
        taskId,
        expectedRevision: defaultSearchResult.items[0]!.revision,
        waitingFor: "a reply",
        revisitAt: null,
      },
    });
    expect(waitingMutation.structuredContent).toEqual({
      result: expect.objectContaining({ revision: expect.any(Number) }),
    });
    const waiting = await client.callTool({
      name: "machbar_waiting",
      arguments: {},
    });
    const waitingResult = (waiting.structuredContent as {
      result: Array<{ task: Record<string, unknown> }>;
    }).result;
    expect(waitingResult[0]!.task).not.toHaveProperty("notes");
    expect(waitingResult[0]!.task).not.toHaveProperty("reminders");
    const review = await client.callTool({
      name: "machbar_review",
      arguments: {},
    });
    expect((review.structuredContent as { result: unknown[] }).result[0]).not.toHaveProperty(
      "notes",
    );

    const detailedTask = await client.callTool({
      name: "machbar_get_task",
      arguments: { taskId },
    });
    expect(detailedTask.structuredContent).toEqual({
      result: expect.objectContaining({
        notes: "Task notes should only appear in drill-down.",
        ancestors: expect.any(Array),
      }),
    });
    const detailedProject = await client.callTool({
      name: "machbar_get_project",
      arguments: { projectId: project.id },
    });
    expect(detailedProject.structuredContent).toEqual({
      result: expect.objectContaining({
        notes: "Project notes should only appear in drill-down.",
        tasks: expect.any(Array),
      }),
    });

    await client.close();
    await server.close();
  });

  it("keeps household ownership shared unless the model supplies a member id", async () => {
    const authenticated = await createMember();
    const owner = await createMember("Alex");
    const project = insertTestProject(ctx.handle.db, {
      title: "Owned project",
      status: "active",
      ownerMemberId: owner.id,
    });
    const parent = insertTestTask(ctx.handle.db, {
      title: "Owned parent",
      ownerMemberId: owner.id,
      ownerInheritanceMode: "explicit",
    });
    const inherited = insertTestTask(ctx.handle.db, {
      title: "Inherited child",
      parentTaskId: parent.id,
      ownerInheritanceMode: "inherit",
    });
    const { client, server } = await connectMcp(authenticated.id);

    const shared = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Shared child",
        projectId: project.id,
        activateIfReady: true,
      },
    });
    expect(shared.structuredContent).toEqual({
      result: expect.objectContaining({
        effectiveOwnerId: null,
      }),
    });
    const sharedUnderParent = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Shared nested child",
        parentTaskId: parent.id,
        activateIfReady: true,
      },
    });
    expect(sharedUnderParent.structuredContent).toEqual({
      result: expect.objectContaining({
        effectiveOwnerId: null,
      }),
    });

    const explicitlyOwned = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Alex child",
        projectId: project.id,
        ownerMemberId: owner.id,
        activateIfReady: true,
      },
    });
    expect(explicitlyOwned.structuredContent).toEqual({
      result: expect.objectContaining({
        effectiveOwnerId: owner.id,
      }),
    });

    const members = await client.callTool({
      name: "machbar_list_members",
      arguments: {},
    });
    expect(members.structuredContent).toEqual({
      result: expect.arrayContaining([
        { id: authenticated.id, name: "Mira" },
        { id: owner.id, name: "Alex" },
      ]),
    });

    const byOwner = await client.callTool({
      name: "machbar_search",
      arguments: { ownerId: owner.id },
    });
    expect(JSON.stringify(byOwner.structuredContent)).toContain(
      `"id":${explicitlyOwned.structuredContent &&
        (explicitlyOwned.structuredContent as { result: { id: number } }).result.id}`,
    );
    expect(JSON.stringify(byOwner.structuredContent)).toContain(
      `"id":${inherited.id}`,
    );
    expect(JSON.stringify(byOwner.structuredContent)).not.toContain(
      `"id":${(shared.structuredContent as { result: { id: number } }).result.id}`,
    );

    const sharedTasks = await client.callTool({
      name: "machbar_search",
      arguments: { ownerId: null },
    });
    expect(JSON.stringify(sharedTasks.structuredContent)).toContain(
      `"id":${(shared.structuredContent as { result: { id: number } }).result.id}`,
    );

    const explicitlyOwnedTask = (
      explicitlyOwned.structuredContent as {
        result: { id: number; revision: number };
      }
    ).result;
    const unchangedOwner = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: explicitlyOwnedTask.id,
        expectedRevision: explicitlyOwnedTask.revision,
        priority: 1,
      },
    });
    expect(unchangedOwner.structuredContent).toEqual({
      result: expect.objectContaining({
        effectiveOwnerId: owner.id,
      }),
    });
    const renamedTask = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: explicitlyOwnedTask.id,
        expectedRevision: (
          unchangedOwner.structuredContent as { result: { revision: number } }
        ).result.revision,
        title: "Renamed task",
      },
    });
    expect(renamedTask.structuredContent).toEqual({
      result: expect.objectContaining({
        title: "Renamed task",
      }),
    });
    const clearedOwner = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: explicitlyOwnedTask.id,
        expectedRevision: (
          renamedTask.structuredContent as { result: { revision: number } }
        ).result.revision,
        ownerMemberId: null,
      },
    });
    expect(clearedOwner.structuredContent).toEqual({
      result: expect.objectContaining({
        effectiveOwnerId: null,
      }),
    });

    const invalidOwner = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Invalid owner",
        ownerMemberId: 99999,
        activateIfReady: true,
      },
    });
    expect(invalidOwner.isError).toBe(true);
    expect(JSON.stringify(invalidOwner.content)).toContain(
      "requested member was not found",
    );

    await client.close();
    await server.close();
  });

  it("exposes a revisit-only project's compact date alias separately from child work dates", async () => {
    const member = await createMember();
    const project = insertTestProject(ctx.handle.db, {
      title: "School planning",
      scope: "household",
      revisitAt: "2026-10-10T23:30:00.000Z",
    });
    const child = insertTestTask(ctx.handle.db, {
      title: "Prepare school form",
      projectId: project.id,
      scheduledDate: "2026-10-14",
    });
    const { client, server } = await connectMcp(member.id);
    const before = ctx.handle.sqlite.serialize();
    try {
      const projects = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "School planning" },
      });
      expect(projects.structuredContent).toMatchObject({
        result: { items: [expect.objectContaining({
          id: project.id,
          revisitAt: "2026-10-10T23:30:00.000Z",
          scheduledDate: "2026-10-10",
        })] },
      });
      expect(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date("2026-10-10T23:30:00.000Z")))
        .toBe("2026-10-11");
      const tasks = await client.callTool({
        name: "machbar_search",
        arguments: { projectId: project.id },
      });
      expect(tasks.structuredContent).toMatchObject({
        result: { items: [expect.objectContaining({ id: child.id, scheduledDate: "2026-10-14" })] },
      });
      expect(ctx.handle.sqlite.serialize()).toEqual(before);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps a future plan out of MCP Today despite a reached revisit", async () => {
    const member = await createMember();
    const task = insertTestTask(ctx.handle.db, {
      title: "Future planned reconsideration",
      ownerMemberId: member.id,
      ownerInheritanceMode: "explicit",
      scheduledDate: "2026-11-09",
      revisitAt: "2026-11-06T10:00:00.000Z",
    });
    const { client, server } = await connectMcp(member.id);
    const before = ctx.handle.sqlite.serialize();
    vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
    try {
      const today = await client.callTool({
        name: "machbar_today",
        arguments: { date: "2026-11-07", memberId: member.id },
      });
      expect(today.isError).not.toBe(true);
      expect(JSON.stringify(today.structuredContent)).not.toContain(task.title);
      vi.setSystemTime(new Date("2026-11-09T12:00:00.000Z"));
      const plannedDay = await client.callTool({
        name: "machbar_today",
        arguments: { date: "2026-11-09", memberId: member.id },
      });
      expect(plannedDay.structuredContent).toMatchObject({
        result: { planned: [{ id: task.id }], revisit: [] },
      });
      expect(ctx.handle.sqlite.serialize()).toEqual(before);
    } finally {
      vi.useRealTimers();
      await client.close();
      await server.close();
    }
  });

  it.each([
    { timezone: "America/New_York", now: "2026-07-13T12:00:00.000Z", inside: false },
    { timezone: "America/New_York", now: "2026-07-13T20:00:00.000Z", inside: true },
    { timezone: "Asia/Tokyo", now: "2026-07-13T00:00:00.000Z", inside: true },
    { timezone: "Asia/Tokyo", now: "2026-07-13T08:00:00.000Z", inside: false },
    { timezone: "Asia/Tokyo", now: "2026-07-12T23:30:00.000Z", inside: false },
  ])("uses the household timezone for MCP missed plans at $now in $timezone", async ({ timezone, now, inside }) => {
    const member = await createMember();
    ctx.handle.db.insert(schema.householdSettings)
      .values({ key: "timezone", value: timezone })
      .onConflictDoUpdate({ target: schema.householdSettings.key, set: { value: timezone } }).run();
    const tasks = [];
    for (const match of ["inside", "outside", null] as const) {
      const response = await ctx.app.inject({
        method: "POST",
        url: "/api/tasks",
        payload: {
          title: `Missed ${match ?? "anytime"}`,
          status: "actionable",
          ownerMemberId: member.id,
          ownerInheritanceMode: "explicit",
          scheduledDate: "2026-07-12",
          availabilityRule: match === null ? null : {
            kind: "weekly", match,
            windows: [{ weekdays: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" }],
          },
        },
      });
      expect(response.statusCode).toBe(201);
      tasks.push({ id: response.json().id as number, visible: match === null || (match === "inside" ? inside : !inside) });
    }
    const { client, server } = await connectMcp(member.id);
    const before = ctx.handle.sqlite.serialize();
    vi.setSystemTime(new Date(now));
    try {
      for (const date of ["2026-07-13", undefined]) {
        const apiResult = await ctx.app.inject({
          method: "GET",
          url: `/api/agenda/today?memberId=${member.id}&scope=mine${date ? `&date=${date}` : ""}`,
        });
        expect(apiResult.statusCode).toBe(200);
        const today = await client.callTool({
          name: "machbar_today",
          arguments: { memberId: member.id, ...(date ? { date } : {}) },
        });
        expect(today.isError).not.toBe(true);
        const result = (today.structuredContent as { result: { missedPlans: Array<{ id: number }> } }).result;
        const expectedIds = tasks.filter(task => task.visible).map(task => task.id).sort();
        expect(apiResult.json().missedPlans.map((task: { id: number }) => task.id).sort()).toEqual(expectedIds);
        expect(result.missedPlans.map(task => task.id).sort()).toEqual(expectedIds);
      }
      expect(ctx.handle.sqlite.serialize()).toEqual(before);
    } finally {
      vi.useRealTimers();
      await client.close();
      await server.close();
    }
  });

  it("projects missed plans consistently with Today for the selected member", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const task = insertTestTask(ctx.handle.db, {
      title: "Missed plan", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      scheduledDate: "2026-09-20",
    });
    insertTestTask(ctx.handle.db, {
      title: "Other plan", ownerMemberId: other.id, ownerInheritanceMode: "explicit",
      scheduledDate: "2026-09-20",
    });
    const { client, server } = await connectMcp(member.id);
    try {
      const apiResult = await ctx.app.inject({
        method: "GET", url: `/api/agenda/today?date=2026-09-21&memberId=${member.id}&scope=mine`,
      });
      expect(apiResult.statusCode).toBe(200);
      const today = await client.callTool({
        name: "machbar_today", arguments: { date: "2026-09-21", memberId: member.id },
      });
      expect(today.isError).not.toBe(true);
      const result = (today.structuredContent as { result: { missedPlans: Array<{ id: number; scheduledDate: string }> } }).result;
      expect(result.missedPlans).toEqual([
        expect.objectContaining({ id: task.id, scheduledDate: "2026-09-20" }),
      ]);
      expect(result.missedPlans.map(({ id, scheduledDate }) => ({ id, scheduledDate })))
        .toEqual(apiResult.json().missedPlans.map(({ id, scheduledDate }: { id: number; scheduledDate: string }) => ({ id, scheduledDate })));
    } finally {
      await client.close();
      await server.close();
    }
  });

  // The intermediate child is a container, so pruning promotes its executable leaf.
  it("keeps eligible descendants of a missed plan in the compact Today projection", async () => {
    const member = await createMember();
    const parent = insertTestTask(ctx.handle.db, {
      title: "Missed parent", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
      scheduledDate: "2026-09-20",
    });
    const child = insertTestTask(ctx.handle.db, { title: "Undated child", parentTaskId: parent.id });
    const grandchild = insertTestTask(ctx.handle.db, { title: "Undated grandchild", parentTaskId: child.id });
    const { client, server } = await connectMcp(member.id);
    try {
      const today = await client.callTool({
        name: "machbar_today", arguments: { date: "2026-09-21", memberId: member.id },
      });
      expect(today.isError).not.toBe(true);
      expect(today.structuredContent).toMatchObject({
        result: {
          missedPlans: [{ id: parent.id, children: [{ id: grandchild.id }] }],
          shared: [],
          unscheduled: [],
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps missed plans inside the actual MCP work and private visibility boundaries", async () => {
    const member = await createMember();
    const other = await createMember("Other");
    const scheduledDate = "2026-09-20";
    const householdTask = insertTestTask(ctx.handle.db, { title: "Shared missed", scheduledDate });
    const ownPrivate = insertTestTask(ctx.handle.db, {
      title: "Own private missed", scheduledDate, privacyOwnerMemberId: member.id,
    });
    const otherPrivate = insertTestTask(ctx.handle.db, {
      title: "Other private missed", scheduledDate, privacyOwnerMemberId: other.id,
    });
    const ownWork = insertTestTask(ctx.handle.db, {
      title: "Own work missed", scheduledDate, scope: "work",
      ownerMemberId: member.id, ownerInheritanceMode: "explicit",
    });
    const otherWork = insertTestTask(ctx.handle.db, {
      title: "Other work missed", scheduledDate, scope: "work",
      ownerMemberId: other.id, ownerInheritanceMode: "explicit",
    });
    const household = await connectMcp(member.id, "household");
    const work = await connectMcp(member.id, "work");
    const before = ctx.handle.sqlite.serialize();
    try {
      for (const date of ["2026-09-21", "2026-09-22"]) {
        const home = await household.client.callTool({ name: "machbar_today", arguments: { date, memberId: member.id } });
        const atWork = await work.client.callTool({ name: "machbar_today", arguments: { date, memberId: other.id } });
        expect(home.isError).not.toBe(true);
        expect(atWork.isError).not.toBe(true);
        expect(home.structuredContent).toMatchObject({
          result: { missedPlans: [expect.objectContaining({ id: householdTask.id, scheduledDate })] },
        });
        expect(atWork.structuredContent).toMatchObject({
          result: { missedPlans: [expect.objectContaining({ id: ownWork.id, scheduledDate })] },
        });
        for (const forbidden of [ownPrivate, otherPrivate, ownWork, otherWork]) {
          expect(JSON.stringify(home.structuredContent)).not.toContain(forbidden.title);
        }
        for (const forbidden of [householdTask, ownPrivate, otherPrivate, otherWork]) {
          expect(JSON.stringify(atWork.structuredContent)).not.toContain(forbidden.title);
        }
      }
      expect(ctx.handle.sqlite.serialize()).toEqual(before);
    } finally {
      await household.client.close();
      await household.server.close();
      await work.client.close();
      await work.server.close();
    }
  });

  it.each([
    ["project", false],
    ["project", true],
    ["intermediate", false],
    ["intermediate", true],
  ] as const)(
    "keeps hidden %s from changing MCP Today (delegated=%s)",
    async (hiddenShape, delegated) => {
      const owner = await createMember("Owner");
      const other = await createMember("Other");
      const db = ctx.handle.db;
      const project = insertTestProject(db, {
        title: "Visible project", status: "active", ownerMemberId: owner.id,
      });
      const action = insertTestTask(db, { title: "Visible action", projectId: project.id });
      const hidden = hiddenShape === "project"
        ? insertTestProject(db, {
            title: "Hidden work project", parentId: action.id, status: "active",
            scope: "work", ownerMemberId: other.id,
          })
        : insertTestTask(db, {
            title: "Hidden intermediate", parentTaskId: action.id,
            scope: "work", ownerMemberId: other.id, ownerInheritanceMode: "explicit",
          });
      if (hiddenShape === "intermediate") {
        insertTestTask(db, { title: "Visible beyond hidden", parentTaskId: hidden.id });
      }
      const before = ctx.handle.sqlite.serialize();
      const { client, server } = await connectMcp(owner.id, "household", delegated ? { canRead: true, canWrite: false } : undefined);
      try {
        const result = await client.callTool({
          name: "machbar_today", arguments: { memberId: owner.id },
        });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          result: { unscheduled: expect.arrayContaining([expect.objectContaining({ id: action.id })]) },
        });
        expect(JSON.stringify(result.structuredContent)).not.toContain(hidden.title);
        expect(ctx.handle.sqlite.serialize().equals(before)).toBe(true);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );

  it.each(["owned", "shared"] as const)("retains a due project's independently due %s next action in MCP Today", async (owner) => {
    const member = await createMember();
    const project = insertTestProject(ctx.handle.db, {
      title: "Due project", status: "active", ownerMemberId: member.id,
      dueDate: "2026-09-21",
    });
    const task = insertTestTask(ctx.handle.db, {
      title: "Due next action", projectId: project.id,
      ownerMemberId: owner === "owned" ? member.id : null,
      ownerInheritanceMode: owner === "owned" ? "explicit" : "none",
      dueDate: "2026-09-21",
    });
    const { client, server } = await connectMcp(member.id);
    try {
      const today = await client.callTool({
        name: "machbar_today",
        arguments: { date: "2026-09-21", memberId: member.id },
      });
      expect(today.isError).not.toBe(true);
      expect(today.structuredContent).toMatchObject({
        result: {
          projects: [expect.objectContaining({
            project: expect.objectContaining({ id: project.id }),
            nextAction: expect.objectContaining({ id: task.id }),
          })],
          dueToday: [expect.objectContaining({ id: task.id })],
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("filters Today by a selected household member and validates calendar dates", async () => {
    const authenticated = await createMember();
    const other = await createMember("Alex");
    const ownTask = insertTestTask(ctx.handle.db, {
      title: "Mira agenda",
      ownerMemberId: authenticated.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-21",
    });
    insertTestTask(ctx.handle.db, {
      title: "Alex agenda",
      ownerMemberId: other.id,
      ownerInheritanceMode: "explicit",
      dueDate: "2026-09-21",
    });
    const { client, server } = await connectMcp(authenticated.id);

    const today = await client.callTool({
      name: "machbar_today",
      arguments: { date: "2026-09-21", memberId: authenticated.id },
    });
    expect(JSON.stringify(today.structuredContent)).toContain(
      `"id":${ownTask.id}`,
    );
    expect(JSON.stringify(today.structuredContent)).not.toContain(
      `"title":"Alex agenda"`,
    );

    const invalid = await client.callTool({
      name: "machbar_today",
      arguments: { date: "2026-09-21T17:00:00+02:00" },
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("YYYY-MM-DD");

    const invalidSearch = await client.callTool({
      name: "machbar_search",
      arguments: { dueFrom: "2026-09-21T17:00:00+02:00" },
    });
    expect(invalidSearch.isError).toBe(true);

    const invalidCreate = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Must not be created",
        activateIfReady: true,
        dueDate: "2026-09-21T17:00:00+02:00",
      },
    });
    expect(invalidCreate.isError).toBe(true);
    const afterInvalidCreate = await client.callTool({
      name: "machbar_search",
      arguments: { text: "Must not be created", includeTerminal: true },
    });
    expect(
      (
        afterInvalidCreate.structuredContent as {
          result: { items: unknown[] };
        }
      ).result.items,
    ).toEqual([]);

    const invalidScheduledCreate = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Must not be scheduled",
        activateIfReady: true,
        scheduledDate: "2026-09-21T17:00:00+02:00",
      },
    });
    expect(invalidScheduledCreate.isError).toBe(true);

    await client.close();
    await server.close();
  });

  it("exposes, sets, and clears task availability timestamps", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);

    const created = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Available later",
        activateIfReady: true,
        notBeforeAt: "2026-09-21T18:00:00+02:00",
        notBeforeDate: "2026-09-21",
      },
    });
    const createdTask = (
      created.structuredContent as {
        result: {
          id: number;
          revision: number;
          revisitAt: string | null;
        };
      }
    ).result;
    expect(createdTask.revisitAt).toBe("2026-09-21T16:00:00.000Z");

    const search = await client.callTool({
      name: "machbar_search",
      arguments: { text: "Available later" },
    });
    expect(
      (
        search.structuredContent as {
          result: {
            items: Array<{ revisitAt: string | null }>;
          };
        }
      ).result.items[0]?.revisitAt,
    ).toBe("2026-09-21T16:00:00.000Z");

    const updated = await client.callTool({
      name: "machbar_update_task",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: createdTask.revision,
        revisitAt: null,
      },
    });
    expect(
      (
        updated.structuredContent as {
          result: { revisitAt: string | null };
        }
      ).result.revisitAt,
    ).toBeNull();

    await client.close();
    await server.close();
  });

  it("manages reminders through canonical task updates with stable ids", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);

    const created = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Call the dentist",
        activateIfReady: true,
        reminders: [
          {
            at: "2026-09-21T08:00:00+02:00",
          },
        ],
      },
    });
    const createdTask = (
      created.structuredContent as {
        result: { id: number; revision: number; reminders: Array<{ id: number }> };
      }
    ).result;
    expect(createdTask.reminders).toHaveLength(1);
    const originalReminderId = createdTask.reminders[0]!.id;

    const added = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: createdTask.revision,
        operation: "add",
        at: "2026-09-22T08:00:00+02:00",
      },
    });
    const addedTask = (
      added.structuredContent as {
        result: {
          revision: number;
          reminders: Array<{ id: number; kind: string }>;
        };
      }
    ).result;
    expect(addedTask.reminders).toHaveLength(2);
    const addedReminderId = addedTask.reminders.find(
      ({ id }) => id !== originalReminderId,
    )!.id;

    const updated = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: addedTask.revision,
        operation: "update",
        reminderId: addedReminderId,
        at: "2026-09-22T08:30:00+02:00",
      },
    });
    const updatedTask = (
      updated.structuredContent as {
        result: { revision: number; reminders: Array<{ id: number; kind: string }> };
      }
    ).result;
    expect(updatedTask.reminders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: addedReminderId,
          kind: "absolute",
          at: "2026-09-22T06:30:00.000Z",
        }),
        expect.objectContaining({ id: originalReminderId, kind: "absolute" }),
      ]),
    );

    const removed = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: updatedTask.revision,
        operation: "remove",
        reminderId: originalReminderId,
      },
    });
    expect(
      (removed.structuredContent as { result: { reminders: unknown[] } }).result
        .reminders,
    ).toEqual([
      expect.objectContaining({
        id: addedReminderId,
        kind: "absolute",
        at: "2026-09-22T06:30:00.000Z",
      }),
    ]);

    const captured = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Inbox reminder",
        reminders: [{ at: "2026-09-21T08:00:00Z" }],
      },
    });
    expect(captured.isError).not.toBe(true);
    expect(
      (captured.structuredContent as {
        result: { status: string; reminders: Array<{ kind: string; at: string }>;
        };
      }).result,
    ).toMatchObject({
      status: "captured",
      reminders: [{ kind: "absolute", at: "2026-09-21T08:00:00.000Z" }],
    });

    await client.close();
    await server.close();
  });

  it("adds, edits, and removes relative reminders without changing sibling ids", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);

    const created = await client.callTool({
      name: "machbar_create_task",
      arguments: {
        title: "Relative reminder task",
        dueDate: "2026-10-10",
        reminders: [{
          kind: "absolute",
          at: "2026-10-09T08:00:00+02:00",
        }],
      },
    });
    const createdTask = (
      created.structuredContent as {
        result: { id: number; revision: number; reminders: Array<{ id: number }> };
      }
    ).result;
    const siblingId = createdTask.reminders[0]!.id;

    const added = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: createdTask.revision,
        operation: "add",
        kind: "deadline_relative",
        daysBefore: 2,
        time: "09:30",
        timezone: "America/New_York",
      },
    });
    const addedTask = (
      added.structuredContent as {
        result: {
          revision: number;
          reminders: Array<{
            id: number;
            kind: string;
            daysBefore: number | null;
            time: string | null;
            timezone: string | null;
          }>;
        };
      }
    ).result;
    const relative = addedTask.reminders.find(({ id }) => id !== siblingId)!;
    expect(relative).toMatchObject({
      kind: "deadline_relative",
      daysBefore: 2,
      time: "09:30",
      timezone: "America/New_York",
    });

    const edited = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: addedTask.revision,
        operation: "update",
        reminderId: relative.id,
        kind: "deadline_relative",
        daysBefore: 1,
        time: "10:00",
        timezone: "Europe/Berlin",
      },
    });
    const editedTask = (
      edited.structuredContent as {
        result: { revision: number; reminders: Array<Record<string, unknown>> };
      }
    ).result;
    expect(editedTask.reminders).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: siblingId,
        kind: "absolute",
      }),
      expect.objectContaining({
        id: relative.id,
        kind: "deadline_relative",
        daysBefore: 1,
        time: "10:00",
        timezone: "Europe/Berlin",
      }),
    ]));

    const removed = await client.callTool({
      name: "machbar_manage_reminder",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: editedTask.revision,
        operation: "remove",
        reminderId: relative.id,
      },
    });
    expect(
      (removed.structuredContent as { result: { reminders: Array<{ id: number }> } }).result.reminders,
    ).toEqual([{ id: siblingId, kind: "absolute", at: "2026-10-09T06:00:00.000Z" }]);

    await client.close();
    await server.close();
  });

  it("publishes a single reminder object shape for Home Assistant", async () => {
    const member = await createMember();
    const { client, server } = await connectMcp(member.id);
    const listed = await client.listTools();
    const createTool = listed.tools.find(
      ({ name }) => name === "machbar_create_task",
    );
    const manageTool = listed.tools.find(
      ({ name }) => name === "machbar_manage_reminder",
    );

    expect(createTool).toBeDefined();
    expect(manageTool).toBeDefined();
    const createReminderSchema = (
      createTool!.inputSchema.properties as Record<string, unknown>
    ).reminders;
    const manageReminderSchema = (
      manageTool!.inputSchema.properties as Record<string, unknown>
    ).at;
    const schemas = JSON.stringify({
      createReminderSchema,
      manageReminderSchema,
    });
    expect(schemas).not.toContain("oneOf");
    expect(JSON.stringify(createReminderSchema)).toContain('"null"');
    expect(JSON.stringify(createReminderSchema)).toContain('"type":"array"');
    expect(JSON.stringify(createReminderSchema)).toContain('"type":"object"');
    expect(JSON.stringify(createReminderSchema)).toContain('"at":{"type":"string"');
    expect(manageReminderSchema).toMatchObject({ type: "string" });

    await client.close();
    await server.close();
  });

  it("supports scoped project creation, updates, waits, notes, and active contexts", async () => {
    const authenticated = await createMember();
    const owner = await createMember("Alex");
    const context = ctx.handle.db
      .insert(schema.physicalContexts)
      .values({
        source: "home_assistant",
        externalId: "zone.home",
        name: "Home",
        active: true,
      })
      .returning()
      .get();
    const inactiveContext = ctx.handle.db
      .insert(schema.physicalContexts)
      .values({
        source: "home_assistant",
        externalId: "zone.garage",
        name: "Garage",
        active: false,
      })
      .returning()
      .get();
    const ownedParent = insertTestProject(ctx.handle.db, {
      title: "Owned parent",
      status: "active",
      ownerMemberId: owner.id,
    });
    const { client, server } = await connectMcp(authenticated.id);

    const shared = await client.callTool({
      name: "machbar_create_project",
      arguments: {
        title: "Shared child",
        parentProjectId: ownedParent.id,
        contextIds: [context.id],
      },
    });
    const sharedProject = (
      shared.structuredContent as {
        result: {
          id: number;
          revision: number;
          ownerMemberId: number | null;
        };
      }
    ).result;
    expect(sharedProject).toMatchObject({
      ownerMemberId: null,
    });

    const explicitlyOwned = await client.callTool({
      name: "machbar_create_project",
      arguments: { title: "Alex project", ownerMemberId: owner.id },
    });
    expect(explicitlyOwned.isError).toBe(true);
    expect(JSON.stringify(explicitlyOwned)).toContain("cannot have an owner");

    const currentSharedProject = (
      await ctx.app.inject({ method: "GET", url: `/api/projects/${sharedProject.id}` })
    ).json();

    const activated = await ctx.app.inject({
      method: "POST",
      url: `/api/projects/${sharedProject.id}/activate`,
      payload: { expectedRevision: currentSharedProject.revision, ownerMemberId: owner.id, nextActionTitle: "Nächsten Schritt festlegen" },
    });
    expect(activated.statusCode, activated.body).toBe(200);
    const updated = await client.callTool({
      name: "machbar_update_project",
      arguments: {
        projectId: sharedProject.id,
        expectedRevision: activated.json().revision,
        ownerMemberId: owner.id,
        dueDate: "2026-09-21",
        contextIds: [context.id],
      },
    });
    expect(updated.structuredContent).toEqual({
      result: expect.objectContaining({
        ownerMemberId: owner.id,
        dueDate: "2026-09-21",
      }),
    });

    const contexts = await client.callTool({
      name: "machbar_list_contexts",
      arguments: {},
    });
    expect(contexts.structuredContent).toEqual({
      result: [
        { id: context.id, name: "Home" },
      ],
    });
    expect(JSON.stringify(contexts.structuredContent)).not.toContain(
      `"id":${inactiveContext.id}`,
    );

    const task = await client.callTool({
      name: "machbar_create_task",
      arguments: { title: "Wait for reply", activateIfReady: true },
    });
    const createdTask = (
      task.structuredContent as {
        result: { id: number; revision: number };
      }
    ).result;
    const waiting = await client.callTool({
      name: "machbar_set_waiting",
      arguments: {
        taskId: createdTask.id,
        expectedRevision: createdTask.revision,
        waitingFor: "Alex",
        revisitAt: "2026-09-22T00:00:00.000Z",
      },
    });
    expect(waiting.structuredContent).toEqual({
      result: expect.objectContaining({
        externalWait: { waitingFor: "Alex" },
        revisitAt: "2026-09-22T00:00:00.000Z",
      }),
    });

    const taskNote = await client.callTool({
      name: "machbar_append_note",
      arguments: {
        entityType: "task",
        entityId: createdTask.id,
        content: "Ask again next week",
      },
    });
    expect(taskNote.structuredContent).toEqual({
      result: expect.objectContaining({ revision: expect.any(Number) }),
    });
    const projectNote = await client.callTool({
      name: "machbar_append_note",
      arguments: {
        entityType: "project",
        entityId: sharedProject.id,
        content: "Keep this shared",
      },
    });
    expect(projectNote.structuredContent).toEqual({
      result: expect.objectContaining({ revision: expect.any(Number) }),
    });

    await client.close();
    await server.close();
  });

  it("forces project ownership to the authenticated member in work scope", async () => {
    const authenticated = await createMember();
    const other = await createMember("Alex");
    const { client, server } = await connectMcp(authenticated.id, "work");

    const created = await client.callTool({
      name: "machbar_create_project",
      arguments: { title: "Work project", ownerMemberId: other.id },
    });
    expect(created.structuredContent).toEqual({
      result: expect.objectContaining({
        ownerMemberId: authenticated.id,
      }),
    });

    await client.close();
    await server.close();
  });

  it("exposes kind on search results, creates references, and promotes them to actions", async () => {
    const member = await createMember();
    const project = insertTestProject(ctx.handle.db, { title: "Schweiz Urlaub" });
    const { client, server } = await connectMcp(member.id, "household");

    const created = await client.callTool({
      name: "machbar_create_reference",
      arguments: {
        title: "Camping Wang",
        notes: "https://camping-wang.ch/",
        projectId: project.id,
      },
    });
    expect(created.structuredContent).toEqual({
      result: expect.objectContaining({
        kind: "reference",
        title: "Camping Wang",
      }),
    });
    const referenceId = (
      created.structuredContent as { result: { id: number; revision: number } }
    ).result.id;
    const referenceRevision = (
      created.structuredContent as { result: { id: number; revision: number } }
    ).result.revision;

    const search = await client.callTool({
      name: "machbar_search",
      arguments: { text: "Camping Wang" },
    });
    expect(search.structuredContent).toEqual({
      result: {
        items: [expect.objectContaining({ id: referenceId, kind: "reference" })],
        returned: 1,
        truncated: false,
      },
    });

    const actionOnlySearch = await client.callTool({
      name: "machbar_search",
      arguments: { text: "Camping Wang", kinds: ["action"] },
    });
    expect(
      (actionOnlySearch.structuredContent as { result: { items: unknown[] } })
        .result.items,
    ).toHaveLength(0);

    const promoted = await client.callTool({
      name: "machbar_make_action",
      arguments: { taskId: referenceId, expectedRevision: referenceRevision },
    });
    expect(promoted.structuredContent).toEqual({
      result: expect.objectContaining({
        id: referenceId,
        kind: "action",
        title: "Camping Wang",
      }),
    });

    await client.close();
    await server.close();
  });

  it("searches large project inventories without projecting hierarchy revisions", async () => {
    const member = await createMember();
    const flat = Array.from({ length: 90 }, (_, index) =>
      insertTestProject(ctx.handle.db, { title: `Flat ${index}` }),
    );
    let parentId = insertTestProject(ctx.handle.db, { title: "Nested root" }).id;
    for (let index = 0; index < 12; index++) {
      parentId = insertTestProject(ctx.handle.db, { title: `Nested ${index}`, parentId }).id;
    }
    const parentTask = insertTestTask(ctx.handle.db, { title: "Parent task", projectId: parentId });
    const first = insertTestProject(ctx.handle.db, {
      title: "Sparse needle",
      parentId: parentTask.id,
      ownerMemberId: member.id,
      dueDate: "2027-02-01",
      scheduledDate: "2027-01-03",
      revisitAt: "2027-01-04T10:00:00.000Z",
    });
    const second = insertTestProject(ctx.handle.db, {
      title: "Notes match",
      notes: "SPARSE NEEDLE in private notes",
      parentId: first.id,
      revisitAt: "2027-01-05T10:00:00.000Z",
    });
    const { client, server } = await connectMcp(member.id);
    const hierarchy = vi.spyOn(Graph.prototype, "hierarchyRevisionsFor");
    try {
      const call = (arguments_: Record<string, unknown>) => client.callTool({
        name: "machbar_search_projects",
        arguments: arguments_,
      });
      const flatExpected = {
        items: [{
          id: flat[0]!.id, revision: flat[0]!.revision, title: flat[0]!.title, status: "backlog",
          ownerMemberId: null, dueDate: null, revisitAt: null, scheduledDate: null, parent: null,
        }],
        returned: 1, truncated: true, nextCursor: flat[0]!.id,
      };
      const flatPage = await call({ limit: 1 });
      expect(flatPage.structuredContent).toEqual({ result: flatExpected });
      expect(flatPage.content).toEqual([{ type: "text", text: JSON.stringify(flatExpected, null, 2) }]);
      const firstExpected = {
        items: [{
          id: first.id, revision: first.revision, title: first.title, status: "backlog",
          ownerMemberId: member.id, dueDate: "2027-02-01",
          revisitAt: "2027-01-04T10:00:00.000Z", scheduledDate: "2027-01-03",
          parent: { id: parentTask.id, title: parentTask.title, role: "task" },
        }],
        returned: 1, truncated: true, nextCursor: first.id,
      };
      const firstPage = await call({ query: "sparse needle", limit: 1 });
      expect(firstPage.structuredContent).toEqual({ result: firstExpected });
      expect(firstPage.content).toEqual([{ type: "text", text: JSON.stringify(firstExpected, null, 2) }]);
      const secondExpected = {
        items: [{
          id: second.id, revision: second.revision, title: second.title, status: "backlog",
          ownerMemberId: null, dueDate: null,
          revisitAt: "2027-01-05T10:00:00.000Z", scheduledDate: "2027-01-05",
          parent: { id: first.id, title: first.title, role: "story" },
        }],
        returned: 1, truncated: false, nextCursor: null,
      };
      const secondPage = await call({ query: "sparse needle", limit: 1, cursor: first.id });
      expect(secondPage.structuredContent).toEqual({ result: secondExpected });
      expect(secondPage.content).toEqual([{ type: "text", text: JSON.stringify(secondExpected, null, 2) }]);
      const emptyExpected = { items: [], returned: 0, truncated: false, nextCursor: null };
      const empty = await call({ query: "no matching projects", limit: 1 });
      expect(empty.structuredContent).toEqual({ result: emptyExpected });
      expect(empty.content).toEqual([{ type: "text", text: JSON.stringify(emptyExpected, null, 2) }]);
      expect(hierarchy).not.toHaveBeenCalled();
    } finally {
      hierarchy.mockRestore();
      await client.close();
      await server.close();
    }
  });

  it("finds a completed school project despite a truncated default search", async () => {
    const member = await createMember();
    insertTestProject(ctx.handle.db, { title: "School form open one" });
    insertTestProject(ctx.handle.db, { title: "School form open two" });
    const completed = insertTestProject(ctx.handle.db, {
      title: "School form already submitted",
      status: "completed",
    });
    const archived = insertTestProject(ctx.handle.db, {
      title: "School form old year",
      status: "archived",
    });
    const { client, server } = await connectMcp(member.id);
    const before = ctx.handle.sqlite.serialize();
    try {
      const partial = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "School form", limit: 1 },
      });
      expect(partial.structuredContent).toMatchObject({
        result: { returned: 1, truncated: true, nextCursor: expect.any(Number) },
      });
      expect(JSON.stringify(partial.structuredContent)).not.toContain(completed.title);
      for (const [status, id] of [["completed", completed.id], ["archived", archived.id]] as const) {
        const found = await client.callTool({
          name: "machbar_search_projects",
          arguments: { query: "School form", status },
        });
        expect(found.structuredContent).toMatchObject({
          result: { items: [expect.objectContaining({ id, status })], truncated: false },
        });
      }
      expect(ctx.handle.sqlite.serialize()).toEqual(before);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("searches visible projects with stable pagination and explicit terminal filters", async () => {
    const member = await createMember();
    const otherMember = await createMember("Other");
    const expectedProjects = Array.from({ length: 52 }, (_, index) =>
      insertTestProject(ctx.handle.db, {
        title: `Discovery needle ${index}`,
        status: index % 2 === 0 ? "active" : "backlog",
        scope: "household",
      }),
    );
    const parentOne = insertTestProject(ctx.handle.db, {
      title: "First parent",
      scope: "household",
    });
    const parentTwo = insertTestProject(ctx.handle.db, {
      title: "Second parent",
      scope: "household",
    });
    const duplicateOne = insertTestProject(ctx.handle.db, {
      title: "Discovery needle duplicate",
      scope: "household",
      parentId: parentOne.id,
    });
    const duplicateTwo = insertTestProject(ctx.handle.db, {
      title: "Discovery needle duplicate",
      scope: "household",
      parentId: parentTwo.id,
    });
    const notesMatch = insertTestProject(ctx.handle.db, {
      title: "Notes-only project",
      notes: "Discovery needle in relevant notes",
      scope: "household",
    });
    const workParent = insertTestProject(ctx.handle.db, {
      title: "Work-only parent title",
      scope: "work",
      ownerMemberId: member.id,
    });
    const householdChild = insertTestProject(ctx.handle.db, {
      title: "Discovery needle household child",
      scope: "household",
      parentId: workParent.id,
    });
    const completed = insertTestProject(ctx.handle.db, {
      title: "Discovery needle completed",
      status: "completed",
      scope: "household",
    });
    const archived = insertTestProject(ctx.handle.db, {
      title: "Discovery needle archived",
      status: "archived",
      scope: "household",
    });
    const privateProject = insertTestProject(ctx.handle.db, {
      title: "Discovery needle private",
      scope: "household",
      privacyOwnerMemberId: otherMember.id,
    });
    const otherMemberWork = insertTestProject(ctx.handle.db, {
      title: "Discovery needle other member work",
      scope: "work",
      ownerMemberId: otherMember.id,
    });
    const { client, server } = await connectMcp(member.id);
    try {
      const firstPage = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "Discovery needle", limit: 50 },
      });
      const firstResult = (firstPage.structuredContent as {
        result: {
          items: Array<{ id: number; revision: number; title: string; notes?: string }>;
          returned: number;
          truncated: boolean;
          nextCursor: number | null;
        };
      }).result;
      expect(firstResult).toMatchObject({
        returned: 50,
        truncated: true,
        nextCursor: expect.any(Number),
      });
      expect(firstResult.items).not.toContainEqual(
        expect.objectContaining({ id: privateProject.id }),
      );
      expect(firstResult.items).not.toContainEqual(
        expect.objectContaining({ id: otherMemberWork.id }),
      );
      expect(firstResult.items[0]).toMatchObject({
        id: expectedProjects[0]!.id,
        revision: 1,
      });
      expect(firstResult.items[0]).not.toHaveProperty("notes");

      const secondPage = await client.callTool({
        name: "machbar_search_projects",
        arguments: {
          query: "Discovery needle",
          limit: 50,
          cursor: firstResult.nextCursor,
        },
      });
      const secondResult = (secondPage.structuredContent as {
        result: {
          items: Array<{
            id: number;
            title: string;
            parent: { id: number; title: string; role: string } | null;
          }>;
          returned: number;
          truncated: boolean;
          nextCursor: number | null;
        };
      }).result;
      expect(secondResult).toMatchObject({
        returned: 6,
        truncated: false,
        nextCursor: null,
      });
      const traversedIds = [
        ...firstResult.items.map(({ id }) => id),
        ...secondResult.items.map(({ id }) => id),
      ];
      expect(traversedIds).toEqual(
        [
          ...expectedProjects.map(({ id }) => id),
          duplicateOne.id,
          duplicateTwo.id,
          notesMatch.id,
          householdChild.id,
        ].sort((a, b) => a - b),
      );
      expect(secondResult.items.filter(
        ({ title }) => title === "Discovery needle duplicate",
      )).toHaveLength(2);
      expect(secondResult.items.find(({ id }) => id === duplicateOne.id)?.parent)
        .toEqual({ id: parentOne.id, title: parentOne.title, role: "story" });
      expect(secondResult.items.find(({ id }) => id === duplicateTwo.id)?.parent)
        .toEqual({ id: parentTwo.id, title: parentTwo.title, role: "story" });
      expect(secondResult.items.find(({ id }) => id === householdChild.id)?.parent)
        .toBeNull();
      expect(secondResult.items).toContainEqual(
        expect.objectContaining({ id: notesMatch.id }),
      );

      const defaultStatuses = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "Discovery needle", limit: 50 },
      });
      const defaultItems = (
        defaultStatuses.structuredContent as {
          result: { items: Array<{ id: number }> };
        }
      ).result.items;
      expect(defaultItems).not.toContainEqual(
        expect.objectContaining({ id: completed.id }),
      );
      expect(defaultItems).not.toContainEqual(
        expect.objectContaining({ id: archived.id }),
      );
      const empty = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "no visible matching project" },
      });
      expect((empty.structuredContent as {
        result: {
          items: unknown[];
          returned: number;
          truncated: boolean;
          nextCursor: number | null;
        };
      }).result).toEqual({
        items: [],
        returned: 0,
        truncated: false,
        nextCursor: null,
      });
      for (const [status, id] of [
        ["completed", completed.id],
        ["archived", archived.id],
      ] as const) {
        const terminal = await client.callTool({
          name: "machbar_search_projects",
          arguments: { query: "Discovery needle", status },
        });
        expect(
          (terminal.structuredContent as {
            result: { items: Array<{ id: number }> };
          }).result.items,
        ).toEqual([expect.objectContaining({ id })]);
      }
      const active = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "Discovery needle", status: "active", limit: 50 },
      });
      expect(
        (active.structuredContent as {
          result: { items: Array<{ id: number }> };
        }).result.items.every(({ id }) =>
          expectedProjects.some((project) => project.id === id && project.status === "active"),
        ),
      ).toBe(true);
      const backlog = await client.callTool({
        name: "machbar_search_projects",
        arguments: { query: "Discovery needle", status: "backlog", limit: 50 },
      });
      expect(
        (backlog.structuredContent as {
          result: { items: Array<{ id: number }> };
        }).result.items.map(({ id }) => id),
      ).toEqual(
        [
          ...expectedProjects
            .filter((project) => project.status === "backlog")
            .map(({ id }) => id),
          duplicateOne.id,
          duplicateTwo.id,
          notesMatch.id,
          householdChild.id,
        ].sort((a, b) => a - b),
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("exposes configured household AI context only to household readers", async () => {
    const member = await createMember();
    const household = await connectMcp(member.id, "household");
    try {
      const initial = await household.client.callTool({
        name: "machbar_get_household_ai_context",
        arguments: {},
      });
      expect(initial.structuredContent).toEqual({
        result: {
          householdDescription: null,
          longTermDirection: null,
          suggestionGuidance: null,
        },
      });

      ctx.handle.db.insert(schema.householdAiContext).values({
        id: 1,
        householdDescription: "Household context",
        longTermDirection: "Long-term direction",
        suggestionGuidance: "Suggestion preferences",
      }).run();
      const configured = await household.client.callTool({
        name: "machbar_get_household_ai_context",
        arguments: {},
      });
      expect(configured.structuredContent).toEqual({
        result: {
          householdDescription: "Household context",
          longTermDirection: "Long-term direction",
          suggestionGuidance: "Suggestion preferences",
        },
      });
    } finally {
      await household.client.close();
      await household.server.close();
    }

    const work = await connectMcp(member.id, "work");
    try {
      expect(
        (await work.client.listTools()).tools.map(({ name }) => name),
      ).not.toContain("machbar_get_household_ai_context");
      expect((await work.client.callTool({
        name: "machbar_get_household_ai_context",
        arguments: {},
      })).isError).toBe(true);
    } finally {
      await work.client.close();
      await work.server.close();
    }
  });
});
