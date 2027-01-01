import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

// Use the real application, mutation providers and isolated API/database.
test.beforeEach(async ({ page }) => {
  const member = await (await page.request.post("/api/members", { data: { name: `Details ${randomUUID()}` } })).json();
  await page.addInitScript(id => {
    localStorage.setItem("machbar:identity-member-id", String(id));
    localStorage.setItem("machbar:locale", "de");
  }, member.id);
});
async function create(page: Page, role: "task" | "project", notes = "") {
  const path = role === "task" ? "/api/tasks" : "/api/projects";
  const response = await page.request.post(path, { data: { title: `Details ${randomUUID()}`, notes, ...(role === "task" ? { status: "actionable" } : {}) } });
  expect(response.status()).toBe(201);
  return { item: await response.json(), path };
}

test("task title conflict retries only explicitly after a compatible authoritative read", async ({ page }) => {
  const { item, path } = await create(page, "task", "Original notes");
  let releaseReads: () => void = () => {};
  try {
    await page.goto(`/#/tasks/${item.id}`);
    const titleField = page.locator(".task-detail-title-field");
    await titleField.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    const title = titleField.locator("#task-title");
    const draft = `${item.title} draft`;
    await title.fill(draft);

    const readsHeld = new Promise<void>(resolve => { releaseReads = resolve; });
    let holdReads = true;
    const writes: number[] = [];
    await page.route(`**${path}/${item.id}`, async route => {
      if (route.request().method() === "GET" && holdReads) await readsHeld;
      if (route.request().method() === "PATCH") writes.push(route.request().postDataJSON().expectedRevision);
      await route.continue();
    });
    const remoteResponse = await page.request.patch(`${path}/${item.id}`, {
      data: { priority: 2, expectedRevision: item.revision },
    });
    expect(remoteResponse.ok()).toBe(true);
    const remote = await remoteResponse.json();
    const save = page.locator(".sheet-header").getByRole("button", { name: "Speichern", exact: true });
    const firstWrite = page.waitForResponse(response =>
      new URL(response.url()).pathname === `${path}/${item.id}` &&
      response.request().method() === "PATCH",
    );
    await save.click();
    expect((await firstWrite).status()).toBe(409);
    expect(writes).toEqual([item.revision]);
    await expect(title).toHaveValue(draft);
    await expect(save).toBeDisabled();

    holdReads = false;
    releaseReads();
    await expect(save).toBeEnabled();
    expect(writes).toEqual([item.revision]);
    const retry = page.waitForResponse(response =>
      new URL(response.url()).pathname === `${path}/${item.id}` &&
      response.request().method() === "PATCH",
    );
    await save.click();
    expect((await retry).status()).toBe(200);
    expect(writes).toEqual([item.revision, remote.revision]);
    const final = await (await page.request.get(`${path}/${item.id}`)).json();
    expect(final).toMatchObject({ title: draft, priority: 2, revision: remote.revision + 1 });
  } finally {
    releaseReads();
    expect((await page.request.delete(`${path}/${item.id}`)).ok()).toBe(true);
  }
});

for (const role of ["task", "project"] as const) {
  test(`${role} checklist toggles persist only the chosen marker`, async ({ page }) => {
    const notes = "- [ ] Same\n  - [X] Same\n- [ ] Same\n\n[Reference](https://example.com/)";
    const { item, path } = await create(page, role, notes);
    await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
    const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
    const checkboxes = section.getByRole("checkbox");
    await expect(checkboxes).toHaveCount(3);
    const more = section.getByRole("button", { name: "Mehr anzeigen", exact: true });
    if (await more.isVisible()) await more.click();
    await checkboxes.nth(1).focus();
    await page.keyboard.press("Space");
    const expected = notes.replace("[X]", "[ ]");
    await expect.poll(async () => (await (await page.request.get(`${path}/${item.id}`)).json()).notes).toBe(expected);
    await expect(checkboxes.nth(1)).not.toBeChecked();
    await checkboxes.nth(2).click();
    await expect.poll(async () => (await (await page.request.get(`${path}/${item.id}`)).json()).notes)
      .toBe(expected.replace("- [ ] Same\n\n", "- [x] Same\n\n"));
    await expect(section.getByRole("link", { name: "Reference" })).toHaveAttribute("href", "https://example.com/");
  });

  for (const outcome of ["failure", "stale"] as const) {
    test(`${role} checklist preserves notes on ${outcome}`, async ({ page }) => {
      const { item, path } = await create(page, role, "- [ ] Item\n\nOriginal");
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let writes = 0;
      await page.route(`**${path}/${item.id}`, async route => {
        if (route.request().method() !== "PATCH") { await route.continue(); return; }
        writes++;
        await gate;
        if (outcome === "failure") await route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Unavailable" } } });
        else await route.continue();
      });
      await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
      const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
      const checkbox = section.getByRole("checkbox", { name: "Item", exact: true });
      await checkbox.focus();
      await page.keyboard.press("Space");
      await expect.poll(() => writes).toBe(1);
      await expect(checkbox).toHaveAttribute("aria-disabled", "true");
      if (role === "project") await expect(checkbox).toBeFocused();
      const updatedNotes = "- [ ] New item\n- [ ] Item\n\nConcurrent change";
      if (outcome === "stale") {
        const response = await page.request.patch(`${path}/${item.id}`, { data: { notes: updatedNotes, expectedRevision: item.revision } });
        expect(response.ok()).toBe(true);
      }
      release();
      await expect(page.getByRole("alert").first()).toBeVisible();
      await expect(checkbox).not.toBeChecked();
      if (outcome === "failure") await expect(checkbox).toBeFocused();
      const expected = outcome === "stale" ? updatedNotes : item.notes;
      await expect.poll(async () => (await (await page.request.get(`${path}/${item.id}`)).json()).notes).toBe(expected);
      if (outcome === "stale") {
        await expect(section).toContainText("Concurrent change");
        await expect(section.getByRole("checkbox", { name: "New item" })).not.toBeFocused();
      }
      expect(writes).toBe(1);
    });
  }

  test(`${role} checklist waits for a successful refresh after a saved write`, async ({ page }) => {
    const { item, path } = await create(page, role, "- [ ] Item");
    let wrote = false, failRead = true;
    await page.route(`**${path}/${item.id}`, async route => {
      if (route.request().method() === "PATCH") {
        wrote = true;
        await route.continue();
      } else if (wrote && failRead && route.request().method() === "GET") {
        await route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Unavailable" } } });
      } else await route.continue();
    });
    await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
    const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
    const checkbox = section.getByRole("checkbox");
    await checkbox.click();
    await expect(page.getByRole("alert")).toContainText("Details konnten nicht aktualisiert werden");
    await expect(checkbox).toHaveAttribute("aria-disabled", "true");
    const retry = page.getByRole("button", { name: "Erneut versuchen", exact: true });
    await expect(retry).toBeEnabled();
    failRead = false;
    await retry.click();
    await expect(checkbox).toBeChecked();
    await expect(checkbox).toHaveAttribute("aria-disabled", "false");
  });

  test(`${role} checklist keeps keyboard focus after a successful save`, async ({ page }) => {
    const { item } = await create(page, role, "- [ ] Item");
    await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
    const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
    const checkbox = section.getByRole("checkbox", { name: "Item" });
    await checkbox.focus();
    await page.keyboard.press("Space");
    await expect(checkbox).toBeChecked();
    await expect(checkbox).toHaveAttribute("aria-disabled", "false");
    await expect(checkbox).toBeFocused();
  });

  test(`${role} clipped preview exposes only unobscured checkboxes`, async ({ page }) => {
    const notes = "- [ ] Visible\n\n" + Array.from({ length: 12 }, (_, i) => `Paragraph ${i}`).join("\n\n") + "\n\n- [ ] Hidden";
    const { item } = await create(page, role, notes);
    await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
    const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
    const visible = section.getByRole("checkbox", { name: "Visible" });
    const hidden = section.getByRole("checkbox", { name: "Hidden" });
    await expect(visible).toBeEnabled();
    await expect(hidden).toBeDisabled();
    await visible.click();
    await expect(visible).toBeChecked();
    await section.getByRole("button", { name: "Mehr anzeigen", exact: true }).click();
    await expect(hidden).toBeEnabled();
  });

  test(`${role} clipped preview disables a checkbox whose text extends into the fade`, async ({ page }) => {
    const { item } = await create(page, role, `- [ ] ${"Long checklist item ".repeat(80)}`);
    await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
    const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
    const checkbox = section.getByRole("checkbox");
    await expect(checkbox).toBeDisabled();
    await section.getByRole("button", { name: "Mehr anzeigen", exact: true }).click();
    await expect(checkbox).toBeEnabled();
  });

  test(`${role} notes measure actual overflow, group actions, expand and edit in the document`, async ({ page }, info) => {
    const notes = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: **Keep this context** with several words that wrap on a narrow screen.`).join("\n\n") + "\n\n- [ ] A pending point\n- [x] A completed point\n\n[Reference](https://example.com/)";
    const { item } = await create(page, role, notes);
    await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
    const section = page.locator(role === "task" ? ".task-notes-section" : ".project-notes-section");
    const preview = section.locator(".detail-notes-preview");
    const more = section.getByRole("button", { name: "Mehr anzeigen", exact: true });
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    // Inspect Chromium's actual accessibility tree: DOM-based role snapshots
    // can still include text beneath an inert ancestor.
    const accessibility = await page.context().newCDPSession(page);
    const tree = await accessibility.send("Accessibility.getFullAXTree");
    expect(tree.nodes.some(node => !node.ignored && typeof node.name?.value === "string" && node.name.value.includes("Paragraph 0"))).toBe(true);
    await accessibility.detach();
    const reference = section.locator('a[href="https://example.com/"]');
    await expect(reference).toHaveAttribute("tabindex", "-1");
    await expect(reference).toHaveAttribute("aria-disabled", "true");
    for (const checkbox of await section.getByRole("checkbox").all()) await expect(checkbox).toBeDisabled();
    // Programmatic activation also represents assistive-technology activation.
    expect(await reference.evaluate(link => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })))).toBe(false);
    expect((await preview.boundingBox())!.height).toBeLessThanOrEqual(130);
    expect(await section.evaluate(node => getComputedStyle(node).paddingTop)).not.toBe("0px");
    expect(await section.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    expect(await preview.evaluate(node => getComputedStyle(node, "::after").backgroundImage)).toContain("linear-gradient");
    const next = section.locator("xpath=following-sibling::*[1]");
    const sectionBox = (await section.boundingBox())!;
    expect((await next.boundingBox())!.y - sectionBox.y - sectionBox.height).toBeLessThan(50);
    await page.screenshot({ path: info.outputPath(`${role}-notes-collapsed.png`), fullPage: true });
    await more.focus();
    await page.keyboard.press("Enter");
    const less = section.getByRole("button", { name: "Weniger anzeigen", exact: true });
    await expect(less).toHaveAttribute("aria-expanded", "true");
    await expect(reference).not.toHaveAttribute("tabindex");
    await expect(reference).not.toHaveAttribute("aria-disabled");
    expect((await preview.boundingBox())!.height).toBeGreaterThan(130);
    expect(await preview.evaluate(node => getComputedStyle(node).overflowY)).toBe("visible");
    expect(await preview.evaluate(node => getComputedStyle(node).opacity)).toBe("1");
    expect(await preview.evaluate(node => getComputedStyle(node, "::after").content)).toBe("none");
    await expect(section.getByRole("link", { name: "Reference", exact: true })).toHaveAttribute("href", "https://example.com/");
    await expect(section.getByRole("checkbox")).toHaveCount(2);
    for (const checkbox of await section.getByRole("checkbox").all()) await expect(checkbox).toBeEnabled();
    await less.click();
    await expect(more).toBeVisible();
    await section.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    const editor = section.getByRole("textbox", { name: "Notizen", exact: true });
    await editor.focus();
    await editor.press("ControlOrMeta+End");
    await expect(editor).toContainText("Paragraph 11");
    await editor.press("ControlOrMeta+A");
    await page.keyboard.insertText("Discard this draft");
    await section.getByRole("button", { name: "Abbrechen", exact: true }).click();
    await expect(more).toBeVisible();
    await section.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    await editor.press("ControlOrMeta+A");
    await page.keyboard.insertText("Short note with a [link](https://example.com/).");
    const actions = role === "task" ? page.locator(".sheet-header") : section;
    if (role === "task") {
      await page.setViewportSize({ width: 360, height: 320 });
      await page.locator(".sheet-body").evaluate(body => { body.scrollTop = body.scrollHeight; });
      await expect(actions.getByRole("button", { name: "Notizen speichern" })).toBeInViewport({ ratio: 1 });
    }
    await actions.getByRole("button", { name: "Notizen speichern", exact: true }).click();
    await expect(section.getByRole("link", { name: "link", exact: true })).toBeVisible();
    await expect(more).toHaveCount(0);
    expect(await preview.evaluate(node => getComputedStyle(node).opacity)).toBe("1");
    await section.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();
    await section.getByRole("textbox", { name: "Notiz hinzufügen", exact: true }).fill("Appended context");
    await actions.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();
    await expect(section).toContainText("Appended context");
    await expect(section).toContainText("Short note");
  });

  for (const outcome of ["success", "write-failure", "read-failure"] as const) {
    test(`${role} status feedback spans independently delayed write/read (${outcome})`, async ({ page }) => {
      const { item, path } = await create(page, role);
      let releaseWrite!: () => void, releaseRead!: () => void;
      const write = new Promise<void>(resolve => { releaseWrite = resolve; });
      const read = new Promise<void>(resolve => { releaseRead = resolve; });
      let writes = 0, readStarted = false, failRead = outcome === "read-failure";
      await page.route(`**${path}/${item.id}/${role === "task" ? "complete" : "archive"}`, async route => {
        writes++;
        await write;
        if (outcome === "write-failure") await route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Write unavailable" } } });
        else await route.continue();
      });
      await page.route(`**${path}/${item.id}`, async route => {
        if (route.request().method() !== "GET" || writes === 0) { await route.continue(); return; }
        readStarted = true;
        await read;
        if (failRead) await route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Refresh unavailable" } } });
        else await route.continue();
      });
      await page.goto(`/#/${role === "task" ? "tasks" : "projects"}/${item.id}`);
      const status = role === "task" ? page.locator(".detail-meta-status-button")
        : page.getByRole("button", { name: "Status ändern", exact: true });
      const statusValue = role === "task" ? status : page.locator(".detail-project-status");
      const feedback = role === "task" ? status : page.locator(".detail-status-feedback");
      await expect(status).toHaveAttribute("aria-expanded", "false");
      const originalStatus = (await statusValue.textContent())!;
      const row = role === "task" ? page.locator(".detail-status-row") : page.locator(".project-detail-overview-row");
      expect((await row.boundingBox())!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      await status.focus();
      await page.keyboard.press("Enter");
      await expect(status).toHaveAttribute("aria-expanded", "true");
      if (role === "task") await page.getByRole("group", { name: "Status", exact: true }).getByRole("button", { name: "Aufgabe abschließen", exact: true }).click();
      else await page.locator('[data-workflow-action="archive"]').click();
      await expect.poll(() => writes).toBe(1);
      await expect(feedback).toContainText("Wird gespeichert");
      await expect(status).toBeDisabled();
      if (role === "project") await expect(statusValue).toHaveText(originalStatus);
      releaseWrite();
      if (outcome === "write-failure") {
        await expect(statusValue).toHaveText(originalStatus);
        await expect(status).toBeEnabled();
        await expect(page.getByRole("alert")).toBeVisible();
        expect(readStarted).toBe(false);
        releaseRead();
        return;
      }
      await expect.poll(() => readStarted).toBe(true);
      await expect(feedback).toContainText("Wird gespeichert");
      await expect(status).toBeDisabled();
      if (role === "project") await expect(statusValue).toHaveText(originalStatus);
      releaseRead();
      if (outcome === "read-failure") {
        await expect(page.getByRole("alert")).toContainText("Details konnten nicht aktualisiert werden");
        await expect(statusValue).toHaveText(originalStatus);
        failRead = false;
        await page.getByRole("button", { name: "Erneut versuchen", exact: true }).click();
      }
      await expect(statusValue).toContainText(role === "task" ? "Erledigt" : "Archiviert");
      await expect(status).toBeEnabled();
      if (role === "project") await expect(feedback).toHaveCount(0);
      expect(writes).toBe(1);
    });
  }
}

test("project checklist keeps moved focus when a pending toggle succeeds", async ({ page }) => {
  const { item, path } = await create(page, "project", "- [ ] First\n- [ ] Second");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let writing = false;
  await page.route(`**${path}/${item.id}`, async route => {
    if (route.request().method() !== "PATCH") { await route.continue(); return; }
    writing = true;
    await gate;
    await route.continue();
  });
  await page.goto(`/#/projects/${item.id}`);
  const section = page.locator(".project-notes-section");
  await section.getByRole("checkbox", { name: "First" }).focus();
  await page.keyboard.press("Space");
  await expect.poll(() => writing).toBe(true);
  const second = section.getByRole("checkbox", { name: "Second" });
  await second.focus();
  release();
  await expect(section.getByRole("checkbox", { name: "First" })).toBeChecked();
  await expect(second).toHaveAttribute("aria-disabled", "false");
  await expect(second).toBeFocused();
});

test("project checklist does not transfer focus to a different item on conflict", async ({ page }) => {
  const { item, path } = await create(page, "project", "- [ ] First\n- [ ] Second");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let writing = false;
  await page.route(`**${path}/${item.id}`, async route => {
    if (route.request().method() !== "PATCH") { await route.continue(); return; }
    writing = true;
    await gate;
    await route.continue();
  });
  await page.goto(`/#/projects/${item.id}`);
  const section = page.locator(".project-notes-section");
  await section.getByRole("checkbox", { name: "First" }).focus();
  await page.keyboard.press("Space");
  await expect.poll(() => writing).toBe(true);
  await section.getByRole("checkbox", { name: "Second" }).focus();
  const notes = "- [ ] Inserted\n- [ ] First\n- [ ] Second";
  expect((await page.request.patch(`${path}/${item.id}`, { data: { notes, expectedRevision: item.revision } })).ok()).toBe(true);
  release();
  await expect(section.getByRole("checkbox", { name: "Inserted" })).toBeVisible();
  await expect(section.getByRole("checkbox", { name: "First" })).not.toBeFocused();
  await page.keyboard.press("Space");
  expect((await (await page.request.get(`${path}/${item.id}`)).json()).notes).toBe(notes);
});

test("task descendant confirmation hands saving feedback back to details", async ({ page }) => {
  const { item } = await create(page, "task");
  expect((await page.request.post("/api/tasks", { data: { title: "Child to retain", status: "actionable", parentTaskId: item.id } })).status()).toBe(201);
  let releaseWrite!: () => void, releaseRead!: () => void;
  const write = new Promise<void>(resolve => { releaseWrite = resolve; });
  const read = new Promise<void>(resolve => { releaseRead = resolve; });
  let writing = false, reading = false;
  await page.route(`**/api/tasks/${item.id}/complete`, async route => { writing = true; await write; await route.continue(); });
  await page.route(`**/api/tasks/${item.id}`, async route => {
    if (writing) { reading = true; await read; }
    await route.continue();
  });
  await page.goto(`/#/tasks/${item.id}`);
  await page.locator(".detail-meta-status-button").click();
  await page.getByRole("group", { name: "Status", exact: true })
    .getByRole("button", { name: "Aufgabe abschließen", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Diese Aufgabe hat offene Teilaufgaben.", exact: true });
  await expect(dialog).toBeVisible();
  const dialogs = page.locator(".sheet");
  await expect(dialogs).toHaveCount(2);
  await expect(dialogs.nth(0)).toHaveAttribute("inert");
  await expect(dialogs.nth(1)).not.toHaveAttribute("inert");
  await dialog.getByRole("button", { name: /Nur diese Aufgabe/ }).click();
  await expect.poll(() => writing).toBe(true);
  await expect(page.locator(".detail-meta-status-button")).toContainText("Wird gespeichert");
  releaseWrite();
  await expect.poll(() => reading).toBe(true);
  await expect(page.locator(".detail-meta-status-button")).toContainText("Wird gespeichert");
  releaseRead();
  await expect(page.locator(".detail-meta-status-button")).toContainText("Erledigt");
  await expect(page.getByRole("button", { name: "Child to retain", exact: true })).toBeVisible();
});
