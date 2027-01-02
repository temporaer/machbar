import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

type PresenceRow = { memberId: number; lastForegroundAt: string };

export async function createPresenceFixture() {
  const apiDist = path.resolve("apps/api/dist");
  const [{ buildApp }, { openDb }, { runMigrations }, schema, authRepository, { loadEnv }, { buildNotificationPayload }] =
    await Promise.all([
      import(pathToFileURL(path.join(apiDist, "app.js")).href),
      import(pathToFileURL(path.join(apiDist, "db/client.js")).href),
      import(pathToFileURL(path.join(apiDist, "db/migrate.js")).href),
      import(pathToFileURL(path.join(apiDist, "db/schema.js")).href),
      import(pathToFileURL(path.join(apiDist, "auth/repository.js")).href),
      import(pathToFileURL(path.join(apiDist, "env.js")).href),
      import(pathToFileURL(path.join(apiDist, "notifications/delivery.js")).href),
    ]);

  const dataDir = mkdtempSync(path.join(process.cwd(), ".presence-e2e-"));

  const env = loadEnv({
    NODE_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    DATA_DIR: dataDir,
    DATABASE_FILE: "presence.sqlite",
    WEB_DIST_DIR: path.resolve("apps/web/dist"),
    SEED_DATABASE: "false",
    OIDC_ISSUER_URL: "https://identity.example.test",
    OIDC_CLIENT_ID: "presence-e2e",
    OIDC_CLIENT_SECRET: randomUUID(),
    OIDC_PUBLIC_URL: "https://machbar.example.test",
  });
  const { db, close: closeDb } = openDb(env.databasePath);
  runMigrations(db);
  const app = buildApp({
    db,
    env,
    oidcProvider: {
      async createAuthorizationRequest() {
        throw new Error("The presence fixture does not perform interactive OIDC.");
      },
      async exchangeCallback() {
        throw new Error("The presence fixture does not perform interactive OIDC.");
      },
    },
  });

  const members = ["Presence member one", "Presence member two"].map((name) =>
    db
      .insert(schema.members)
      .values({ name: `${name} ${randomUUID()}`, color: "" })
      .returning()
      .get(),
  );
  const sessions = [
    authRepository.createSession(db, members[0].id, 1),
    authRepository.createSession(db, members[0].id, 1),
    authRepository.createSession(db, members[1].id, 1),
  ];
  const expiredSession = authRepository.createSession(db, members[1].id, 1);
  db
    .update(schema.authSessions)
    .set({ expiresAt: "2000-01-01T00:00:00.000Z" })
    .where(eq(
      schema.authSessions.tokenHash,
      authRepository.hashSecret(expiredSession.token),
    ))
    .run();

  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") {
    await app.close();
    closeDb();
    rmSync(dataDir, { recursive: true, force: true });
    throw new Error("The presence fixture could not determine its listening port.");
  }
  const baseURL = `http://localhost:${address.port}`;
  env.oidc.publicUrl = baseURL;

  return {
    baseURL,
    members,
    sessions,
    expiredSession,
    app,
    db,
    schema,
    buildNotificationPayload,
    presenceRows(): PresenceRow[] {
      return db.select().from(schema.memberForegroundPresence).all();
    },
    hasAuthSession(token: string): boolean {
      return db
        .select()
        .from(schema.authSessions)
        .where(eq(schema.authSessions.tokenHash, authRepository.hashSecret(token)))
        .get() !== undefined;
    },
    setPresenceTimestamp(memberId: number, lastForegroundAt: string) {
      db
        .update(schema.memberForegroundPresence)
        .set({ lastForegroundAt })
        .where(eq(schema.memberForegroundPresence.memberId, memberId))
        .run();
    },
    async close() {
      try {
        await app.close();
      } finally {
        closeDb();
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}
