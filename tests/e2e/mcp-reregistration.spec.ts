import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("revoked and reset-era Pocket ID mappings show the new-client fallback", async ({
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

  const revoked = {
    id: 41,
    name: "Sites reader",
    memberId: member.id,
    scope: "work",
    credentialType: "pocket_id",
    issuerUrl: "https://id.example",
    clientId: "resettable-site",
    canRead: true,
    canWrite: false,
    canReregister: false,
    createdAt: "2026-09-15T08:00:00.000Z",
    lastUsedAt: null,
    revokedAt: "2026-09-16T08:00:00.000Z",
  };
  const oldReplacement = {
    ...revoked,
    id: 42,
    name: "Old replacement",
    clientId: "old-replacement",
    canReregister: false,
    resetUnsafe: true,
    revokedAt: null,
  };
  let resetRequested = false;
  await page.route("**/api/integrations/mcp/agents**", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (method === "GET" && url.pathname === "/api/integrations/mcp/agents") {
      await route.fulfill({
        json: [revoked, oldReplacement],
      });
      return;
    }
    if (method === "POST" && url.pathname === "/api/integrations/mcp/agents") {
      await route.fulfill({
        status: 409,
        json: {
          error: {
            code: "mcp_agent_client_already_registered",
            message: "Provision a new Pocket ID client with a new client ID.",
          },
        },
      });
      return;
    }
    if (url.pathname.endsWith("/reregister")) {
      resetRequested = true;
      await route.fulfill({ status: 409, json: { error: { code: "unexpected" } } });
      return;
    }
    await route.continue();
  });

  await page.goto("/#/more/integrations/mcp");
  await expect(page.getByText("Sites reader")).toBeVisible();
  await expect(page.getByText(/Zurücksetzen ist nicht möglich/)).toBeVisible();
  await expect(page.getByText("Old replacement")).toBeVisible();
  await expect(page.getByText(/Diese Ersatz-Zuordnung ist deaktiviert/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Widerrufen" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Erneut registrieren" })).toHaveCount(0);
  await page.getByRole("combobox", { name: "Anmeldetyp" }).selectOption("pocket_id");
  await page.getByLabel("Pocket-ID-Aussteller").fill("https://id.example");
  await page.getByLabel("Pocket-ID-Client-ID").fill("resettable-site");
  await page.getByRole("button", { name: "Pocket-ID-Client registrieren" }).focus();
  await page.keyboard.press("Enter");
  const registrationError = page.getByRole("alert");
  await expect(registrationError).toContainText("bereits reserviert");
  await expect(registrationError).toContainText("neuen Pocket-ID-Client");
  await expect(registrationError).toContainText("neuen Client-ID");
  expect(resetRequested).toBe(false);
});

test("a fresh Pocket ID client can be registered without changing revoked history", async ({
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

  const revoked = {
    id: 51,
    name: "Revoked history",
    memberId: member.id,
    scope: "work",
    credentialType: "pocket_id",
    issuerUrl: "https://id.example",
    clientId: "old-client-id",
    canRead: true,
    canWrite: false,
    canReregister: false,
    createdAt: "2026-09-15T08:00:00.000Z",
    lastUsedAt: null,
    revokedAt: "2026-09-16T08:00:00.000Z",
  };
  let registeredClientId: string | undefined;
  await page.route("**/api/integrations/mcp/agents**", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        json: [revoked],
      });
      return;
    }
    const body = route.request().postDataJSON() as { clientId?: string };
    registeredClientId = body.clientId;
    await route.fulfill({
      status: 201,
      json: {
        agent: {
          ...revoked,
          id: 52,
          name: "New client",
          clientId: body.clientId,
          revokedAt: null,
        },
        token: null,
        endpoint: "/api/mcp",
      },
    });
  });

  await page.goto("/#/more/integrations/mcp");
  await page.getByRole("combobox", { name: "Anmeldetyp" }).selectOption("pocket_id");
  await page.getByLabel("Pocket-ID-Aussteller").fill("https://id.example");
  await page.getByLabel("Pocket-ID-Client-ID").fill("new-client-id");
  await page.getByLabel("Name").fill("New client");
  await page.getByRole("combobox", { name: "Fester Bereich" }).selectOption("household");
  await page.getByLabel("Schreiben").check();
  await page.getByRole("button", { name: "Pocket-ID-Client registrieren" }).click();
  await expect(page.getByText(/Client-Zuordnung gespeichert/)).toBeVisible();
  await expect.poll(() => registeredClientId).toBe("new-client-id");
  await expect(page.getByText("Revoked history")).toBeVisible();
  await expect(page.getByRole("button", { name: "Erneut registrieren" })).toHaveCount(0);
});
