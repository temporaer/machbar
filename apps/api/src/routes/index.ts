import type { FastifyInstance } from "fastify";
import type { Db } from "../db/client.js";
import { registerActivityRoutes } from "./activity.js";
import { registerContributionRoutes } from "./contributions.js";
import { registerMemberRoutes } from "./members.js";
import { registerProjectRoutes } from "./projects.js";
import { registerRefinementRoutes } from "./refinement.js";
import { registerSearchRoutes } from "./search.js";
import { registerTagRoutes } from "./tags.js";
import { registerTaskRoutes } from "./tasks.js";
import { registerViewRoutes } from "./views.js";
import { registerDebugRoutes } from "./debug.js";
import { registerPushRoutes } from "./push.js";
import { registerPaperlessRoutes } from "./paperless.js";
import type { Env } from "../env.js";
import type { PushTransport } from "../notifications/delivery.js";
import type { PaperlessClient } from "../paperless/client.js";
import { registerHomeAssistantRoutes } from "./homeAssistant.js";
import { registerMcpRoutes } from "./mcp.js";
import { registerMcpOAuthRoutes } from "./mcpOAuth.js";
import type { McpOAuthProvider } from "../integrations/mcpOAuth.js";
import type { HomeAssistantRequestSignal } from "../integrations/homeAssistantRequests.js";
import { registerIntakeRoutes } from "./intake.js";
import { registerCleanupRoundRoutes } from "./cleanupRounds.js";
import { registerGoalRoutes } from "./goals.js";
import { registerAiContextRoutes } from "./aiContext.js";
import { registerReflectionRoutes } from "./reflection.js";
import { registerResponsibilityHandoffRoutes } from "./responsibilityHandoffs.js";
import { registerPresenceRoutes } from "./presence.js";

export function registerRoutes(
  app: FastifyInstance,
  db: Db,
  env: Env,
  pushTransport?: PushTransport,
  paperlessClient?: PaperlessClient,
  mcpOAuthProvider?: McpOAuthProvider,
  homeAssistantRequestSignal?: HomeAssistantRequestSignal,
) {
  registerActivityRoutes(app, db);
  registerPresenceRoutes(app, db);
  registerReflectionRoutes(app, db);
  registerResponsibilityHandoffRoutes(app, db);
  registerContributionRoutes(app, db);
  registerMemberRoutes(app, db);
  registerTagRoutes(app, db);
  registerProjectRoutes(app, db);
  registerTaskRoutes(app, db);
  registerViewRoutes(app, db);
  registerSearchRoutes(app, db);
  registerRefinementRoutes(app, db);
  registerDebugRoutes(app, db);
  registerPushRoutes(app, db, env, pushTransport);
  registerPaperlessRoutes(app, env, paperlessClient);
  registerHomeAssistantRoutes(app, db, env, homeAssistantRequestSignal);
  registerIntakeRoutes(app, db, env, paperlessClient, homeAssistantRequestSignal);
  registerCleanupRoundRoutes(app, db, homeAssistantRequestSignal);
  registerGoalRoutes(app, db, homeAssistantRequestSignal);
  registerAiContextRoutes(app, db);
  registerMcpOAuthRoutes(app, env, mcpOAuthProvider);
  registerMcpRoutes(app, db, env);
}
