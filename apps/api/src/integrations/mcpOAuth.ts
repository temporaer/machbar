import {
  createRemoteJWKSet,
  customFetch,
  errors,
  jwtVerify,
  type JWTPayload,
} from "jose";
import { and, eq, isNull } from "drizzle-orm";
import type { Member } from "@machbar/shared";
import type { Db } from "../db/client.js";
import { MCP_OPERATION_SCOPES, type McpOAuthConfig, type OidcConfig } from "../env.js";
import { AppError } from "../errors.js";
import { findOidcMemberByIdentity } from "../auth/repository.js";
import * as schema from "../db/schema.js";
import type { McpAuthentication } from "./mcp.js";
import { listMembers } from "../domain/members.js";

export const MCP_OAUTH_CLOCK_TOLERANCE_SECONDS = 60;
const DISCOVERY_TIMEOUT_MS = 10_000;
const ALLOWED_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;
const PROVIDER_UNAVAILABLE_JOSE_CODES = new Set([
  "ERR_JOSE_GENERIC",
  "ERR_JWK_INVALID",
  "ERR_JWKS_INVALID",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JWKS_TIMEOUT",
]);

export interface McpOAuthMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export interface McpOAuthProviderOptions {
  discover?: (issuerUrl: string) => Promise<McpOAuthMetadata>;
  jwksFetch?: typeof fetch;
}

interface DiscoveryDocument {
  issuer?: unknown;
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  jwks_uri?: unknown;
}

function requiredString(
  document: DiscoveryDocument,
  field: keyof DiscoveryDocument,
): string {
  const value = document[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Pocket ID discovery is missing ${field}.`);
  }
  return value;
}

function requiredHttpsUrl(
  document: DiscoveryDocument,
  field: keyof DiscoveryDocument,
): string {
  const value = requiredString(document, field);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Pocket ID discovery has an invalid ${field}.`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`Pocket ID discovery requires an HTTPS ${field}.`);
  }
  return value;
}

async function discoverPocketId(issuerUrl: string): Promise<McpOAuthMetadata> {
  const discoveryUrl = new URL(
    ".well-known/openid-configuration",
    `${issuerUrl.replace(/\/$/, "")}/`,
  );
  const response = await fetch(discoveryUrl, {
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Pocket ID discovery failed with HTTP ${response.status}.`);
  }
  const document = (await response.json()) as DiscoveryDocument;
  const issuer = requiredString(document, "issuer");
  if (issuer !== issuerUrl) {
    throw new Error("Pocket ID discovery issuer does not match configuration.");
  }
  return {
    issuer,
    authorizationEndpoint: requiredHttpsUrl(
      document,
      "authorization_endpoint",
    ),
    tokenEndpoint: requiredHttpsUrl(document, "token_endpoint"),
    jwksUri: requiredHttpsUrl(document, "jwks_uri"),
  };
}

function invalidToken(): AppError {
  return AppError.unauthorized(
    "mcp_oauth_invalid_token",
    "The MCP OAuth access token is invalid.",
  );
}

function providerUnavailable(): AppError {
  return new AppError(
    503,
    "mcp_oauth_provider_unavailable",
    "The MCP OAuth identity provider is temporarily unavailable.",
  );
}

function isProviderUnavailable(error: unknown): boolean {
  return !(
    error instanceof errors.JOSEError &&
    !PROVIDER_UNAVAILABLE_JOSE_CODES.has(error.code)
  );
}

function exactMachineScopes(payload: JWTPayload): Set<string> | null {
  if (
    typeof payload.scope !== "string" ||
    !Array.isArray(payload.scp) ||
    !payload.scp.every((scope) => typeof scope === "string")
  ) {
    return null;
  }
  const spaceScopes = payload.scope.split(/\s+/).filter(Boolean);
  const arrayScopes = payload.scp as string[];
  if (
    new Set(spaceScopes).size !== spaceScopes.length ||
    new Set(arrayScopes).size !== arrayScopes.length ||
    spaceScopes.length !== arrayScopes.length ||
    spaceScopes.some((scope) => !arrayScopes.includes(scope))
  ) {
    return null;
  }
  return new Set(spaceScopes);
}

function isMachineSubject(subject: unknown): subject is string {
  return typeof subject === "string" && subject.startsWith("client-");
}

export class McpOAuthProvider {
  private metadataPromise: Promise<McpOAuthMetadata> | null = null;
  private jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  private jwksUri: string | null = null;

  constructor(
    private readonly oidc: OidcConfig,
    private readonly oauth: McpOAuthConfig,
    private readonly options: McpOAuthProviderOptions = {},
  ) {}

  metadata(): Promise<McpOAuthMetadata> {
    if (!this.metadataPromise) {
      this.metadataPromise = (
        this.options.discover?.(this.oidc.issuerUrl) ??
        discoverPocketId(this.oidc.issuerUrl)
      ).catch((cause: unknown) => {
        this.metadataPromise = null;
        throw cause;
      });
    }
    return this.metadataPromise;
  }

  private async jwksFor(uri: string) {
    if (!this.jwks || this.jwksUri !== uri) {
      this.jwks = createRemoteJWKSet(new URL(uri), this.options.jwksFetch
        ? { [customFetch]: this.options.jwksFetch }
        : undefined);
      this.jwksUri = uri;
    }
    return this.jwks;
  }

  async authenticate(
    db: Db,
    token: string,
  ): Promise<McpAuthentication> {
    let metadata: McpOAuthMetadata;
    try {
      metadata = await this.metadata();
    } catch {
      throw providerUnavailable();
    }

    let payload: JWTPayload;
    try {
      const verified = await jwtVerify(token, await this.jwksFor(metadata.jwksUri), {
        issuer: this.oidc.issuerUrl,
        audience: this.oauth.resourceUrl,
        requiredClaims: ["exp"],
        clockTolerance: MCP_OAUTH_CLOCK_TOLERANCE_SECONDS,
        algorithms: [...ALLOWED_JWT_ALGORITHMS],
      });
      payload = verified.payload;
    } catch (error) {
      if (isProviderUnavailable(error)) {
        throw providerUnavailable();
      }
      throw invalidToken();
    }

    if (typeof payload.sub !== "string" || !payload.sub.trim()) {
      throw invalidToken();
    }

    if (isMachineSubject(payload.sub)) {
      return this.authenticateMachine(db, payload);
    }

    const scopes = new Set(
      typeof payload.scope === "string"
        ? payload.scope.split(/\s+/).filter(Boolean)
        : [],
    );
    if (!scopes.has(this.oauth.requiredScope)) {
      throw AppError.forbidden(
        "mcp_oauth_insufficient_scope",
        "The MCP OAuth access token lacks the required household scope.",
      );
    }

    const member = findOidcMemberByIdentity(
      db,
      this.oidc.issuerUrl,
      payload.sub,
    );
    if (!member) {
      throw AppError.forbidden(
        "mcp_oauth_member_unlinked",
        "The Pocket ID identity is not linked to an existing Machbar member.",
      );
    }
    return {
      kind: "oauth",
      member,
      scope: "household",
      agentId: null,
      canRead: true,
      canWrite: true,
      credentialType: "delegated",
      clientId: null,
    };
  }

  private authenticateMachine(
    db: Db,
    payload: JWTPayload,
  ): McpAuthentication {
    const clientId = payload.client_id;
    const issuedAt = payload.iat;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const supportedClaims = new Set([
      "iss",
      "sub",
      "aud",
      "client_id",
      "scope",
      "scp",
      "iat",
      "exp",
      "jti",
    ]);
    if (
      typeof clientId !== "string" ||
      !clientId.trim() ||
      typeof issuedAt !== "number" ||
      !Number.isSafeInteger(issuedAt) ||
      issuedAt < 0 ||
      issuedAt >
        Math.floor(Date.now() / 1000) + MCP_OAUTH_CLOCK_TOLERANCE_SECONDS ||
      payload.sub !== `client-${clientId}` ||
      audiences.length !== 1 ||
      audiences[0] !== this.oauth.resourceUrl ||
      Object.keys(payload).some((claim) => !supportedClaims.has(claim))
    ) {
      throw invalidToken();
    }
    const scopes = exactMachineScopes(payload);
    if (!scopes) throw invalidToken();

    const agent = db.transaction((tx) => {
      const matches = tx
        .select()
        .from(schema.mcpAgents)
        .where(
          and(
            eq(schema.mcpAgents.credentialType, "pocket_id"),
            eq(schema.mcpAgents.issuerUrl, this.oidc.issuerUrl),
            eq(schema.mcpAgents.clientId, clientId),
            isNull(schema.mcpAgents.revokedAt),
          ),
        )
        .all();
      if (matches.length !== 1 || !matches[0]) return null;
      const activeAgent = matches[0];
      const reservation = tx
        .select()
        .from(schema.mcpClientReservations)
        .where(and(
          eq(schema.mcpClientReservations.issuerUrl, this.oidc.issuerUrl),
          eq(schema.mcpClientReservations.clientId, clientId),
        ))
        .get();
      const nowSeconds = Math.floor(Date.now() / 1000);
      // A replacement cutoff cannot exclude unseen tokens without a proven issuer-clock bound.
      if (
        !reservation ||
        reservation.lastObservedAt === null ||
        nowSeconds < reservation.lastObservedAt ||
        activeAgent.iatNotBefore !== null
      ) {
        return null;
      }
      if (!tx.select({ id: schema.members.id })
        .from(schema.members)
        .where(eq(schema.members.id, activeAgent.memberId))
        .get()) {
        return null;
      }
      // A reset must not make a currently ungranted signed scope newly usable.
      tx.update(schema.mcpClientReservations)
        .set({
          lastObservedAt: nowSeconds,
          lastAcceptedIat: Math.max(
            reservation.lastAcceptedIat ?? 0,
            issuedAt,
          ),
        })
        .where(and(
          eq(schema.mcpClientReservations.issuerUrl, this.oidc.issuerUrl),
          eq(schema.mcpClientReservations.clientId, clientId),
        ))
        .run();
      return activeAgent;
    });
    if (!agent) throw invalidToken();
    const member = listMembers(db).find(
      (candidate: Member) => candidate.id === agent.memberId,
    );
    if (!member) throw invalidToken();

    const grantedRead = scopes.has(
      MCP_OPERATION_SCOPES[agent.scope].read,
    );
    const grantedWrite = scopes.has(
      MCP_OPERATION_SCOPES[agent.scope].write,
    );
    const canRead = agent.canRead && grantedRead;
    const canWrite = agent.canWrite && grantedWrite;
    if (!canRead && !canWrite) {
      throw AppError.forbidden(
        "mcp_oauth_insufficient_scope",
        "The MCP OAuth access token lacks a locally authorized operation scope.",
      );
    }

    db.update(schema.mcpAgents)
      .set({ lastUsedAt: new Date().toISOString() })
      .where(eq(schema.mcpAgents.id, agent.id))
      .run();

    return {
      kind: "agent",
      agentId: agent.id,
      member,
      scope: agent.scope,
      canRead,
      canWrite,
      credentialType: "pocket_id",
      clientId,
    };
  }
}
