import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

const memberIds = new WeakMap<Page, number>();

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

test.beforeEach(async ({ page }) => {
  const member = await (await page.request.post("/api/members", {
    data: { name: `Conversion ${randomUUID()}` },
  })).json();
  memberIds.set(page, member.id);
  await page.addInitScript(id => {
    localStorage.setItem("machbar:identity-member-id", String(id));
    localStorage.setItem("machbar:locale", "de");
    sessionStorage.setItem("machbar:today-scope", "mine");
  }, member.id);
});

test("converts from project actions, replaces history, and keeps stale project errors specific", async ({ page }) => {
  const response = await page.request.post("/api/projects", {
    data: { title: `Convert ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const project = await response.json();

  await page.goto("/#/projects");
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

  await page.goto("/#/projects");
  await page.getByLabel("Suchen").fill(marker);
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

  await page.goto("/#/projects");
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (2)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Projekte (1)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Einzelaufgaben (1)" })).toBeVisible();
  await expect(page.getByText(project.title)).toBeVisible();
  await expect(page.getByText(root.title)).toBeVisible();

  await page.getByRole("button", { name: "Projekte aller Personen anzeigen" }).click();
  await expect(page.getByText(project.title)).toBeVisible();
  await expect(page.getByText(root.title)).toBeVisible();

  const rootRow = page.locator(`[data-workitem-id="${root.id}"]`);
  await rootRow.getByRole("button", { name: new RegExp(root.title) }).click();
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  const childProject = detail.getByRole("button", { name: new RegExp(project.title) });
  await expect(childProject).toBeVisible();
  await childProject.click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("heading", { name: project.title })).toBeVisible();
});

test("Later task actions confirm in-view and are disabled after a stale task read", async ({ page, isMobile }) => {
  const marker = randomUUID();
  const response = await page.request.post("/api/tasks", {
    data: { title: `Deferred action ${marker}`, status: "someday" },
  });
  expect(response.status()).toBe(201);
  const task = await response.json();

  await page.goto("/#/projects");
  await page.getByLabel("Suchen").fill(marker);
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
  await page.reload();
  await page.getByLabel("Suchen").fill(marker);
  await expect(page.getByRole("heading", { name: "Später (1)" })).toBeVisible();
  await expect(row).toBeVisible();

  let failedReads = 0;
  await page.route("**/api/search?includeTerminal=true", async route => {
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
  if (!isMobile) await row.locator(".task-row-checkbox").first().click({ force: true });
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

  await page.goto("/#/projects");
  await page.getByLabel("Suchen").fill(marker);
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

      await page.goto("/#/projects");
      if (filteredBy === "search") await page.getByLabel("Suchen").fill(marker);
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
