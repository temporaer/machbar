import type { FastifyInstance } from "fastify";
import type { Db } from "../db/client.js";
import { AppError } from "../errors.js";
import { offerResponsibility, listResponsibilityHandoffs, resolveResponsibilityHandoff } from "../domain/responsibilityHandoffs.js";
import { parseOrThrow } from "../validation.js";
import { z } from "zod";

const offerSchema = z.object({
  entityType: z.enum(["task", "project"]),
  workItemId: z.number().int().positive(),
  recipientMemberId: z.number().int().positive(),
  expectedRevision: z.number().int().positive(),
});
const decisionSchema = z.object({ decision: z.enum(["accept", "decline", "withdraw"]) });

function member(request: { activityActor?: { id: number } | null; authMember?: { id: number } | null }): number {
  const id = request.authMember?.id ?? request.activityActor?.id;
  if (id == null) throw AppError.unauthorized("member_required", "A signed-in member is required.");
  return id;
}

export function registerResponsibilityHandoffRoutes(app: FastifyInstance, db: Db) {
  app.get("/api/responsibility-handoffs", async (request) => listResponsibilityHandoffs(db, { actorMemberId: member(request), viewerMemberId: member(request) }));
  app.post("/api/responsibility-handoffs", async (request, reply) => {
    const body = parseOrThrow(offerSchema, request.body);
    const row = offerResponsibility(db, body.entityType, body.workItemId, body.recipientMemberId, body.expectedRevision, { actorMemberId: member(request), viewerMemberId: member(request) });
    reply.status(201);
    return row;
  });
  app.post<{ Params: { id: string } }>("/api/responsibility-handoffs/:id/resolve", async (request) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw AppError.badRequest("identifier_invalid", "The handoff id must be a positive number.");
    const body = parseOrThrow(decisionSchema, request.body);
    return resolveResponsibilityHandoff(db, id, body.decision, { actorMemberId: member(request), viewerMemberId: member(request) });
  });
}
