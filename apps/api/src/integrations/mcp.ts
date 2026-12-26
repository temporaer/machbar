import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type {
  McpAgent,
  McpAgentToken,
  Member,
  WorkItemScope,
} from "@machbar/shared";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { listMembers } from "../domain/members.js";
import { AppError } from "../errors.js";
import { MCP_OAUTH_CLOCK_TOLERANCE_SECONDS } from "./mcpOAuth.js";

export const MCP_AGENT_TOKEN_PREFIX = "mbmcp_";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function equalHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function publicAgent(
  row: typeof schema.mcpAgents.$inferSelect,
): McpAgent {
  const { tokenHash: _tokenHash, iatNotBefore: _iatNotBefore, ...agent } = row;
  return { ...agent, canReregister: false };
}

export function listMcpAgents(
  db: Db,
  memberId: number,
  expectedIssuer: string | null,
): McpAgent[] {
  const nowSeconds = Math.floor(Date.now() / 1000);
  return db
    .select()
    .from(schema.mcpAgents)
    .where(eq(schema.mcpAgents.memberId, memberId))
    .all()
    .map((row) => {
      const reservation = row.issuerUrl && row.clientId
        ? db
            .select()
            .from(schema.mcpClientReservations)
            .where(and(
              eq(schema.mcpClientReservations.issuerUrl, row.issuerUrl),
              eq(schema.mcpClientReservations.clientId, row.clientId),
            ))
            .get()
        : undefined;
      const ownerVerified =
        row.credentialType === "pocket_id" &&
        row.revokedAt !== null &&
        row.issuerUrl === expectedIssuer &&
        reservation?.ownerMemberId === memberId &&
        reservation.lastObservedAt !== null &&
        nowSeconds >= reservation.lastObservedAt;
      const activeMapping =
        ownerVerified && row.issuerUrl && row.clientId
          ? db
              .select({ id: schema.mcpAgents.id })
              .from(schema.mcpAgents)
              .where(and(
                eq(schema.mcpAgents.credentialType, "pocket_id"),
                eq(schema.mcpAgents.issuerUrl, row.issuerUrl),
                eq(schema.mcpAgents.clientId, row.clientId),
                isNull(schema.mcpAgents.revokedAt),
              ))
              .get()
          : undefined;
      return {
        ...publicAgent(row),
        canReregister: ownerVerified && !activeMapping,
      };
    });
}

export function createMcpAgent(
  db: Db,
  name: string,
  memberId: number,
  scope: WorkItemScope,
  endpoint: string,
): McpAgentToken {
  const token = `${MCP_AGENT_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = db
    .insert(schema.mcpAgents)
    .values({
      name: name.trim(),
      memberId,
      scope,
      credentialType: "bearer",
      tokenHash: hashToken(token),
    })
    .returning()
    .get();
  return { agent: publicAgent(row), token, endpoint };
}

export function createPocketIdMcpAgent(
  db: Db,
  input: {
    name: string;
    memberId: number;
    scope: WorkItemScope;
    issuerUrl: string;
    expectedIssuer: string;
    clientId: string;
    canRead: boolean;
    canWrite: boolean;
  },
  endpoint: string,
): McpAgentToken {
  if (input.issuerUrl !== input.expectedIssuer) {
    throw AppError.badRequest(
      "mcp_oauth_invalid_issuer",
      "The MCP client issuer must match the configured Pocket ID issuer.",
    );
  }
  if (!input.canRead && !input.canWrite) {
    throw AppError.badRequest(
      "mcp_agent_permission_required",
      "An MCP client must have at least one operation permission.",
    );
  }
  let row: typeof schema.mcpAgents.$inferSelect;
  try {
    row = db.transaction((tx) => {
      tx.insert(schema.mcpClientReservations)
        .values({
          issuerUrl: input.issuerUrl,
          clientId: input.clientId,
          ownerMemberId: input.memberId,
          lastObservedAt: Math.floor(Date.now() / 1000),
        })
        .run();
      return tx.insert(schema.mcpAgents)
        .values({
          name: input.name.trim(),
          memberId: input.memberId,
          scope: input.scope,
          credentialType: "pocket_id",
          tokenHash: null,
          issuerUrl: input.issuerUrl,
          clientId: input.clientId,
          canRead: input.canRead,
          canWrite: input.canWrite,
        })
        .returning()
        .get();
    });
  } catch (error) {
    const reserved = db
      .select()
      .from(schema.mcpClientReservations)
      .where(
        and(
          eq(schema.mcpClientReservations.issuerUrl, input.issuerUrl),
          eq(schema.mcpClientReservations.clientId, input.clientId),
        ),
      )
      .get();
    if (!reserved) throw error;
    throw AppError.conflict(
      "mcp_agent_client_already_registered",
      "This Pocket ID client is already reserved. Re-register its revoked mapping if it belongs to you; otherwise use a new client ID.",
    );
  }
  return { agent: publicAgent(row), token: null, endpoint };
}

export function reregisterPocketIdMcpAgent(
  db: Db,
  input: {
    agentId: number;
    memberId: number;
    expectedIssuer: string;
    name: string;
    scope: WorkItemScope;
    canRead: boolean;
    canWrite: boolean;
  },
  endpoint: string,
): McpAgentToken {
  if (!input.canRead && !input.canWrite) {
    throw AppError.badRequest(
      "mcp_agent_permission_required",
      "An MCP client must have at least one operation permission.",
    );
  }
  const row = db.transaction((tx) => {
    const original = tx
      .select()
      .from(schema.mcpAgents)
      .where(eq(schema.mcpAgents.id, input.agentId))
      .get();
    if (!original || original.memberId !== input.memberId) {
      throw AppError.notFound(
        "identifier_invalid",
        "The MCP agent was not found.",
        { agentId: input.agentId },
      );
    }
    if (
      original.credentialType !== "pocket_id" ||
      original.revokedAt === null ||
      original.issuerUrl !== input.expectedIssuer ||
      !original.clientId
    ) {
      throw AppError.conflict(
        "mcp_agent_reregistration_not_allowed",
        "This mapping cannot be safely re-registered. Provision a new Pocket ID client.",
      );
    }
    const reservation = tx
      .select()
      .from(schema.mcpClientReservations)
      .where(and(
        eq(schema.mcpClientReservations.issuerUrl, original.issuerUrl),
        eq(schema.mcpClientReservations.clientId, original.clientId),
      ))
      .get();
    if (reservation?.ownerMemberId !== input.memberId) {
      throw AppError.conflict(
        "mcp_agent_reregistration_not_allowed",
        "This client has no verifiable reservation owner. Provision a new Pocket ID client.",
      );
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      reservation.lastObservedAt === null ||
      nowSeconds < reservation.lastObservedAt
    ) {
      throw AppError.conflict(
        "mcp_agent_reregistration_not_allowed",
        "The Pocket ID clock moved backwards or its history is unavailable. Use a new client ID.",
      );
    }
    const active = tx
      .select()
      .from(schema.mcpAgents)
      .where(and(
        eq(schema.mcpAgents.credentialType, "pocket_id"),
        eq(schema.mcpAgents.issuerUrl, original.issuerUrl),
        eq(schema.mcpAgents.clientId, original.clientId),
        isNull(schema.mcpAgents.revokedAt),
      ))
      .get();
    if (active) {
      throw AppError.conflict(
        "mcp_agent_client_already_registered",
        "This Pocket ID client already has an active mapping.",
      );
    }
    const previousCutoffs = tx
      .select({ iatNotBefore: schema.mcpAgents.iatNotBefore })
      .from(schema.mcpAgents)
      .where(and(
        eq(schema.mcpAgents.credentialType, "pocket_id"),
        eq(schema.mcpAgents.issuerUrl, original.issuerUrl),
        eq(schema.mcpAgents.clientId, original.clientId),
      ))
      .all()
      .reduce(
        (maximum, mapping) =>
          Math.max(maximum, mapping.iatNotBefore ?? 0),
        0,
      );
    const iatNotBefore =
      Math.max(
        nowSeconds,
        reservation.lastAcceptedIat ?? 0,
        previousCutoffs,
      ) + MCP_OAUTH_CLOCK_TOLERANCE_SECONDS;
    tx.update(schema.mcpClientReservations)
      .set({ lastObservedAt: nowSeconds })
      .where(and(
        eq(schema.mcpClientReservations.issuerUrl, original.issuerUrl),
        eq(schema.mcpClientReservations.clientId, original.clientId),
      ))
      .run();
    return tx
      .insert(schema.mcpAgents)
      .values({
        name: input.name.trim(),
        memberId: input.memberId,
        scope: input.scope,
        credentialType: "pocket_id",
        tokenHash: null,
        issuerUrl: original.issuerUrl,
        clientId: original.clientId,
        canRead: input.canRead,
        canWrite: input.canWrite,
        iatNotBefore,
      })
      .returning()
      .get();
  });
  return { agent: publicAgent(row), token: null, endpoint };
}

export function authenticateMcpAgent(
  db: Db,
  authorization: string | undefined,
): {
  agentId: number;
  member: Member;
  scope: WorkItemScope;
  canRead: true;
  canWrite: true;
  credentialType: "bearer";
  clientId: null;
} {
  const prefix = "Bearer ";
  if (!authorization?.startsWith(prefix)) {
    throw AppError.unauthorized(
      "integration_authentication_required",
      "An MCP agent token is required.",
    );
  }
  const suppliedHash = hashToken(authorization.slice(prefix.length));
  const agent = db
    .select()
    .from(schema.mcpAgents)
    .where(
      and(
        eq(schema.mcpAgents.credentialType, "bearer"),
        isNull(schema.mcpAgents.revokedAt),
      ),
    )
    .all()
    .find(
      (candidate) =>
        candidate.tokenHash !== null &&
        equalHash(candidate.tokenHash, suppliedHash),
    );
  if (!agent) {
    throw AppError.unauthorized(
      "integration_token_revoked",
      "The MCP agent token is invalid or revoked.",
    );
  }
  const member = listMembers(db).find((candidate) => candidate.id === agent.memberId);
  if (!member) {
    throw AppError.unauthorized(
      "integration_token_revoked",
      "The MCP agent member no longer exists.",
    );
  }
  db.update(schema.mcpAgents)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(schema.mcpAgents.id, agent.id))
    .run();
  return {
    agentId: agent.id,
    member,
    scope: agent.scope,
    canRead: true,
    canWrite: true,
    credentialType: "bearer",
    clientId: null,
  };
}

export type McpAuthentication =
  | {
      kind: "agent";
      agentId: number;
      member: Member;
      scope: WorkItemScope;
      canRead: boolean;
      canWrite: boolean;
      credentialType: "bearer" | "pocket_id";
      clientId: string | null;
    }
  | {
      kind: "oauth";
      agentId: null;
      member: Member;
      scope: "household";
      canRead: true;
      canWrite: true;
      credentialType: "delegated";
      clientId: null;
    };

export interface McpOAuthAuthenticator {
  authenticate(
    db: Db,
    token: string,
  ): Promise<McpAuthentication>;
}

export async function authenticateMcpRequest(
  db: Db,
  authorization: string | undefined,
  oauth: McpOAuthAuthenticator | undefined,
): Promise<McpAuthentication> {
  const prefix = "Bearer ";
  if (!authorization?.startsWith(prefix)) {
    throw AppError.unauthorized(
      "integration_authentication_required",
      "An MCP credential is required.",
    );
  }
  const token = authorization.slice(prefix.length);
  if (token.startsWith(MCP_AGENT_TOKEN_PREFIX)) {
    return {
      kind: "agent",
      ...authenticateMcpAgent(db, authorization),
    };
  }
  if (!oauth) {
    throw AppError.unauthorized(
      "integration_authentication_required",
      "An MCP agent token is required.",
    );
  }
  return oauth.authenticate(db, token);
}

export function revokeMcpAgent(
  db: Db,
  id: number,
  memberId: number,
): void {
  db.transaction((tx) => {
    const agent = tx
      .select()
      .from(schema.mcpAgents)
      .where(eq(schema.mcpAgents.id, id))
      .get();
    if (!agent || agent.memberId !== memberId) {
      throw AppError.notFound(
        "identifier_invalid",
        "The MCP agent was not found.",
        { agentId: id },
      );
    }
    if (agent.revokedAt === null) {
      tx.update(schema.mcpAgents)
        .set({ revokedAt: new Date().toISOString() })
        .where(and(
          eq(schema.mcpAgents.id, id),
          isNull(schema.mcpAgents.revokedAt),
        ))
        .run();
    }
    if (agent.credentialType === "pocket_id" && agent.issuerUrl && agent.clientId) {
      const reservation = tx
        .select()
        .from(schema.mcpClientReservations)
        .where(and(
          eq(schema.mcpClientReservations.issuerUrl, agent.issuerUrl),
          eq(schema.mcpClientReservations.clientId, agent.clientId),
        ))
        .get();
      if (reservation) {
        tx.update(schema.mcpClientReservations)
          .set({
            lastObservedAt: Math.max(
              reservation.lastObservedAt ?? 0,
              Math.floor(Date.now() / 1000),
            ),
          })
          .where(and(
            eq(schema.mcpClientReservations.issuerUrl, agent.issuerUrl),
            eq(schema.mcpClientReservations.clientId, agent.clientId),
          ))
          .run();
      }
    }
  });
}
