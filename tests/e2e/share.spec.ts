import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

test.use({ viewport: { width: 360, height: 740 } });

async function createReference(
  page: Page,
  title: string,
  projectId: number | null,
  parentTaskId: number | null,
  actorHeaders: Record<string, string>,
) {
  const response = await page.request.post("/api/tasks", {
    headers: actorHeaders,
    data: { title, kind: "reference", projectId, parentTaskId },
  });
  expect(response.status()).toBe(201);
  return response.json();
}

async function stageShare(
  page: Page,
  memberId: number,
  options: { title: string; url: string; text?: string; recentTargetIds?: number[]; filename?: string },
) {
  const id = `share-${randomUUID()}`;
  await page.addInitScript(({ identity, recentTargetIds }) => {
    localStorage.setItem("machbar:identity-member-id", String(identity));
    localStorage.setItem("machbar:locale", "de");
    localStorage.setItem(
      "machbar:recent-share-targets",
      JSON.stringify(recentTargetIds.map((targetId) => ({ kind: "task", id: targetId }))),
    );
  }, {
    identity: memberId,
    recentTargetIds: options.recentTargetIds ?? [],
  });
  await page.goto("/");
  await page.evaluate(
    async ({ shareId, title, url, text, filename }) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("machbar-share-targets", 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains("pending-shares")) {
            request.result.createObjectStore("pending-shares", { keyPath: "id" });
          }
        };
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction("pending-shares", "readwrite");
          transaction.objectStore("pending-shares").put({
            id: shareId,
            createdAt: new Date().toISOString(),
            title,
            text,
            url,
            files: filename ? [new File(["source"], filename, { type: "application/pdf" })] : [],
          });
          transaction.oncomplete = () => {
            database.close();
            resolve();
          };
          transaction.onerror = () => reject(transaction.error);
        };
        request.onerror = () => reject(request.error);
      }),
    { shareId: id, title: options.title, url: options.url, text: options.text ?? "", filename: options.filename },
  );
  await page.goto(`/?shareId=${id}#/share`);
}

test("Share persists an explicitly cleared calendar deadline despite title syntax", async ({ page, request }) => {
  const member = await (await request.post("/api/members", {
    data: { name: `Share cleared deadline ${randomUUID()}` },
  })).json();
  await stageShare(page, member.id, {
    title: `Deadline ${randomUUID()} !2027-01-01`,
    text: "21. September 2026 • 15:00\nhttps://calendar.app.google/birthday",
    url: "",
  });
  await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
  const deadline = page.getByLabel("Fällig");
  await expect(deadline).toHaveValue("21.09.2026");
  await deadline.clear();
  await deadline.press("Tab");
  await expect(page.getByRole("button", { name: "Inbox", exact: true })).toHaveAttribute("aria-pressed", "true");
  const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Erstellen", exact: true }).click();
  const response = await write;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  try {
    expect(await (await page.request.get(`/api/tasks/${saved.id}`)).json()).toMatchObject({
      dueDate: null, status: "captured", needsClarification: true,
    });
  } finally {
    await page.request.delete(`/api/tasks/${saved.id}`);
  }
});

test("Share manual task keeps an explicit readiness choice across intents", async ({ page, request }) => {
  const member = await (await request.post("/api/members", {
    data: { name: `Share readiness ${randomUUID()}` },
  })).json();
  const title = `Share task ${randomUUID()}`;
  await stageShare(page, member.id, { title, url: "" });
  await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
  const active = page.getByRole("button", { name: "Aktiv", exact: true });
  await expect(page.getByRole("button", { name: "Inbox", exact: true })).toHaveAttribute("aria-pressed", "true");
  await active.click();
  await page.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
  await expect(active).toHaveAttribute("aria-pressed", "true");
  const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Erstellen", exact: true }).click();
  const response = await write;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  try {
    expect(await (await page.request.get(`/api/tasks/${saved.id}`)).json()).toMatchObject({
      title, status: "actionable", needsClarification: false,
    });
  } finally {
    await page.request.delete(`/api/tasks/${saved.id}`);
  }
});

test("Share manual task can select an exact searchable project destination", async ({ page, request }) => {
  const member = await (await request.post("/api/members", {
    data: { name: `Share project ${randomUUID()}` },
  })).json();
  const parent = await (await request.post("/api/projects", {
    data: { title: `Share root ${randomUUID()}` },
  })).json();
  const project = await (await request.post("/api/projects", {
    data: { title: "Plan", parentId: parent.id },
  })).json();
  const title = `Shared task ${randomUUID()}`;
  await stageShare(page, member.id, { title, url: "" });

  await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
  await page.getByRole("button", { name: "+ Projekt" }).click();
  const search = page.getByRole("searchbox", { name: "Projekte suchen" });
  await search.fill(parent.title);
  await page.getByRole("button", { name: `${project.title} ${parent.title}` }).click();
  await expect(page.locator(".capture-destination")).toContainText(`${parent.title} › ${project.title}`);

  const created = page.waitForResponse(response =>
    response.url().endsWith("/api/tasks") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Erstellen", exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  try {
    expect(await (await page.request.get(`/api/tasks/${saved.id}`)).json()).toMatchObject({
      title,
      projectId: project.id,
    });
  } finally {
    expect((await page.request.delete(`/api/tasks/${saved.id}`)).ok()).toBe(true);
  }
});

for (const mode of ["quick-task", "share-task", "share-note", "share-calendar"] as const) {
  test(`identity replacement retires a pending ${mode} upload`, async ({ page, request }) => {
    const original = await (await request.post("/api/members", {
      data: { name: `Original ${randomUUID()}` },
    })).json();
    const replacement = await (await request.post("/api/members", {
      data: { name: `Replacement ${randomUUID()}` },
    })).json();
    const title = `Retired capture ${randomUUID()}`;
    const target = await (await request.post("/api/tasks", {
      headers: { "x-machbar-actor-member-id": String(original.id) },
      data: { title: `Shared target ${randomUUID()}` },
    })).json();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const writes: string[] = [];
    page.on("request", req => {
      const path = new URL(req.url()).pathname;
      if ((req.method() === "POST" && (path === "/api/tasks" || path === `/api/tasks/${target.id}/notes`)) ||
          (req.method() === "PATCH" && path === `/api/tasks/${target.id}`)) writes.push(path);
    });
    await page.route("**/api/integrations/paperless/documents", async route => {
      started = true;
      await held;
      await route.fulfill({ json: { id: 501, title: "source", originalFileName: "source.pdf", mimeType: "application/pdf" } });
    });
    try {
      if (mode === "quick-task") {
        await page.addInitScript(id => {
          localStorage.setItem("machbar:identity-member-id", String(id));
          localStorage.setItem("machbar:locale", "de");
        }, original.id);
        await page.goto("/#/inbox");
        await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
        const dialog = page.getByRole("dialog").last();
        await dialog.locator("#capture-title").fill(title);
        await dialog.locator('input[type="file"][aria-label="Datei auswählen"]').setInputFiles({
          name: "source.pdf", mimeType: "application/pdf", buffer: Buffer.from("source"),
        });
        await dialog.getByRole("button", { name: "An Aufgabe anhängen" }).click();
        await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
      } else {
        await stageShare(page, original.id, {
          title, filename: "source.pdf",
          text: mode === "share-calendar" ? "21. September 2026 • 15:00\nhttps://calendar.app.google/birthday" : "",
          url: "",
        });
        if (mode === "share-task") {
          await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
          await page.getByRole("button", { name: "Erstellen", exact: true }).click();
        } else {
          await page.getByRole("button", { name: "An Notiz anhängen" }).click();
          await page.getByRole("button", { name: "Notizziel suchen …" }).click();
          await page.getByLabel("Notizziele durchsuchen").fill(target.title);
          await page.getByRole("button", { name: new RegExp(target.title) }).click();
          await page.getByRole("button", { name: "An Notizen anhängen" }).click();
        }
      }
      await expect.poll(() => started).toBe(true);
      const replacementRead = page.waitForResponse(response =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === (mode === "quick-task" ? "/api/inbox" : "/api/projects"),
      );
      await page.evaluate(id => {
        const key = "machbar:identity-member-id";
        localStorage.setItem(key, String(id));
        window.dispatchEvent(new StorageEvent("storage", { key, newValue: String(id), storageArea: localStorage }));
      }, replacement.id);
      await replacementRead;
      const response = page.waitForResponse(response => new URL(response.url()).pathname === "/api/integrations/paperless/documents" && response.request().method() === "POST");
      release();
      await (await response).finished();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(writes).toEqual([]);
      await expect(page.getByRole("button", { name: "Ziel öffnen" })).toHaveCount(0);
      const saved = await (await request.get(`/api/tasks/${target.id}`, {
        headers: { "x-machbar-actor-member-id": String(replacement.id) },
      })).json();
      expect(saved.notes ?? "").toBe("");
      expect(saved.dueDate).toBeNull();
    } finally {
      release();
      expect((await request.delete(`/api/tasks/${target.id}`, {
        headers: { "x-machbar-actor-member-id": String(original.id) },
      })).ok()).toBe(true);
    }
  });
}

test("Share keeps an edited source and its file after returning from review", async ({ page, request }) => {
  const member = await (await request.post("/api/members", {
    data: { name: `Review ${randomUUID()}` },
  })).json();
  const id = randomUUID();
  const submissions: string[] = [];
  await page.route("**/api/intake", async route => {
    submissions.push(route.request().postDataBuffer()!.toString("utf8"));
    await route.fulfill({ status: 201, json: { id } });
  });
  await page.route(`**/api/intake/${id}`, route => route.fulfill({ json: {
    id, status: "queued", revision: 1, draft: null, attachments: [],
    homeAssistant: { workerOnline: true }, paperlessAvailable: false,
  } }));
  await stageShare(page, member.id, { title: "Document", url: "https://example.test/document", filename: "source.pdf" });
  await page.getByRole("button", { name: "Anmerkung hinzufügen" }).click();
  await page.getByLabel("Notiz").fill("Keep this annotation");
  await page.getByRole("button", { name: "Speichern", exact: true }).click();
  await page.getByRole("button", { name: "Mit KI verarbeiten" }).click();
  const process = page.getByRole("button", { name: "Verarbeiten", exact: true });
  await process.click();
  await page.getByRole("button", { name: "Zurück zur Quelle" }).click();
  await expect(page.getByText("Keep this annotation")).toBeVisible();
  await expect(process).toBeFocused();
  expect(new URL(page.url()).search).toBe("");
  expect(submissions).toHaveLength(1);
  await process.click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1]).toContain("source.pdf");
  expect(submissions[1]).toContain("Keep this annotation");
});

test("English dark mode keeps recent Share and Quick Add controls reachable by keyboard", async ({ page, request }) => {
  const member = await (await request.post("/api/members", {
    data: { name: `Keyboard ${randomUUID()}` },
  })).json();
  const project = await (await request.post("/api/projects", {
    data: { title: `Keyboard project ${randomUUID()}` },
  })).json();
  await page.addInitScript(({ memberId, projectId }) => {
    localStorage.setItem("machbar:identity-member-id", String(memberId));
    localStorage.setItem("machbar:locale", "en");
    localStorage.setItem("machbar:theme", "dark");
    localStorage.setItem("machbar:recent-share-targets", JSON.stringify([{ kind: "project", id: projectId }]));
  }, { memberId: member.id, projectId: project.id });
  await page.goto("/?url=https%3A%2F%2Fexample.test%2Farticle#/share");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: new RegExp(project.title) }).press("Enter");
  const search = page.getByRole("button", { name: "Search destinations …" });
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(page.getByRole("searchbox")).toBeFocused();
  await page.setViewportSize({ width: 360, height: 320 });
  await expect(page.getByRole("button", { name: "Save as material" })).toBeInViewport({ ratio: 1 });
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Quick add" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Capture task" });
  const active = dialog.getByRole("button", { name: "Active", exact: true });
  await expect(dialog.getByRole("button", { name: "Inbox", exact: true })).toHaveAttribute("aria-pressed", "true");
  await active.press("Enter");
  await expect(active).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: "Text / AI" }).press("Enter");
  const source = dialog.getByRole("textbox", { name: "Text", exact: true });
  await source.fill("First line\nSecond line\n".repeat(60));
  await page.setViewportSize({ width: 640, height: 280 });
  await expect(source).toBeFocused();
  await expect(dialog.locator(".sheet-header .btn-primary")).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole("button", { name: "File material" })).toBeInViewport({ ratio: 1 });
});

test("keeps a task draft after a stale calendar conflict", async ({ page, request }, testInfo) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `Calendar share ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  const headers = { "x-machbar-actor-member-id": String(member.id) };
  const taskTitle = `Kalenderziel ${randomUUID()}`;
  const taskResponse = await request.post("/api/tasks", {
    headers,
    data: { title: taskTitle, dueDate: "2026-09-20" },
  });
  expect(taskResponse.status()).toBe(201);
  const task = await taskResponse.json();
  const taskIds = [task.id];
  try {
    await stageShare(page, member.id, {
      title: "Termin",
      text: "21. September 2026 • 15:00\nhttps://calendar.app.google/birthday",
      url: "",
    });
    await page.setViewportSize({ width: testInfo.project.name === "desktop-chrome" ? 1000 : 360, height: 320 });
    await page.getByRole("button", { name: "Inhalt bearbeiten" }).click();
    await page.getByLabel("Quelle").focus();
    await page.locator(".share-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
    const header = page.locator(".share-action-header");
    const cancel = header.getByRole("button", { name: "Abbrechen" });
    expect((await cancel.boundingBox())!.y + (await cancel.boundingBox())!.height).toBeLessThanOrEqual(320);
    await cancel.click();
    await expect(page.getByRole("button", { name: "Inhalt bearbeiten" })).toBeFocused();
    await page.getByRole("button", { name: "Anmerkung hinzufügen" }).click();
    await page.getByLabel("Notiz").fill("Zusätzliche Anmerkung");
    const save = header.getByRole("button", { name: "Speichern" });
    expect((await save.boundingBox())!.y + (await save.boundingBox())!.height).toBeLessThanOrEqual(320);
    await save.click();
    await expect(page.getByRole("button", { name: "Anmerkung bearbeiten" })).toBeFocused();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
    await page.getByLabel("Nur Titel reicht").fill("Mein Aufgabenentwurf");
    const notes = page.getByRole("textbox", { name: "Notizen" });
    await notes.press("ControlOrMeta+A");
    await page.keyboard.insertText("Eigene Notizen");
    await expect(notes).toHaveText("Eigene Notizen");
    await page.getByRole("button", { name: "An Notiz anhängen" }).click();
    await page.getByRole("button", { name: "Notizziel suchen …" }).click();
    await page.getByLabel("Notizziele durchsuchen").fill(taskTitle);
    await page.getByRole("button", { name: new RegExp(taskTitle) }).click();
    await page.getByRole("button", { name: "An Notizen anhängen" }).click();
    await expect(page.getByRole("button", { name: "Erstellen" })).toHaveCount(0);
    await page.setViewportSize({ width: testInfo.project.name === "desktop-chrome" ? 1000 : 360, height: 320 });
    const keep = header.getByRole("button", { name: "Bestehende Deadline behalten" });
    const useCalendar = header.getByRole("button", { name: "21.09.2026 übernehmen" });
    for (const action of [keep, useCalendar]) {
      const bounds = await action.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(320);
    }
    expect((await page.locator(".share-body").boundingBox())!.height).toBeGreaterThan(100);
    // Change the target after the conflict has captured the revision being confirmed.
    const update = await request.patch(`/api/tasks/${task.id}`, {
      headers, data: { title: "Kalenderziel geändert", expectedRevision: task.revision },
    });
    expect(update.status()).toBe(200);
    await useCalendar.click();
    await expect(page.getByRole("alert")).toContainText("auf einem anderen Gerät geändert");
    await expect(page.getByText("Zusätzliche Anmerkung")).toBeVisible();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.getByRole("button", { name: "Aufgabe erfassen" }).click();
    await expect(page.getByLabel("Nur Titel reicht")).toHaveValue("Mein Aufgabenentwurf");
    await expect(notes).toHaveText("Eigene Notizen");
    const created = page.waitForResponse(response =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/tasks",
    );
    await page.getByRole("button", { name: "Erstellen" }).click();
    const saved = await (await created).json();
    taskIds.push(saved.id);
    expect(saved.notes).toBe("Eigene Notizen\n\nZusätzliche Anmerkung");
    await expect(page.getByRole("button", { name: "Ziel öffnen" })).toBeVisible();
  } finally {
    for (const id of taskIds) {
      expect((await request.delete(`/api/tasks/${id}`, { headers })).ok()).toBe(true);
    }
  }
});

test("a recent nested destination files in two actions from arrival", async ({ page, request }) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `Recent share ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  const actorHeaders = { "x-machbar-actor-member-id": String(member.id) };
  const projectResponse = await request.post("/api/projects", {
    headers: actorHeaders,
    data: { title: `Recent project ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const parent = await createReference(page, "Parent", project.id, null, actorHeaders);
  const destination = await createReference(page, "Recent nested destination", project.id, parent.id, actorHeaders);
  const title = `Two tap share ${randomUUID()}`;
  await stageShare(page, member.id, { title, url: "https://example.test/two-taps", recentTargetIds: [destination.id] });

  await expect(page.getByRole("button", { name: "Als Material speichern" })).toHaveCount(0);
  await page.getByRole("button", { name: /Recent nested destination/ }).click();
  await page.getByRole("button", { name: "Als Material speichern" }).click();
  await page.getByRole("button", { name: "Ansehen" }).click();
  await expect(page).toHaveURL(/#\/tasks\/\d+$/);
  const savedId = Number(page.url().match(/#\/tasks\/(\d+)$/)?.[1]);
  const savedResponse = await request.get(`/api/tasks/${savedId}`, { headers: actorHeaders });
  expect(savedResponse.status()).toBe(200);
  const saved = await savedResponse.json();
  expect(saved.title).toBe(title);
  expect(saved.parentTaskId).toBe(destination.id);
  expect(saved.projectId).toBe(project.id);
});

test("a recent nested material destination fits the phone viewport and files exactly", async ({
  page,
  request,
}) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `Share ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  const actorHeaders = { "x-machbar-actor-member-id": String(member.id) };

  const projectResponse = await request.post("/api/projects", {
    headers: actorHeaders,
    data: { title: `Sommerurlaub ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const parent = await createReference(page, "Unterkunft", project.id, null, actorHeaders);
  const destination = await createReference(
    page,
    "Unterkunft B",
    project.id,
    parent.id,
    actorHeaders,
  );
  const secondRecent = await createReference(
    page,
    "Restaurant",
    project.id,
    null,
    actorHeaders,
  );
  const thirdRecent = await createReference(
    page,
    "Ausflug",
    project.id,
    null,
    actorHeaders,
  );
  const longTitle =
    "Eine sehr lange Überschrift für einen geteilten Reiseartikel ohne sichtbares Ende";

  if (test.info().project.name === "mobile-chrome") {
    await page.setViewportSize({ width: 360, height: 740 });
  }
  await stageShare(page, member.id, {
    title: longTitle,
    url: "https://example.test/article",
    recentTargetIds: [destination.id, secondRecent.id, thirdRecent.id],
  });

  await expect(page.getByRole("heading", { name: longTitle })).toBeVisible();
  expect(await page.evaluate(() => ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName ?? ""))).toBe(false);
  await expect(page.getByText("example.test", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Aufgabe erfassen" })).toBeVisible();
  await expect(page.getByRole("button", { name: "An Notiz anhängen" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mit KI verarbeiten" })).toBeVisible();
  await page.getByRole("button", { name: "An Notiz anhängen" }).click();
  await expect(page.getByRole("button", { name: "Notizziel suchen …" })).toBeVisible();
  await page.getByRole("button", { name: "Material ablegen" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /Unterkunft B/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Restaurant/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Ausflug/ })).toBeVisible();
  const recentGrid = page.locator(".share-recent-section .share-target-list");
  await expect(recentGrid).toHaveCSS("display", "grid");
  expect(
    (await recentGrid.evaluate((element) => getComputedStyle(element).gridTemplateColumns))
      .split(" "),
  ).toHaveLength(2);
  const saveButton = page.getByRole("button", { name: "Als Material speichern" });
  await expect(saveButton).toBeVisible();
  await expect(saveButton).toBeDisabled();
  await expect(page.getByRole("button", { name: "Ohne Projekt" })).toHaveCount(0);
  const saveBounds = await saveButton.boundingBox();
  expect(saveBounds).not.toBeNull();
  expect(saveBounds!.y + saveBounds!.height).toBeLessThanOrEqual(
    page.viewportSize()!.height,
  );
  await expect(page.getByLabel("Titel")).toBeHidden();
  await expect(page.getByLabel("Aufgaben und Projekte durchsuchen")).toBeHidden();

  await page.getByRole("button", { name: /Unterkunft B/ }).click();
  await expect(saveButton).toBeEnabled();
  await expect(page.locator(".share-current-destination")).toContainText(
    `${project.title} › Unterkunft › Unterkunft B`,
  );
  await page.getByRole("button", { name: "Ziel suchen …" }).click();
  const searchField = page.getByLabel("Aufgaben und Projekte durchsuchen");
  await searchField.fill("Unterkunft");
  await expect(searchField).toBeFocused();
  await page.setViewportSize({ width: 360, height: 420 });
  await page.locator(".share-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
  const visibleSave = await saveButton.boundingBox();
  expect(visibleSave).not.toBeNull();
  expect(visibleSave!.y).toBeGreaterThanOrEqual(0);
  expect(visibleSave!.y + visibleSave!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  await saveButton.click();
  await expect(page.getByRole("button", { name: "Ansehen" })).toBeVisible();

  await page.getByRole("button", { name: "Ansehen" }).click();
  await expect(page).toHaveURL(/#\/tasks\/\d+$/);
  const savedId = Number(page.url().match(/#\/tasks\/(\d+)$/)?.[1]);
  const savedResponse = await page.request.get(`/api/tasks/${savedId}`, {
    headers: actorHeaders,
  });
  expect(savedResponse.status()).toBe(200);
  const saved = await savedResponse.json();
  expect(saved.parentTaskId).toBe(destination.id);
  expect(saved.projectId).toBe(project.id);
});

test("appends a share after editing an annotation and searching a note target", async ({ page, request }) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `Share note ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  const actorHeaders = { "x-machbar-actor-member-id": String(member.id) };
  const taskResponse = await request.post("/api/tasks", {
    headers: actorHeaders,
    data: { title: `Notiz ${randomUUID()}` },
  });
  expect(taskResponse.status()).toBe(201);
  const task = await taskResponse.json();
  await stageShare(page, member.id, { title: "Notizquelle", url: "https://example.test/note" });

  await page.getByRole("button", { name: "Anmerkung hinzufügen" }).click();
  const annotation = page.getByLabel("Notiz");
  await annotation.fill("Eine Anmerkung für später");
  await expect(annotation).toBeFocused();
  await page.getByRole("button", { name: "Speichern", exact: true }).click();
  await page.getByRole("button", { name: "An Notiz anhängen" }).click();
  await page.getByRole("button", { name: "Notizziel suchen …" }).click();
  await page.getByLabel("Notizziele durchsuchen").fill(task.title);
  await page.getByRole("button", { name: new RegExp(task.title) }).click();
  const append = page.getByRole("button", { name: "An Notizen anhängen" });
  await expect(append).toBeEnabled();
  await page.setViewportSize({ width: 360, height: 420 });
  await page.locator(".share-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
  const bounds = await append.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(420);
  await append.click();
  await expect(page.getByRole("button", { name: "Ziel öffnen" })).toBeVisible();
  const savedResponse = await request.get(`/api/tasks/${task.id}`, { headers: actorHeaders });
  expect(savedResponse.status()).toBe(200);
  const saved = await savedResponse.json();
  expect(saved.notes).toContain("https://example.test/note");
  expect(saved.notes).toContain("Eine Anmerkung für später");
});

test("a deleted recent target never becomes a standalone material save", async ({
  page,
  request,
}) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `Stale share ${randomUUID()}` },
  });

  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  const actorHeaders = { "x-machbar-actor-member-id": String(member.id) };
  const projectResponse = await request.post("/api/projects", {
    headers: actorHeaders,
    data: { title: `Stale target ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const destination = await createReference(
    page,
    "Delete before filing",
    project.id,
    null,
    actorHeaders,
  );
  const title = `Shared link ${randomUUID()}`;

  await stageShare(page, member.id, {
    title,
    url: "https://example.test/stale",
    recentTargetIds: [destination.id],
  });
  await page.getByRole("button", { name: "Material ablegen" }).click();
  const recent = page.getByRole("button", { name: /Delete before filing/ });
  await expect(recent).toBeVisible();
  await recent.click();

  const deletion = await request.delete(`/api/tasks/${destination.id}`, {
    headers: actorHeaders,
  });
  expect(deletion.status()).toBe(204);

  await expect(page.locator(".share-current-destination")).toContainText(
    "Dieses Ziel ist nicht mehr verfügbar",
  );
  await expect(
    page.getByRole("button", { name: "Als Material speichern" }),
  ).toBeDisabled();
  const search = await request.get(`/api/search?text=${encodeURIComponent(title)}`, {
    headers: actorHeaders,
  });
  expect(search.status()).toBe(200);
  expect(await search.json()).toEqual([]);
});

test("standalone material is not a filing destination but a selected project is", async ({
  page,
  request,
}) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `Share project ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  const actorHeaders = { "x-machbar-actor-member-id": String(member.id) };
  const projectTitle = `Filing project ${randomUUID()}`;
  const projectResponse = await request.post("/api/projects", {
    headers: actorHeaders,
    data: { title: projectTitle },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const standaloneTitle = `Standalone target ${randomUUID()}`;
  const standalone = await createReference(page, standaloneTitle, null, null, actorHeaders);
  const title = `Shared material ${randomUUID()}`;
  await stageShare(page, member.id, {
    title,
    url: "https://example.test/project",
    recentTargetIds: [standalone.id],
  });

  await page.getByRole("button", { name: "Material ablegen" }).click();
  const saveButton = page.getByRole("button", { name: "Als Material speichern" });
  await expect(saveButton).toBeDisabled();
  await expect(page.getByRole("button", { name: new RegExp(standaloneTitle) })).toHaveCount(0);
  await page.getByRole("button", { name: "Ziel suchen …" }).click();
  const search = page.getByLabel("Aufgaben und Projekte durchsuchen");
  await search.fill(standaloneTitle);
  await expect(page.getByRole("button", { name: new RegExp(standaloneTitle) })).toHaveCount(0);
  await search.fill(projectTitle);
  await page.getByRole("button", { name: new RegExp(projectTitle) }).click();
  await saveButton.click();
  await page.getByRole("button", { name: "Ansehen" }).click();
  await expect(page).toHaveURL(/#\/tasks\/\d+$/);
  const savedId = Number(page.url().match(/#\/tasks\/(\d+)$/)?.[1]);
  const savedResponse = await request.get(`/api/tasks/${savedId}`, { headers: actorHeaders });
  expect(savedResponse.status()).toBe(200);
  const saved = await savedResponse.json();
  expect(saved.projectId).toBe(project.id);
  expect(saved.parentTaskId).toBeNull();
});
