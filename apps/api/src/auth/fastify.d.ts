import type { ActivityActor, Member, WorkItemScope } from "@machbar/shared";

declare module "fastify" {
  interface FastifyRequest {
    authMember: Member | null;
    homeAssistantIntegrationId: number | null;
    mcpAgentId: number | null;
    mcpScope: WorkItemScope | null;
    mcpClientId: string | null;
    mcpCredentialType: "bearer" | "pocket_id" | "delegated" | null;
    mcpCanRead: boolean;
    mcpCanWrite: boolean;
    activityActor: ActivityActor | null;
  }
}
