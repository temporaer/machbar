import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders } from "../test/testUtils";
import { McpPage } from "./McpPage";

const { createMcpAgent, listMcpAgents, revokeMcpAgent } = vi.hoisted(() => ({
  createMcpAgent: vi.fn(),
  listMcpAgents: vi.fn(),
  revokeMcpAgent: vi.fn(),
}));

vi.mock("../lib/api", () => ({
  api: {
    getAuthStatus: vi.fn().mockResolvedValue({
      enabled: false,
      authenticated: false,
      member: null,
    }),
    getMembers: vi.fn().mockResolvedValue([
      { id: 1, name: "Mira", color: "#123456", pictureUrl: null },
    ]),
    listMcpAgents,
    createMcpAgent,
    revokeMcpAgent,
  },
}));

describe("McpPage", () => {
  beforeEach(() => {
    listMcpAgents.mockResolvedValue([]);
    revokeMcpAgent.mockReset().mockResolvedValue(undefined);
    createMcpAgent.mockResolvedValue({
      agent: {
        id: 1,
        name: "Copilot",
        memberId: 1,
        scope: "work",
        createdAt: "2026-09-15T08:00:00.000Z",
        lastUsedAt: null,
        revokedAt: null,
      },
      token: "mbmcp_secret",
      endpoint: "/api/mcp",
    });
  });

  it("creates a token with the selected immutable scope and shows it once", async () => {
    renderWithProviders(<McpPage />);

    await screen.findByText("Noch keine MCP-Agents verbunden.");
    await userEvent.click(screen.getByRole("button", { name: "Token erstellen" }));

    expect(createMcpAgent).toHaveBeenCalledWith("Copilot", "work", undefined);
    expect(await screen.findByDisplayValue("mbmcp_secret")).toBeInTheDocument();
    expect(screen.getByDisplayValue("http://localhost:3000/api/mcp"))
      .toBeInTheDocument();
  });

  it("registers an explicitly scoped Pocket ID client without displaying a credential", async () => {
    createMcpAgent.mockResolvedValueOnce({
      agent: {
        id: 2,
        name: "Sites reader",
        memberId: 1,
        scope: "household",
        credentialType: "pocket_id",
        issuerUrl: "https://id.example",
        clientId: "sites-reader",
        canRead: true,
        canWrite: false,
        createdAt: "2026-09-15T08:00:00.000Z",
        lastUsedAt: null,
        revokedAt: null,
      },
      token: null,
      endpoint: "/api/mcp",
    });
    renderWithProviders(<McpPage />);
    await screen.findByText("Noch keine MCP-Agents verbunden.");
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Anmeldetyp" }),
      "pocket_id",
    );
    await userEvent.clear(screen.getByLabelText("Pocket-ID-Aussteller"));
    await userEvent.type(
      screen.getByLabelText("Pocket-ID-Aussteller"),
      "https://id.example",
    );
    await userEvent.type(
      screen.getByLabelText("Pocket-ID-Client-ID"),
      "sites-reader",
    );
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Fester Bereich" }),
      "household",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Pocket-ID-Client registrieren" }),
    );

    expect(createMcpAgent).toHaveBeenCalledWith("Copilot", "household", {
      credentialType: "pocket_id",
      issuerUrl: "https://id.example",
      clientId: "sites-reader",
      canRead: true,
      canWrite: false,
    });
    expect(await screen.findByText(/Client-Zuordnung gespeichert/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Zugriffstoken")).not.toBeInTheDocument();
  });

  it("shows the actionable duplicate-client registration error", async () => {
    const error = Object.assign(new Error("duplicate"), {
      name: "ApiError",
      status: 409,
      code: "mcp_agent_client_already_registered",
    });
    createMcpAgent.mockRejectedValueOnce(error);
    renderWithProviders(<McpPage />);
    await screen.findByText("Noch keine MCP-Agents verbunden.");
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Anmeldetyp" }),
      "pocket_id",
    );
    await userEvent.type(
      screen.getByLabelText("Pocket-ID-Aussteller"),
      "https://id.example",
    );
    await userEvent.type(
      screen.getByLabelText("Pocket-ID-Client-ID"),
      "already-used",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Pocket-ID-Client registrieren" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "bereits reserviert",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("neuen Client-ID");
  });

  it("requires a new client for every revoked Pocket ID mapping", async () => {
    listMcpAgents.mockResolvedValueOnce([{
      id: 9,
      name: "Sites reader",
      memberId: 1,
      scope: "work",
      credentialType: "pocket_id",
      issuerUrl: "https://id.example",
      clientId: "sites-reader",
      canRead: true,
      canWrite: false,
      canReregister: false,
      createdAt: "2026-09-15T08:00:00.000Z",
      lastUsedAt: null,
      revokedAt: "2026-09-16T08:00:00.000Z",
    }, {
      id: 10,
      name: "Old replacement",
      memberId: 1,
      scope: "household",
      credentialType: "pocket_id",
      issuerUrl: "https://id.example",
      clientId: "old-replacement",
      canRead: true,
      canWrite: false,
      canReregister: false,
      resetUnsafe: true,
      createdAt: "2026-09-16T08:00:00.000Z",
      lastUsedAt: null,
      revokedAt: null,
    }]);
    renderWithProviders(<McpPage />);
    expect(await screen.findByText("Sites reader")).toBeInTheDocument();
    expect(screen.getByText("Old replacement")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Erneut registrieren" }))
      .not.toBeInTheDocument();
    expect(screen.getByText(/Zurücksetzen ist nicht möglich/))
      .toHaveTextContent("neuen Pocket-ID-Client mit einer neuen Client-ID");
    expect(screen.getByText(/Diese Ersatz-Zuordnung ist deaktiviert/))
      .toHaveTextContent("Widerrufe sie");
    expect(screen.getByRole("button", { name: "Widerrufen" }))
      .toBeInTheDocument();
  });

  it.each([
    ["de", "Widerrufen", /Diese Ersatz-Zuordnung ist deaktiviert/, /Zurücksetzen ist nicht möglich/],
    ["en", "Revoke", /This replacement mapping is disabled/, /Reset is unavailable/],
  ] as const)("shows actionable recovery before and after revocation in %s", async (
    locale, revokeLabel, disabledMessage, revokedMessage,
  ) => {
    let revokedAt: string | null = null;
    listMcpAgents.mockImplementation(async () => [{
      id: 10,
      name: "Old replacement",
      memberId: 1,
      scope: "household",
      credentialType: "pocket_id",
      issuerUrl: "https://id.example",
      clientId: "old-replacement",
      canRead: true,
      canWrite: false,
      canReregister: false,
      resetUnsafe: true,
      createdAt: "2026-09-16T08:00:00.000Z",
      lastUsedAt: null,
      revokedAt,
    }]);
    revokeMcpAgent.mockImplementation(async () => {
      revokedAt = "2026-09-17T08:00:00.000Z";
    });

    renderWithProviders(<McpPage />, { locale });
    expect(await screen.findByText(disabledMessage)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: revokeLabel }));
    expect(revokeMcpAgent).toHaveBeenCalledWith(10);
    expect(await screen.findByText(revokedMessage)).toBeInTheDocument();
    expect(screen.queryByText(disabledMessage)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: revokeLabel })).not.toBeInTheDocument();
  });

});
