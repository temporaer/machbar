import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createPresenceFixture } from "./presence-fixture.js";

test.use({ channel: "chromium" });

test("authenticated worker withdraws retired episodes and retains a live episode", async ({ context, page }) => {
    const fixture = await createPresenceFixture();
    const { app, db, schema, baseURL, members, sessions } = fixture;
    const member = members[0];
    const cookie = `__Host-machbar-session=${sessions[0].token}`;
    const binding = {
      endpoint: `https://push.example/${randomUUID()}`, p256dh: "test-key", auth: "test-auth", locale: "de",
    };
    const request = async (method: "POST" | "PUT", url: string, payload: object, credential?: string) => {
      const headers: Record<string, string> = { cookie, origin: baseURL };
      if (credential) headers.authorization = ["Bearer", credential].join(" ");
      const response = await app.inject({
        method, url, headers, payload,
      });
      expect(response.statusCode, response.body).toBe(url.endsWith("/pair") ? 200 : url.endsWith("/pairing-code") || url === "/api/tasks" ? 201 : 204);
      return response;
    };
    try {
      await context.grantPermissions(["notifications"], { origin: baseURL });
      await context.addCookies([{
        name: "__Host-machbar-session", value: sessions[0].token, url: baseURL.replace("http:", "https:"), secure: true, httpOnly: true, sameSite: "Lax",
      }]);
      await page.goto(`${baseURL}/#/today`);
      expect(await page.evaluate(() => Notification.permission)).toBe("granted");
      await expect.poll(async () => page.evaluate(async () =>
        (await (await fetch("/api/auth/status")).json()).member?.id)).toBe(member.id);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await expect.poll(() => context.serviceWorkers().length).toBeGreaterThan(0);
      const worker = context.serviceWorkers()[0]!;
      // Chromium's test profile has no push service; only the subscription binding is synthetic.
      await worker.evaluate((value) => {
        const registration = (globalThis as unknown as { registration: ServiceWorkerRegistration }).registration;
        registration.pushManager.getSubscription = async () => ({
          toJSON: () => ({ endpoint: value.endpoint, keys: { p256dh: value.p256dh, auth: value.auth } }),
        } as unknown as PushSubscription);
      }, binding);
      await request("PUT", "/api/push/subscription", binding);
      const pairing = (await request("POST", "/api/integrations/home-assistant/pairing-code", {})).json();
      const token = (await request("POST", "/api/integrations/home-assistant/pair", {
        pairingCode: pairing.code, protocolVersion: 4,
      })).json().token;
      const registrationId = randomUUID();
      let sequence = 0;
      const snapshot = async (state: "on" | "off", allowTransitionNotifications: boolean) => {
        const observedAt = new Date(Date.now() + sequence++).toISOString();
        await request("POST", "/api/integrations/home-assistant/context", {
          protocolVersion: 4, observedAt, allowTransitionNotifications, contexts: [], people: [],
          booleanContexts: [{
            registrationId, name: "PV", applicability: "household", personExternalId: null,
            notifyOnAvailable: true, active: true, state, observedAt,
          }],
          intake: { aiTask: { entityId: null, state: "not_configured", supportsAttachments: false }, calendar: { entityId: null, state: "not_configured" } },
        }, token);
      };
      await snapshot("off", false);
      const physical = db.select().from(schema.physicalContexts)
        .where(eq(schema.physicalContexts.externalId, `ha-boolean:${registrationId}`)).get()!;
      const task = (await request("POST", "/api/tasks", {
        title: "PV work", status: "actionable", ownerMemberId: member.id, ownerInheritanceMode: "explicit",
        contextInheritanceMode: "explicit", contextIds: [physical.id],
      })).json();
      await snapshot("on", true);
      await snapshot("off", true);
      await snapshot("on", true);
      const episodes = db.select().from(schema.notificationEvents)
        .where(eq(schema.notificationEvents.entityId, task.id)).all()
        .filter((event: { kind: string }) => event.kind === "context_entered")
        .sort((a: { id: number }, b: { id: number }) => a.id - b.id);
      expect(episodes).toHaveLength(2);
      expect(episodes[0].contextRetiredAt).not.toBeNull();
      expect(episodes[1].contextRetiredAt).toBeNull();
      const oldPayload = fixture.buildNotificationPayload(db, episodes[0], "de");
      const currentPayload = fixture.buildNotificationPayload(db, episodes[1], "de");
      expect(Date.parse(oldPayload.context.expiresAt)).toBeGreaterThan(Date.now());
      expect(Date.parse(currentPayload.context.expiresAt)).toBeGreaterThan(Date.now());
      const legacyTag = `task:${task.id}:context`;
      const durableTag = `task:${task.id}:reminder:now`;
      const validity = await worker.evaluate(async ({ binding: value, memberId, taskId, ids }) => {
        const registration = (globalThis as unknown as { registration: ServiceWorkerRegistration }).registration;
        const subscription = await registration.pushManager.getSubscription();
        const json = subscription!.toJSON();
        const body = JSON.stringify({ recipientMemberId: memberId, endpoint: json.endpoint, ...json.keys,
          episodes: ids.map((id: number) => ({ id, taskId })) });
        const send = (credentials: RequestCredentials) => fetch("/api/push/context-validity", {
          method: "POST", credentials, headers: { "content-type": "application/json" }, body,
        });
        const anonymous = await send("omit");
        const response = await send("same-origin");
        return { bindingMatches: json.endpoint === value.endpoint, anonymousStatus: anonymous.status,
          status: response.status, body: await response.json() };
      }, { binding, memberId: member.id, taskId: task.id, ids: episodes.map((event: { id: number }) => event.id) });
      expect(validity).toEqual({ bindingMatches: true, anonymousStatus: 401, status: 200, body: { validEpisodeIds: [episodes[1].id] } });

      await page.evaluate(async ({ oldPayload, currentPayload, legacyTag, durableTag }) => {
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification(oldPayload.title, { tag: legacyTag, data: { ...oldPayload, tag: legacyTag } });
        await registration.showNotification(currentPayload.title, { tag: currentPayload.tag, data: currentPayload });
        await registration.showNotification("Reminder", { tag: durableTag, data: {
          ...currentPayload, kind: "task_reminder", context: undefined, tag: durableTag,
        } });
      }, { oldPayload, currentPayload, legacyTag, durableTag });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
        .map((item) => ({ tag: item.tag, episodeId: item.data?.context?.episodeId })));
      await expect.poll(async () => (await shown()).sort((a, b) => a.tag.localeCompare(b.tag))).toEqual([
        { tag: currentPayload.tag, episodeId: episodes[1].id }, { tag: durableTag, episodeId: undefined },
      ].sort((a, b) => a.tag.localeCompare(b.tag)));
      await snapshot("off", true);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(shown).toEqual([{ tag: durableTag, episodeId: undefined }]);
    } finally {
      if (!page.isClosed()) {
        await page.evaluate(async () => {
          const registration = await navigator.serviceWorker.getRegistration();
          if (registration) for (const notification of await registration.getNotifications()) notification.close();
        }).catch(() => undefined);
        await page.close();
      }
      await fixture.close();
    }
});

test("service worker closes expired context alerts without closing reminders", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["notifications"], {
    origin: "http://127.0.0.1:4173",
  });
  await page.goto("/#/today");
  const notificationsGranted = await page.evaluate(
    () => Notification.permission === "granted",
  );
  expect(notificationsGranted).toBe(true);
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification("Stale context", {
      tag: "task:42:context",
      data: {
        version: 1,
        kind: "context_entered",
        title: "Stale context",
        body: "This opportunity has expired.",
        tag: "task:42:context",
        recipientMemberId: 2,
        entity: { type: "task", id: 42 },
        context: {
          episodeId: 52,
          expiresAt: new Date(Date.now() - 1).toISOString(),
        },
        actions: [],
      },
    });
    await registration.showNotification("Durable reminder", {
      tag: "task:42:reminder:now",
      data: {
        version: 1,
        kind: "task_reminder",
        title: "Durable reminder",
        body: "Keep this reminder.",
        tag: "task:42:reminder:now",
        recipientMemberId: 2,
        entity: { type: "task", id: 42 },
        actions: [],
      },
    });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));

  await expect.poll(() => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return (await registration.getNotifications()).map((item) => item.tag);
  })).toEqual(["task:42:reminder:now"]);

  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    for (const item of await registration.getNotifications()) item.close();
  });
});
