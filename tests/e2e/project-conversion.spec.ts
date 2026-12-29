import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

const memberIds = new WeakMap<Page, number>();
const memberNames = new WeakMap<Page, string>();

async function openProjectsAfterIdentitySettles(page: Page) {
  await page.goto("/#/more");
  const memberOption = page.getByRole("option").filter({
    hasText: memberNames.get(page)!,
  });
  await expect(memberOption).toHaveAttribute("aria-selected", "true");

  const projectsRead = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/projects" &&
    response.request().method() === "GET",
  );
  const tasksRead = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/search" &&
    response.request().method() === "GET",
  );
  await page.goto("/#/projects");
  const [projectsResponse, tasksResponse] = await Promise.all([projectsRead, tasksRead]);
  expect(projectsResponse.ok()).toBe(true);
  expect(tasksResponse.ok()).toBe(true);
  await expect(page.getByRole("heading", { name: "Vorhaben" })).toBeVisible();
}

async function completeTaskRow(page: Page, taskId: number, mobile: boolean) {
  const row = page.locator(`[data-workitem-id="${taskId}"]`).first();
  await expect(row).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  if (!mobile) {
    await row.locator(".task-row-checkbox").first().click();
    return;
  }
  const bounds = await row.locator(".task-row-content").first().boundingBox();
  expect(bounds).not.toBeNull();
  const x = bounds!.x + 50;
  const y = bounds!.y + bounds!.height / 2;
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

async function openTaskStatusRail(page: Page, row: ReturnType<Page["locator"]>, mobile: boolean) {
  const content = row.locator(".task-row-content");
  const bounds = await content.boundingBox();
  expect(bounds).not.toBeNull();
  const x = bounds!.x + 50;
  const y = bounds!.y + bounds!.height / 2;
  if (mobile) {
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (const distance of [35, 70, 105, 145]) {
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x + distance, y }],
      });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 145, y, { steps: 6 });
    await page.mouse.up();
  }
  await expect(row.getByRole("group", { name: "Status" })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  const memberName = `Conversion ${randomUUID()}`;
  const member = await (await page.request.post("/api/members", {
    data: { name: memberName },
  })).json();
  memberIds.set(page, member.id);
  memberNames.set(page, memberName);
  await page.addInitScript(id => {
    localStorage.setItem("machbar:identity-member-id", String(id));
    localStorage.setItem("machbar:locale", "de");
    sessionStorage.setItem("machbar:today-scope", "mine");
  }, member.id);
});

test("keeps a completed Later row inert across a scope switch until its read succeeds", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const response = await page.request.post("/api/tasks", {
    data: { title: `Scope completion ${marker}`, status: "someday" },
  });
  expect(response.status()).toBe(201);
  const task = await response.json();
  await openProjectsAfterIdentitySettles(page);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  const row = page.locator(`[data-workitem-id="${task.id}"]`).first();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let readStarted!: () => void;
  const read = new Promise<void>(resolve => { readStarted = resolve; });
  await page.route("**/api/search?includeTerminal=true&compact=true", async route => {
    readStarted();
    await held;
    await route.continue();
  });
  try {
    await completeTaskRow(page, task.id, isMobile);
    await expect(row.locator(".task-row-state-done")).toBeVisible();
    await page.getByRole("button", { name: "Projekte aller Personen anzeigen" }).click();
    await expect(row.locator(".task-row-state-done")).toBeVisible();
    await expect(row.locator(".task-row-checkbox").first()).toBeDisabled();
    await read;
    await expect(row.locator(".task-row-checkbox").first()).toBeDisabled();
    release();
    await expect(row).toHaveCount(0);
    expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("done");
  } finally {
    release();
    await page.unroute("**/api/search?includeTerminal=true&compact=true");
  }
});

for (const delayed of ["projects", "tasks"] as const) {
  test(`keeps Later open when a delayed ${delayed} read completes`, async ({ page }) => {
    const marker = randomUUID();
    const task = await (await page.request.post("/api/tasks", {
      data: { title: `Partial task ${marker}`, status: "someday" },
    })).json();
    const project = await (await page.request.post("/api/projects", {
      data: { title: `Partial project ${marker}` },
    })).json();
    await page.goto("/#/more");
    await expect(page.getByRole("option").filter({ hasText: memberNames.get(page)! })).toHaveAttribute("aria-selected", "true");
    const pattern = delayed === "projects" ? "**/api/projects" : "**/api/search?includeTerminal=true&compact=true";
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(pattern, async route => { await held; await route.continue(); });
    try {
      await page.goto("/#/projects");
      const section = page.locator('[data-project-section="later"]');
      await expect(page.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
      await expect(page.getByText(delayed === "projects" ? task.title : project.title)).toBeAttached();
      await expect(section).not.toHaveAttribute("open");
      await section.locator("summary").click();
      await expect(section).toHaveAttribute("open");
      release();
      await expect(page.getByRole("heading", { name: /Später \(\d+\)/ })).toBeVisible();
      await expect(section).toHaveAttribute("open");
    } finally {
      release();
      await page.unroute(pattern);
    }
  });
}

test("promotes a searched task when the project read fails and recovers", async ({ page }) => {
  const marker = randomUUID();
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Unrelated title ${randomUUID()}` },
  })).json();
  const task = await (await page.request.post("/api/tasks", {
    data: { title: `Search task ${marker}`, projectId: project.id, status: "someday" },
  })).json();
  await page.goto("/#/more");
  await expect(page.getByRole("option").filter({ hasText: memberNames.get(page)! })).toHaveAttribute("aria-selected", "true");
  await page.route("**/api/projects", route => route.fulfill({ status: 503, body: "Unavailable" }));
  await page.goto("/#/projects");
  await expect(page.getByRole("heading", { name: "Später (Bestand unvollständig)" })).toBeVisible();
  await expect(page.getByText(task.title)).toHaveCount(0);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByText(task.title)).toBeVisible();
  await page.unroute("**/api/projects");
  await page.getByRole("button", { name: "Erneut versuchen" }).first().click();
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  await expect(page.getByText(task.title)).toBeVisible();
});

for (const action of ["complete", "cancel"] as const) {
  test(`detail ${action} owns exactly one child-policy prompt`, async ({ page }) => {
    const marker = randomUUID();
    const parent = await (await page.request.post("/api/tasks", {
      data: { title: `Detail parent ${marker}`, status: "someday" },
    })).json();
    const child = await (await page.request.post(`/api/tasks/${parent.id}/children`, {
      data: { title: `Hidden child ${randomUUID()}`, status: "actionable" },
    })).json();
    await openProjectsAfterIdentitySettles(page);
    await page.getByLabel("Suchen").fill(marker);
    await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
    await page.locator(`[data-workitem-id="${parent.id}"] .task-row-main`).first().click();
    const detail = page.getByRole("dialog", { name: "Details", exact: true });
    const begin = async () => {
      await detail.getByRole("button", { name: /^Status / }).click();
      await detail.getByRole("button", { name: action === "complete" ? "Aufgabe abschließen" : "Verwerfen", exact: true }).click();
    };
    const prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
    let writes = 0;
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === `/api/tasks/${parent.id}/${action}`) writes += 1;
    });
    await begin();
    await expect(page.locator("#child-policy-title")).toHaveCount(1);
    await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
    expect(writes).toBe(0);
    await begin();
    await expect(page.locator("#child-policy-title")).toHaveCount(1);
    const mutation = page.waitForResponse(response => response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/tasks/${parent.id}/${action}`);
    await prompt.getByRole("button", {
      name: action === "complete" ? /Nur diese Aufgabe erledigen/ : /Nur diese Aufgabe verwerfen/,
    }).click();
    expect((await mutation).ok()).toBe(true);
    expect(writes).toBe(1);
    expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");
  });
}

test("does not revive a removed Later row's decision after another arrival", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const parent = await (await page.request.post("/api/tasks", {
    data: { title: `Removed parent ${marker}`, status: "someday" },
  })).json();
  await page.request.post(`/api/tasks/${parent.id}/children`, {
    data: { title: `Open child ${randomUUID()}`, status: "actionable" },
  });
  await openProjectsAfterIdentitySettles(page);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  let writes = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/tasks/${parent.id}/complete`) writes += 1;
  });
  await completeTaskRow(page, parent.id, isMobile);
  await expect(page.locator("#child-policy-title")).toHaveCount(1);
  const fresh = await (await page.request.get(`/api/tasks/${parent.id}`)).json();
  const update = await page.request.patch(`/api/tasks/${parent.id}`, {
    data: { status: "actionable", expectedRevision: fresh.revision },
  });
  expect(update.ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(`[data-workitem-id="${parent.id}"]`)).toHaveCount(0);
  await expect(page.locator("#child-policy-title")).toHaveCount(0);
  const replacement = await (await page.request.post("/api/tasks", {
    data: { title: `New task ${marker}`, status: "someday" },
  })).json();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(`[data-workitem-id="${replacement.id}"]`)).toBeAttached();
  await expect(page.locator("#child-policy-title")).toHaveCount(0);
  expect(writes).toBe(0);
});

test("converts from project actions, replaces history, and keeps stale project errors specific", async ({ page }) => {
  const response = await page.request.post("/api/projects", {
    data: { title: `Convert ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const project = await response.json();

  await openProjectsAfterIdentitySettles(page);
  await page.goto(`/#/projects/${project.id}`);
  await expect(page.getByRole("heading", { name: project.title })).toBeVisible();
  await page.getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
  const actions = page.getByRole("dialog", { name: "Weitere Aktionen" });
  await actions.getByRole("button", { name: "Zur Aufgabe machen", exact: true }).click();

  const conversion = page.getByRole("dialog", { name: "Projekt zur Aufgabe machen" });
  await expect(conversion).toBeVisible();
  await conversion.getByRole("button", { name: "Zur Aufgabe machen", exact: true }).click();

  await expect(page).toHaveURL(new RegExp(`#\\/tasks\\/${project.id}$`));
  const taskDetails = page.getByRole("dialog", { name: "Details" });
  await expect(taskDetails).toBeVisible();
  await expect(taskDetails.getByRole("heading", { name: project.title })).toBeVisible();
  await expect(page.getByText("Projekt nicht gefunden")).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL(/#\/projects$/);
  await expect(page.getByRole("heading", { name: "Vorhaben" })).toBeVisible();
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#\\/tasks\\/${project.id}$`));
  await expect(page.getByRole("dialog", { name: "Details" })).toBeVisible();

  await page.goto(`/#/projects/${project.id}`);
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("heading", { name: project.title })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Projekt zur Aufgabe machen" })).toHaveCount(0);
});

test("groups deferred projects and standalone tasks in Later and removes a reactivated task", async ({ page }) => {
  const marker = randomUUID();
  const projectResponse = await page.request.post("/api/projects", {
    data: { title: `Deferred plan ${marker}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const childResponse = await page.request.post("/api/projects", {
    data: { title: `Nested plan ${marker}`, parentId: project.id },
  });
  expect(childResponse.status()).toBe(201);
  const child = await childResponse.json();
  const taskResponse = await page.request.post("/api/tasks", {
    data: { title: `Deferred task ${marker}`, status: "someday" },
  });
  expect(taskResponse.status()).toBe(201);
  const task = await taskResponse.json();

  await openProjectsAfterIdentitySettles(page);
  const search = page.getByLabel("Suchen");
  await search.fill(marker);
  await expect(search).toHaveValue(marker);
  const later = page.getByRole("heading", { name: "Später (2)" });
  await expect(later).toBeVisible();
  await expect(page.getByRole("heading", { name: "Projekte (1)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Einzelaufgaben (1)" })).toBeVisible();
  await expect(page.getByText(project.title)).toBeVisible();
  await expect(page.getByText(child.title)).toHaveCount(0);
  await page.locator(`[data-workitem-id="${project.id}"]`)
    .getByRole("button", { name: project.title })
    .click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByText(child.title)).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Vorhaben" })).toBeVisible();
  await page.getByLabel("Suchen").fill(marker);

  const row = page.locator(`[data-workitem-id="${task.id}"]`);
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: task.title }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await detail.getByRole("button", { name: /^Status / }).click();
  await detail.getByRole("button", { name: "Machbar", exact: true }).click();
  await expect.poll(async () =>
    (await (await page.request.get(`/api/tasks/${task.id}`)).json()).status,
  ).toBe("actionable");

  await expect(detail.getByRole("button", { name: "Status Machbar", exact: true })).toBeEnabled();
  await detail.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(detail).toHaveCount(0);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.getByText(project.title)).toBeVisible();
});

test("lists a deferred project beneath a deferred task separately and preserves filtered access", async ({ page }) => {
  const marker = randomUUID();
  const rootResponse = await page.request.post("/api/tasks", {
    data: { title: `Deferred root ${marker}`, status: "someday" },
  });
  expect(rootResponse.status()).toBe(201);
  const root = await rootResponse.json();
  const childResponse = await page.request.post(`/api/tasks/${root.id}/children`, {
    data: { title: `Nested project ${marker}`, status: "actionable" },
  });
  expect(childResponse.status()).toBe(201);
  const child = await childResponse.json();
  const stepResponse = await page.request.post(`/api/tasks/${child.id}/children`, {
    data: { title: "Nested project first step", status: "actionable" },
  });
  expect(stepResponse.status()).toBe(201);
  const conversionResponse = await page.request.post(
    `/api/tasks/${child.id}/convert-to-story`,
    { data: { status: "backlog", expectedRevision: child.revision } },
  );
  expect(conversionResponse.status()).toBe(201);
  const project = await conversionResponse.json();
  expect(project.parentId).toBe(root.id);

  await openProjectsAfterIdentitySettles(page);
  const search = page.getByLabel("Suchen");
  await search.fill(marker);
  await expect(search).toHaveValue(marker);
  await expect(page.getByRole("heading", { name: "Später (2)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Projekte (1)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Einzelaufgaben (1)" })).toBeVisible();
  await expect(page.getByText(project.title)).toBeVisible();
  await expect(page.getByText(root.title)).toBeVisible();

  let taskReads = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/search") taskReads += 1;
  });
  await page.getByRole("button", { name: "Projekte aller Personen anzeigen" }).click();
  await expect(page.getByText(project.title)).toBeVisible();
  await expect(page.getByText(root.title)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Später (2)" })).toBeVisible();
  expect(taskReads).toBe(0);

  const rootRow = page.locator(`[data-workitem-id="${root.id}"]`);
  await rootRow.getByRole("button", { name: new RegExp(root.title) }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  const childProject = detail.getByRole("button", { name: new RegExp(project.title) });
  await expect(childProject).toBeVisible();
  await childProject.click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("heading", { name: project.title })).toBeVisible();
});

test("promotes a story across a filtered mixed-role intermediary", async ({ page }) => {
  const marker = randomUUID();
  const rootResponse = await page.request.post("/api/projects", {
    data: { title: `Needle ${marker} root` },
  });
  expect(rootResponse.status()).toBe(201);
  const root = await rootResponse.json();
  const taskResponse = await page.request.post("/api/tasks", {
    data: { title: `Bridge ${marker}`, projectId: root.id, status: "actionable" },
  });
  expect(taskResponse.status()).toBe(201);
  const task = await taskResponse.json();
  const childTaskResponse = await page.request.post(`/api/tasks/${task.id}/children`, {
    data: { title: `Needle ${marker} child`, status: "actionable" },
  });
  expect(childTaskResponse.status()).toBe(201);
  const childTask = await childTaskResponse.json();
  const stepResponse = await page.request.post(`/api/tasks/${childTask.id}/children`, {
    data: { title: "Existing step", status: "actionable" },
  });
  expect(stepResponse.status()).toBe(201);
  const childResponse = await page.request.post(`/api/tasks/${childTask.id}/convert-to-story`, {
    data: { status: "backlog", expectedRevision: childTask.revision },
  });
  expect(childResponse.status()).toBe(201);
  const child = await childResponse.json();

  await openProjectsAfterIdentitySettles(page);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Projekte (1)" })).toBeVisible();
  await expect(page.getByText(child.title)).toHaveCount(0);
  await page.getByLabel("Suchen").fill(`Needle ${marker}`);
  await expect(page.getByRole("heading", { name: "Projekte (2)" })).toBeVisible();
  await expect(page.getByText(child.title)).toBeVisible();
  await page.locator(`[data-workitem-id="${child.id}"]`)
    .getByRole("button", { name: child.title }).click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${child.id}$`));
  await expect(page.getByRole("heading", { name: child.title })).toBeVisible();
});

test("Later keyboard navigation spans grouped task outlines", async ({ page, isMobile }) => {
  test.skip(isMobile, "Keyboard shortcuts are exercised on desktop.");
  const marker = randomUUID();
  const firstTag = await (await page.request.post("/api/tags", {
    data: { name: `A ${marker}`, kind: "area" },
  })).json();
  const secondTag = await (await page.request.post("/api/tags", {
    data: { name: `B ${marker}`, kind: "area" },
  })).json();
  const parent = await (await page.request.post("/api/tasks", {
    data: { title: `Parent ${marker}`, status: "someday" },
  })).json();
  const child = await (await page.request.post(`/api/tasks/${parent.id}/children`, {
    data: { title: `Child ${marker}`, status: "actionable" },
  })).json();
  const other = await (await page.request.post("/api/tasks", {
    data: { title: `Other ${marker}`, status: "someday" },
  })).json();
  expect((await page.request.post(`/api/tasks/${parent.id}/tags`, { data: { tagId: firstTag.id } })).ok()).toBe(true);
  expect((await page.request.post(`/api/tasks/${other.id}/tags`, { data: { tagId: secondTag.id } })).ok()).toBe(true);

  await openProjectsAfterIdentitySettles(page);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (2)" })).toBeVisible();
  await page.getByRole("button", { name: /Gruppierung.*Keine/ }).click();
  await page.getByRole("group", { name: "Gruppieren nach" }).getByRole("button", { name: "Bereich" }).click();
  await page.getByRole("heading", { name: secondTag.name }).click();
  await page.getByLabel("Suchen").blur();
  const parentRow = page.locator(`[data-workitem-id="${parent.id}"]`);
  const childRow = page.locator(`[data-workitem-id="${child.id}"]`);
  const otherRow = page.locator(`[data-workitem-id="${other.id}"]`);
  await page.keyboard.press("j");
  await expect(parentRow.locator(".task-row-main").first()).toBeFocused();
  await page.keyboard.press("h");
  await expect(childRow).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(parentRow.locator(".task-row-main").first()).toBeFocused();
  await page.keyboard.press("l");
  await expect(childRow).toBeVisible();
  await page.keyboard.press("j");
  await expect(childRow.locator(".task-row-main")).toBeFocused();
  await page.getByRole("heading", { name: secondTag.name }).click();
  await page.keyboard.press("j");
  await expect(otherRow.locator(".task-row-main")).toBeFocused();
  await page.keyboard.press("k");
  await expect(childRow.locator(".task-row-main")).toBeFocused();
  await page.keyboard.press("m");
  await expect(page.getByRole("dialog", { name: "Details", exact: true })).toBeVisible();
});

test("a pending Later cancellation confirms after a background task read fails", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const response = await page.request.post("/api/tasks", {
    data: { title: `Pending cancellation ${marker}`, status: "someday" },
  });
  expect(response.status()).toBe(201);
  const task = await response.json();
  await openProjectsAfterIdentitySettles(page);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  const row = page.locator(`[data-workitem-id="${task.id}"]`).first();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const writeStarted = new Promise<void>(resolve => { started = resolve; });
  let writes = 0;
  let failRead = true;
  await page.route(`**/api/tasks/${task.id}/cancel`, async route => {
    writes += 1;
    started();
    await held;
    await route.continue();
  });
  await page.route("**/api/search?includeTerminal=true&compact=true", async route => {
    if (failRead) {
      await route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Task read unavailable" } } });
    } else {
      await route.continue();
    }
  });
  try {
    await openTaskStatusRail(page, row, isMobile);
    await row.getByRole("group", { name: "Status" })
      .getByRole("button", { name: "Verworfen", exact: true }).click();
    await writeStarted;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator('[data-project-section="later"] [inert]')).toHaveCount(1);
    release();
    await expect(page.locator(".view-completion-notice")).toHaveText(`„${task.title}“ verworfen.`);
    await expect(page.getByRole("alert")).toBeVisible();
    expect(writes).toBe(1);
    expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("cancelled");
    failRead = false;
    await page.getByRole("button", { name: "Erneut versuchen", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(row).toHaveCount(0);
    expect(writes).toBe(1);
  } finally {
    release();
    await page.unroute(`**/api/tasks/${task.id}/cancel`);
    await page.unroute("**/api/search?includeTerminal=true&compact=true");
  }
});

test("Later task actions confirm in-view and are disabled after a stale task read", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const response = await page.request.post("/api/tasks", {
    data: { title: `Deferred action ${marker}`, status: "someday" },
  });
  expect(response.status()).toBe(201);
  const task = await response.json();

  await openProjectsAfterIdentitySettles(page);
  const search = page.getByLabel("Suchen");
  await search.fill(marker);
  await expect(search).toHaveValue(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  const row = page.locator(`[data-workitem-id="${task.id}"]`);
  await row.getByRole("button", { name: task.title }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await detail.getByRole("button", { name: /^Status / }).click();
  await detail.getByRole("button", { name: "Machbar", exact: true }).click();
  await expect(page.locator(".view-completion-notice")).toHaveText(
    `„${task.title}“ als machbar markiert.`,
  );
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("actionable");
  await detail.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(detail).toHaveCount(0);

  const deferredResponse = await page.request.patch(`/api/tasks/${task.id}`, {
    data: { status: "someday", expectedRevision: 2 },
  });
  expect(deferredResponse.ok()).toBe(true);
  await openProjectsAfterIdentitySettles(page);
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  await expect(row).toBeVisible();

  let failedReads = 0;
  await page.route("**/api/search?includeTerminal=true&compact=true", async route => {
    failedReads += 1;
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "internal_error", message: "Task read unavailable" } }),
    });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => failedReads).toBeGreaterThan(0);
  await expect(page.getByRole("alert")).toBeVisible();
  const laterSection = page.locator('[data-project-section="later"]');
  await expect(laterSection.locator("[inert]")).toHaveCount(1);
  if (!isMobile) {
    await page.getByLabel("Suchen").blur();
    await page.keyboard.press("j");
    await expect(row.locator(".task-row-main").first()).not.toBeFocused();
    await row.locator(".task-row-checkbox").first().click({ force: true });
  }
  expect((await (await page.request.get(`/api/tasks/${task.id}`)).json()).status).toBe("someday");
});

test("grouped Later completion owns one child decision and preserves descendants on cancel", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const areaAResponse = await page.request.post("/api/tags", {
    data: { name: `Later area A ${marker}`, kind: "area" },
  });
  const areaBResponse = await page.request.post("/api/tags", {
    data: { name: `Later area B ${marker}`, kind: "area" },
  });
  expect(areaAResponse.status()).toBe(201);
  expect(areaBResponse.status()).toBe(201);
  const areaA = await areaAResponse.json();
  const areaB = await areaBResponse.json();
  const parentResponse = await page.request.post("/api/tasks", {
    data: { title: `Deferred parent ${marker}`, status: "someday" },
  });
  expect(parentResponse.status()).toBe(201);
  const parent = await parentResponse.json();
  const tagParent = await page.request.post(`/api/tasks/${parent.id}/tags`, {
    data: { tagId: areaA.id },
  });
  expect(tagParent.ok()).toBe(true);
  const childResponse = await page.request.post(`/api/tasks/${parent.id}/children`, {
    data: { title: `Open child ${marker}`, status: "actionable" },
  });
  expect(childResponse.status()).toBe(201);
  const child = await childResponse.json();
  const otherResponse = await page.request.post("/api/tasks", {
    data: { title: `Other deferred ${marker}`, status: "someday" },
  });
  expect(otherResponse.status()).toBe(201);
  const other = await otherResponse.json();
  const tagOther = await page.request.post(`/api/tasks/${other.id}/tags`, {
    data: { tagId: areaB.id },
  });
  expect(tagOther.ok()).toBe(true);

  await openProjectsAfterIdentitySettles(page);
  const search = page.getByLabel("Suchen");
  await search.fill(marker);
  await expect(search).toHaveValue(marker);
  await expect(page.getByRole("heading", { name: "Später (2)" })).toBeVisible();
  await page.getByRole("button", { name: /Gruppierung.*Keine/ }).click();
  await page.getByRole("group", { name: "Gruppieren nach" })
    .getByRole("button", { name: "Bereich", exact: true }).click();
  await expect(page.getByRole("heading", { name: areaA.name })).toBeVisible();
  await expect(page.getByRole("heading", { name: areaB.name })).toBeVisible();

  const parentRow = page.locator(`[data-workitem-id="${parent.id}"]`);
  let completeRequests = 0;
  page.on("request", request => {
    if (request.method() === "POST" &&
        new URL(request.url()).pathname === `/api/tasks/${parent.id}/complete`) {
      completeRequests += 1;
    }
  });
  await completeTaskRow(page, parent.id, isMobile);
  const prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toHaveCount(1);
  await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await expect(prompt).toHaveCount(0);
  expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status).toBe("someday");
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");
  expect(completeRequests).toBe(0);

  await completeTaskRow(page, parent.id, isMobile);
  await expect(prompt).toHaveCount(1);
  const completion = page.waitForResponse(response =>
    response.request().method() === "POST" &&
    new URL(response.url()).pathname === `/api/tasks/${parent.id}/complete`,
  );
  await prompt.getByRole("button", { name: /Nur diese Aufgabe erledigen/ }).click();
  expect((await completion).ok()).toBe(true);
  await expect(prompt).toHaveCount(0);
  await expect.poll(() => completeRequests).toBe(1);
  expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status).toBe("done");
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");
});

for (const filteredBy of ["search", "owner scope"] as const) {
  for (const action of ["complete", "cancel"] as const) {
    test(`${action} prompts for an open child hidden by ${filteredBy}`, async ({ page, isMobile }) => {
      const marker = randomUUID();
      const currentMemberId = memberIds.get(page)!;
      const otherMemberResponse = await page.request.post("/api/members", {
        data: { name: `Other owner ${marker}` },
      });
      expect(otherMemberResponse.status()).toBe(201);
      const otherMember = await otherMemberResponse.json();
      const parentResponse = await page.request.post("/api/tasks", {
        data: {
          title: `Deferred parent ${marker}`,
          status: "someday",
          ownerMemberId: currentMemberId,
          ownerInheritanceMode: "explicit",
        },
      });
      expect(parentResponse.status()).toBe(201);
      const parent = await parentResponse.json();
      const childResponse = await page.request.post(`/api/tasks/${parent.id}/children`, {
        data: {
          title: filteredBy === "search" ? `Hidden child ${randomUUID()}` : `Other-owned child ${marker}`,
          status: "actionable",
          ...(filteredBy === "owner scope"
            ? { ownerMemberId: otherMember.id, ownerInheritanceMode: "explicit" }
            : {}),
        },
      });
      expect(childResponse.status()).toBe(201);
      const child = await childResponse.json();

      await openProjectsAfterIdentitySettles(page);
      const search = page.getByLabel("Suchen");
      await search.fill(marker);
      await expect(search).toHaveValue(marker);
      const later = page.getByRole("heading", { name: "Später (1)" });
      await expect(later).toBeVisible();
      const laterSection = page.locator('[data-project-section="later"]');
      if (!(await laterSection.evaluate(element => (element as HTMLDetailsElement).open))) {
        await later.click();
      }
      const parentRow = page.locator(`[data-workitem-id="${parent.id}"]`).first();
      await expect(parentRow).toBeVisible();
      await expect(page.getByText(child.title)).toHaveCount(0);

      const beginAction = async () => {
        if (action === "complete") {
          await completeTaskRow(page, parent.id, isMobile);
          return;
        }
        await parentRow.getByRole("button", { name: parent.title }).click();
        const detail = page.getByRole("dialog", { name: "Details", exact: true });
        await detail.getByRole("button", { name: /^Status / }).click();
        await detail.getByRole("button", { name: "Verwerfen", exact: true }).click();
      };

      await beginAction();
      let prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
      await expect(prompt).toHaveCount(1);
      await expect(page.locator("#child-policy-title")).toHaveCount(1);
      await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
      await expect(prompt).toHaveCount(0);
      if (action === "cancel") {
        await page.getByRole("button", { name: "Schließen", exact: true }).click();
      }
      expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status).toBe("someday");
      expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");

      await beginAction();
      prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
      await expect(prompt).toHaveCount(1);
      await expect(page.locator("#child-policy-title")).toHaveCount(1);
      const mutationPath = `/api/tasks/${parent.id}/${action === "complete" ? "complete" : "cancel"}`;
      const mutation = page.waitForResponse(response =>
        response.request().method() === "POST" && new URL(response.url()).pathname === mutationPath,
      );
      await prompt.getByRole("button", {
        name: action === "complete" ? /Nur diese Aufgabe erledigen/ : /Nur diese Aufgabe verwerfen/,
      }).click();
      expect((await mutation).ok()).toBe(true);
      await expect(prompt).toHaveCount(0);
      expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status)
        .toBe(action === "complete" ? "done" : "cancelled");
      expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");
    });
  }
}

test("the Later row status rail prompts before cancelling a filtered parent", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const parentResponse = await page.request.post("/api/tasks", {
    data: { title: `Deferred rail parent ${marker}`, status: "someday" },
  });
  expect(parentResponse.status()).toBe(201);
  const parent = await parentResponse.json();
  const childResponse = await page.request.post(`/api/tasks/${parent.id}/children`, {
    data: { title: `Hidden rail child ${randomUUID()}`, status: "actionable" },
  });
  expect(childResponse.status()).toBe(201);
  const child = await childResponse.json();

  await openProjectsAfterIdentitySettles(page);
  const search = page.getByLabel("Suchen");
  await search.fill(marker);
  await expect(search).toHaveValue(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  await expect(page.getByText(child.title)).toHaveCount(0);

  const row = page.locator(`[data-workitem-id="${parent.id}"]`).first();
  await expect(row).toBeVisible();
  let cancelRequests = 0;
  page.on("request", request => {
    if (request.method() === "POST" &&
        new URL(request.url()).pathname === `/api/tasks/${parent.id}/cancel`) {
      cancelRequests += 1;
    }
  });
  const cancelFromRow = async () => {
    await openTaskStatusRail(page, row, isMobile);
    await row.getByRole("group", { name: "Status" })
      .getByRole("button", { name: "Verworfen", exact: true }).click();
  };
  await cancelFromRow();
  let prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toHaveCount(1);
  await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await expect(prompt).toHaveCount(0);
  expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status).toBe("someday");
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");
  expect(cancelRequests).toBe(0);

  await cancelFromRow();
  prompt = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben." });
  await expect(prompt).toHaveCount(1);
  const mutation = page.waitForResponse(response =>
    response.request().method() === "POST" &&
    new URL(response.url()).pathname === `/api/tasks/${parent.id}/cancel`,
  );
  await prompt.getByRole("button", { name: /Nur diese Aufgabe verwerfen/ }).click();
  expect((await mutation).ok()).toBe(true);
  await expect(prompt).toHaveCount(0);
  await expect.poll(() => cancelRequests).toBe(1);
  expect((await (await page.request.get(`/api/tasks/${parent.id}`)).json()).status).toBe("cancelled");
  expect((await (await page.request.get(`/api/tasks/${child.id}`)).json()).status).toBe("actionable");
});
