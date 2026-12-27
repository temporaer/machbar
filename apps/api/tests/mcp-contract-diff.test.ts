import { describe, expect, it } from "vitest";
import { buildContract, compareContracts } from "../scripts/mcp-contract-format.js";

describe("MCP contract comparison", () => {
  const tool = { name: "read", description: "Read", inputSchema: { type: "object", required: ["a", "b"], properties: { a: { type: "string" }, b: { type: "number" } } }, annotations: { readOnlyHint: true } };

  it("normalizes object, tool and required-property ordering without discarding array semantics", () => {
    const first = buildContract({ profile: [tool, { name: "other", inputSchema: {} }] });
    const second = buildContract({ profile: [{ inputSchema: {}, name: "other" }, { ...tool, inputSchema: { properties: { b: { type: "number" }, a: { type: "string" } }, required: ["b", "a"], type: "object" } }] });
    expect(first).toEqual(second);
    expect(compareContracts(first, second).refreshWarranted).toBe(false);
    expect(buildContract({ profile: [{ ...tool, examples: [1, 2] }] })).not.toEqual(buildContract({ profile: [{ ...tool, examples: [2, 1] }] }));
    expect(buildContract({ profile: [{ ...tool, inputSchema: { default: { required: ["a", "b"] } } }] }))
      .not.toEqual(buildContract({ profile: [{ ...tool, inputSchema: { default: { required: ["b", "a"] } } }] }));
  });

  it("reports additions, removals, schemas and annotations per profile", () => {
    const before = buildContract({ profile: [tool, { name: "removed", inputSchema: {} }], unchanged: [tool] });
    const after = buildContract({ profile: [{ ...tool, inputSchema: { type: "string" }, annotations: { readOnlyHint: false } }, { name: "added", inputSchema: {} }], unchanged: [tool] });
    const diff = compareContracts(before, after);
    expect(diff.refreshWarranted).toBe(true);
    expect(diff.potentiallyIncompatible).toBe(true);
    expect(diff.profiles.profile).toEqual({
      added: ["added"], removed: ["removed"],
      changed: [{ name: "read", fields: ["annotations", "inputSchema"] }],
    });
    expect(diff.profiles.unchanged).toBeUndefined();
  });
});
