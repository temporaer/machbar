import { Agent, request, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMember } from "../src/domain/members.js";
import { createMcpAgent, revokeMcpAgent } from "../src/integrations/mcp.js";
import { Graph } from "../src/domain/graph.js";
import { McpOAuthProvider } from "../src/integrations/mcpOAuth.js";
import * as schema from "../src/db/schema.js";
import { closeTestContext, createTestContext, type TestContext } from "./helpers.js";

const describeNetwork = process.env.CODEX_SANDBOX_NETWORK_DISABLED ? describe.skip : describe;

describeNetwork("MCP HTTP lifecycle", () => {
  let ctx: TestContext;
  const agents: Agent[] = [];

  afterEach(async () => {
    for (const agent of agents.splice(0)) agent.destroy();
    await closeTestContext(ctx);
    vi.restoreAllMocks();
  });

  function readResponse(response: IncomingMessage): Promise<{ status: number; body: string; location: string | undefined }> {
    return new Promise((resolve, reject) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body, location: response.headers.location }));
      response.on("error", reject);
    });
  }

  it("omits public request queries from production logs without changing protocol responses", async () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const oidc = {
      issuerUrl: "https://pocket.example", clientId: "machbar", clientSecret: "secret",
      publicUrl: "https://machbar.example", sessionTtlDays: 30,
    };
    const mcpOAuth = {
      resourceUrl: "https://machbar.example/api/mcp",
      requiredScope: "machbar:mcp:household" as const,
    };
    const provider = new McpOAuthProvider(oidc, mcpOAuth, {
      discover: async () => ({
        issuer: oidc.issuerUrl, authorizationEndpoint: "https://pocket.example/authorize",
        tokenEndpoint: "https://pocket.example/token", jwksUri: "https://pocket.example/jwks",
      }),
    });
    ctx = createTestContext({ logger: true, oidc, mcpOAuth, mcpOAuthProvider: provider });
    const member = createMember(ctx.handle.db, "Mira");
    const credential = createMcpAgent(ctx.handle.db, "logging", member.id, "household", "/api/mcp");
    const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const send = (path: string, method: string, body?: string, authorization?: string) =>
      new Promise<{ status: number; body: string; location: string | undefined }>((resolve, reject) => {
        const req = request(`${address}${path}`, {
          method,
          headers: body === undefined ? {} : {
            authorization: authorization ?? "", "content-type": "application/json",
            accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(body),
          },
        }, (res) => { void readResponse(res).then(resolve, reject); });
        req.on("error", reject);
        req.end(body);
      });
    const initialization = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect((await send("/api/%6dcp?token=TOKEN_SENTINEL", "POST", "{", "invalid")).status).toBe(401);
    expect((await send("/api/mcp?assertion=ASSERTION_SENTINEL", "POST", initialization, "Bearer " + credential.token)).status).toBe(200);
    const redirect = await send("/api/mcp/oauth/authorize?state=STATE_SENTINEL", "GET");
    expect(redirect.status).toBe(302);
    expect(redirect.location).toContain("state=STATE_SENTINEL");
    vi.spyOn(provider, "metadata").mockRejectedValueOnce(new Error("provider unavailable"));
    expect((await send("/api/mcp/oauth/authorize?state=REJECTED_STATE_SENTINEL", "GET")).status).toBe(500);
    expect((await send("/api/auth/callback?code=CODE_SENTINEL&state=CALLBACK_STATE_SENTINEL", "GET")).status).toBe(302);
    const logs = output.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(logs).toContain("incoming request");
    expect(logs).toContain("MCP authentication failed");
    for (const marker of ["TOKEN_SENTINEL", "ASSERTION_SENTINEL", "STATE_SENTINEL", "CODE_SENTINEL", "CALLBACK_STATE_SENTINEL"]) {
      expect(logs).not.toContain(marker);
    }
  });

  it("sanitizes unexpected read and write tool errors and retains failed audit attribution", async () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    ctx = createTestContext({ logger: true });
    const member = createMember(ctx.handle.db, "Mira");
    const credential = createMcpAgent(ctx.handle.db, "errors", member.id, "household", "/api/mcp");
    const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const sendTool = (name: string, args: Record<string, unknown>) => {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(`${address}/api/mcp`, {
          method: "POST",
          headers: {
            authorization: "Bearer " + credential.token, "content-type": "application/json",
            accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(payload),
          },
        }, (res) => { void readResponse(res).then(resolve, reject); });
        req.on("error", reject);
        req.end(payload);
      });
    };
    const load = vi.spyOn(Graph, "load");
    for (const [name, args] of [
      ["machbar_get_task", { taskId: 1 }],
      ["machbar_create_task", { title: "Not created", parentTaskId: 1 }],
    ] as const) {
      load.mockImplementationOnce(() => { throw new Error("SQL SELECT PRIVATE_SENTINEL upstream secret"); });
      const response = await sendTool(name, args);
      expect(response.status).toBe(200);
      const result = JSON.parse(response.body).result;
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "An unexpected error occurred." }]);
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SENTINEL|SQL SELECT|upstream secret/);
    }
    const domain = JSON.parse((await sendTool("machbar_get_task", { taskId: 999 })).body).result;
    expect(domain.isError).toBe(true);
    expect(JSON.stringify(domain)).toContain("The requested task was not found.");
    expect(ctx.handle.db.select().from(schema.mcpAgentAudit).all()).toEqual([
      expect.objectContaining({ memberId: member.id, agentId: credential.agent.id, toolName: "machbar_create_task", succeeded: false }),
    ]);
    expect(ctx.handle.sqlite.prepare("SELECT count(*) AS count FROM work_items").get()).toEqual({ count: 0 });
    expect(output.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toMatch(/PRIVATE_SENTINEL|SQL SELECT|upstream secret/);
  });

  it("rechecks a revoked credential after headers and before dispatch", async () => {
    ctx = createTestContext();
    const member = createMember(ctx.handle.db, "Mira");
    const credential = createMcpAgent(ctx.handle.db, "gated", member.id, "household", "/api/mcp");
    let releaseHeaders!: () => void;
    const headersAccepted = new Promise<void>((resolve) => { releaseHeaders = resolve; });
    ctx.app.addHook("onRequest", async (incoming) => {
      if (incoming.headers["x-gated-test"] === "yes") releaseHeaders();
    });
    const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const payload = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "machbar_create_task", arguments: { title: "Must not exist" } },
    });
    const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(`${address}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer " + credential.token,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": Buffer.byteLength(payload),
          "x-gated-test": "yes",
        },
      }, (res) => { void readResponse(res).then(resolve, reject); });
      req.on("error", reject);
      req.write(payload.slice(0, 1));
      void headersAccepted.then(() => {
        revokeMcpAgent(ctx.handle.db, credential.agent.id, member.id);
        req.end(payload.slice(1));
      });
    });
    expect((await response).status).toBe(401);
    expect(ctx.handle.sqlite.prepare("SELECT count(*) AS count FROM work_items").get()).toEqual({ count: 0 });
    expect(ctx.handle.sqlite.prepare("SELECT count(*) AS count FROM activity_events").get()).toEqual({ count: 0 });
    expect(ctx.handle.sqlite.prepare("SELECT count(*) AS count FROM notification_events").get()).toEqual({ count: 0 });
  });

  it("does not accumulate socket timeouts on keep-alive connections", async () => {
    ctx = createTestContext();
    const member = createMember(ctx.handle.db, "Mira");
    const credential = createMcpAgent(ctx.handle.db, "keepalive", member.id, "household", "/api/mcp");
    const observed: Array<{ port: number | undefined; listeners: number; dataListeners: number; timeout: number | undefined }> = [];
    ctx.app.addHook("onRequest", async (incoming) => {
      observed.push({
        port: incoming.raw.socket.remotePort,
        listeners: incoming.raw.socket.listenerCount("timeout"),
        dataListeners: incoming.raw.socket.listenerCount("data"),
        timeout: incoming.raw.socket.timeout,
      });
    });
    const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    const send = (path: string, method: string, body?: string, authorization?: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(`${address}${path}`, {
          agent, method,
          headers: body === undefined ? {} : {
            authorization: authorization ?? "",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "content-length": Buffer.byteLength(body),
          },
        }, (res) => { void readResponse(res).then(resolve, reject); });
        req.on("error", reject);
        req.end(body);
      });
    const initialization = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect((await send("/api/health", "GET")).status).toBe(200);
    expect((await send("/api/health", "GET")).status).toBe(200);
    expect((await send("/api/mcp", "POST", "{", "******")).status).toBe(401);
    for (let i = 0; i < 12; i += 1) {
      expect((await send("/api/mcp", "POST", initialization, "Bearer " + credential.token)).status).toBe(200);
    }
    expect((await send("/api/health", "GET")).status).toBe(200);
    expect(new Set(observed.map((entry) => entry.port)).size).toBe(1);
    expect(observed.at(-1)?.listeners).toBe(observed[1]?.listeners);
    expect(observed.at(-1)?.dataListeners).toBe(observed[1]?.dataListeners);
    expect(observed.at(-1)?.timeout).toBe(observed[1]?.timeout);
  });
});
