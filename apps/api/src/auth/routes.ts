import cookie from "@fastify/cookie";
import type { ApiErrorCode } from "@machbar/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.js";
import type { Env } from "../env.js";
import { AppError } from "../errors.js";
import { parseOrThrow } from "../validation.js";
import { PocketIdProvider, type OidcProvider } from "./oidcClient.js";
import { AuthService } from "./service.js";
import { authenticateHomeAssistant } from "../integrations/homeAssistant.js";
import {
  authenticateMcpRequest,
  type McpAuthentication,
} from "../integrations/mcp.js";
import { McpOAuthProvider } from "../integrations/mcpOAuth.js";
import {
  MCP_IDLE_TIMEOUT_MS,
  MCP_REQUEST_TIMEOUT_MS,
  McpRequestRateLimiter,
  mcpSourceAddress,
} from "./mcpRequestBoundary.js";

export const SESSION_COOKIE = "__Host-machbar-session";
export const OIDC_STATE_COOKIE = "__Host-machbar-oidc-state";

const callbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1),
  error: z.string().min(1).optional(),
  error_description: z.string().optional(),
}).refine((value) => value.code || value.error, {
  message: "Code or error is required.",
});

const loginQuerySchema = z.object({
  returnTo: z.string().optional(),
});

function isPublicApiPath(path: string): boolean {
  return (
    path === "/api/health" ||
    path === "/api/auth/status" ||
    path === "/api/auth/login" ||
    path === "/api/auth/callback" ||
    path === "/api/mcp/oauth/authorize"
  );
}

type RouteAuthPolicy =
  | "anonymous"
  | "human"
  | "home_assistant"
  | "mcp"
  | "pairing";

export function authPolicyForRoute(path: string): RouteAuthPolicy {
  if (isPublicApiPath(path)) return "anonymous";
  if (path === "/api/integrations/home-assistant/pair") return "pairing";
  if (path === "/api/integrations/home-assistant/context") {
    return "home_assistant";
  }
  if (path === "/api/integrations/home-assistant/tasks/sync") {
    return "home_assistant";
  }
  if (
    path === "/api/integrations/home-assistant/requests/next" ||
    path === "/api/integrations/home-assistant/requests/:id/complete" ||
    path === "/api/integrations/home-assistant/intake/:jobId/attachments/:attachmentId"
  ) {
    return "home_assistant";
  }
  if (path === "/api/mcp") return "mcp";
  return "human";
}

function isUnsafeMethod(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method);
}

export function validateReturnTo(input: string | undefined, basePath: string): string {
  const appPath = basePath === "/" ? "/" : `${basePath}/`;
  if (!input) return `${appPath}#/heute`;
  if (!input.startsWith("/") || input.startsWith("//") || /[\r\n]/.test(input)) {
    throw AppError.badRequest(
      "auth_return_target_invalid",
      "The sign-in return target is invalid.",
      { returnTo: input },
    );
  }
  const parsed = new URL(input, "https://machbar.invalid");
  if (
    parsed.origin !== "https://machbar.invalid" ||
    (parsed.pathname !== basePath && parsed.pathname !== appPath) ||
    !parsed.hash.startsWith("#/")
  ) {
    throw AppError.badRequest(
      "auth_return_target_invalid",
      "The sign-in return target is invalid.",
      { returnTo: input },
    );
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function cookieOptions(expires?: Date) {
  return {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax" as const,
    ...(expires
      ? {
          expires,
          maxAge: Math.max(
            0,
            Math.floor((expires.getTime() - Date.now()) / 1000),
          ),
        }
      : {}),
  };
}

function oidcStateCookieOptions() {
  return {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax" as const,
    maxAge: 10 * 60,
  };
}

function authErrorRedirect(
  publicUrl: string,
  basePath: string,
  code: ApiErrorCode,
  details?: Record<string, unknown>,
): string {
  const appPath = basePath === "/" ? "/" : `${basePath}/`;
  const url = new URL(appPath, publicUrl);
  url.searchParams.set("authErrorCode", code);
  if (details !== undefined) {
    url.searchParams.set("authErrorDetails", JSON.stringify(details));
  }
  url.hash = "/today";
  return url.toString();
}

export interface RegisterAuthenticationOptions {
  provider?: OidcProvider;
  mcpOAuthProvider?: McpOAuthProvider;
}

function mcpProtectedResourceMetadataUrl(env: Env): string {
  return new URL(
    "/.well-known/oauth-protected-resource/api/mcp",
    env.oidc!.publicUrl,
  ).toString();
}

function setMcpChallenge(
  reply: FastifyReply,
  env: Env,
  error: unknown,
): void {
  if (!env.mcpOAuth || !env.oidc) return;
  const metadataUrl = mcpProtectedResourceMetadataUrl(env);
  if (
    error instanceof AppError &&
    error.code === "mcp_oauth_insufficient_scope"
  ) {
    reply.header(
      "WWW-Authenticate",
      `Bearer error="insufficient_scope", scope="${env.mcpOAuth.requiredScope}", resource_metadata="${metadataUrl}"`,
    );
    return;
  }
  if (
    error instanceof AppError &&
    (error.code === "mcp_oauth_member_unlinked" ||
      error.code === "mcp_oauth_provider_unavailable")
  ) {
    return;
  }
  const errorParameter =
    error instanceof AppError &&
    (error.code === "mcp_oauth_invalid_token" ||
      error.code === "integration_token_revoked")
      ? ` error="invalid_token"`
      : "";
  reply.header(
    "WWW-Authenticate",
    `Bearer${errorParameter} resource_metadata="${metadataUrl}"`,
  );
}

export function registerAuthentication(
  app: FastifyInstance,
  db: Db,
  env: Env,
  options: RegisterAuthenticationOptions = {},
): void {
  app.register(cookie);
  app.decorateRequest("authMember", null);
  app.decorateRequest("homeAssistantIntegrationId", null);
  app.decorateRequest("mcpAgentId", null);
  app.decorateRequest("mcpScope", null);
  app.decorateRequest("mcpClientId", null);
  app.decorateRequest("mcpCredentialType", null);
  app.decorateRequest("mcpCanRead", false);
  app.decorateRequest("mcpCanWrite", false);

  const service =
    env.oidc === null
      ? null
      : new AuthService(
          db,
          env.oidc,
          options.provider ?? new PocketIdProvider(env.oidc),
        );
  const mcpOAuthProvider =
    options.mcpOAuthProvider ??
    (env.mcpOAuth && env.oidc
      ? new McpOAuthProvider(env.oidc, env.mcpOAuth)
      : undefined);
  const mcpRateLimiter = new McpRequestRateLimiter();

  app.addHook("onRequest", async (request) => {
    request.authMember = service?.memberForSession(
      request.cookies[SESSION_COOKIE],
    ) ?? null;
  });

  app.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.url !== "/api/mcp") return;

    const socket = request.raw.socket;
    if (socket && typeof socket.on === "function") {
      let idleDeadline: ReturnType<typeof setTimeout>;
      const resetIdleDeadline = () => {
        clearTimeout(idleDeadline);
        idleDeadline = setTimeout(() => socket.destroy(), MCP_IDLE_TIMEOUT_MS);
        idleDeadline.unref();
      };
      resetIdleDeadline();
      socket.on("data", resetIdleDeadline);
      const requestDeadline = setTimeout(
        () => socket.destroy(),
        MCP_REQUEST_TIMEOUT_MS,
      );
      requestDeadline.unref();
      const cleanup = () => {
        clearTimeout(idleDeadline);
        clearTimeout(requestDeadline);
        socket.off("data", resetIdleDeadline);
        request.raw.off("aborted", cleanup);
        reply.raw.off("finish", cleanup);
        reply.raw.off("close", cleanup);
      };
      request.raw.once("aborted", cleanup);
      reply.raw.once("finish", cleanup);
      reply.raw.once("close", cleanup);
    }

    const sourceAddress = mcpSourceAddress(
      request.raw.socket.remoteAddress,
      request.headers["x-forwarded-for"],
      env.mcpTrustedProxyIps,
    );
    const sourceRetryAfter = mcpRateLimiter.consumeSource(sourceAddress);
    if (sourceRetryAfter !== null) {
      reply.header("Retry-After", String(sourceRetryAfter));
      request.log.warn(
        { requestId: request.id, category: "source_rate_limit_exceeded" },
        "MCP request rejected",
      );
      throw new AppError(
        429,
        "mcp_rate_limit_exceeded",
        "Too many MCP requests. Retry after the indicated interval.",
      );
    }

    let authenticated: McpAuthentication;
    try {
      authenticated = await authenticateMcpRequest(
        db,
        request.headers.authorization,
        mcpOAuthProvider,
      );
    } catch (error) {
      setMcpChallenge(reply, env, error);
      if (error instanceof AppError) {
        request.log.warn(
          { requestId: request.id, category: error.code },
          "MCP authentication failed",
        );
      }
      throw error;
    }

    request.mcpAgentId = authenticated.agentId;
    request.mcpScope = authenticated.scope;
    request.mcpClientId = authenticated.clientId;
    request.mcpCredentialType = authenticated.credentialType;
    request.mcpCanRead = authenticated.canRead;
    request.mcpCanWrite = authenticated.canWrite;
    request.authMember = authenticated.member;

    const agentIdentity =
      authenticated.agentId === null
        ? `oauth:${authenticated.member.id}`
        : `agent:${authenticated.agentId}`;
    const agentRetryAfter = mcpRateLimiter.consumeAgent(
      sourceAddress,
      agentIdentity,
    );
    if (agentRetryAfter !== null) {
      reply.header("Retry-After", String(agentRetryAfter));
      request.log.warn(
        {
          requestId: request.id,
          agentId: authenticated.agentId,
          category: "agent_rate_limit_exceeded",
        },
        "MCP request rejected",
      );
      throw new AppError(
        429,
        "mcp_rate_limit_exceeded",
        "Too many MCP requests. Retry after the indicated interval.",
      );
    }
  });

  app.addHook("preHandler", async (request, reply) => {
    const routePath = request.routeOptions.url;
    if (!routePath?.startsWith("/api/")) return;
    const policy = authPolicyForRoute(routePath);
    if (policy === "anonymous" || policy === "pairing") return;
    if (policy === "home_assistant") {
      request.homeAssistantIntegrationId = authenticateHomeAssistant(
        db,
        request.headers.authorization,
      ).id;
      return;
    }
    if (policy === "mcp") {
      try {
        const authenticated = await authenticateMcpRequest(
          db,
          request.headers.authorization,
          mcpOAuthProvider,
        );
        if (
          !request.authMember ||
          request.authMember.id !== authenticated.member.id ||
          request.mcpAgentId !== authenticated.agentId ||
          request.mcpScope !== authenticated.scope ||
          request.mcpClientId !== authenticated.clientId ||
          request.mcpCredentialType !== authenticated.credentialType ||
          request.mcpCanRead !== authenticated.canRead ||
          request.mcpCanWrite !== authenticated.canWrite
        ) {
          throw AppError.unauthorized(
            "integration_authentication_required",
            "The MCP credential authorization changed.",
          );
        }
        request.mcpAgentId = authenticated.agentId;
        request.mcpScope = authenticated.scope;
        request.mcpClientId = authenticated.clientId;
        request.mcpCredentialType = authenticated.credentialType;
        request.mcpCanRead = authenticated.canRead;
        request.mcpCanWrite = authenticated.canWrite;
        request.authMember = authenticated.member;
      } catch (error) {
        setMcpChallenge(reply, env, error);
        throw error;
      }
      return;
    }
    if (!service) return;

    if (!request.authMember) {
      throw AppError.unauthorized(
        "authentication_required",
        "Sign in with Pocket ID before accessing this resource.",
      );
    }
    if (
      policy === "human" &&
      isUnsafeMethod(request.method) &&
      request.headers.origin !== env.oidc!.publicUrl
    ) {
      throw AppError.forbidden(
        "request_origin_forbidden",
        "The request origin is not allowed.",
        { origin: request.headers.origin ?? null },
      );
    }
  });

  app.get("/api/auth/status", async (request) => ({
    enabled: service !== null,
    authenticated: request.authMember !== null,
    member: request.authMember,
  }));

  app.get("/api/auth/login", async (request, reply) => {
    if (!service || !env.oidc) {
      throw AppError.notFound(
        "oidc_not_configured",
        "Pocket ID sign-in is not configured.",
      );
    }
    const query = parseOrThrow(loginQuerySchema, request.query, {
      code: "auth_query_invalid",
      message: "The authentication query parameters are invalid.",
    });
    const returnTo = validateReturnTo(query.returnTo, env.basePath);
    const login = await service.beginLogin(returnTo);
    reply.setCookie(
      OIDC_STATE_COOKIE,
      login.correlationState,
      oidcStateCookieOptions(),
    );
    return reply.redirect(login.authorizationUrl.toString());
  });

  app.get("/api/auth/callback", async (request, reply) => {
    if (!service || !env.oidc) {
      throw AppError.notFound(
        "oidc_not_configured",
        "Pocket ID sign-in is not configured.",
      );
    }
    const query = parseOrThrow(callbackQuerySchema, request.query, {
      code: "auth_query_invalid",
      message: "The authentication query parameters are invalid.",
    });
    const correlationState = request.cookies[OIDC_STATE_COOKIE];
    reply.clearCookie(OIDC_STATE_COOKIE, oidcStateCookieOptions());
    if (!correlationState || correlationState !== query.state) {
      return reply.redirect(
        authErrorRedirect(
          env.oidc.publicUrl,
          env.basePath,
          "oidc_browser_mismatch",
        ),
      );
    }
    if (query.error) {
      service.cancelLogin(query.state);
      return reply.redirect(
        authErrorRedirect(
          env.oidc.publicUrl,
          env.basePath,
          "oidc_provider_error",
          {
            providerCode: query.error,
          },
        ),
      );
    }
    const callbackUrl = new URL(request.url, env.oidc.publicUrl);
    let login;
    try {
      login = await service.completeLogin(callbackUrl, query.state);
    } catch (cause) {
      if (cause instanceof AppError) {
        return reply.redirect(
          authErrorRedirect(
            env.oidc.publicUrl,
            env.basePath,
            cause.code,
          ),
        );
      }
      throw cause;
    }
    reply.setCookie(
      SESSION_COOKIE,
      login.sessionToken,
      cookieOptions(login.sessionExpiresAt),
    );
    return reply.redirect(`${env.oidc.publicUrl}${login.returnTo}`);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (!service) {
      throw AppError.notFound(
        "oidc_not_configured",
        "Pocket ID sign-in is not configured.",
      );
    }
    service.logout(request.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, cookieOptions());
    reply.status(204);
    return null;
  });
}
