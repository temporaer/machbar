import { describe, expect, it } from "vitest";
import {
  McpRequestRateLimiter,
  mcpSourceAddress,
} from "../src/auth/mcpRequestBoundary.js";

describe("MCP request boundary", () => {
  it("uses forwarded addresses only from explicitly trusted proxy peers", () => {
    expect(
      mcpSourceAddress("203.0.113.4", "198.51.100.7", ["127.0.0.1"]),
    ).toBe("203.0.113.4");
    expect(
      mcpSourceAddress("127.0.0.1", "198.51.100.7, 203.0.113.4", [
        "127.0.0.1",
      ]),
    ).toBe("198.51.100.7");
    expect(
      mcpSourceAddress("127.0.0.1", "not-an-ip", ["127.0.0.1"]),
    ).toBe("127.0.0.1");
    expect(
      mcpSourceAddress("::ffff:127.0.0.1", "198.51.100.7", ["::ffff:127.0.0.1"]),
    ).toBe("198.51.100.7");
  });

  it("limits both a source and each authenticated source-agent pair", () => {
    const limiter = new McpRequestRateLimiter();
    const start = 1_000_000;

    for (let request = 0; request < 120; request += 1) {
      expect(limiter.consumeSource("198.51.100.7", start)).toBeNull();
    }
    expect(limiter.consumeSource("198.51.100.7", start)).toBe(60);

    const agentLimiter = new McpRequestRateLimiter();
    for (let request = 0; request < 60; request += 1) {
      expect(
        agentLimiter.consumeAgent("198.51.100.7", "agent:1", start),
      ).toBeNull();
    }
    expect(
      agentLimiter.consumeAgent("198.51.100.7", "agent:1", start),
    ).toBe(60);
    expect(
      agentLimiter.consumeAgent("198.51.100.7", "agent:2", start),
    ).toBeNull();
    expect(
      agentLimiter.consumeAgent("198.51.100.7", "agent:1", start + 60_000),
    ).toBeNull();
  });

  it("preserves live quotas and rejects new identities at capacity", () => {
    const limiter = new McpRequestRateLimiter();
    const start = 1_000_000;
    for (let request = 0; request < 120; request += 1) {
      expect(limiter.consumeSource("protected", start)).toBeNull();
    }
    for (let i = 0; i < 9_999; i += 1) {
      expect(limiter.consumeSource(`source-${i}`, start)).toBeNull();
    }
    expect(limiter.consumeSource("overflow", start)).toBe(60);
    expect(limiter.consumeSource("protected", start)).toBe(60);
    expect(limiter.consumeSource("overflow", start + 60_000)).toBeNull();
  });

  it("preserves an exhausted agent quota under source churn", () => {
    const limiter = new McpRequestRateLimiter();
    const start = 1_000_000;
    for (let request = 0; request < 60; request += 1) {
      expect(limiter.consumeAgent("source", "agent:1", start)).toBeNull();
    }
    for (let i = 0; i < 9_999; i += 1) {
      expect(limiter.consumeSource(`source-${i}`, start)).toBeNull();
    }
    expect(limiter.consumeAgent("source", "agent:2", start)).toBe(60);
    expect(limiter.consumeAgent("source", "agent:1", start)).toBe(60);
    expect(limiter.consumeAgent("source", "agent:1", start + 60_000)).toBeNull();
  });
});
