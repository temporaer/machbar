import { isIP } from "node:net";

export const MCP_BODY_LIMIT_BYTES = 1024 * 1024;
export const MCP_IDLE_TIMEOUT_MS = 30_000;
export const MCP_REQUEST_TIMEOUT_MS = 60_000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const SOURCE_REQUEST_LIMIT = 120;
const AGENT_REQUEST_LIMIT = 60;
const MAX_RATE_LIMIT_BUCKETS = 10_000;

interface RateLimitBucket {
  windowStartedAt: number;
  requestCount: number;
}

function normalizedIp(address: string | undefined): string | null {
  if (!address) return null;
  const normalized = address.startsWith("::ffff:")
    ? address.slice("::ffff:".length)
    : address;
  return isIP(normalized) ? normalized : null;
}

export function mcpSourceAddress(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustedProxyIps: readonly string[],
): string {
  const remoteIp = normalizedIp(remoteAddress) ?? "unknown";
  if (!trustedProxyIps.includes(remoteIp)) return remoteIp;

  const forwarded = Array.isArray(forwardedFor)
    ? forwardedFor[0]
    : forwardedFor;
  const clientIp = normalizedIp(forwarded?.split(",")[0]?.trim());
  return clientIp ?? remoteIp;
}

export class McpRequestRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();

  consumeSource(sourceAddress: string, now = Date.now()): number | null {
    return this.consume(`source:${sourceAddress}`, SOURCE_REQUEST_LIMIT, now);
  }

  consumeAgent(
    sourceAddress: string,
    agentIdentity: string,
    now = Date.now(),
  ): number | null {
    return this.consume(
      `agent:${sourceAddress}:${agentIdentity}`,
      AGENT_REQUEST_LIMIT,
      now,
    );
  }

  private consume(
    key: string,
    limit: number,
    now: number,
  ): number | null {
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
      bucket = { windowStartedAt: now, requestCount: 0 };
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }

    if (bucket.requestCount >= limit) {
      return Math.max(
        1,
        Math.ceil(
          (bucket.windowStartedAt + RATE_LIMIT_WINDOW_MS - now) / 1000,
        ),
      );
    }

    bucket.requestCount += 1;
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    this.trim(now);
    return null;
  }

  private trim(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size > MAX_RATE_LIMIT_BUCKETS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) return;
      this.buckets.delete(oldest);
    }
  }
}
