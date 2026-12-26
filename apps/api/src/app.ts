import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import type { Db } from "./db/client.js";
import type { Env } from "./env.js";
import { AppError } from "./errors.js";
import { registerRoutes } from "./routes/index.js";
import { registerStatic } from "./static.js";
import { registerAuthentication } from "./auth/routes.js";
import type { OidcProvider } from "./auth/oidcClient.js";
import { McpOAuthProvider } from "./integrations/mcpOAuth.js";
import { registerActivityActorResolution } from "./activity/actor.js";
import {
  ChangeNotifier,
  registerChangeNotifications,
} from "./changeNotifier.js";
import {
  registerNotificationRunner,
} from "./notifications/runner.js";
import {
  createWebPushTransport,
  type PushTransport,
} from "./notifications/delivery.js";
import {
  createPaperlessClient,
  type PaperlessClient,
} from "./paperless/client.js";
import { HomeAssistantRequestSignal } from "./integrations/homeAssistantRequests.js";
import { registerIntakeCleanup } from "./intake/cleanup.js";

export interface BuildAppOptions {
  db: Db;
  env: Env;
  logger?: boolean;
  oidcProvider?: OidcProvider;
  mcpOAuthProvider?: McpOAuthProvider;
  changeNotifier?: ChangeNotifier;
  pushTransport?: PushTransport;
  paperlessClient?: PaperlessClient;
}

/** Builds a fully configured Fastify instance. Used by both the production
 * server entrypoint and the integration tests (which pass an in-memory db). */
export function buildApp({
  db,
  env,
  logger = false,
  oidcProvider,
  changeNotifier,
  pushTransport,
  paperlessClient,
  mcpOAuthProvider: suppliedMcpOAuthProvider,
}: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: logger
      ? {
          serializers: {
            req: (request: FastifyRequest) => ({
              method: request.method,
              url: request.url.split("?", 1)[0],
              version: typeof request.headers["accept-version"] === "string"
                ? request.headers["accept-version"]
                : undefined,
              host: request.host,
              remoteAddress: request.ip,
              remotePort: request.socket.remotePort,
            }),
          },
          redact: {
            paths: [
              "req.headers.authorization",
              "req.headers.cookie",
              "req.headers['set-cookie']",
              "req.headers.proxy-authorization",
              "req.headers.x-api-key",
              "res.headers['set-cookie']",
            ],
            censor: "[REDACTED]",
          },
        }
      : false,
  });
  const homeAssistantRequestSignal = new HomeAssistantRequestSignal();
  const notificationTransport =
    pushTransport ??
    (env.push ? createWebPushTransport(env.push) : undefined);
  const paperless =
    paperlessClient ??
    (env.paperless ? createPaperlessClient(env.paperless) : undefined);
  const mcpOAuthProvider =
    suppliedMcpOAuthProvider ??
    (env.mcpOAuth && env.oidc
      ? new McpOAuthProvider(env.oidc, env.mcpOAuth)
      : undefined);

  app.setErrorHandler<FastifyError | AppError>((error, request, reply) => {
    const isMcpRequest = request.routeOptions.url === "/api/mcp";
    if (error instanceof AppError) {
      if (isMcpRequest) {
        reply.status(error.statusCode).send({
          error: {
            code: error.code,
            message: "The MCP request could not be processed.",
          },
        });
        return;
      }
      reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      });
      return;
    }

    // Fastify itself throws typed errors (e.g. `FST_ERR_CTP_EMPTY_JSON_BODY`
    // when a request declares `Content-Type: application/json` but sends no
    // body) before any route handler runs, so they never become `AppError`s.
    // These already carry a genuine 4xx `statusCode` from Fastify — treat
    // that as authoritative and reply with a generic fallback message
    // instead of falling through to the 500 branch below, but without
    // echoing Fastify's own (English, internals-revealing) error message.
    if (typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500) {
      if (isMcpRequest) {
        request.log.warn(
          {
            requestId: request.id,
            agentId: request.mcpAgentId,
            category: error.code ?? "malformed_request",
          },
          "MCP request rejected",
        );
      } else {
        request.log.warn(error);
      }
      reply.status(error.statusCode).send({
        error: {
          code: "malformed_request",
          message: "The request could not be processed.",
          ...(isMcpRequest ? {} : { details: { fastifyCode: error.code } }),
        },
      });
      return;
    }

    if (isMcpRequest) {
      request.log.error(
        {
          requestId: request.id,
          agentId: request.mcpAgentId,
          category: "internal_error",
        },
        "MCP request failed",
      );
    } else {
      request.log.error(error);
    }
    reply.status(500).send({
      error: {
        code: "internal_error",
        message: "An unexpected error occurred.",
      },
    });
  });

  app.addHook("onRequest", async (request) => {
    if (request.headers["x-machbar-preview"] !== undefined) {
      throw AppError.badRequest("malformed_request", "Activation previews are no longer supported.");
    }
  });

  app.get("/api/health", async () => ({ status: "ok" }));

  registerAuthentication(app, db, env, {
    provider: oidcProvider,
    mcpOAuthProvider,
  });
  registerActivityActorResolution(app, db, env);
  registerChangeNotifications(app, changeNotifier ?? new ChangeNotifier());
  registerRoutes(
    app,
    db,
    env,
    notificationTransport,
    paperless,
    mcpOAuthProvider,
    homeAssistantRequestSignal,
  );
  registerNotificationRunner(app, db, env.push, notificationTransport);
  registerIntakeCleanup(app, db, env);
  registerStatic(app, env);

  return app;
}
