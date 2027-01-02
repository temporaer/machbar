import { expect, test } from "@playwright/test";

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
  test.skip(!notificationsGranted, "This browser does not grant notification permission.");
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
    const worker = navigator.serviceWorker.controller ?? registration.active;
    worker?.postMessage({
      type: "machbar:reconcile-context-notifications",
      recipientMemberId: 2,
    });
  });

  await expect.poll(() => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return (await registration.getNotifications()).map((item) => item.tag);
  })).toEqual(["task:42:reminder:now"]);

  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    for (const item of await registration.getNotifications()) item.close();
  });
});
