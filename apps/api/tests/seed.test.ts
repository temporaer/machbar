import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeTestContext, createTestContext, type TestContext } from "./helpers.js";
import { seedDatabase } from "../src/db/seed.js";
import * as schema from "../src/db/schema.js";

describe("seed data", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext({ seed: true });
  });

  afterEach(async () => {
    await closeTestContext(ctx);
  });

  describe("seed dates at household midnight", () => {
    let ctx: TestContext;

    afterEach(async () => {
      try {
        await closeTestContext(ctx);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["Europe/Berlin", "2026-12-25T22:30:00Z", "2026-12-25", "2026-12-27"],
      ["Europe/Berlin", "2026-12-25T23:30:00Z", "2026-12-26", "2026-12-28"],
      ["America/New_York", "2026-12-26T00:30:00Z", "2026-12-25", "2026-12-27"],
      ["Europe/Berlin", "2026-03-28T23:30:00Z", "2026-03-29", "2026-03-31"],
    ])("seeds Today in %s at %s", async (timezone, instant, today, dueDate) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(instant));
      ctx = createTestContext();
      ctx.handle.db.insert(schema.householdSettings).values({ key: "timezone", value: timezone })
        .onConflictDoUpdate({ target: schema.householdSettings.key, set: { value: timezone } }).run();
      seedDatabase(ctx.handle.db);

      const response = await ctx.app.inject({ method: "GET", url: "/api/agenda/today" });
      expect(response.statusCode).toBe(200);
      const agenda = response.json();
      expect(agenda.planned).toContainEqual(expect.objectContaining({
        title: "Kartons besorgen", scheduledDate: today, dueDate,
      }));
      expect(agenda.revisit).toContainEqual(expect.objectContaining({
        title: "Leiter zurückbringen", blocked: true,
      }));
      const sections = ["planned", "overdue", "dueToday", "dueSoon", "shared", "revisit"] as const;
      const ids = sections.flatMap((section) => agenda[section].map((task: { id: number }) => task.id));
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  it("seeds three members and the standard tag catalogue", async () => {
    const members = await ctx.app.inject({ method: "GET", url: "/api/members" });
    expect(members.json()).toHaveLength(3);

    const tags = await ctx.app.inject({ method: "GET", url: "/api/tags" });
    const tagNames = tags.json().map((tag: { name: string }) => tag.name);
    expect(tagNames).toEqual(
      expect.arrayContaining([
        "Lars",
        "Lea",
        "Jonas",
        "Hannes",
        "Sarah",
        "Schule",
        "Kita",
        "Urlaub",
        "Haus",
        "Garten",
      ]),
    );
  });

  it("derives the consolidated Review queue", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/review" });
    expect(res.statusCode).toBe(200);
    const review = res.json() as Array<{
      entityTitle: string;
      projectTitle: string | null;
      reason: string;
    }>;
    expect(review).toContainEqual(
      expect.objectContaining({
        projectTitle: "Küche renovieren",
        reason: "no_viable_progress_path",
      }),
    );
    expect(review).toContainEqual(
      expect.objectContaining({
        projectTitle: "Wartungsplan Auto",
        reason: "waiting_without_followup",
      }),
    );
  });

  it("computes a next action for healthy projects", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/projects" });
    const projects = res.json() as Array<{ title: string; nextAction: { title: string } | null }>;
    const umzug = projects.find((p) => p.title === "Umzug nach Leipzig")!;
    // "Umzugsunternehmen beauftragen" has an open child ("Vertrag
    // unterschreiben") so it is a container, not a candidate; that child
    // is itself excluded by its own direct external wait, so the whole
    // subtree yields nothing and the next actionable top-level sibling,
    // "Kartons besorgen", is the canonical next action.
    expect(umzug.nextAction?.title).toBe("Kartons besorgen");
  });

  it("lists the Eingang (inbox) items", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/inbox" });
    const titles = res.json().map((t: { title: string }) => t.title);
    expect(titles).toContain("Zahnarzttermin ausmachen");
    expect(titles).toContain("Ummeldung Wohnsitz");
  });

  it("lists externally blocked work with structured wait context", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/waiting" });
    const tasks = res.json() as Array<{
      task: {
        title: string;
        externalWait: { waitingFor: string | null } | null;
      };
    }>;
    expect(tasks).toContainEqual(
      expect.objectContaining({
        task: expect.objectContaining({
          title: "Nebenkostenabrechnung klären",
          externalWait: expect.objectContaining({ waitingFor: "Vermieter" }),
        }),
      }),
    );
  });

  it("builds the Heute agenda without duplicate tasks across sections", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/agenda/today" });
    const agenda = res.json();
    const allIds = [
      ...agenda.planned,
      ...agenda.overdue,
      ...agenda.dueToday,
      ...agenda.dueSoon,
      ...agenda.shared,
      ...agenda.revisit,
    ].map((t: { id: number }) => t.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(agenda.planned.map((t: { title: string }) => t.title)).toContain(
      "Kartons besorgen",
    );
  });

  it("surfaces the blocked-but-scheduled-for-today seed task as a revisit reminder", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/api/agenda/today" });
    const agenda = res.json();
    const revisitTitles = agenda.revisit.map((t: { title: string }) => t.title);
    expect(revisitTitles).toContain("Leiter zurückbringen");
    const revisitTask = agenda.revisit.find(
      (t: { title: string }) => t.title === "Leiter zurückbringen",
    );
    expect(revisitTask.blocked).toBe(true);
    // It must never also show up in one of the "normal" buckets.
    for (const key of ["planned", "overdue", "dueToday", "dueSoon", "shared"] as const) {
      expect(
        agenda[key].some((t: { title: string }) => t.title === "Leiter zurückbringen"),
      ).toBe(false);
    }
  });
});
