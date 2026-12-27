import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/client.js";
import { SESSION_COOKIE } from "../auth/routes.js";
import { hashSecret } from "../auth/repository.js";
import { AppError } from "../errors.js";

const PRESENCE_WRITE_INTERVAL_MS = 5 * 60 * 1000;

export function registerPresenceRoutes(app: FastifyInstance, db: Db): void {
  app.post("/api/presence/foreground", async (request, reply) => {
    const memberId = request.authMember?.id;
    const token = request.cookies[SESSION_COOKIE];
    if (memberId === undefined || !token) {
      throw AppError.unauthorized(
        "authentication_required",
        "A valid browser session is required.",
      );
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const throttleBefore = new Date(
      now.getTime() - PRESENCE_WRITE_INTERVAL_MS,
    ).toISOString();
    const tokenHash = hashSecret(token);
    db.run(sql`
      INSERT INTO member_foreground_presence (member_id, last_foreground_at)
      SELECT ${memberId}, ${nowIso}
      WHERE EXISTS (
        SELECT 1 FROM auth_sessions
        WHERE auth_sessions.token_hash = ${tokenHash}
          AND auth_sessions.member_id = ${memberId}
          AND auth_sessions.expires_at > ${nowIso}
      )
      ON CONFLICT(member_id) DO UPDATE SET
        last_foreground_at = CASE
          WHEN member_foreground_presence.last_foreground_at < excluded.last_foreground_at
          THEN excluded.last_foreground_at
          ELSE member_foreground_presence.last_foreground_at
        END
      WHERE member_foreground_presence.last_foreground_at <= ${throttleBefore}
    `);
    return reply.code(204).send();
  });
}
