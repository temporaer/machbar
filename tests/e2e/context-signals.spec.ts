import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

const root = "/api/integrations/home-assistant";
let cleanupState:
  | { projectId?: number; taskId?: number; paired: boolean }
  | undefined;

test.afterEach(async ({ page }) => {
  if (!cleanupState) return;
  if (cleanupState.taskId !== undefined) {
    await page.request.delete(`/api/tasks/${cleanupState.taskId}`);
  }
  if (cleanupState.projectId !== undefined) {
    await page.request.delete(
      `/api/projects/${cleanupState.projectId}?deleteTasks=true`,
    );
  }
  if (cleanupState.paired) {
    await page.request.delete(`${root}/connection`);
  }
  cleanupState = undefined;
});

test("registered boolean context is selectable, gates Today, and stays separate from location", async ({
  page,
}) => {
  cleanupState = { paired: false };
  const memberName = `Context member ${randomUUID()}`;
  const memberResponse = await page.request.post("/api/members", {
    data: { name: memberName },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  await page.addInitScript((memberId) => {
    localStorage.setItem("machbar:identity-member-id", String(memberId));
    if (!localStorage.getItem("machbar:locale")) {
      localStorage.setItem("machbar:locale", "de");
    }
    if (!localStorage.getItem("machbar:theme")) {
      localStorage.setItem("machbar:theme", "light");
    }
  }, member.id);

  const pairingCode = await page.request.post(`${root}/pairing-code`);
  expect(pairingCode.status()).toBe(201);
  const paired = await page.request.post(`${root}/pair`, {
    data: { pairingCode: (await pairingCode.json()).code, protocolVersion: 4 },
  });
  expect(paired.status()).toBe(200);
  cleanupState.paired = true;
  const token = (await paired.json()).token as string;
  const registrationId = randomUUID();
  const signalName = `PV surplus ${registrationId.slice(0, 8)}`;
  let observedSequence = 0;
  const publish = async (state: "on" | "off" | "unknown", active = true) => {
    const observedAt = new Date(Date.now() + observedSequence++).toISOString();
    const response = await page.request.post(`${root}/context`, {
      headers: { authorization: ["Bearer", token].join(" ") },
      data: {
        protocolVersion: 4,
        observedAt,
        allowTransitionNotifications: false,
        contexts: [
          { externalId: "zone.home", name: "Zuhause", notifyOnAvailable: false },
          { externalId: "zone.office", name: "Büro", notifyOnAvailable: true },
        ],
        people: [
          {
            externalId: "person.context_member",
            name: memberName,
            state: "known",
            contexts: ["zone.office"],
          },
        ],
        booleanContexts: [
          {
            registrationId,
            name: signalName,
            applicability: "household",
            personExternalId: null,
            notifyOnAvailable: false,
            active,
            state,
            observedAt,
          },
        ],
        intake: {
          aiTask: {
            entityId: null,
            state: "not_configured",
            supportsAttachments: false,
          },
          calendar: { entityId: null, state: "not_configured" },
        },
      },
    });
    expect(response.status()).toBe(204);
  };
  await publish("on");
  const mapping = await page.request.put(
    `${root}/people/person.context_member/mapping`,
    { data: { memberId: member.id } },
  );
  expect(mapping.status()).toBe(204);

  const projectResponse = await page.request.post("/api/projects", {
    data: { title: `Signal project ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  cleanupState.projectId = project.id;
  await page.goto(`/#/projects/${project.id}`);
  await page.getByRole("button", { name: "+ Kontexte", exact: true }).click();
  const projectPicker = page.getByRole("dialog", { name: "Kontexte", exact: true });
  await projectPicker.getByRole("button", { name: signalName, exact: true }).click();
  await expect.poll(async () => {
    const saved = await (await page.request.get(`/api/projects/${project.id}`)).json();
    return saved.contexts.map((context: { name: string }) => context.name);
  }).toEqual([signalName]);
  await page.keyboard.press("Escape");

  const inheritedTaskResponse = await page.request.post("/api/tasks", {
    data: {
      title: `Inherited signal work ${randomUUID()}`,
      projectId: project.id,
      status: "actionable",
    },
  });
  expect(inheritedTaskResponse.status()).toBe(201);
  const inheritedTask = await inheritedTaskResponse.json();
  await page.goto(`/#/tasks/${inheritedTask.id}`);
  await page.getByRole("button", { name: new RegExp(signalName) }).click();
  const inheritedPicker = page.getByRole("dialog", { name: "Kontexte", exact: true });
  await expect(inheritedPicker.getByText(`Geerbt: ${signalName}`)).toBeVisible();
  await page.keyboard.press("Escape");

  const title = `PV work ${randomUUID()}`;
  const taskResponse = await page.request.post("/api/tasks", {
    data: { title, status: "actionable" },
  });
  expect(taskResponse.status()).toBe(201);
  const task = await taskResponse.json();
  cleanupState.taskId = task.id;

  await page.goto(`/#/tasks/${task.id}`);
  await page.getByRole("button", { name: "+ Kontexte", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Kontexte", exact: true });
  const choice = picker.getByRole("button", { name: signalName, exact: true });
  await expect(choice).toHaveAttribute("aria-pressed", "false");
  await choice.focus();
  await page.keyboard.press("Space");
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => {
    const saved = await (await page.request.get(`/api/tasks/${task.id}`)).json();
    return saved.effectiveContexts.map((context: { name: string }) => context.name);
  }).toEqual([signalName]);
  await expect(picker.locator("button.btn", { hasText: "Schließen" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  const taskDetails = page.getByRole("dialog", { name: "Details", exact: true });
  await taskDetails.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(taskDetails).toHaveCount(0);

  await publish("off");
  const offCatalog = await (await page.request.get(`${root}/status`)).json();
  expect(offCatalog.contexts.find(
    (context: { externalId: string }) =>
      context.externalId === `ha-boolean:${registrationId}`,
  )?.state).toBe("off");
  const offAgenda = await (
    await page.request.get(`/api/agenda/today?scope=mine&memberId=${member.id}`)
  ).json();
  expect(JSON.stringify(offAgenda)).not.toContain(title);
  await page.goto("/#/waiting");
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.goto("/#/today");
  await page.reload();
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  await publish("on");
  await page.reload();
  await expect(page.getByText(title, { exact: true })).toBeVisible();
  await page.goto("/#/waiting");
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);

  await publish("unknown", false);
  await page.goto(`/#/tasks/${task.id}`);
  await page.getByRole("button", { name: new RegExp(signalName) }).click();
  const retiredPicker = page.getByRole("dialog", { name: "Kontexte", exact: true });
  await expect(retiredPicker.getByRole("button", {
    name: `${signalName} (inaktiv)`,
    exact: true,
  })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(retiredPicker).toHaveCount(0);
  const details = page.getByRole("dialog", { name: "Details", exact: true });
  await details.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(details).toHaveCount(0);
  await page.goto("/#/today");
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  await page.goto("/#/more/integrations/home-assistant");
  await expect(page.getByText(/Aktueller Ort: Büro/)).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: signalName })).toBeVisible();
  await expect(page.getByText(new RegExp(`Aktueller Ort: ${signalName}`))).toHaveCount(0);

  await page.evaluate(() => {
    localStorage.setItem("machbar:locale", "en");
    localStorage.setItem("machbar:theme", "dark");
  });
  await page.reload();
  await expect(page.getByText(/Current place: Büro/)).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: signalName }))
    .toContainText("Boolean signal");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
