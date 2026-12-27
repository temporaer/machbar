import { devices, expect, test as base } from "@playwright/test";
import { createPresenceFixture } from "./presence-fixture.js";

const FOREGROUND_PRESENCE_INTERVAL_MS = 5 * 60 * 1_000;

const test = base.extend<{
  presence: Awaited<ReturnType<typeof createPresenceFixture>>;
}>({
  presence: async ({ page }, use) => {
    const fixture = await createPresenceFixture();
    try {
      await use(fixture);
    } finally {
      await page.close();
      await fixture.close();
    }
  },
});

async function injectSessionCookie(
  context: import("@playwright/test").BrowserContext,
  token: string,
) {
  await context.setExtraHTTPHeaders({
    cookie: `__Host-machbar-session=${token}`,
  });
}

async function readAuthStatus(page: import("@playwright/test").Page) {
  return page.evaluate(async () =>
    (await fetch("/api/auth/status")).json(),
  );
}

test("authenticated devices preserve member presence through a DOM-emulated hidden/return cycle", async ({
  browser,
  page,
  presence,
}, testInfo) => {
  const [firstMember, otherMember] = presence.members;
  const [firstDeviceSession, secondDeviceSession, otherMemberSession] =
    presence.sessions;
  expect(firstDeviceSession.token).not.toBe(secondDeviceSession.token);
  expect(firstMember.id).not.toBe(otherMember.id);

  await page.clock.install();
  await injectSessionCookie(page.context(), firstDeviceSession.token);

  const mobile = testInfo.project.name === "mobile-chrome";
  const device = mobile ? devices["Pixel 7"] : devices["Desktop Chrome"];
  const secondDeviceContext = await browser.newContext({
    viewport: page.viewportSize() ?? device.viewport,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: mobile ? device.deviceScaleFactor : 1,
  });
  const otherMemberContext = await browser.newContext({
    viewport: page.viewportSize() ?? device.viewport,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: mobile ? device.deviceScaleFactor : 1,
  });

  try {
    await injectSessionCookie(secondDeviceContext, secondDeviceSession.token);
    await injectSessionCookie(otherMemberContext, otherMemberSession.token);
    const secondDevicePage = await secondDeviceContext.newPage();
    const otherMemberPage = await otherMemberContext.newPage();
    let firstPresencePosts = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url() === `${presence.baseURL}/api/presence/foreground`
      ) firstPresencePosts += 1;
    });

    await page.goto(presence.baseURL);
    await expect.poll(async () => (await readAuthStatus(page)).member?.id)
      .toBe(firstMember.id);
    await expect.poll(() => presence.presenceRows().map((row) => row.memberId))
      .toEqual([firstMember.id]);

    const secondStatus = await secondDevicePage.goto(presence.baseURL);
    expect(secondStatus?.ok()).toBe(true);
    await expect.poll(async () => (await readAuthStatus(secondDevicePage)).member?.id)
      .toBe(firstMember.id);
    await expect.poll(() => presence.presenceRows().map((row) => row.memberId))
      .toEqual([firstMember.id]);

    const otherMemberStatus = await otherMemberPage.goto(presence.baseURL);
    expect(otherMemberStatus?.ok()).toBe(true);
    await expect.poll(async () => (await readAuthStatus(otherMemberPage)).member?.id)
      .toBe(otherMember.id);
    await expect.poll(() =>
      presence.presenceRows().map((row) => row.memberId).sort((a, b) => a - b),
    ).toEqual([firstMember.id, otherMember.id].sort((a, b) => a - b));

    const maximumTimestamp = "2099-01-01T00:00:00.000Z";
    presence.setPresenceTimestamp(firstMember.id, maximumTimestamp);
    const secondDeviceWrite = await secondDevicePage.evaluate(async () =>
      (await fetch("/api/presence/foreground", { method: "POST" })).status,
    );
    expect(secondDeviceWrite).toBe(204);
    expect(
      presence.presenceRows().find((row) => row.memberId === firstMember.id)
        ?.lastForegroundAt,
    ).toBe(maximumTimestamp);

    const otherMemberPreviousAt = new Date(Date.now() - 10 * 60 * 1_000).toISOString();
    presence.setPresenceTimestamp(otherMember.id, otherMemberPreviousAt);
    const forgedSelectorWrite = await otherMemberPage.evaluate(
      async (forgedMemberId) => {
        const response = await fetch("/api/presence/foreground", {
          method: "POST",
          headers: { "x-machbar-actor-member-id": String(forgedMemberId) },
        });
        return response.status;
      },
      firstMember.id,
    );
    expect(forgedSelectorWrite).toBe(204);
    expect(
      presence.presenceRows().find((row) => row.memberId === otherMember.id)
        ?.lastForegroundAt,
    ).not.toBe(otherMemberPreviousAt);
    expect(
      presence.presenceRows().find((row) => row.memberId === firstMember.id)
        ?.lastForegroundAt,
    ).toBe(maximumTimestamp);

    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
    // This exercises the page's visibility handler, not OS-level backgrounding.
    const setDocumentVisibility = async (visibilityState: "hidden" | "visible") =>
      page.evaluate((state) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: state,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, visibilityState);
    await setDocumentVisibility("hidden");
    await expect.poll(() => page.evaluate(() => document.visibilityState))
      .toBe("hidden");

    const previousForegroundAt = new Date(Date.now() - 10 * 60 * 1_000).toISOString();
    presence.setPresenceTimestamp(firstMember.id, previousForegroundAt);
    await page.clock.fastForward(FOREGROUND_PRESENCE_INTERVAL_MS + 1);
    expect(firstPresencePosts).toBe(1);
    expect(
      presence.presenceRows().find((row) => row.memberId === firstMember.id)
        ?.lastForegroundAt,
    ).toBe(previousForegroundAt);

    await setDocumentVisibility("visible");
    await expect.poll(() => firstPresencePosts).toBe(2);
    await expect.poll(() =>
      presence.presenceRows().find((row) => row.memberId === firstMember.id)
        ?.lastForegroundAt,
    ).not.toBe(previousForegroundAt);

  } finally {
    await secondDeviceContext.close();
    await otherMemberContext.close();
  }
});

test("an invalid session is unauthenticated and cannot write foreground presence", async ({
  page,
  presence,
}) => {
  await injectSessionCookie(
    page.context(),
    presence.expiredSession.token,
  );
  await page.goto(presence.baseURL);

  const status = await readAuthStatus(page);
  expect(status).toMatchObject({
    enabled: true,
    authenticated: false,
    member: null,
  });
  expect(presence.hasAuthSession(presence.expiredSession.token)).toBe(false);
  const write = await page.evaluate(async () => {
    const response = await fetch("/api/presence/foreground", {
      method: "POST",
      headers: { "x-machbar-actor-member-id": "1" },
    });
    return { status: response.status, body: await response.json() };
  });
  expect(write.status).toBe(401);
  expect(write.body.error.code).toBe("authentication_required");
  expect(presence.presenceRows()).toEqual([]);
});
