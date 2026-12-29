import { expect, test, type Page } from "@playwright/test";
import { ACTIVITY_ACTOR_HEADER, calendarDateForInstant, DEFAULT_HOUSEHOLD_TIMEZONE } from "@machbar/shared";
import { randomUUID } from "node:crypto";

const memberIds = new WeakMap<Page, number>();

test.use({ timezoneId: "America/Los_Angeles" });

function addDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

test.beforeEach(async ({ page, request }) => {
  const member = await (await request.post("/api/members", {
    data: { name: `Deadline driver ${randomUUID()}` },
  })).json();
  memberIds.set(page, member.id);
  await page.addInitScript(id => {
    localStorage.setItem("machbar:identity-member-id", String(id));
    localStorage.setItem("machbar:locale", "de");
    sessionStorage.setItem("machbar:today-scope", "mine");
  }, member.id);
});

for (const projectDated of [true, false]) {
test(`driver sees a delegated real deadline in Today and Week (project dated: ${projectDated})`, async ({ page, isMobile }) => {
  const driverId = memberIds.get(page)!;
  const assignee = await (await page.request.post("/api/members", {
    data: { name: `Deadline assignee ${randomUUID()}` },
  })).json();
  const projectResponse = await page.request.post("/api/projects", {
    data: { title: `Deadline project ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const today = calendarDateForInstant(new Date().toISOString(), DEFAULT_HOUSEHOLD_TIMEZONE)!;
  const dueDate = addDays(today, 1);
  if (projectDated) {
    const projectUpdate = await page.request.patch(`/api/projects/${project.id}`, {
      data: { dueDate, expectedRevision: project.revision },
    });
    expect(projectUpdate.ok()).toBe(true);
  }
  const taskResponse = await page.request.post("/api/tasks", {
    headers: { [ACTIVITY_ACTOR_HEADER]: String(assignee.id) },
    data: {
      title: `Delegated deadline ${randomUUID()}`,
      status: "actionable",
      projectId: project.id,
      ownerMemberId: assignee.id,
      ownerInheritanceMode: "explicit",
      dueDate,
      priority: 1,
    },
  });
  expect(taskResponse.status()).toBe(201);
  const task = await taskResponse.json();
  const [year, month, day] = dueDate.split("-");
  const formattedDueDate = `${day}.${month}.${year}`;
  const freshProject = await (await page.request.get(`/api/projects/${project.id}`)).json();
  const activation = await page.request.post(`/api/projects/${project.id}/activate`, {
    headers: { [ACTIVITY_ACTOR_HEADER]: String(driverId) },
    data: { ownerMemberId: driverId, expectedRevision: freshProject.revision },
  });
  expect(activation.ok()).toBe(true);

  await page.goto("/#/today");
  const todayRow = page.locator(`.task-row[data-workitem-id="${task.id}"]`);
  await expect(todayRow).toBeVisible();
  await expect(todayRow).toContainText("Delegiert");
  await expect(todayRow).toContainText(formattedDueDate);
  await expect(todayRow).toContainText(project.title);
  await expect(todayRow.getByRole("button", { name: `Zuweisen: ${assignee.name}` }))
    .toBeVisible();
  await expect(todayRow.getByRole("button", {
    name: new RegExp(`Delegated deadline.*Delegiert`),
  })).toBeVisible();
  await expect(todayRow).toHaveClass(/task-row-attention-important-urgent/);
  await expect(page.locator(`.task-row[data-workitem-id="${task.id}"]`)).toHaveCount(1);
  if (projectDated) await expect(page.getByRole("link", { name: project.title })).toBeVisible();

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(value => localStorage.setItem("machbar:theme", value), theme);
    await page.reload();
    await expect(page.locator(`.task-row[data-workitem-id="${task.id}"]`)).toContainText("Delegiert");
    await expect(page.locator(`.task-row[data-workitem-id="${task.id}"]`))
      .toHaveClass(/task-row-attention-important-urgent/);
  }

  if (isMobile) {
    const dimensions = await todayRow.evaluate(row => ({
      clientWidth: row.clientWidth,
      scrollWidth: row.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  }

  await page.goto("/#/more/week");
  const weekCard = page.locator(
    `[data-workitem-id="${task.id}"][data-workitem-placement="due"]`,
  );
  await expect(weekCard).toBeVisible();
  await expect(weekCard).toContainText("Delegiert");
  await expect(weekCard.getByRole("button", { name: new RegExp(`Delegated deadline.*Aufgabe`) }))
    .toHaveAccessibleDescription("Delegiert");
  await expect(weekCard).toContainText(formattedDueDate);
  await expect(weekCard).toHaveAttribute("draggable", "false");
  if (projectDated) {
    await expect(page.locator(`[data-workitem-id="${project.id}"][data-workitem-role="story"][data-workitem-placement="due"]`))
      .toBeVisible();
  }
  await expect(page.locator(`[data-workitem-id="${task.id}"][data-workitem-role="task"]`)).toHaveCount(1);
});
}
