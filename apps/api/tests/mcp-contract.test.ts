import { describe, expect, it } from "vitest";
import { createMember } from "../src/domain/members.js";
import { createMcpAgent } from "../src/integrations/mcp.js";
import { exportBearerContracts } from "../scripts/mcp-contract.js";
import { closeTestContext, createTestContext } from "./helpers.js";

describe("MCP contract export", () => {
  it("reproduces authenticated discovery for both ****** deterministically", async () => {
    const first = await exportBearerContracts();
    expect(await exportBearerContracts()).toEqual(first);
    const ctx = createTestContext();
    try {
      const member = createMember(ctx.handle.db, "Fixture");
      for (const scope of ["household", "work"] as const) {
        const credential = createMcpAgent(ctx.handle.db, "Fixture", member.id, scope, "/api/mcp");
        const response = await ctx.app.inject({
          method: "POST",
          url: "/api/mcp",
          headers: {
            authorization: ["Bearer", credential.token].join(" "),
            accept: "application/json, text/event-stream",
          },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        });
        expect(response.statusCode).toBe(200);
        expect(first[`bearer-${scope}`]).toEqual(response.json().result.tools);
      }
    } finally {
      await closeTestContext(ctx);
    }
  });
});
