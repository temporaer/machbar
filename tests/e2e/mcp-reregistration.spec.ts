import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("Pocket ID duplicate registration and eligible reset are actionable", async ({
  page,
  request,
}) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `MCP ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  await page.addInitScript((memberId: number) => {
    localStorage.setItem("machbar:identity-member-id", String(memberId));
    localStorage.setItem("machbar:locale", "de");
  }, member.id);

  const original = {
    id: 41,
    name: "Sites reader",
    memberId: member.id,
    scope: "work",
    credentialType: "pocket_id",
    issuerUrl: "https://id.example",
    clientId: "resettable-site",
    canRead: true,
    canWrite: false,
    canReregister: true,
    createdAt: "2026-09-15T08:00:00.000Z",
    lastUsedAt: null,
    revokedAt: "2026-09-16T08:00:00.000Z",
  };
  let reregistered = false;
  let resetPayload: Record<string, unknown> | null = null;
  await page.route("**/api/integrations/mcp/agents**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (method === "GET" && url.pathname === "/api/integrations/mcp/agents") {
      await route.fulfill({
        json: reregistered
          ? [
              { ...original, canReregister: false },
              {
                ...original,
                id: 42,
                name: "Sites household writer",
                scope: "household",
                canWrite: true,
                canReregister: false,
                revokedAt: null,
              },
            ]
          : [original],
      });
      return;
    }
    if (method === "POST" && url.pathname === "/api/integrations/mcp/agents") {
      await route.fulfill({
        status: 409,
        json: {
          error: {
            code: "mcp_agent_client_already_registered",
            message: "This Pocket ID client is already reserved.",
          },
        },
      });
      return;
    }
    if (
      method === "POST" &&
      url.pathname === "/api/integrations/mcp/agents/41/reregister"
    ) {
      resetPayload = route.request().postDataJSON() as Record<string, unknown>;
      reregistered = true;
      await route.fulfill({
        status: 201,
        json: {
          agent: {
            ...original,
            id: 42,
            name: "Sites household writer",
            scope: "household",
            canWrite: true,
            canReregister: false,
            revokedAt: null,
          },
          token: null,
          endpoint: "/api/mcp",
        },
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/#/more/integrations/mcp");
  await expect(page.getByText("Sites reader")).toBeVisible();
  await page.getByRole("combobox", { name: "Anmeldetyp" }).selectOption("pocket_id");
  await page.getByLabel("Pocket-ID-Aussteller").fill("https://id.example");
  await page.getByLabel("Pocket-ID-Client-ID").fill("resettable-site");
  await page.getByRole("button", { name: "Pocket-ID-Client registrieren" }).click();
  const registrationError = page.getByRole("alert");
  await expect(registrationError).toContainText("bereits reserviert");
  await expect(registrationError).toContainText("Erneut registrieren");

  await page.getByRole("button", { name: "Erneut registrieren" }).click();
  const confirmation = page.getByRole("status", { name: "Erneut registrieren" });
  await expect(confirmation).toContainText(member.name);
  await expect(confirmation).toContainText("Arbeit");
  await expect(confirmation).toContainText("Lesen");
  await expect(confirmation).toContainText("60-sekündigen Uhrabweichung");
  await page.getByRole("combobox", { name: "Fester Bereich" }).selectOption("household");
  await page.getByLabel("Schreiben").check();
  await page.getByRole("button", { name: "Ersatz-Zuordnung speichern" }).click();

  await expect.poll(() => resetPayload).toEqual({
    name: "Sites reader",
    scope: "household",
    canRead: true,
    canWrite: true,
  });
  await expect(page.getByText(/Client-Zuordnung gespeichert/)).toBeVisible();
  await expect(page.getByLabel("Zugriffstoken")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Erneut registrieren" })).toHaveCount(0);
});

test("reset target switching is locked and cancelling restores the creation draft", async ({
  page,
  request,
}) => {
  const memberResponse = await request.post("/api/members", {
    data: { name: `MCP ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  await page.addInitScript((memberId: number) => {
    localStorage.setItem("machbar:identity-member-id", String(memberId));
    localStorage.setItem("machbar:locale", "de");
  }, member.id);

  const agent = (id: number, name: string) => ({
    id,
    name,
    memberId: member.id,
    scope: "work",
    credentialType: "pocket_id",
    issuerUrl: "https://id.example",
    clientId: `reset-${id}`,
    canRead: true,
    canWrite: false,
    canReregister: true,
    createdAt: "2026-09-15T08:00:00.000Z",
    lastUsedAt: null,
    revokedAt: "2026-09-16T08:00:00.000Z",
  });
  let mutationRequests = 0;
  await page.route("**/api/integrations/mcp/agents**", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        json: [
          agent(51, "First reset target"),
          agent(52, "Second reset target"),
        ],
      });
      return;
    }
    mutationRequests += 1;
    await route.fulfill({ status: 409, json: { error: { code: "test_error" } } });
  });

  await page.goto("/#/more/integrations/mcp");
  await page.getByLabel("Name").fill("Pending creation");
  await page.getByRole("combobox", { name: "Anmeldetyp" }).selectOption("pocket_id");
  await page.getByLabel("Pocket-ID-Aussteller").fill("https://pending.example");
  await page.getByLabel("Pocket-ID-Client-ID").fill("pending-client");
  await page.getByRole("combobox", { name: "Fester Bereich" }).selectOption("household");
  await page.getByLabel("Schreiben").check();

  const firstTarget = page.locator("li").filter({ hasText: "First reset target" });
  const secondTarget = page.locator("li").filter({ hasText: "Second reset target" });
  await firstTarget.getByRole("button", { name: "Erneut registrieren" }).click();
  await page.getByLabel("Name").fill("Uncommitted reset edit");
  await expect(secondTarget.getByRole("button", {
    name: "Erneut registrieren",
  })).toBeDisabled();
  await page.getByRole("button", { name: "Erneute Registrierung abbrechen" }).click();

  await expect(page.getByLabel("Name")).toHaveValue("Pending creation");
  await expect(page.getByLabel("Pocket-ID-Aussteller")).toHaveValue("https://pending.example");
  await expect(page.getByLabel("Pocket-ID-Client-ID")).toHaveValue("pending-client");
  await expect(page.getByRole("combobox", { name: "Fester Bereich" })).toHaveValue("household");
  await expect(page.getByLabel("Schreiben")).toBeChecked();
  expect(mutationRequests).toBe(0);
});
