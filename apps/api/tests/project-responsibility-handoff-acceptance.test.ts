import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "../src/db/schema.js";
import { effectiveOwnerId } from "../src/domain/workItemShared.js";
import { resolveResponsibilityHandoff, offerResponsibility } from "../src/domain/responsibilityHandoffs.js";
import { updateProject } from "../src/domain/storyCrud.js";
import { closeTestContext, createTestContext, insertTestProject, insertTestTask, type TestContext } from "./helpers.js";

describe("project responsibility handoff acceptance", () => {
  let ctx: TestContext;
  let sender: number;
  let recipient: number;
  let explicitOwner: number;

  beforeEach(() => {
    ctx = createTestContext();
    sender = ctx.handle.db.insert(schema.members).values({ name: "Sender", color: "#123456" }).returning().get().id;
    recipient = ctx.handle.db.insert(schema.members).values({ name: "Recipient", color: "#654321" }).returning().get().id;
    explicitOwner = ctx.handle.db.insert(schema.members).values({ name: "Explicit owner", color: "#abcdef" }).returning().get().id;
  });

  afterEach(async () => closeTestContext(ctx));

  it("transfers only inherited project descendants on acceptance and never replays an accepted offer", () => {
    const project = insertTestProject(ctx.handle.db, { title: "Active project", status: "active", ownerMemberId: sender });
    const inherited = insertTestTask(ctx.handle.db, {
      title: "Inherited task",
      projectId: project.id,
      ownerInheritanceMode: "inherit",
    });
    const explicitlyAssigned = insertTestTask(ctx.handle.db, {
      title: "Explicit task",
      projectId: project.id,
      ownerMemberId: explicitOwner,
      ownerInheritanceMode: "explicit",
    });
    const explicitlyUnassigned = insertTestTask(ctx.handle.db, {
      title: "Unassigned task",
      projectId: project.id,
      ownerMemberId: null,
      ownerInheritanceMode: "none",
    });
    const offer = offerResponsibility(
      ctx.handle.db,
      "project",
      project.id,
      recipient,
      project.revision,
      { actorMemberId: sender },
    );

    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()?.ownerMemberId).toBe(sender);
    resolveResponsibilityHandoff(ctx.handle.db, offer.id, "accept", { actorMemberId: recipient });

    const acceptedProject = ctx.handle.db.select().from(schema.workItems).all().find((row) => row.id === project.id)!;
    expect(acceptedProject.ownerMemberId).toBe(recipient);
    expect(effectiveOwnerId(ctx.handle.db, inherited.id)).toBe(recipient);
    expect(effectiveOwnerId(ctx.handle.db, explicitlyAssigned.id)).toBe(explicitOwner);
    expect(effectiveOwnerId(ctx.handle.db, explicitlyUnassigned.id)).toBeNull();
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, inherited.id)).get())
      .toMatchObject({ ownerMemberId: null, ownerInheritanceMode: "inherit" });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, explicitlyAssigned.id)).get())
      .toMatchObject({ ownerMemberId: explicitOwner, ownerInheritanceMode: "explicit" });
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, explicitlyUnassigned.id)).get())
      .toMatchObject({ ownerMemberId: null, ownerInheritanceMode: "none" });

    updateProject(
      ctx.handle.db,
      project.id,
      { ownerMemberId: sender, expectedRevision: acceptedProject.revision },
      { actorMemberId: recipient, viewerMemberId: recipient },
    );
    expect(effectiveOwnerId(ctx.handle.db, inherited.id)).toBe(sender);

    expect(() => resolveResponsibilityHandoff(ctx.handle.db, offer.id, "accept", { actorMemberId: recipient }))
      .toThrow(expect.objectContaining({ code: "handoff_already_resolved" }));
    expect(ctx.handle.db.select().from(schema.workItems).where(eq(schema.workItems.id, project.id)).get()?.ownerMemberId).toBe(sender);
    expect(effectiveOwnerId(ctx.handle.db, inherited.id)).toBe(sender);
    expect(effectiveOwnerId(ctx.handle.db, explicitlyAssigned.id)).toBe(explicitOwner);
    expect(effectiveOwnerId(ctx.handle.db, explicitlyUnassigned.id)).toBeNull();
    expect(ctx.handle.db.select().from(schema.responsibilityHandoffs).all().find((row) => row.id === offer.id)?.status).toBe("accepted");
  });
});
