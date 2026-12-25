import { Agent, request, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createMember } from "../src/domain/members.js";
import { createMcpAgent, revokeMcpAgent } from "../src/integrations/mcp.js";
import { closeTestContext, createTestContext, type TestContext } from "./helpers.js";

const describeNetwork = process.env.CODEX_SANDBOX_NETWORK_DISABLED ? describe.skip : describe;

describeNetwork("MCP HTTP lifecycle", () => {
  let ctx: TestContext;
  const agents: Agent[] = [];

  afterEach(async () => {
    for (const agent of agents.splice(0)) agent.destroy();
    await closeTestContext(ctx);
  });

  function readResponse(response: IncomingMessage): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, body }));
      response.on("error", reject);
    });
  }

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
