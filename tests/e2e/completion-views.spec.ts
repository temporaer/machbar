import { test, expect, type Page } from "@playwright/test";
import { calendarDateForInstant, type Task } from "@machbar/shared";
import { randomUUID } from "node:crypto";

const memberIds = new WeakMap<Page, number>();
const missedPlanFixtures = new WeakMap<Page, number[]>();

test.beforeEach(async ({ page, request }) => {
  const response = await request.post("/api/members", {
    data: { name: `Completion ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const member = await response.json();
  memberIds.set(page, member.id);
  await page.addInitScript(id => {
    localStorage.setItem("machbar:identity-member-id", String(id));
    localStorage.setItem("machbar:locale", "de");
    sessionStorage.setItem("machbar:today-scope", "mine");
  }, member.id);
});

test.afterEach(async ({ page, request }) => {
  for (const id of missedPlanFixtures.get(page) ?? []) {
    expect((await request.delete(`/api/tasks/${id}`)).ok()).toBe(true);
  }
  missedPlanFixtures.delete(page);
});

async function createTask(page: Page, title: string, extra: Record<string, unknown> = {}): Promise<Task> {
  const response = await page.request.post("/api/tasks", {
    data: {
      title,
      status: "actionable",
      ownerMemberId: memberIds.get(page),
      ownerInheritanceMode: "explicit",
      ...extra,
    },
  });
  expect(response.status()).toBe(201);
  return response.json();
}

async function completeRow(page: Page, taskId: number, mobile: boolean) {
  const source = page.locator(`[data-workitem-id="${taskId}"]`).first();
  await expect(source).toBeVisible();
  await source.scrollIntoViewIfNeeded();
  if (!mobile) {
    await source.getByRole("button", { name: "Erledigt", exact: true }).click();
    return;
  }
  const box = await source.locator(".task-row-content").boundingBox();
  expect(box).not.toBeNull();
  const x = box!.x + 50;
  const y = box!.y + box!.height / 2;
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y }],
  });
  for (const distance of [25, 50, 75, 96]) {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x + distance, y }],
    });
  }
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
}

async function openLifecycleActions(page: Page, taskId: number) {
  const content = page.locator(`[data-workitem-id="${taskId}"] .task-row-content`).first();
  await expect(content).toBeVisible();
  await content.scrollIntoViewIfNeeded();
  const box = await content.boundingBox();
  expect(box).not.toBeNull();
  const x = box!.x + 40, y = box!.y + box!.height / 2;
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (const distance of [25, 50, 90, 140]) {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x + distance, y }],
    });
  }
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await touch.detach();
}

test("missed plans remain distinct from hard deadlines and can be completed", async ({ page, isMobile }) => {
  const fixtureIds: number[] = [];
  missedPlanFixtures.set(page, fixtureIds);
  const task = await createTask(page, `Missed ${randomUUID()}`, { scheduledDate: "2000-01-02" });
  fixtureIds.push(task.id);
  const deadline = await createTask(page, `Deadline ${randomUUID()}`, { scheduledDate: "2000-01-02", dueDate: "2000-01-03" });
  fixtureIds.push(deadline.id);
  await page.goto("/#/today");
  const missedSection = page.locator(".section").filter({ has: page.getByText("Verpasste Planung", { exact: true }) });
  const row = missedSection.locator(`[data-workitem-id="${task.id}"]`);
  await expect(row).toBeVisible();
  await expect(row).toContainText("Geplant für:");
  await expect(row).toContainText("02.01.2000");
  await expect(page.locator(`[data-workitem-id="${deadline.id}"]`)).toHaveCount(1);
  const deadlineRow = page.locator(`[data-workitem-id="${deadline.id}"]`);
  await expect(deadlineRow).toContainText("Geplant für:");
  await expect(deadlineRow).toContainText("Fällig:");
  await completeRow(page, task.id, isMobile);
  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("done");
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).scheduledDate).toBe("2000-01-02");
});

test("Today retires a filtered child decision when only the authorized inventory changes", async ({ page, isMobile }) => {
  const parent = await createTask(page, `Parent ${randomUUID()}`, { dueDate: "2000-01-02" });
  const ids = [parent.id];
  missedPlanFixtures.set(page, ids);
  const addWaitingChild = async () => {
    const child = await createTask(page, `Waiting ${randomUUID()}`, { parentTaskId: parent.id });
    ids.unshift(child.id);
    expect((await page.request.put(`/api/tasks/${child.id}/external-wait`, {
      data: { waitingFor: "An external response" },
    })).ok()).toBe(true);
    return child;
  };
  const first = await addWaitingChild();
  await page.goto("/#/today");
  const commands: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith(`/api/tasks/${parent.id}/complete`)) commands.push(request.url());
  });
  await completeRow(page, parent.id, isMobile);
  const prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toHaveCount(1);
  await expect(page.getByText(first.title)).toHaveCount(0);
  const second = await addWaitingChild();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(prompt).toHaveCount(0);
  expect(commands).toEqual([]);
  for (const task of [parent, first, second]) {
    expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("actionable");
  }
});

// Keep the last real read response until the decision is made. A
// foreground refresh between clicks must not turn a server fallback into
// a local decision, which is covered separately above.
async function holdRead(page: Page, path: string) {
  const response = await page.request.get(path);
  expect(response.ok()).toBe(true);
  const url = `**${path}`;
  await page.route(url, route => route.fulfill({ response }));
  return () => page.unroute(url);
}

test("Today asks for an explicit policy when the server finds filtered open descendants", async ({ page, isMobile }) => {
  const fixtureIds: number[] = [];
  missedPlanFixtures.set(page, fixtureIds);
  const parent = await createTask(page, `Filtered parent ${randomUUID()}`, { dueDate: "2000-01-02" });
  fixtureIds.push(parent.id);
  const resume = await holdRead(page, "/api/search?includeTerminal=true&compact=true");
  const child = await createTask(page, `Filtered child ${randomUUID()}`, {
    parentTaskId: parent.id,
    status: "actionable",
  });
  fixtureIds.unshift(child.id);
  const wait = await page.request.put(`/api/tasks/${child.id}/external-wait`, {
    data: { waitingFor: "An external response" },
  });
  expect(wait.status()).toBe(200);

  const agendaResponse = await page.request.get("/api/agenda/today");
  expect(agendaResponse.ok()).toBe(true);
  const agenda = await agendaResponse.json();
  const visibleParent = agenda.overdue.find((task: Task) => task.id === parent.id) as Task | undefined;
  expect(visibleParent).toBeDefined();
  expect(visibleParent!.children).toHaveLength(0);

  await page.goto("/#/today");
  const completionBodies: Array<Record<string, unknown>> = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(`/api/tasks/${parent.id}/complete`)) {
      completionBodies.push(JSON.parse(request.postData() ?? "{}"));
    }
  });

  await completeRow(page, parent.id, isMobile);
  const prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toBeVisible();
  expect(completionBodies).toEqual([{ expectedRevision: parent.revision }]);
  const parentAfterDecision = await (await page.request.get(`/api/tasks/${parent.id}`)).json();
  const childAfterDecision = await (await page.request.get(`/api/tasks/${child.id}`)).json();
  expect(parentAfterDecision.status).toBe("actionable");
  expect(parentAfterDecision.revision).toBe(parent.revision);
  expect(childAfterDecision.status).toBe("actionable");
  expect(childAfterDecision.revision).toBe(child.revision + 1);

  await prompt.getByRole("button", { name: /^Abbrechen$/ }).click();
  await expect(prompt).toHaveCount(0);
  expect(completionBodies).toHaveLength(1);
  expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).revision)
    .toBe(parent.revision);

  await completeRow(page, parent.id, isMobile);
  const secondPrompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(secondPrompt).toBeVisible();
  expect(completionBodies).toHaveLength(2);
  expect(completionBodies[1]).toEqual({ expectedRevision: parent.revision });
  await resume();
  await secondPrompt.getByRole("button", { name: "Teilaufgaben ebenfalls erledigen" }).click();

  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status)
    .toBe("done");
  expect(completionBodies).toHaveLength(3);
  expect(completionBodies[2]).toEqual({
    descendantsPolicy: "complete_children",
    expectedRevision: parent.revision,
  });
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("done");
});

test("Today asks before cancelling when the server finds filtered open descendants", async ({ page }) => {
  const fixtureIds: number[] = [];
  missedPlanFixtures.set(page, fixtureIds);
  const parent = await createTask(page, `Filtered cancel parent ${randomUUID()}`, { dueDate: "2000-01-02" });
  fixtureIds.push(parent.id);
  const resume = await holdRead(page, "/api/search?includeTerminal=true&compact=true");
  const child = await createTask(page, `Filtered cancel child ${randomUUID()}`, {
    parentTaskId: parent.id,
    status: "actionable",
  });
  fixtureIds.unshift(child.id);
  const wait = await page.request.put(`/api/tasks/${child.id}/external-wait`, {
    data: { waitingFor: "An external response" },
  });
  expect(wait.status()).toBe(200);

  const agendaResponse = await page.request.get("/api/agenda/today");
  expect(agendaResponse.ok()).toBe(true);
  const agenda = await agendaResponse.json();
  const visibleParent = agenda.overdue.find((task: Task) => task.id === parent.id) as Task | undefined;
  expect(visibleParent).toBeDefined();
  expect(visibleParent!.children).toHaveLength(0);

  await page.goto("/#/today");
  const row = page.locator(`[data-workitem-id="${parent.id}"]`);
  await expect(row).toBeVisible();
  const cancellationBodies: Array<Record<string, unknown>> = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(`/api/tasks/${parent.id}/cancel`)) {
      cancellationBodies.push(JSON.parse(request.postData() ?? "{}"));
    }
  });

  const cancelParent = async () => {
    await openLifecycleActions(page, parent.id);
    const lifecycle = row.getByRole("group", { name: "Status" });
    await expect(lifecycle).toBeVisible();
    await lifecycle.getByRole("button", { name: "Verworfen", exact: true }).click();
  };
  await cancelParent();
  const prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toBeVisible();
  expect(cancellationBodies).toEqual([{ expectedRevision: parent.revision }]);
  const parentAfterDecision = await (await page.request.get(`/api/tasks/${parent.id}`)).json();
  const childAfterDecision = await (await page.request.get(`/api/tasks/${child.id}`)).json();
  expect(parentAfterDecision.status).toBe("actionable");
  expect(parentAfterDecision.revision).toBe(parent.revision);
  expect(childAfterDecision.status).toBe("actionable");
  expect(childAfterDecision.revision).toBe(child.revision + 1);

  await prompt.getByRole("button", { name: /^Abbrechen$/ }).click();
  await expect(prompt).toHaveCount(0);
  expect(cancellationBodies).toHaveLength(1);
  expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).revision)
    .toBe(parent.revision);

  await cancelParent();
  const secondPrompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(secondPrompt).toBeVisible();
  expect(cancellationBodies).toHaveLength(2);
  expect(cancellationBodies[1]).toEqual({ expectedRevision: parent.revision });
  await resume();
  await secondPrompt.getByRole("button", { name: "Teilaufgaben verwerfen" }).click();

  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status)
    .toBe("cancelled");
  expect(cancellationBodies).toHaveLength(3);
  expect(cancellationBodies[2]).toEqual({
    descendantsPolicy: "cancel_children",
    expectedRevision: parent.revision,
  });
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("cancelled");
});

test("criteria completion keeps its checked draft through a real server-required child decision", async ({ page, isMobile }) => {
  const fixtureIds: number[] = [];
  missedPlanFixtures.set(page, fixtureIds);
  const created = await createTask(page, `Criteria parent ${randomUUID()}`, { dueDate: "2000-01-02" });
  fixtureIds.push(created.id);
  const criteriaResponse = await page.request.post(`/api/tasks/${created.id}/criteria`, {
    data: { text: "Acceptance confirmed" },
  });
  expect(criteriaResponse.ok()).toBe(true);
  const parent = await criteriaResponse.json() as Task;
  const criterion = parent.acceptanceCriteria.find(item => item.text === "Acceptance confirmed");
  expect(criterion).toBeDefined();
  const resume = await holdRead(page, `/api/tasks/${parent.id}`);
  await page.goto("/#/today");

  await completeRow(page, parent.id, isMobile);
  const criteriaDialog = page.getByRole("dialog", { name: new RegExp(`Aufgabe abschließen: ${parent.title}`) });
  await expect(criteriaDialog).toBeVisible();
  const checkbox = criteriaDialog.getByRole("checkbox", { name: "Acceptance confirmed" });
  await checkbox.check();

  const child = await createTask(page, `Criteria child ${randomUUID()}`, {
    parentTaskId: parent.id,
    status: "actionable",
  });
  fixtureIds.unshift(child.id);
  const wait = await page.request.put(`/api/tasks/${child.id}/external-wait`, {
    data: { waitingFor: "An external response" },
  });
  expect(wait.status()).toBe(200);
  const parentBeforeDecision = await (await page.request.get(`/api/tasks/${parent.id}`)).json();
  expect(parentBeforeDecision.revision).toBe(parent.revision);
  expect(parentBeforeDecision.acceptanceCriteria[0].checked).toBe(false);

  const completionBodies: Array<Record<string, unknown>> = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(`/api/tasks/${parent.id}/complete`)) {
      completionBodies.push(JSON.parse(request.postData() ?? "{}"));
    }
  });
  const complete = criteriaDialog.getByRole("button", { name: "Aufgabe abschließen" });
  await complete.click();
  const prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toBeVisible();
  expect(completionBodies).toEqual([{
    expectedRevision: parent.revision,
    criteriaToCheck: [criterion!.id],
  }]);

  await prompt.getByRole("button", { name: /^Abbrechen$/ }).click();
  await expect(prompt).toHaveCount(0);
  await expect(checkbox).toBeChecked();
  expect(completionBodies).toHaveLength(1);
  const parentAfterDismissal = await (await page.request.get(`/api/tasks/${parent.id}`)).json();
  expect(parentAfterDismissal.status).toBe("actionable");
  expect(parentAfterDismissal.revision).toBe(parent.revision);
  expect(parentAfterDismissal.acceptanceCriteria[0].checked).toBe(false);

  await complete.click();
  const retryPrompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(retryPrompt).toBeVisible();
  expect(completionBodies).toHaveLength(2);
  expect(completionBodies[1]).toEqual({
    expectedRevision: parent.revision,
    criteriaToCheck: [criterion!.id],
  });
  await resume();
  await retryPrompt.getByRole("button", { name: "Teilaufgaben ebenfalls erledigen" }).click();

  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status)
    .toBe("done");
  expect(completionBodies).toHaveLength(3);
  expect(completionBodies[2]).toEqual({
    descendantsPolicy: "complete_children",
    expectedRevision: parent.revision,
    criteriaToCheck: [criterion!.id],
  });
  const completed = await (await page.request.get(`/api/tasks/${parent.id}`)).json();
  expect(completed.revision).toBe(parent.revision + 1);
  expect(completed.acceptanceCriteria[0].checked).toBe(true);
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("done");
});

test("missed attention keeps ordinary work accessible through its disclosure", async ({ page }) => {
  const fixtureIds: number[] = [];
  missedPlanFixtures.set(page, fixtureIds);
  const missed = await createTask(page, `Missed attention ${randomUUID()}`, { scheduledDate: "2000-01-02" });
  fixtureIds.push(missed.id);
  const ordinary = await createTask(page, `Ordinary work ${randomUUID()}`, { priority: 3 });
  fixtureIds.push(ordinary.id);
  await page.goto("/#/today");
  await expect(page.locator(`[data-workitem-id="${missed.id}"]`)).toBeVisible();
  const disclosure = page.locator(".today-page details.section").filter({ hasText: "Weitere machbare Aufgaben" });
  const row = disclosure.locator(`[data-workitem-id="${ordinary.id}"]`);
  await expect(disclosure).not.toHaveAttribute("open", "");
  await expect(row).toHaveCount(1);
  await expect(row).not.toBeVisible();
  await disclosure.locator("summary").click();
  await expect(row).toBeVisible();
});

test("missed-plan revisit actions preserve dates until explicitly started", async ({ page }) => {
  const fixtureIds: number[] = [];
  missedPlanFixtures.set(page, fixtureIds);
  const createFormerRecurring = async (title: string, revisitAt: string): Promise<Task> => {
    const task = await createTask(page, title, {
      scheduledDate: "2000-01-02", revisitAt, repeatAfterDays: 7, allowedDeviationDays: 0,
    });
    fixtureIds.push(task.id);
    const response = await page.request.patch(`/api/tasks/${task.id}`, {
      data: { expectedRevision: task.revision, repeatAfterDays: null, allowedDeviationDays: null, dueDate: null },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const reached = await createFormerRecurring(`Reached revisit ${randomUUID()}`, "2001-01-02T10:00:00.000Z");
  const future = await createFormerRecurring(`Future revisit ${randomUUID()}`, "2999-01-02T10:00:00.000Z");
  expect(reached.scheduledDate).toBe("2000-01-02");
  expect(reached.revisitAt).not.toBeNull();
  expect(future.scheduledDate).toBe("2000-01-02");
  expect(future.revisitAt).not.toBeNull();
  await page.goto("/#/today");
  const reachedRow = page.locator(`[data-workitem-id="${reached.id}"]`);
  const futureRow = page.locator(`[data-workitem-id="${future.id}"]`);
  await expect(reachedRow).toHaveCount(1);
  await expect(futureRow).toHaveCount(1);
  await futureRow.getByRole("button", { name: "Weitere Aktionen" }).click();
  await expect(futureRow.getByRole("button", { name: "Jetzt angehen" })).toHaveCount(0);
  await expect(futureRow.getByRole("button", { name: "Wiedervorlage planen" })).toHaveCount(0);
  await reachedRow.getByRole("button", { name: "Weitere Aktionen" }).click();
  await expect(reachedRow.getByRole("button", { name: "Jetzt angehen" })).toBeVisible();
  await reachedRow.getByRole("button", { name: "Wiedervorlage planen" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await (await page.request.get(`/api/tasks/${reached.id}`)).json()).scheduledDate).toBe("2000-01-02");
  expect((await (await page.request.get(`/api/tasks/${future.id}`)).json()).scheduledDate).toBe("2000-01-02");
  await reachedRow.getByRole("button", { name: "Weitere Aktionen" }).click();
  const timezone = (await (await page.request.get("/api/settings/household")).json()).timezone;
  const today = calendarDateForInstant(new Date().toISOString(), timezone);
  const update = page.waitForRequest(request => request.method() === "PATCH" && request.url().endsWith(`/api/tasks/${reached.id}`));
  await reachedRow.getByRole("button", { name: "Jetzt angehen" }).click();
  expect((await update).postDataJSON()).toMatchObject({ scheduledDate: today, revisitAt: null, expectedRevision: reached.revision });
  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${reached.id}`)).json()).revisitAt).toBeNull();
  expect((await (await page.request.get(`/api/tasks/${reached.id}`)).json()).scheduledDate).toBe(today);
  const untouched = await (await page.request.get(`/api/tasks/${future.id}`)).json();
  expect(untouched.scheduledDate).toBe("2000-01-02");
  expect(untouched.revisitAt).toBe(future.revisitAt);
});

const views = [
  {
    name: "Today",
    setup: async (page: Page) => ({
      path: "/#/today",
      task: await createTask(page, `Today ${randomUUID()}`, { dueDate: "2000-01-01" }),
    }),
  },
  {
    name: "Inbox",
    setup: async (page: Page) => ({
      path: "/#/inbox",
      task: await createTask(page, `Inbox ${randomUUID()}`, { needsClarification: true }),
    }),
  },
  {
    name: "All",
    setup: async (page: Page) => ({
      path: "/#/more/all",
      task: await createTask(page, `All ${randomUUID()}`),
    }),
  },
  {
    name: "Discussion",
    setup: async (page: Page) => {
      const task = await createTask(page, `Discussion ${randomUUID()}`);
      const response = await page.request.patch(`/api/tasks/${task.id}`, {
        data: { discussionRequested: true, expectedRevision: task.revision },
      });
      expect(response.ok()).toBe(true);
      return { path: "/#/more/discussion", task: await response.json() as Task };
    },
  },
  {
    name: "project outline",
    setup: async (page: Page) => {
      const response = await page.request.post("/api/projects", {
        data: { title: `Project ${randomUUID()}` },
      });
      expect(response.status()).toBe(201);
      const project = await response.json();
      const task = await createTask(page, `Project task ${randomUUID()}`, {
        projectId: project.id,
      });
      return { path: `/#/projects/${project.id}`, task };
    },
  },
] as const;

for (const view of views) {
  test(`${view.name} shows the completion acknowledgement in its source view`, async ({ page, isMobile }) => {
    const { task, path } = await view.setup(page);
    await page.clock.install();
    await page.goto(path);
    if (isMobile && view.name === "All") {
      const row = page.locator(`[data-workitem-id="${task.id}"]`);
      await row.getByRole("button", { name: task.title }).click();
      const detail = page.getByRole("dialog", { name: "Details", exact: true });
      await detail.getByRole("button", { name: /^Status / }).click();
      await detail.getByRole("button", { name: "Aufgabe abschließen", exact: true }).click();
    } else {
      await completeRow(page, task.id, isMobile);
    }
    const notice = page.locator(".view-completion-notice");
    const inlineAcknowledgement = !(view.name === "All" && isMobile);
    if (inlineAcknowledgement) {
      const source = page.locator(`[data-workitem-id="${task.id}"]`).first();
      await expect(source.locator(".task-row-title")).toHaveClass(/done/);
      await expect(notice).toHaveCount(0);
    } else {
      await expect(notice).toHaveText(`„${task.title}“ erledigt.`);
      await expect(notice).toBeInViewport();
      expect(await notice.evaluate(element => element.closest("[inert], [aria-hidden=true]"))).toBeNull();
    }
    expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("done");

    if (view.name === "Inbox") {
      if (inlineAcknowledgement) await expect(page.locator(`[data-workitem-id="${task.id}"]`)).toHaveCount(1);
      else {
        await expect(page.locator(`[data-workitem-id="${task.id}"]`)).toHaveCount(0);
        if (await page.locator(".inbox-page [data-workitem-id]").count() === 0) {
          await expect(page.getByText("Der Eingang ist leer. Gute Arbeit!")).toBeVisible();
        }
      }
    } else if (view.name !== "Today") {
      await expect(page.locator(`[data-workitem-id="${task.id}"]`)).toHaveCount(1);
    }
    if (inlineAcknowledgement) {
      await page.clock.runFor(3_000);
      await expect(notice).toHaveCount(0);
      if (view.name === "Inbox") await expect(page.locator(`[data-workitem-id="${task.id}"]`)).toHaveCount(0);
    } else await expect(notice).toHaveCount(1);
  });
}

test("a swipe completion stays struck through inside a narrow Today row", async ({ page, isMobile }) => {
  test.skip(!isMobile, "this exercises the touch swipe interaction");
  const task = await createTask(page, `Narrow ${randomUUID()}`, { dueDate: "2000-01-01" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await page.goto("/#/today");
  const source = page.locator(`[data-workitem-id="${task.id}"]`).first();
  await expect(source).toBeVisible();
  const title = source.locator(".task-row-title");
  await completeRow(page, task.id, true);
  await expect(title).toHaveClass(/done/);
  await expect(source.locator(".task-row-checkbox")).toBeDisabled();
  await expect(source.getByRole("status")).toHaveText(`„${task.title}“ erledigt.`);
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
  const bounds = await source.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  await page.clock.runFor(3_000);
  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("done");
});

test("a criteria completion begun in Inbox cannot notify the replacement All view", async ({ page }) => {
  const task = await createTask(page, `Criteria ${randomUUID()}`, {
    needsClarification: true,
  });
  const added = await page.request.post(`/api/tasks/${task.id}/criteria`, {
    data: { text: "Check the result" },
  });
  expect(added.status()).toBe(201);

  let releaseWrite!: () => void;
  const write = new Promise<void>(resolve => { releaseWrite = resolve; });
  let writing = false;
  await page.route(`**/api/tasks/${task.id}/complete`, async route => {
    writing = true;
    await write;
    await route.continue();
  });

  await page.goto("/#/inbox");
  const source = page.locator(`[data-workitem-id="${task.id}"]`);
  await source.getByRole("button", { name: task.title, exact: true }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await detail.getByRole("button", { name: /^Status / }).click();
  await detail.getByRole("button", { name: "Aufgabe abschließen", exact: true }).click();
  const criteria = page.getByRole("dialog", { name: new RegExp(task.title) });
  await criteria.getByRole("checkbox", { name: "Check the result" }).check();
  await criteria.getByRole("button", { name: "Aufgabe abschließen", exact: true }).click();
  await expect.poll(() => writing).toBe(true);

  await page.evaluate(() => { window.location.hash = "#/more/all"; });
  await expect(page.locator("#all-tasks-heading")).toBeVisible();
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
  releaseWrite();
  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("done");
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
});

test("an All completion finishing after a same-route filter change cannot notify the replacement view", async ({ page, isMobile }) => {
  const task = await createTask(page, `Filtered ${randomUUID()}`);
  let releaseWrite!: () => void;
  const write = new Promise<void>(resolve => { releaseWrite = resolve; });
  let writing = false;
  await page.route(`**/api/tasks/${task.id}/complete`, async route => {
    writing = true;
    await write;
    await route.continue();
  });

  await page.goto("/#/more/all");
  await completeRow(page, task.id, isMobile);
  await expect.poll(() => writing).toBe(true);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const replacementQuery = `replacement-${randomUUID()}`;
  const replacementSearch = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/search" && url.searchParams.get("text") === replacementQuery;
  });
  await page.getByRole("textbox", { name: "Suchen" }).fill(replacementQuery);
  expect((await replacementSearch).ok()).toBe(true);
  await expect(page.locator(`[data-workitem-id="${task.id}"]`)).toHaveCount(0);
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);

  const completionRefresh = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/search" && url.searchParams.get("text") === replacementQuery;
  });
  releaseWrite();
  await expect.poll(async () =>
    (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status,
  ).toBe("done");
  expect((await completionRefresh).ok()).toBe(true);
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
});

test("Inbox row and detail share one completion notice", async ({ page }) => {
  const task = await createTask(page, `Detail ${randomUUID()}`, {
    needsClarification: true,
  });
  await page.goto("/#/inbox");
  const row = page.locator(`[data-workitem-id="${task.id}"]`);
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: task.title, exact: true }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await detail.getByRole("button", { name: /^Status / }).click();
  await detail.getByRole("button", { name: "Aufgabe abschließen", exact: true }).click();
  const notice = page.locator(".view-completion-notice");
  await expect(notice).toHaveText(`„${task.title}“ erledigt.`);
  await expect(notice).toHaveCount(1);
  await expect(notice).toBeInViewport();
});

test("a rejected Inbox completion keeps its row and never shows success", async ({ page, isMobile }) => {
  const task = await createTask(page, `Rejected ${randomUUID()}`, {
    needsClarification: true,
  });
  await page.route(`**/api/tasks/${task.id}/complete`, route =>
    route.fulfill({
      status: 503,
      json: { error: { code: "internal_error", message: "Write unavailable" } },
    }));
  await page.goto("/#/inbox");
  const row = page.locator(`[data-workitem-id="${task.id}"]`);
  await completeRow(page, task.id, isMobile);
  await expect(row).toBeVisible();
  await expect(row.getByRole("alert")).toBeVisible();
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("actionable");
});

test("committed Inbox completion with failed refresh keeps stale task rows inert with Retry", async ({ page, isMobile }) => {
  const task = await createTask(page, `Retry ${randomUUID()}`, {
    needsClarification: true,
  });
  let committed = false;
  let failRefresh = false;
  let writes = 0;
  await page.route(`**/api/tasks/${task.id}/complete`, async route => {
    writes++;
    const response = await route.fetch();
    committed = response.ok();
    await route.fulfill({ response });
  });
  await page.route("**/api/inbox?**", async route => {
    if (committed && failRefresh) await route.abort("failed");
    else await route.continue();
  });
  await page.clock.install();
  await page.goto("/#/inbox");
  const source = page.locator(`[data-workitem-id="${task.id}"]`);
  await expect(source).toBeVisible();
  failRefresh = true;
  await completeRow(page, task.id, isMobile);
  await expect(source.getByRole("status")).toHaveText(`„${task.title}“ erledigt.`);
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
  await page.clock.runFor(3_000);
  await expect(page.locator(".inbox-page > .error-state")).toBeVisible();
  await expect(source.locator("xpath=ancestor::div[@inert]")).toHaveCount(1);
  expect(writes).toBe(1);

  failRefresh = false;
  await page.getByRole("button", { name: "Erneut versuchen", exact: true }).click();
  await expect(page.locator(`[data-workitem-id="${task.id}"]`)).toHaveCount(0);
  await expect(page.locator(".inbox-page > .error-state")).toHaveCount(0);
  expect(writes).toBe(1);
});

test("a recurring task confirms an occurrence rather than terminal completion", async ({ page, isMobile }) => {
  const task = await createTask(page, `Recurring ${randomUUID()}`, {
    repeatAfterDays: 7,
    allowedDeviationDays: 0,
    scheduledDate: new Date().toISOString().slice(0, 10),
  });
  await page.clock.install();
  await page.goto("/#/more/all");
  await completeRow(page, task.id, isMobile);
  const source = page.locator(`[data-workitem-id="${task.id}"]`).first();
  await expect(source.locator(".task-row-title")).toHaveClass(/done/);
  await expect(source.getByRole("status")).toHaveText(`Durchgang von „${task.title}“ erledigt.`);
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("actionable");
});

test("Review detail completion confirms in its initiating view", async ({ page }) => {
  const task = await createTask(page, `Review ${randomUUID()}`, {
    size: "XL",
  });
  await page.goto("/#/more/review");
  const card = page.locator(".review-item").filter({ hasText: task.title });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Details öffnen", exact: true }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await detail.getByRole("button", { name: /^Status / }).click();
  await detail.getByRole("button", { name: "Aufgabe abschließen", exact: true }).click();
  await expect(page.locator(".view-completion-notice")).toHaveText(`„${task.title}“ erledigt.`);
  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("done");
  await expect(card).toHaveCount(0);
});

test("Review cancellation confirms its own action after the card disappears", async ({ page }) => {
  const task = await createTask(page, `Cancel ${randomUUID()}`, { size: "XL" });
  await page.goto("/#/more/review");
  const card = page.locator(".review-item").filter({ hasText: task.title });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Verwerfen", exact: true }).click();
  await expect(page.locator(".view-completion-notice")).toHaveText(`„${task.title}“ verworfen.`);
  await expect(card).toHaveCount(0);
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("cancelled");
});

for (const { from, to, button, message } of [
  { from: "actionable", to: "someday", button: "Später", message: "auf Später gesetzt." },
  { from: "someday", to: "actionable", button: "Machbar", message: "als machbar markiert." },
] as const) {
test(`a ${from} to ${to} detail transition confirms in its initiating view`, async ({ page }) => {
  let task = await createTask(page, `Status ${randomUUID()}`);
  if (from !== "actionable") {
    const response = await page.request.patch(`/api/tasks/${task.id}`, {
      data: { status: from, expectedRevision: task.revision },
    });
    expect(response.ok()).toBe(true);
    task = await response.json() as Task;
  }
  await page.goto("/#/more/all");
  const row = page.locator(`[data-workitem-id="${task.id}"]`).first();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: task.title }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await detail.getByRole("button", { name: /^Status / }).click();
  await detail.getByRole("button", { name: button, exact: true }).click();
  await expect(page.locator(".view-completion-notice")).toHaveText(`„${task.title}“ ${message}`);
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe(to);
});
}

test("reopening a completed row announces reopening, not an undo", async ({ page, isMobile }) => {
  const task = await createTask(page, `Reopen ${randomUUID()}`);
  const response = await page.request.post(`/api/tasks/${task.id}/complete`, { data: { expectedRevision: task.revision } });
  expect(response.ok()).toBe(true);
  await page.goto("/#/more/all");
  const row = page.locator(`[data-workitem-id="${task.id}"]`).first();
  await expect(row).toBeVisible();
  if (isMobile) {
    await row.getByRole("button", { name: task.title, exact: true }).click();
    const detail = page.getByRole("dialog", { name: "Details", exact: true });
    await detail.getByRole("button", { name: /^Status / }).click();
    await detail.getByRole("button", { name: "Machbar", exact: true }).click();
  } else {
    await row.getByRole("button", { name: "Wieder öffnen", exact: true }).focus();
    await page.keyboard.press("Space");
  }
  await expect(page.locator(".view-completion-notice")).toHaveText(`„${task.title}“ wieder geöffnet.`);
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("actionable");
});

test("a rejected status write never confirms, and a committed status survives failed refresh", async ({ page }) => {
  const task = await createTask(page, `Status retry ${randomUUID()}`, { size: "XL" });
  let reject = true;
  let committed = false;
  let patches = 0;
  let releaseProjects!: () => void;
  const projectsReady = new Promise<void>(resolve => { releaseProjects = resolve; });
  let holdProjects = true;
  await page.route("**/api/projects", async route => {
    if (holdProjects) await projectsReady;
    await route.continue();
  });
  await page.route(`**/api/tasks/${task.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    patches++;
    if (reject) return route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Unavailable" } } });
    const response = await route.fetch();
    committed = response.ok();
    await route.fulfill({ response });
  });
  await page.route("**/api/review", route => committed ? route.abort("failed") : route.continue());
  await page.goto("/#/more/review");
  const card = page.locator(".review-item").filter({ hasText: task.title });
  await expect(card).toBeVisible();
  const someday = card.getByRole("button", { name: "Für Später behalten", exact: true });
  await expect(someday).toBeDisabled();
  expect(patches).toBe(0);
  holdProjects = false;
  releaseProjects();
  await expect(someday).toBeEnabled();
  await someday.click();
  await expect.poll(() => patches).toBe(1);
  await expect(card.getByRole("alert")).toBeVisible();
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
  reject = false;
  await someday.click();
  await expect.poll(() => patches).toBe(2);
  await expect(page.locator(".view-completion-notice")).toHaveText(`„${task.title}“ auf Später gesetzt.`);
  await expect(page.locator(".error-state")).toBeVisible();
});

test("a Review status write cannot announce in a replacement view", async ({ page }) => {
  const task = await createTask(page, `Retired status ${randomUUID()}`, { size: "XL" });
  let release!: () => void;
  const write = new Promise<void>(resolve => { release = resolve; });
  let writing = false;
  await page.route(`**/api/tasks/${task.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    writing = true;
    await write;
    await route.continue();
  });
  await page.goto("/#/more/review");
  const card = page.locator(".review-item").filter({ hasText: task.title });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Für Später behalten", exact: true }).click();
  await expect.poll(() => writing).toBe(true);
  await page.goto("/#/more/all");
  await expect(page.locator(`[data-workitem-id="${task.id}"]`).first()).toBeVisible();
  release();
  await expect.poll(async () =>
    (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status,
  ).toBe("someday");
  await expect(page.locator(".view-completion-notice")).toHaveCount(0);
});
