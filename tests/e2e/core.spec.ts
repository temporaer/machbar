import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  ACTIVITY_ACTOR_HEADER,
  calendarDateForInstant,
  type ReviewItem,
} from "@machbar/shared";
import * as jsQRModule from "jsqr";
import type { QRCode } from "jsqr";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PNG } from "pngjs";

const jsQR = jsQRModule.default as unknown as (
  data: Uint8ClampedArray,
  width: number,
  height: number,
) => QRCode | null;

const pageErrors = new WeakMap<Page, string[]>();
const memberIds = new WeakMap<Page, number>();
const memberNames = new WeakMap<Page, string>();
const prerequisiteFixtures = new WeakMap<Page, { projectId: number; sourceId?: number }>();
test.beforeEach(async ({ page, request }) => {
  const errors: string[] = []; pageErrors.set(page, errors);
  page.on("pageerror", error => errors.push(error.message));
  const memberName = `Browser ${randomUUID()}`;
  const result = await request.post("/api/members", { data: { name: memberName } });
  expect(result.ok()).toBeTruthy();
  const member = await result.json();
  memberIds.set(page, member.id);
  memberNames.set(page, memberName);
  await page.addInitScript(id => {
    localStorage.setItem("machbar:identity-member-id", String(id));
    localStorage.setItem("machbar:locale", "de");
  }, member.id);
});
test.afterEach(async ({ page, request }) => {
  const fixture = prerequisiteFixtures.get(page);
  if (fixture?.sourceId !== undefined) {
    expect((await request.delete(`/api/tasks/${fixture.sourceId}`)).ok()).toBe(true);
  }
  if (fixture) {
    expect((await request.delete(`/api/projects/${fixture.projectId}?deleteTasks=true`)).ok()).toBe(true);
    prerequisiteFixtures.delete(page);
  }
  expect(pageErrors.get(page) ?? []).toEqual([]);
});
async function task(page: Page, extra: object = {}) {
  const result = await page.request.post("/api/tasks", { data: { title: `Browser task ${randomUUID()}`, status: "actionable", ...extra } });
  expect(result.status()).toBe(201);
  return result.json();
}

test("Work Today uses the selected member's real inventory for commands", async ({ page, request, isMobile }) => {
  const memberId = memberIds.get(page)!;
  const other = await (await request.post("/api/members", { data: { name: `Other ${randomUUID()}` } })).json();
  const createWork = async (ownerId: number) => {
    const created = await request.post("/api/tasks", {
      headers: { [ACTIVITY_ACTOR_HEADER]: String(ownerId) },
      data: { title: `Work ${randomUUID()}`, status: "actionable", scope: "work", ownerMemberId: ownerId, ownerInheritanceMode: "explicit", dueDate: "2000-01-01" },
    });
    expect(created.status()).toBe(201);
    return created.json();
  };
  const own = await createWork(memberId);
  const foreign = await createWork(other.id);
  await page.addInitScript(() => sessionStorage.setItem("machbar:today-scope", "work"));
  const inventories: Array<Array<{ id: number; revision: number }>> = [];
  page.on("response", async response => {
    if (new URL(response.url()).pathname === "/api/search" && response.ok()) {
      try { inventories.push(await response.json()); } catch { /* Navigation can cancel the initial read. */ }
    }
  });
  await page.goto("/#/today");
  const row = page.locator("li").filter({ hasText: own.title });
  await expect(row).toBeVisible();
  await expect.poll(() => inventories.at(-1)?.find(item => item.id === own.id)?.revision).toBe(own.revision);
  expect(inventories.at(-1)?.find(item => item.id === foreign.id)).toBeUndefined();
  const completed = page.waitForResponse(r => new URL(r.url()).pathname === `/api/tasks/${own.id}/complete`);
  if (isMobile) {
    const box = await row.locator(".task-row-content").boundingBox();
    expect(box).not.toBeNull();
    const x = box!.x + 50, y = box!.y + box!.height / 2;
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const distance of [25, 50, 75, 96]) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + distance, y }] });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
  } else {
    await row.locator(".task-row-checkbox").click();
  }
  expect((await completed).status()).toBe(200);
  const detail = await request.get(`/api/tasks/${own.id}`, { headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) } });
  expect((await detail.json()).status).toBe("done");
});

test("Today keeps the agenda readable and commands disabled when inventory fails", async ({ page, isMobile }) => {
  const item = await task(page, { dueDate: "2000-01-01" });
  const additional = await task(page);
  try {
  let unavailable = true, writes = 0;
  await page.route("**/api/search?**", route => unavailable
    ? route.fulfill({ status: 503, json: { error: { message: "Offline" } } })
    : route.continue());
  page.on("request", request => {
    if (new URL(request.url()).pathname === `/api/tasks/${item.id}/complete` && request.method() === "POST") writes++;
  });
  await page.goto("/#/today");
  const row = page.locator(`[data-workitem-id="${item.id}"]`).first();
  await expect(row).toBeVisible();
  await expect(page.getByRole("group", { name: "Heute" })).toBeVisible();
  await page.getByText(/^Weitere machbare Aufgaben/).click();
  await expect(page.locator(`[data-workitem-id="${additional.id}"]`).first()).toBeVisible();
  await expect(row.getByRole("button", { name: new RegExp(item.title) })).toBeDisabled();
  await expect(page.getByText("Bitte aktualisiere die Ansicht, bevor du diese Aufgabe abschließt.")).toBeVisible();
  await page.keyboard.press("j");
  await page.keyboard.press("Enter");
  const box = await row.boundingBox();
  expect(box).not.toBeNull();
  const x = box!.x + 50, y = box!.y + box!.height / 2;
  if (isMobile) {
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const distance of [25, 50, 75, 96]) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + distance, y }] });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
  } else {
    await page.mouse.click(x, y);
  }
  expect(writes).toBe(0);
  unavailable = false;
  await page.getByRole("button", { name: "Erneut versuchen" }).click();
  await expect(row.getByRole("button", { name: new RegExp(item.title) })).toBeEnabled();
  } finally {
    expect((await page.request.delete(`/api/tasks/${item.id}`)).ok()).toBe(true);
    expect((await page.request.delete(`/api/tasks/${additional.id}`)).ok()).toBe(true);
  }
});

test("guided capture refreshes Inbox when a pending save finishes after navigation", async ({ page }) => {
  const title = `Pending thought ${randomUUID()}`;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const submitted = new Promise<void>(resolve => { started = resolve; });
  await page.route("**/api/tasks", async route => {
    if (route.request().method() !== "POST") return route.continue();
    started();
    await held;
    await route.continue();
  });
  await page.goto("/#/capture/guided");
  await page.getByLabel("Was möchtest du festhalten?").fill(title);
  await page.getByRole("button", { name: "Festhalten" }).click();
  await submitted;
  page.once("dialog", dialog => dialog.accept());
  const inboxRead = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/inbox" && response.request().method() === "GET",
  );
  await page.getByRole("link", { name: "Für jetzt aufhören" }).click();
  await inboxRead;
  await expect(page.getByText(title, { exact: true })).toHaveCount(0);
  const created = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST",
  );
  release();
  const response = await created;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  try {
    await expect(page.getByText(title, { exact: true })).toBeVisible();
  } finally {
    expect((await page.request.delete(`/api/tasks/${saved.id}`)).ok()).toBe(true);
  }
});

test.describe("foreground presence", () => {
test.use({ serviceWorkers: "block" });
test("authenticated browser foreground presence follows real visibility and never sends an actor selector", async ({ page }) => {
  const memberId = memberIds.get(page)!;
  await page.clock.install({ time: "2026-12-27T12:00:00.000Z" });
  const presenceHeaders: Record<string, string>[] = [];
  await page.route("**/api/auth/status", route => route.fulfill({
    json: {
      enabled: true,
      authenticated: true,
      member: { id: memberId, name: "Browser member", color: "#123456", pictureUrl: null, managedByOidc: true },
    },
  }));
  await page.route("**/api/responsibility-handoffs", route => route.fulfill({ json: [] }));
  await page.route("**/api/presence/foreground", async route => {
    presenceHeaders.push(route.request().headers());
    await route.fulfill({ status: 204 });
  });

  await page.goto("/#/today");
  await expect.poll(() => presenceHeaders.length).toBe(1);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.fastForward(5 * 60 * 1_000 + 1);
  expect(presenceHeaders).toHaveLength(1);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => presenceHeaders.length).toBe(2);
  await page.clock.fastForward(5 * 60 * 1_000);
  await expect.poll(() => presenceHeaders.length).toBe(3);

  for (const headers of presenceHeaders) {
    expect(headers[ACTIVITY_ACTOR_HEADER]).toBeUndefined();
  }
  const forged = await page.request.post("/api/presence/foreground", {
    headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) },
  });
  expect(forged.status()).toBe(401);
});
});

function addCalendarDays(value: string, days: number) {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

test("global material results retain keyboard navigation and theme contrast", async ({ page }) => {
  const searchTerm = `Material ${randomUUID()}`;
  let materialNumber = 0;
  const createMaterial = async () => {
    const response = await page.request.post("/api/tasks", {
      data: { title: `${searchTerm} ${++materialNumber}`, kind: "reference" },
    });
    expect(response.status()).toBe(201);
    return response.json();
  };
  await createMaterial();
  await createMaterial();
  await page.goto("/#/today");
  await page.goto("/#/more/all");

  for (const [theme, background, color] of [
    ["light", "rgb(20, 99, 86)", "rgb(255, 255, 255)"],
    ["dark", "rgb(116, 211, 192)", "rgb(7, 20, 17)"],
  ] as const) {
    await page.evaluate(value => localStorage.setItem("machbar:theme", value), theme);
    await page.reload();
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const materialFilter = page.getByRole("button", { name: "Material", exact: true });
    await materialFilter.click();
    await expect(materialFilter).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => materialFilter.evaluate(
      button => getComputedStyle(button).backgroundColor,
    )).toBe(background);
    expect(await materialFilter.evaluate(button => getComputedStyle(button).color)).toBe(color);
  }

  await page.getByRole("textbox", { name: "Suchen" }).fill(searchTerm);
  const results = page.locator(".material-card-list .material-card-open");
  await expect(results).toHaveCount(2);
  const firstResult = results.nth(0);
  const secondResult = results.nth(1);
  const firstTitle = (await firstResult.textContent())!;
  const secondTitle = (await secondResult.textContent())!;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("j");
  await expect(firstResult).toBeFocused();
  await page.keyboard.press("m");
  await expect(page.getByRole("dialog", { name: "Details" })).toBeVisible();
  await expect(page.getByRole("heading", { name: firstTitle, exact: true })).toBeVisible();
  await page.getByRole("dialog", { name: "Details" })
    .getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Details" })).toHaveCount(0);

  await page.goto("/#/today");
  await page.goto("/#/more/all");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("button", { name: "Material", exact: true }).click();
  await page.getByRole("textbox", { name: "Suchen" }).fill(searchTerm);
  const refreshedResults = page.locator(".material-card-list .material-card-open");
  await expect(refreshedResults).toHaveCount(2);
  const refreshedFirst = refreshedResults.nth(0);
  const refreshedSecond = refreshedResults.nth(1);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("j");
  await expect(refreshedFirst).toBeFocused();
  await page.keyboard.press("j");
  await expect(refreshedSecond).toBeFocused();
  expect(await refreshedSecond.textContent()).toBe(secondTitle);
  await page.keyboard.press("k");
  await expect(refreshedFirst).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Details" })).toBeVisible();
  await expect(page.getByRole("heading", { name: firstTitle, exact: true })).toBeVisible();
});

test("Today emphasizes real deadlines and surfaces important ready tasks in both themes", async ({ page, isMobile }) => {
  await page.clock.install({ time: "2026-08-25T00:30:00.000Z" });
  const today = await page.evaluate(() => {
    const date = new Date();
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");
  });
  const soon = addCalendarDays(today, 3);
  const far = addCalendarDays(today, 5);
  const memberId = memberIds.get(page)!;
  const owner = { ownerMemberId: memberId, ownerInheritanceMode: "explicit" };
  const importantUrgent = await task(page, {
    title: `Important urgent ${randomUUID()}`,
    dueDate: today,
    scheduledDate: today,
    priority: 1,
    ...owner,
  });
  const unknownUrgent = await task(page, {
    title: `Unknown urgent ${randomUUID()}`,
    dueDate: soon,
    ...owner,
  });
  const importantReady = await task(page, {
    title: `Important ready ${randomUUID()}`,
    dueDate: far,
    priority: 2,
    ...owner,
  });
  const routineReady = await task(page, {
    title: `Routine ready ${randomUUID()}`,
    ...owner,
  });
  await page.goto("/#/today");

  const urgentRow = page.locator(`[data-workitem-id="${importantUrgent.id}"]`);
  const unknownRow = page.locator(`[data-workitem-id="${unknownUrgent.id}"]`);
  const readyRow = page.locator(`[data-workitem-id="${importantReady.id}"]`);
  const routineRow = page.locator(`[data-workitem-id="${routineReady.id}"]`);
  await expect(urgentRow).toHaveClass(/task-row-attention-important-urgent/);
  await expect(unknownRow).toHaveClass(/task-row-attention-urgent/);
  await expect(readyRow).toHaveClass(/task-row-attention-important/);
  await expect(urgentRow.getByRole("button", {
    name: `${importantUrgent.title} — Wichtig · dringend`,
  })).toBeVisible();
  await expect(unknownRow.getByRole("button", {
    name: `${unknownUrgent.title} — Dringend`,
  })).toBeVisible();
  await expect(readyRow.getByRole("button", {
    name: `${importantReady.title} — Wichtig`,
  })).toBeVisible();
  await expect(page.getByText("Weitere wichtige Aufgaben (1)")).toBeVisible();
  await expect(readyRow).toBeVisible();
  const available = page.locator("details.section").filter({
    hasText: "Weitere machbare Aufgaben",
  });
  await expect(available).not.toHaveAttribute("open");
  await expect(routineRow).not.toBeVisible();
  await available.locator("summary").click();
  await expect(routineRow).toBeVisible();
  await expect(page.locator(`[data-workitem-id="${importantReady.id}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-workitem-id="${routineReady.id}"]`)).toHaveCount(1);
  expect((await (await page.request.get(`/api/tasks/${importantReady.id}`)).json()).priority).toBe(2);
  expect((await (await page.request.get(`/api/tasks/${importantReady.id}`)).json()).dueDate).toBe(far);

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(value => localStorage.setItem("machbar:theme", value), theme);
    await page.reload();
    const importantLabel = page.locator(`[data-workitem-id="${importantUrgent.id}"] .task-row-emphasis-label`);
    const urgentLabel = page.locator(`[data-workitem-id="${unknownUrgent.id}"] .task-row-emphasis-label`);
    const readyLabel = page.locator(`[data-workitem-id="${importantReady.id}"] .task-row-emphasis-label`);
    for (const label of [importantLabel, urgentLabel, readyLabel]) {
      await expect(label).toBeVisible();
      const ratio = await label.evaluate(element => {
        const channel = (value: number) => {
          const normalized = value / 255;
          return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
        };
        const luminance = (color: string) => {
          const values = color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
          const linear = color.startsWith("color(srgb ")
            ? values.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
            : values.map(channel);
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
        };
        const style = getComputedStyle(element);
        const foreground = luminance(style.color);
        const background = luminance(style.backgroundColor);
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      });
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
    for (const [row, expectedText] of [
      [urgentRow, "Fällig:"],
      [urgentRow, "Geplant für:"],
      [readyRow, "Fällig:"],
    ] as const) {
      const metadata = row.locator(".task-row-meta-item").filter({ hasText: expectedText });
      await expect(metadata).toBeVisible();
      const contrast = await metadata.evaluate(element => {
        const luminance = (color: string) => {
          const parts = color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
          const rgb = color.startsWith("color(srgb ") ? parts : parts.map(value => value / 255);
          const linear = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
        };
        const foreground = luminance(getComputedStyle(element).color);
        const background = luminance(getComputedStyle(element.closest(".task-row-content")!).backgroundColor);
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      });
      expect(contrast).toBeGreaterThanOrEqual(4.5);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  }
  if (!isMobile) {
    const button = page.locator(`[data-workitem-id="${importantReady.id}"] .task-row-main`);
    await button.focus();
    await expect(button).toBeFocused();
  }
  for (const created of [importantUrgent, unknownUrgent, importantReady, routineReady]) {
    expect((await page.request.delete(`/api/tasks/${created.id}`)).ok()).toBe(true);
  }
});

test("Today distinguishes mixed priorities without dimming ordinary or low tasks", async ({ page }) => {
  await page.clock.install({ time: "2026-08-25T12:00:00.000Z" });
  const memberId = memberIds.get(page)!;
  const created: Array<{ id: number; title: string }> = [];
  try {
    for (const [label, priority, dueDate] of [
      ["P1", 1, null], ["P2", 2, null], ["P3", 3, null],
      ["Unknown A", null, null], ["Unknown B", null, null],
      ["P4", 4, null], ["P5", 5, null], ["Low urgent", 5, "2026-08-28"],
    ] as const) {
      created.push(await task(page, {
        title: `${label} ${randomUUID()}`,
        priority,
        dueDate,
        scheduledDate: "2026-08-25",
        ownerMemberId: memberId,
        ownerInheritanceMode: "explicit",
      }));
    }
    const row = (index: number) => page.locator(`[data-workitem-id="${created[index]!.id}"]`);
    await page.goto("/#/today");
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(value => localStorage.setItem("machbar:theme", value), theme);
      await page.reload();
      for (const index of [0, 1]) await expect(row(index)).toHaveClass(/task-row-attention-important\b/);
      for (const index of [2, 3, 4]) await expect(row(index)).toHaveClass(/task-row-attention-neutral\b/);
      for (const index of [5, 6]) await expect(row(index)).toHaveClass(/task-row-attention-low\b/);
      await expect(row(7)).toHaveClass(/task-row-attention-urgent\b/);

      const style = async (index: number) => row(index).evaluate(element => {
        const content = element.querySelector<HTMLElement>(":scope > .task-row-content")!;
        const title = content.querySelector<HTMLElement>(".task-row-title")!;
        const luminance = (color: string) => {
          const components = color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
          const rgb = color.startsWith("color(srgb ") ? components : components.map(value => value / 255);
          const linear = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
        };
        const foreground = luminance(getComputedStyle(title).color);
        const background = luminance(getComputedStyle(content).backgroundColor);
        return {
          surface: getComputedStyle(content).backgroundColor,
          edge: getComputedStyle(content).borderInlineStartWidth,
          weight: Number(getComputedStyle(title).fontWeight),
          color: getComputedStyle(title).color,
          opacity: getComputedStyle(content).opacity,
          contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
        };
      });
      const [important, ordinary, unknown, low] = await Promise.all([style(0), style(2), style(3), style(5)]);
      expect(important.surface).not.toBe(ordinary.surface);
      expect(parseFloat(important.edge)).toBeGreaterThan(parseFloat(ordinary.edge));
      expect(important.weight).toBeGreaterThan(ordinary.weight);
      expect(low.weight).toBeLessThan(ordinary.weight);
      expect(low.color).toBe(ordinary.color);
      expect(low.opacity).toBe("1");
      expect(unknown).toEqual(ordinary);
      for (const item of [important, ordinary, unknown, low]) expect(item.contrast).toBeGreaterThanOrEqual(4.5);
      await expect(row(0).getByRole("button", { name: `${created[0]!.title} — Wichtig` })).toBeVisible();
      await expect(row(7).getByRole("button", { name: `${created[7]!.title} — Dringend` })).toBeVisible();
      await row(5).locator(".task-row-main").focus();
      await expect(row(5).locator(".task-row-main")).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    }
    await page.goto("/#/more");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.goto("/#/today");
    await expect(row(0).getByRole("button", { name: `${created[0]!.title} — Important` })).toBeVisible();
    await expect(row(7).getByRole("button", { name: `${created[7]!.title} — Urgent` })).toBeVisible();
  } finally {
    for (const item of created) await page.request.delete(`/api/tasks/${item.id}`);
  }
});

test("Today preserves lifecycle cues in mixed priority outlines", async ({ page }) => {
  test.setTimeout(60_000);
  await page.clock.install({ time: "2026-08-25T12:00:00.000Z" });
  const owner = { ownerMemberId: memberIds.get(page)!, ownerInheritanceMode: "explicit" };
  const created: Array<{ id: number; title: string; revision: number }> = [];
  try {
    const root = await task(page, { title: `Lifecycle root ${randomUUID()}`, scheduledDate: "2026-08-25", ...owner });
    created.push(root);
    const done = await task(page, { title: `Done child ${randomUUID()}`, parentTaskId: root.id, priority: 1, dueDate: "2026-08-24", ...owner });
    const cancelled = await task(page, { title: `Cancelled child ${randomUUID()}`, parentTaskId: root.id, priority: 1, ...owner });
    created.push(done, cancelled);
    for (const [item, command] of [[done, "complete"], [cancelled, "cancel"]] as const) {
      const response = await page.request.post(`/api/tasks/${item.id}/${command}`, { data: { expectedRevision: item.revision } });
      expect(response.ok()).toBe(true);
    }
    const terminalChildren = await Promise.all([done, cancelled].map(async item =>
      (await page.request.get(`/api/tasks/${item.id}`)).json(),
    ));
    const unknown = await task(page, {
      title: `Unknown availability ${randomUUID()}`, parentTaskId: root.id, priority: 2, ...owner,
    });
    created.push(unknown);
    const unknownChild = { ...(await (await page.request.get(`/api/tasks/${unknown.id}`)).json()), effectivelyDeferred: null };
    const waiting = await task(page, {
      title: `Waiting urgent ${randomUUID()}`, priority: 1, dueDate: "2026-08-25", ...owner,
    });
    created.push(waiting);
    const waitResponse = await page.request.put(`/api/tasks/${waiting.id}/external-wait`, {
      data: { waitingFor: "Supplier", revisitDate: "2026-08-25", expectedRevision: waiting.revision },
    });
    expect(waitResponse.ok()).toBe(true);
    const waitingImportant = await task(page, {
      title: `Waiting important ${randomUUID()}`, priority: 2, ...owner,
    });
    created.push(waitingImportant);
    const importantWaitResponse = await page.request.put(`/api/tasks/${waitingImportant.id}/external-wait`, {
      data: { waitingFor: "Reply", revisitDate: "2026-08-25", expectedRevision: waitingImportant.revision },
    });
    expect(importantWaitResponse.ok()).toBe(true);
    const parked = await task(page, {
      title: `Parked urgent ${randomUUID()}`, status: "someday", priority: 1, dueDate: "2026-08-25", ...owner,
    });
    created.push(parked);
    // Today normally prunes terminal descendants; exercise a mixed outline and unknown availability.
    await page.route("**/api/agenda/today?**", async route => {
      const response = await route.fetch();
      const agenda = await response.json();
      for (const bucket of ["overdue", "dueToday", "planned", "dueSoon", "revisit", "shared", "unscheduled"]) {
        const parent = agenda[bucket].find((item: { id: number }) => item.id === root.id);
        if (parent) parent.children = [...parent.children.filter((child: { id: number }) => child.id !== unknown.id), unknownChild, ...terminalChildren];
      }
      await route.fulfill({ response, json: agenda });
    });
    const row = (item: { id: number }) => page.locator(`[data-workitem-id="${item.id}"]`);
    await page.goto("/#/today");
    for (const locale of ["de", "en"] as const) {
      if (locale === "en") {
        await page.goto("/#/more");
        await page.getByRole("button", { name: "English", exact: true }).click();
        await page.addInitScript(() => localStorage.setItem("machbar:locale", "en"));
        await page.goto("/#/today");
      }
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate(value => localStorage.setItem("machbar:theme", value), theme);
        await page.reload();
        await expect(row(root)).toBeVisible();
        await expect(row(root).getByRole("button", { name: locale === "de" ? "2 erledigt anzeigen" : "Show 2 completed" })).toBeVisible();
        await row(root).getByRole("button", { name: locale === "de" ? "2 erledigt anzeigen" : "Show 2 completed" }).click();
        for (const item of [done, cancelled]) {
          const itemRow = row(item);
          await expect(itemRow.getByRole("button", { name: item.title, exact: true })).toBeVisible();
          await expect(itemRow).not.toHaveClass(/task-row-attention-/);
          const content = itemRow.locator(":scope > .task-row-content");
          expect(await content.evaluate(el => parseFloat(getComputedStyle(el).borderInlineStartWidth))).toBe(1);
          await expect(itemRow.locator(".task-row-title")).toHaveCSS("text-decoration-line", "line-through");
        }
        await expect(row(unknown).getByRole("button", {
          name: `${unknown.title} — ${locale === "de" ? "Wichtig — Verfügbarkeit unklar" : "Important — Availability unknown"}`,
        })).toBeVisible();
        await expect(row(waiting)).toHaveClass(/task-row-attention-important-urgent/);
        await expect(row(waiting).getByLabel(locale === "de" ? "Blockiert durch" : "Blocked by")).toBeVisible();
        await expect(row(waiting).locator(".task-row-waiting")).toContainText("Supplier");
        await expect(row(waitingImportant)).toHaveClass(/task-row-attention-important\b/);
        await expect(row(waitingImportant).locator(".task-row-waiting")).toContainText("Reply");
        await expect(row(waitingImportant).locator(".task-row-waiting")).toHaveCSS(
          "color", theme === "light" ? "rgb(135, 91, 0)" : "rgb(242, 199, 111)",
        );
        await expect(row(waitingImportant).getByLabel(locale === "de" ? "Blockiert durch" : "Blocked by")).toBeVisible();
        await expect(row(parked)).toHaveClass(/task-row-attention-important-urgent/);
        await expect(row(parked).locator(".task-row-state-someday")).toHaveText(locale === "de" ? "Später" : "Later");
        await expect(row(parked).locator(".task-row-state-someday")).toHaveCSS(
          "color", theme === "light" ? "rgb(40, 88, 135)" : "rgb(145, 196, 245)",
        );
        for (const metadata of [
          row(waiting).locator(".task-row-waiting"),
          row(waitingImportant).locator(".task-row-waiting"),
          row(parked).locator(".task-row-state-someday"),
          row(parked).locator(".task-row-meta > .task-row-meta-item").first(),
        ]) {
          const values = await metadata.evaluate(element => {
            const luminance = (color: string) => {
              const parts = color.match(/[\d.]+/g)!.slice(0, 3).map(Number);
              const rgb = color.startsWith("color(srgb ") ? parts : parts.map(value => value / 255);
              const linear = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
              return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
            };
            const foreground = luminance(getComputedStyle(element).color);
            const background = luminance(getComputedStyle(element.closest(".task-row-content")!).backgroundColor);
            return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
          });
          expect(values).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    for (const item of created.reverse()) await page.request.delete(`/api/tasks/${item.id}`);
  }
});

test.describe("Today urgency uses the loaded agenda date", () => {
  test.use({ timezoneId: "America/Los_Angeles" });

  test("matches the browser-date agenda cutoff when household date differs", async ({ page }) => {
    await page.clock.install({ time: "2026-08-25T00:30:00.000Z" });
    const previousTimezone = (await (await page.request.get("/api/settings/household")).json()).timezone;
    const memberId = memberIds.get(page)!;
    const owner = { ownerMemberId: memberId, ownerInheritanceMode: "explicit" };
    let scheduledDeadline: { id: number; title: string } | undefined;
    let deadlineOutsideWindow: { id: number; title: string } | undefined;

    try {
      const changedTimezone = await page.request.put("/api/settings/household", {
        data: { timezone: "Europe/Berlin" },
      });
      expect(changedTimezone.ok()).toBe(true);
      const plannedDeadlineTask = await task(page, {
        title: `Planned deadline in window ${randomUUID()}`,
        dueDate: "2026-08-27",
        scheduledDate: "2026-08-24",
        ...owner,
      });
      scheduledDeadline = plannedDeadlineTask;
      const outsideDeadlineTask = await task(page, {
        title: `Deadline outside window ${randomUUID()}`,
        dueDate: "2026-08-28",
        ...owner,
      });
      deadlineOutsideWindow = outsideDeadlineTask;
      const projection = await (await page.request.get(
        `/api/agenda/today?memberId=${memberId}&scope=mine&date=2026-08-24`,
      )).json();
      expect(projection.planned.map((item: { id: number }) => item.id)).toContain(plannedDeadlineTask.id);
      expect(projection.dueSoon.map((item: { id: number }) => item.id)).not.toContain(plannedDeadlineTask.id);
      expect(projection.unscheduled.map((item: { id: number }) => item.id)).toContain(outsideDeadlineTask.id);
      expect(projection.dueSoon.map((item: { id: number }) => item.id)).not.toContain(outsideDeadlineTask.id);

      const agendaRequest = page.waitForRequest(request =>
        new URL(request.url()).pathname === "/api/agenda/today",
      );
      await page.goto("/#/today");
      expect(new URL((await agendaRequest).url()).searchParams.get("date")).toBe("2026-08-24");
      const plannedRow = page.locator(`[data-workitem-id="${plannedDeadlineTask.id}"]`);
      const outsideRow = page.locator(`[data-workitem-id="${outsideDeadlineTask.id}"]`);
      await expect(plannedRow).toHaveClass(/task-row-attention-urgent/);
      await expect(outsideRow).toHaveClass(/task-row-attention-neutral/);
      await expect(plannedRow.getByRole("button", {
        name: `${plannedDeadlineTask.title} — Dringend`,
      })).toBeVisible();
      await page.locator(".today-page details.section").filter({
        hasText: "Weitere machbare Aufgaben",
      }).locator("summary").click();
      await expect(outsideRow.getByRole("button", {
        name: outsideDeadlineTask.title,
      })).toBeVisible();
    } finally {
      if (scheduledDeadline) await page.request.delete(`/api/tasks/${scheduledDeadline.id}`);
      if (deadlineOutsideWindow) await page.request.delete(`/api/tasks/${deadlineOutsideWindow.id}`);
      await page.request.put("/api/settings/household", { data: { timezone: previousTimezone } });
    }
  });
});

test("long priority titles leave sheet controls and content usable in a reduced viewport", async ({ page }) => {
  const title = `Long title ${randomUUID()} ${"word ".repeat(30)}`.trim();
  const item = await task(page, {
    title,
    priority: 3,
    ownerMemberId: memberIds.get(page)!,
    ownerInheritanceMode: "explicit",
  });
  try {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto("/#/today");
    const row = page.locator(`[data-workitem-id="${item.id}"]`);
    await row.locator(".task-row-main").click();
    const detail = page.getByRole("dialog", { name: "Details" });
    await page.setViewportSize({ width: 320, height: 320 });
    const detailHeader = detail.locator(".sheet-header");
    const detailButtons = detailHeader.getByRole("button");
    await expect.poll(() => detailButtons.count()).toBeGreaterThan(1);
    const detailHeading = (await detailHeader.getByRole("heading").boundingBox())!;
    const firstDetailButton = (await detailButtons.first().boundingBox())!;
    expect(firstDetailButton.y).toBeGreaterThanOrEqual(detailHeading.y + detailHeading.height);
    for (const button of await detailButtons.all()) {
      const box = (await button.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(320);
    }
    expect(await detail.locator(".sheet-body").evaluate(element => element.clientHeight)).toBeGreaterThan(60);

    const opener = detail.getByRole("button", { name: /^Priorität:/ });
    await opener.click();
    await page.setViewportSize({ width: 320, height: 260 });
    const sheet = page.getByRole("dialog", { name: `Priorität: ${title}`, exact: true });
    await expect(sheet).toBeVisible();
    const close = sheet.getByRole("button", { name: "Schließen", exact: true });
    const closeBox = (await close.boundingBox())!;
    expect(closeBox.y).toBeGreaterThanOrEqual(0);
    expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(260);
    const headingSize = await sheet.getByRole("heading").evaluate(element => ({
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(headingSize.scrollHeight).toBeGreaterThan(headingSize.height);
    const body = sheet.locator(".sheet-body");
    const bodySize = await body.evaluate(element => ({
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
    }));
    expect(bodySize.height).toBeGreaterThan(60);
    expect(bodySize.scrollHeight).toBeGreaterThan(bodySize.height);
    await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
    expect(await body.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    expect(Math.abs((await close.boundingBox())!.y - closeBox.y)).toBeLessThan(1);
    await sheet.getByRole("button", { name: "2", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(opener).toBeFocused();
    await expect.poll(async () =>
      (await (await page.request.get(`/api/tasks/${item.id}`)).json()).priority,
    ).toBe(2);
  } finally {
    await page.request.delete(`/api/tasks/${item.id}`);
  }
});

test("canonical priority edits refresh Today’s important-work partition", async ({ page }) => {
  const item = await task(page, {
    title: `Promote after confirmed priority ${randomUUID()}`,
    priority: 3,
    ownerMemberId: memberIds.get(page)!,
    ownerInheritanceMode: "explicit",
  });
  try {
    await page.goto("/#/today");
    const row = page.locator(`[data-workitem-id="${item.id}"]`);
    await expect(row).toBeVisible();
    await row.locator(".task-row-main").click();
    const detail = page.getByRole("dialog", { name: "Details" });
    await expect(detail).toBeVisible();
    await detail.getByRole("button", { name: /Priorität.*Normal/ }).click();
    const priorityChoices = page.getByRole("group", { name: "Priorität" });
    await priorityChoices.getByRole("button", { name: "2", exact: true }).click();

    await expect.poll(async () =>
      (await (await page.request.get(`/api/tasks/${item.id}`)).json()).priority,
    ).toBe(2);
    const importantSection = page.locator(".today-page .section").filter({
      hasText: "Weitere wichtige Aufgaben",
    });
    await expect(importantSection.locator(`[data-workitem-id="${item.id}"]`)).toHaveCount(1);
    const availableSection = page.locator(".today-page details.section").filter({
      hasText: "Weitere machbare Aufgaben",
    });
    await expect(availableSection.locator(`[data-workitem-id="${item.id}"]`)).toHaveCount(0);
  } finally {
    await page.request.delete(`/api/tasks/${item.id}`);
  }
});

test("material cards keep mixed content and independent actions in both views", async ({ page }, testInfo) => {
  const longTitle = `Parent${"x".repeat(160)}`;
  const domain = `${"a".repeat(60)}.example.com`;
  const unsolicitedImageRequests: string[] = [];
  page.on("request", request => {
    if (request.url().includes("tracking-pixel.png")) {
      unsolicitedImageRequests.push(request.url());
    }
  });
  const projectResponse = await page.request.post("/api/projects", {
    data: { title: longTitle },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const parent = await task(page, { title: longTitle, projectId: project.id });
  const adjacentAction = await task(page, {
    title: `Adjacent action ${randomUUID()}`,
    projectId: project.id,
  });
  await task(page, {
    title: `Adjacent child action ${randomUUID()}`,
    projectId: project.id,
    parentTaskId: parent.id,
  });
  const title = `Material ${randomUUID()}`;
  const materialResponse = await page.request.post("/api/tasks", {
    data: {
      title,
      kind: "reference",
      projectId: project.id,
      parentTaskId: parent.id,
      notes: `[Quelle](https://${domain}/path)\n\n${"Notes ".repeat(80)} [Reiseplan](https://${domain}/plan) [Further reading](https://other.example)\n\n![Extern](https://tracker.example/tracking-pixel.png)\n\n![Relativ](/tracking-pixel.png)\n\n![Beleg](paperless:41)\n\n[Ticket](paperless:42)`,
    },
  });
  expect(materialResponse.status()).toBe(201);
  const material = await materialResponse.json();
  const nestedAction = await task(page, {
    title: `Material child action ${randomUUID()}`,
    projectId: project.id,
    parentTaskId: material.id,
  });
  const standaloneResponse = await page.request.post("/api/tasks", {
    data: { title: `Standalone material ${randomUUID()}`, kind: "reference" },
  });
  expect(standaloneResponse.status()).toBe(201);
  const standalone = await standaloneResponse.json();
  const standaloneChild = await task(page, {
    title: `Standalone child ${randomUUID()}`,
    parentTaskId: standalone.id,
  });
  const standalonePeer = await task(page, { title: `Standalone peer ${randomUUID()}` });

  await page.context().route("https://other.example/**", route =>
    route.fulfill({ status: 200, contentType: "text/html", body: "Opened" }),
  );

  for (const route of [`/#/projects/${project.id}`, "/#/more/all"]) {
    await page.goto(route);
    if (route.includes("/more/all")) {
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      const status = page.getByRole("combobox", { name: "Status" });
      await status.selectOption("captured");
      await page.getByRole("button", { name: "Material", exact: true }).click();
      await expect(status).toBeDisabled();
      await expect(status).toHaveValue("");
      // The unfiltered card can be replaced mid-Tab when the debounced search lands.
      const filtered = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === "/api/search" && url.searchParams.get("text") === title &&
          url.searchParams.get("kinds") === "reference";
      });
      await page.getByRole("textbox", { name: "Suchen" }).fill(title);
      expect((await filtered).ok()).toBe(true);
    }
    const card = page.locator(".material-card").filter({ hasText: title });
    await expect(card).toBeVisible();
    if (route.includes("/projects/")) {
      const row = page.locator(`[data-workitem-id="${material.id}"]`);
      await expect(row).toHaveClass(/task-row-reference/);
      expect(await page.locator(".task-row-reference-glyph").count()).toBe(0);
      await expect(page.locator(`[data-workitem-id="${adjacentAction.id}"]`))
        .toHaveClass(/task-row-surface-actionable/);
      await expect(row.locator(":scope > .task-row-content .task-row-checkbox")).toHaveCount(0);
      await expect(row.locator(":scope > .task-row-content .task-row-owner-avatar")).toHaveCount(0);
      await expect(row.getByRole("button", { name: `Verschieben: ${title}` }))
        .toBeVisible();
    }
    await expect(card.locator(".material-card-icon svg")).toHaveCount(1);
    await expect(card.locator(".material-card-kind")).toHaveText("Material");
    const open = card.getByRole("button", { name: `Material öffnen: ${title}` });
    const source = card.getByRole("link", { name: `Link öffnen: Quelle, ${domain}` });
    await expect(source).toBeVisible();
    await expect(source).toHaveAttribute("href", `https://${domain}/path`);
    await expect(source).toHaveAttribute("target", "_blank");
    await expect(source).toHaveAttribute("rel", "noopener noreferrer");
    await expect(card.getByRole("link", { name: "Reiseplan" }))
      .toHaveAttribute("href", `https://${domain}/plan`);
    await expect(card.getByRole("link", { name: "Further reading" }))
      .toHaveAttribute("href", "https://other.example");
    const additionalLink = card.getByRole("link", { name: "Further reading" });
    expect(await additionalLink.evaluate(link => {
      const bounds = link.getBoundingClientRect();
      const notes = link.closest(".material-card-notes")!.getBoundingClientRect();
      return bounds.top >= notes.top && bounds.bottom <= notes.bottom;
    })).toBe(true);
    const popupPromise = page.waitForEvent("popup");
    await additionalLink.click();
    const popup = await popupPromise;
    await popup.waitForURL("https://other.example/");
    await popup.close();
    if (route.includes("/projects/")) {
      const childContent = page.locator(`[data-workitem-id="${nestedAction.id}"] > .task-row-content`);
      const peerContent = page.locator(`[data-workitem-id="${adjacentAction.id}"] > .task-row-content`);
      await expect(childContent).toHaveCSS("border-top-width", await peerContent.evaluate(node => getComputedStyle(node).borderTopWidth));
      await expect(childContent).toHaveCSS("padding-left", await peerContent.evaluate(node => getComputedStyle(node).paddingLeft));
    }
    await expect(card.locator(".paperless-attachment-tile")).toHaveCount(2);
    expect(await source.evaluate(node => node.closest("button"))).toBeNull();
    expect(await open.evaluate(node => node.closest("a"))).toBeNull();
    expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await expect(card.locator(".material-card-notes a")).toHaveCount(2);
    const materialImages = await card.locator("img").evaluateAll(images =>
      images.map(image => image.getAttribute("src")),
    );
    expect(materialImages).toContain("/api/integrations/paperless/documents/41/thumbnail");
    expect(materialImages.every(src =>
      src?.startsWith("/api/integrations/paperless/documents/"),
    )).toBe(true);
    // The Pixel emulation has no hardware keyboard, so its Tab focus order is
    // not representative. Keep the keyboard-accessibility assertion on desktop.
    if (!testInfo.project.use.isMobile) {
      await open.focus();
      await page.keyboard.press("Tab");
      await expect(source).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(source).not.toBeFocused();
      await page.keyboard.press("Tab");
      await expect(additionalLink).toBeFocused();
      const keyboardPopupPromise = page.waitForEvent("popup");
      await page.keyboard.press("Enter");
      const keyboardPopup = await keyboardPopupPromise;
      await keyboardPopup.waitForURL("https://other.example/");
      await keyboardPopup.close();
    }
  }
  expect(unsolicitedImageRequests).toEqual([]);

  await page.goto("/#/more/all");
  await page.getByRole("button", { name: "Filter zurücksetzen" }).click();
  const childContent = page.locator(`[data-workitem-id="${standaloneChild.id}"] > .task-row-content`);
  const peerContent = page.locator(`[data-workitem-id="${standalonePeer.id}"] > .task-row-content`);
  await expect(childContent).toBeVisible();
  await expect(peerContent).toBeVisible();
  for (const property of ["border-top-width", "padding-left"] as const) {
    await expect(childContent).toHaveCSS(property, await peerContent.evaluate(
      (node, name) => getComputedStyle(node).getPropertyValue(name), property,
    ));
  }
  const childControls = childContent.locator(":scope > .task-row-leading-controls");
  const peerControls = peerContent.locator(":scope > .task-row-leading-controls");
  await expect(childControls).toHaveCSS("flex-basis", await peerControls.evaluate(
    node => getComputedStyle(node).flexBasis,
  ));

  await page.goto(`/#/projects/${project.id}`);
  const projectCard = page.locator(".material-card").filter({ hasText: title });
  const materialTitle = projectCard.getByRole("button", { name: `Material öffnen: ${title}` });
  await materialTitle.focus();
  await page.keyboard.press("Enter");
  const detail = page.getByRole("dialog", { name: "Details", exact: true });
  await expect(detail).toBeVisible();
  await expect(detail.getByRole("button", { name: "Als Aufgabe behandeln" }))
    .toBeVisible();
  await page.keyboard.press("Escape");
  await expect(materialTitle).toBeFocused();

  let referenceMoves = 0;
  page.on("request", request => {
    if (request.method() === "POST" &&
      request.url().endsWith(`/api/tasks/${material.id}/move`)) referenceMoves += 1;
  });
  const moveHandle = page.locator(`[data-workitem-id="${material.id}"]`)
    .getByRole("button", { name: `Verschieben: ${title}` });
  const projectTree = await (await page.request.get(`/api/projects/${project.id}`)).json();
  const referenceIndex = projectTree.tasks
    .find((item: { id: number }) => item.id === parent.id)
    .children.findIndex((item: { id: number }) => item.id === material.id);
  await moveHandle.focus();
  await page.keyboard.press(referenceIndex === 0 ? "ArrowDown" : "ArrowUp");
  await expect.poll(() => referenceMoves).toBe(1);

  for (const theme of ["light", "dark"]) {
    await page.evaluate(value => localStorage.setItem("machbar:theme", value), theme);
    await page.reload();
    const themedCard = page.locator(".material-card").filter({ hasText: title });
    await expect(themedCard).toBeVisible();
    expect(await themedCard.evaluate(node => getComputedStyle(node).backgroundColor))
      .not.toBe("rgba(0, 0, 0, 0)");
    await expect(page.locator(`[data-workitem-id="${material.id}"]`))
      .not.toHaveClass(/task-row-attention-/);
  }

  await page.goto("/#/more");
  await page.getByRole("button", { name: "English", exact: true }).click();
  await page.goto(`/#/projects/${project.id}`);
  await expect(page.locator(".material-card").filter({ hasText: title })
    .getByRole("link", { name: `Open link: Quelle, ${domain}` })).toBeVisible();

  const deletion = await page.request.delete(`/api/projects/${project.id}?deleteTasks=true`);
  expect(deletion.ok()).toBe(true);
  await page.request.delete(`/api/tasks/${standalone.id}`);
  await page.request.delete(`/api/tasks/${standalonePeer.id}`);
});

async function prerequisiteDestination(page: Page) {
  const projectResponse = await page.request.post("/api/projects", {
    data: { title: `Shortcut project ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const fixture: { projectId: number; sourceId?: number } = { projectId: project.id };
  prerequisiteFixtures.set(page, fixture);
  const prerequisite = await task(page, {
    title: `Destination task ${randomUUID()}`,
    projectId: project.id,
  });
  const source = await task(page, { title: `Planning source ${randomUUID()}` });
  fixture.sourceId = source.id;
  const dependency = await page.request.post(`/api/tasks/${source.id}/dependencies`, {
    data: { dependsOnTaskId: prerequisite.id, expectedRevision: source.revision },
  });
  expect(dependency.ok()).toBe(true);
  const currentSource = await (await page.request.get(`/api/tasks/${source.id}`)).json();
  return { project, prerequisite, source: currentSource };
}

async function focusTaskByKeyboard(page: Page, taskId: number) {
  const targetRow = page.locator(`[data-workitem-id="${taskId}"] .task-row-main`);
  await expect(targetRow).toBeVisible();
  const index = await page.locator("[data-workitem-id]").evaluateAll((rows, targetId) => {
    const visible = rows.filter((row) => !row.closest("details:not([open])"));
    return visible.findIndex((row) => (row as HTMLElement).dataset.workitemId === String(targetId));
  }, taskId);
  expect(index).toBeGreaterThanOrEqual(0);
  for (let step = 0; step <= index; step += 1) await page.keyboard.press("j");
  await expect(targetRow).toBeFocused();
}

async function openPrerequisiteInPlanner(
  page: Page,
  prerequisiteTitle: string,
) {
  const planner = page.getByRole("dialog", { name: "Planung", exact: true });
  await expect(planner).toBeVisible();
  await planner.locator(".task-planning-prerequisite-summary")
    .getByRole("button", { name: prerequisiteTitle, exact: true }).click();
  await expect(page.getByRole("heading", { name: prerequisiteTitle, exact: true })).toBeVisible();
  const dialogs = page.locator(".sheet");
  await expect(dialogs).toHaveCount(2);
  await expect(dialogs.nth(0)).toHaveAttribute("inert");
  await expect(dialogs.nth(1)).not.toHaveAttribute("inert");
}

async function navigatePrerequisiteToProject(
  page: Page,
  projectId: number,
  projectTitle: string,
) {
  await page.getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: projectTitle, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${projectId}$`));
  await expect(page.getByRole("heading", { name: projectTitle, exact: true })).toBeVisible();
}

async function openProjectTaskWorkflow(page: Page, taskId: number, shortcut: "s" | "w") {
  await focusTaskByKeyboard(page, taskId);
  await page.keyboard.press(shortcut);
  const planner = page.getByRole("dialog", { name: "Planung", exact: true });
  await expect(planner).toBeVisible();
  return planner;
}

test("ordinary intake reviews and changes an existing project destination in the real app", async ({ page }, testInfo) => {
  await page.goto("/#/today");
  const memberId = await page.evaluate(() => localStorage.getItem("machbar:identity-member-id")!);
  const actorHeaders = { "x-machbar-actor-member-id": memberId };
  const first = await (await page.request.post("/api/projects", {
    headers: actorHeaders, data: { title: `Intake original ${randomUUID()}` },
  })).json();
  const second = await (await page.request.post("/api/projects", {
    headers: actorHeaders, data: { title: `Intake destination ${randomUUID()}` },
  })).json();
  const code = await (await page.request.post("/api/integrations/home-assistant/pairing-code")).json();
  const paired = await (await page.request.post("/api/integrations/home-assistant/pair", {
    data: { pairingCode: code.code, protocolVersion: 3 },
  })).json();
  const haHeaders = { authorization: `Bearer ${paired.token}` };
  expect((await page.request.post("/api/integrations/home-assistant/context", {
    headers: haHeaders, data: { protocolVersion: 3, observedAt: new Date().toISOString(), contexts: [], people: [],
      intake: { aiTask: { entityId: "ai_task.browser", state: "ok", supportsAttachments: true },
        calendar: { entityId: "calendar.browser", state: "ok" } } },
  })).ok()).toBe(true);
  const created = await page.request.post("/api/intake", { headers: actorHeaders, multipart: { text: "A new step for my project" } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const lease = await (await page.request.get("/api/integrations/home-assistant/requests/next?protocolVersion=3&waitSeconds=0",
    { headers: haHeaders })).json();
  const title = `Reviewed intake action ${randomUUID()}`;
  expect((await page.request.post(`/api/integrations/home-assistant/requests/${lease.id}/complete`, {
    headers: haHeaders, data: { leaseToken: lease.leaseToken, outcome: "succeeded", result: {
      summary: "New work only", calendarEvents: [], warnings: [],
      workItems: [{ key: "step", kind: "action", title, existingProjectId: first.id }],
    } },
  })).status()).toBe(204);
  await page.goto(`/#/intake/${id}`);
  await expect(page.getByText(`Bestehendes Projekt: ${first.title} · Später`, { exact: true })).toBeVisible();
  const updated = await page.request.patch(`/api/projects/${first.id}`, {
    headers: actorHeaders, data: { notes: "Changed after intake review", expectedRevision: first.revision },
  });
  expect(updated.status()).toBe(200);
  let applyRequests = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === `/api/intake/${id}/apply` && request.method() === "POST") applyRequests += 1;
  });
  const apply = page.getByRole("button", { name: /^1 (?:Element|Vorschlag) übernehmen$/ });
  const rejected = page.waitForResponse(response => new URL(response.url()).pathname === `/api/intake/${id}/apply`);
  await apply.click();
  expect((await rejected).status()).toBe(400);
  const guidance = page.getByText(/Das Projektziel hat sich geändert oder ist nicht mehr verfügbar.*erneut.*entferne/);
  await expect(guidance).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("preclaim-destination-guidance.png"), fullPage: true });
  const unchanged = await (await page.request.get(`/api/intake/${id}`, { headers: actorHeaders })).json();
  expect(unchanged).toMatchObject({ status: "ready", error: null, applyResults: null,
    draft: { workItems: [{ existingProjectRevision: first.revision }] } });
  expect((await (await page.request.get(`/api/projects/${first.id}`, { headers: actorHeaders })).json()).tasks).toEqual([]);
  expect(applyRequests).toBe(1);
  const replacement = await (await page.request.post("/api/members", { data: { name: `Other intake viewer ${randomUUID()}` } })).json();
  await page.evaluate(member => {
    const key = "machbar:identity-member-id";
    localStorage.setItem(key, String(member));
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: String(member), storageArea: localStorage }));
  }, replacement.id);
  await expect(page.getByRole("heading", { name: "Verarbeitung abgelaufen" })).toBeVisible();
  await expect(guidance).toHaveCount(0);
  await page.evaluate(member => {
    const key = "machbar:identity-member-id";
    localStorage.setItem(key, member);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: member, storageArea: localStorage }));
  }, memberId);
  await expect(apply).toBeVisible();
  await expect(guidance).toHaveCount(0);
  expect(applyRequests).toBe(1);
  await apply.click();
  await expect(guidance).toBeVisible();
  expect(applyRequests).toBe(2);
  const edit = page.getByRole("button", { name: `Bearbeiten: ${title}`, exact: true });
  await edit.click();
  let dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Kein bestehendes Projekt", exact: true }).click();
  await expect(guidance).toHaveCount(0);
  await dialog.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(edit).toBeFocused();
  await expect(page.getByText(`Bestehendes Projekt: ${first.title} · Später`, { exact: true })).toHaveCount(0);
  await edit.click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: new RegExp(second.title) }).click();
  await dialog.getByRole("button", { name: "Schließen", exact: true }).click();
  await page.getByRole("button", { name: /^1 (?:Element|Vorschlag) übernehmen$/ }).click();
  await expect.poll(async () => (await (await page.request.get(`/api/intake/${id}`, { headers: actorHeaders })).json()).status).toBe("applied");
  const record = await (await page.request.get(`/api/intake/${id}`, { headers: actorHeaders })).json();
  const result = await (await page.request.get(`/api/tasks/${record.applyResults.work[0].workItemId}`, { headers: actorHeaders })).json();
  expect(result).toMatchObject({ title, projectId: second.id });
  expect((await (await page.request.get(`/api/projects/${second.id}`, { headers: actorHeaders })).json()).status).toBe("backlog");
  expect(applyRequests).toBe(3);
});

test("Today keeps a future recurring plan out despite its reached revisit", async ({ page }) => {
  const item = await task(page, {
    scheduledDate: "2030-12-01",
    revisitAt: "2020-01-01T10:00:00.000Z",
    repeatAfterDays: 7,
    allowedDeviationDays: 2,
  });
  let writes = 0;
  page.on("request", request => {
    if (request.url().endsWith(`/api/tasks/${item.id}`) &&
      !["GET", "HEAD"].includes(request.method())) writes += 1;
  });
  const read = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/agenda/today" &&
    response.request().method() === "GET",
  );
  await page.goto("/#/today");
  expect((await read).status()).toBe(200);
  await expect(page.locator(".today-page .loading-state")).toHaveCount(0);
  await expect(page.getByText(item.title, { exact: true })).toHaveCount(0);
  const stored = await (await page.request.get(`/api/tasks/${item.id}`)).json();
  expect(stored).toMatchObject({
    scheduledDate: item.scheduledDate,
    revisitAt: item.revisitAt,
    revision: item.revision,
  });
  expect(writes).toBe(0);
});

test("detail status control is visible on touch and desktop", async ({ page }) => {
  const item = await task(page);
  await page.goto("/#/today");
  await page.goto(`/#/tasks/${item.id}`);
  const control = page.locator(".detail-meta-status-button");
  await expect(control).toBeVisible();
  const bounds = await control.boundingBox();
  expect(bounds!.width).toBeGreaterThan(0);
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
  await expect(page.locator(".task-detail-title-row .task-row-checkbox")).toHaveCount(0);
  await control.click();
  await page.getByRole("group", { name: "Status", exact: true })
    .getByRole("button", { name: "Aufgabe abschließen", exact: true })
    .click();
  await expect.poll(async () => (await (await page.request.get(`/api/tasks/${item.id}`)).json()).status).toBe("done");
});

test("detail documents retain heading actions, ownership and breadcrumb navigation at narrow and large-text sizes", async ({ page }, testInfo) => {
  async function checkHeadingLayout(kind: "task" | "project") {
    for (const [width, fontSize] of [[320, "100%"], [390, "100%"], [320, "200%"]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(size => { document.documentElement.style.fontSize = size; }, fontSize);
      for (const summary of await page.locator(".detail-history > summary").all()) {
        expect(await summary.evaluate(node => {
          const style = getComputedStyle(node);
          return { weight: style.fontWeight, transform: style.textTransform };
        })).toEqual({ weight: "500", transform: "none" });
      }
      for (const section of await page.locator(".detail-disclosure-with-actions").all()) {
        const actionGroup = section.locator(".detail-disclosure-actions");
        const { actionBounds, headingBounds, summaryBounds } = await section.evaluate(node => {
          const bounds = (selector: string) => {
            const rect = node.querySelector(selector)!.getBoundingClientRect();
            return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          };
          return {
            actionBounds: bounds(".detail-disclosure-actions"),
            headingBounds: bounds(".task-detail-disclosure-heading"),
            summaryBounds: bounds("summary"),
          };
        });
        expect(actionBounds!.height).toBeGreaterThanOrEqual(44);
        expect(actionBounds!.width).toBeGreaterThanOrEqual(44);
        expect(headingBounds!.x + headingBounds!.width).toBeLessThanOrEqual(actionBounds!.x);
        expect(actionBounds!.y).toBeGreaterThanOrEqual(summaryBounds!.y - 1);
        expect(actionBounds!.y + actionBounds!.height).toBeLessThanOrEqual(summaryBounds!.y + summaryBounds!.height + 1);
        if (kind === "project" && await section.locator(".project-content-tasks").count()) {
          await section.locator(".project-content-tasks").scrollIntoViewIfNeeded();
          const projectSummary = section.locator(".project-content-tasks > summary");
          const chevron = await projectSummary.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return {
              right: rect.right - Number.parseFloat(style.paddingRight),
              paddingRight: Number.parseFloat(style.paddingRight),
            };
          });
          expect(actionBounds!.x).toBeGreaterThanOrEqual(chevron.right);
          const projectSummaryBounds = await projectSummary.boundingBox();
          const wasOpen = await section.locator(".project-content-tasks").evaluate(
            node => (node as HTMLDetailsElement).open,
          );
          await projectSummary.click({
            position: {
              x: projectSummaryBounds!.width - chevron.paddingRight - 4,
              y: projectSummaryBounds!.height / 2,
            },
          });
          if (wasOpen) await expect(section.locator(".project-content-tasks")).not.toHaveAttribute("open");
          else await expect(section.locator(".project-content-tasks")).toHaveAttribute("open", "");
        }
        for (const button of await actionGroup.locator("button").all()) {
          const buttonBounds = await button.boundingBox();
          expect(buttonBounds!.height).toBeGreaterThanOrEqual(44);
          expect(buttonBounds!.width).toBeGreaterThanOrEqual(44);
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (kind === "task") {
        expect(await page.getByRole("dialog").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
      await page.locator(".detail-disclosure-with-actions").first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`${kind}-details-${width}-${fontSize}.png`), fullPage: true });
    }
    await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
  }
  await page.goto("/#/today");
  const memberId = Number(await page.evaluate(() => localStorage.getItem("machbar:identity-member-id")));
  const projectResponse = await page.request.post("/api/projects", {
    data: { title: `Familienprojekt mit einem langen erklärenden Namen ${randomUUID()}` },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const activated = await page.request.post(`/api/projects/${project.id}/activate`, {
    data: {
      expectedRevision: project.revision,
      ownerMemberId: memberId,
      nextActionTitle: "Projektstart vorbereiten",
    },
  });
  expect(activated.ok(), await activated.text()).toBe(true);
  const item = await task(page, {
    projectId: project.id, ownerInheritanceMode: "inherit", repeatAfterDays: 7, allowedDeviationDays: 0,
    scheduledDate: "2099-05-10",
    title: `Eine ausführlich beschriebene Aufgabe ${randomUUID()}`,
  });
  await page.goto(`/#/tasks/${item.id}`);
  await expect(page.getByText("Vom Projekt geerbt", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Aufgabenverantwortung/ })).toBeVisible();
  await expect(page.locator(".detail-history")).toHaveCount(2);
  for (const history of await page.locator(".detail-history").all()) {
    await expect(history).not.toHaveAttribute("open");
  }
  const taskStructure = page.getByRole("button", { name: "Struktur bearbeiten", exact: true });
  await expect(taskStructure).toBeVisible();
  await expect(taskStructure.locator("..").locator("..").locator("details")).not.toHaveAttribute("open");
  await checkHeadingLayout("task");
  const taskActions = page.getByRole("dialog").getByRole("button", { name: "Weitere Aktionen", exact: true });
  await taskActions.click();
  const deleteAction = page.getByRole("button", { name: "Löschen", exact: true });
  await expect(deleteAction).toHaveClass(/action-tile-danger/);
  await deleteAction.click();
  await page.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await expect(taskActions).toBeFocused();
  const projectLink = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: project.title, exact: true });
  await expect(projectLink).toHaveAttribute("href", `#/projects/${project.id}`);
  for (const activation of ["Control", "middle"] as const) {
    const popup = page.context().waitForEvent("page");
    if (activation === "Control") await projectLink.click({ modifiers: ["Control"] });
    else await projectLink.click({ button: "middle" });
    const otherTab = await popup;
    await expect(otherTab.getByRole("heading", { name: project.title, exact: true })).toBeVisible();
    await otherTab.close();
    await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
  }
  await projectLink.click();
  await expect(page.getByRole("heading", { name: project.title, exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Projektverantwortung/ })).toBeVisible();
  await expect(page.locator(".detail-project-status")).toBeVisible();
  await expect(page.locator(".detail-project-status")).not.toHaveRole("button");
  await page.locator(".project-page-actions").getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
  await expect(page.getByRole("dialog").locator("[data-workflow-action]")).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("button", { name: "Projekt starten", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const projectDetail = await (await page.request.get(`/api/projects/${project.id}`)).json();
  await page.getByRole("button", { name: "Status ändern", exact: true }).click();
  await expect(page.locator("[data-workflow-action]")).toHaveCount(projectDetail.availableActions.length);
  for (const action of projectDetail.availableActions) {
    await expect(page.locator(`[data-workflow-action="${action}"]`)).toBeVisible();
  }
  await page.getByRole("button", { name: "Status ändern", exact: true }).click();

  await checkHeadingLayout("project");
  for (const [label, dialogName] of [
    ["Ergebnis bearbeiten", `Erledigt, wenn …: ${project.title}`],
  ] as const) {
    const action = page.getByRole("button", { name: label, exact: true });
    const details = action.locator("..").locator("..").locator("details");
    await details.locator("summary").click();
    await expect(details).not.toHaveAttribute("open");
    await action.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: dialogName, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(action).toBeFocused();
    await expect(details).not.toHaveAttribute("open");
  }
});

test("project AI prompt shares and copies only selected material", async ({ page }) => {
  const projectTitle = `AI prompt ${randomUUID()}`;
  const projectResponse = await page.request.post("/api/projects", {
    data: { title: projectTitle },
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json();
  const selectedTitle = `Selected source ${randomUUID()}`;
  const unselectedTitle = `Unselected source ${randomUUID()}`;
  const selectedNotes = "[Source](https://example.test/research)\n\n**Keep this annotation.**";
  for (const [title, notes] of [
    [selectedTitle, selectedNotes],
    [unselectedTitle, "Do not include this annotation."],
  ]) {
    const response = await page.request.post("/api/tasks", {
      data: { title, kind: "reference", projectId: project.id, notes },
    });
    expect(response.status()).toBe(201);
  }
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(projectResponse.url()).origin,
  });
  await page.addInitScript(() => {
    const testWindow = window as unknown as {
      __nativeShareData: { title: string; text: string } | null;
    };
    testWindow.__nativeShareData = null;
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: async (data: { title: string; text: string }) => {
        testWindow.__nativeShareData = data;
      },
    });
  });
  await page.goto(`/#/projects/${project.id}`);
  await page.getByRole("button", { name: "KI-Prompt erstellen", exact: true }).click();
  const composer = page.getByRole("dialog", { name: "KI-Prompt erstellen" });
  await composer.getByRole("textbox", { name: "Deine Anweisung" }).fill("Vergleiche die Quelle.");
  await expect(composer.getByRole("checkbox", { name: selectedTitle })).not.toBeChecked();
  await composer.getByRole("checkbox", { name: selectedTitle }).check();
  const expected = `Vergleiche die Quelle.\n\n---\n\n## ${selectedTitle}\n\n${selectedNotes}`;

  await composer.getByRole("button", { name: "Teilen …" }).click();
  await expect.poll(() => page.evaluate(() => (
    window as unknown as { __nativeShareData: { title: string; text: string } | null }
  ).__nativeShareData)).toEqual({
    title: `KI-Prompt erstellen: ${projectTitle}`,
    text: expected,
  });

  await composer.getByRole("button", { name: "Kopieren", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  expect(expected).toContain("[Source](https://example.test/research)");
  expect(expected).toContain("**Keep this annotation.**");
  expect(expected).not.toContain(unselectedTitle);
  expect(expected).not.toContain("Do not include this annotation.");
});

test("project AI prompt keeps drafts on same-project Back until discard is confirmed", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Draft project ${randomUUID()}` },
  })).json();
  const materialResponse = await page.request.post("/api/tasks", {
    data: {
      title: `Draft material ${randomUUID()}`,
      kind: "reference",
      projectId: project.id,
    },
  });
  expect(materialResponse.status()).toBe(201);
  const material = await materialResponse.json();
  await page.goto("/#/projects");
  await page.locator('[data-project-section="later"] > summary').click();
  await page.locator(`[data-workitem-id="${project.id}"] .story-row-main`).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
  await page.getByRole("button", { name: "Aufgaben hinzufügen", exact: true }).click();
  const taskEntry = page.getByRole("dialog", { name: "Aufgaben hinzufügen", exact: true });
  await expect(taskEntry).toBeVisible();
  await taskEntry.getByRole("button", { name: "Schließen", exact: true }).last().click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));

  await page.getByRole("button", { name: "KI-Prompt erstellen", exact: true }).click();
  const composer = page.getByRole("dialog", { name: "KI-Prompt erstellen" });
  const prompt = composer.getByRole("textbox", { name: "Deine Anweisung" });
  const selection = composer.getByRole("checkbox", { name: material.title });
  await prompt.fill("Vergleiche das Material.");
  await selection.check();

  expect(await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  })).toBe(true);

  await page.goBack();
  const confirmation = page.getByRole("dialog", { name: "Ungespeicherte Änderungen", exact: true });
  await expect(confirmation).toBeVisible();
  await expect(confirmation.getByRole("button", { name: "Weiter bearbeiten" })).toBeFocused();
  await confirmation.getByRole("button", { name: "Weiter bearbeiten" }).click();
  await expect(prompt).toHaveValue("Vergleiche das Material.");
  await expect(selection).toBeChecked();
  await expect(selection).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));

  await page.goBack();
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Verwerfen" }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}$`));
  await expect(composer).toHaveCount(0);
});

test("project AI prompt discard confirmation stays visible with overflowing material", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Long prompt project ${randomUUID()}` },
  })).json();
  const materialTitles: string[] = [];
  for (let index = 0; index < 32; index += 1) {
    const title = `Long-list material ${index} ${randomUUID()}`;
    const response = await page.request.post("/api/tasks", {
      data: { title, kind: "reference", projectId: project.id },
    });
    expect(response.status()).toBe(201);
    materialTitles.push(title);
  }

  await page.setViewportSize({ width: 390, height: 460 });
  await page.goto(`/#/projects/${project.id}`);
  await page.getByRole("button", { name: "KI-Prompt erstellen", exact: true }).click();
  const composer = page.getByRole("dialog", { name: "KI-Prompt erstellen" });
  const prompt = composer.getByRole("textbox", { name: "Deine Anweisung" });
  const firstMaterialTitle = materialTitles[0]!;
  const lastMaterialTitle = materialTitles.at(-1)!;
  const selection = composer.getByRole("checkbox", { name: firstMaterialTitle });
  await prompt.fill("Vergleiche das Material.");
  await selection.check();
  await expect(composer.getByRole("checkbox", {
    name: lastMaterialTitle,
  })).not.toBeInViewport();

  await page.keyboard.press("Escape");
  const confirmation = page.getByRole("dialog", { name: "Ungespeicherte Änderungen", exact: true });
  const keepEditing = confirmation.getByRole("button", { name: "Weiter bearbeiten" });
  await expect(confirmation).toBeVisible();
  await expect(keepEditing).toBeInViewport();
  await expect(keepEditing).toBeFocused();
  await keepEditing.click();
  await expect(prompt).toHaveValue("Vergleiche das Material.");
  await expect(selection).toBeChecked();
  await expect(selection).toBeFocused();

  await page.keyboard.press("Escape");
  await confirmation.getByRole("button", { name: "Verwerfen" }).click();
  await expect(composer).toHaveCount(0);
});

test("collapsed project tasks cannot be moved or planned by shortcuts", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Keyboard project ${randomUUID()}` },
  })).json();
  const first = await task(page, { projectId: project.id });
  const second = await task(page, { projectId: project.id });
  const storedOrder = async () => {
    const result = await page.request.get(`/api/projects/${project.id}`);
    expect(result.ok()).toBe(true);
    const detail = await result.json();
    return detail.tasks.map((item: { id: number }) => item.id);
  };
  await page.goto(`/#/projects/${project.id}`);
  const firstRow = page.locator(`[data-workitem-id="${first.id}"] .task-row-main`);
  await expect(firstRow).toBeVisible();
  await page.keyboard.press("j");
  await expect(firstRow).toBeFocused();
  const tasksDisclosure = page.locator(".project-content-tasks");
  await tasksDisclosure.locator("summary").click();
  await expect(firstRow).not.toBeVisible();
  let moves = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(`/api/tasks/${first.id}/move`)) moves += 1;
  });
  await page.keyboard.press("Alt+ArrowDown");
  await page.keyboard.press("s");
  await page.waitForLoadState("networkidle");
  expect(moves).toBe(0);
  expect(await storedOrder()).toEqual([first.id, second.id]);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await tasksDisclosure.locator("summary").click();
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(storedOrder).toEqual([second.id, first.id]);
  expect(moves).toBe(1);
});

test("destination planning and waiting shortcuts open fresh visible workflows after prerequisite navigation", async ({ page }) => {
  const { project, prerequisite, source } = await prerequisiteDestination(page);
  let taskWrites = 0;
  page.on("request", request => {
    if (request.method() === "PATCH" &&
      new URL(request.url()).pathname.startsWith("/api/tasks/")) taskWrites += 1;
  });

  await page.goto("/#/more/all");
  await focusTaskByKeyboard(page, source.id);
  await page.keyboard.press("s");
  await openPrerequisiteInPlanner(page, prerequisite.title);
  await navigatePrerequisiteToProject(page, project.id, project.title);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const planning = await openProjectTaskWorkflow(page, prerequisite.id, "s");
  await planning.locator(`[aria-controls="planning-editor-scheduled-${prerequisite.id}"]`).click();
  await expect(page.locator(`#planning-scheduled-${prerequisite.id}`)).toBeFocused();
  await expect(page.locator(`#planning-scheduled-${source.id}`)).toHaveCount(0);
  expect(taskWrites).toBe(0);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Planung", exact: true })).toHaveCount(0);
  const waiting = await openProjectTaskWorkflow(page, prerequisite.id, "w");
  await expect(waiting.locator(`#planning-editor-waiting-${prerequisite.id}`)).toBeVisible();
  await expect(page.locator(`#planning-waiting-${prerequisite.id}`)).toBeFocused();
  await expect(page.locator(`#planning-waiting-${source.id}`)).toHaveCount(0);
  expect(taskWrites).toBe(0);

  await page.goBack();
  await expect(page).toHaveURL(/#\/more\/all$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(taskWrites).toBe(0);
});

test("dirty planner navigation requires Stay, Save, or Discard before opening a destination workflow", async ({ page }) => {
  const { project, prerequisite, source } = await prerequisiteDestination(page);
  const taskPatches: Array<{ taskId: number; body: Record<string, unknown> }> = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "PATCH" && path.startsWith("/api/tasks/")) {
      taskPatches.push({
        taskId: Number(path.split("/").at(-1)),
        body: request.postDataJSON() as Record<string, unknown>,
      });
    }
  });

  const setDraftDate = async (date: string) => {
    await page.locator(`[aria-controls="planning-editor-scheduled-${source.id}"]`).click();
    const input = page.locator(`#planning-scheduled-${source.id}`);
    await expect(input).toBeVisible();
    await input.fill(date);
    await input.press("Tab");
    await expect(input).toHaveValue(date);
  };
  const clickProjectBreadcrumb = async () => {
    await page.getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: project.title, exact: true }).click();
    return page.getByRole("dialog", { name: "Verwerfen", exact: true });
  };
  const navigateToDestination = async () => {
    await openPrerequisiteInPlanner(page, prerequisite.title);
    return clickProjectBreadcrumb();
  };
  const openSourcePlanner = async () => {
    await focusTaskByKeyboard(page, source.id);
    await page.keyboard.press("s");
    await expect(page.getByRole("dialog", { name: "Planung", exact: true })).toBeVisible();
  };
  await page.goto("/#/today");
  await page.getByRole("link", { name: "Suchen", exact: true }).click();
  await expect(page).toHaveURL(/#\/more\/all$/);
  await openSourcePlanner();
  const savedDate = "21.12.2026";
  await setDraftDate(savedDate);
  const pendingBack = page.goBack();
  let prompt = page.getByRole("dialog", { name: "Verwerfen", exact: true });
  await expect(prompt).toBeVisible();
  await pendingBack;
  await expect(page).toHaveURL(/#\/more\/all$/);
  await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await expect(page.locator(`#planning-scheduled-${source.id}`)).toHaveValue(savedDate);
  expect(taskPatches).toHaveLength(0);

  prompt = await navigateToDestination();
  await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await expect(page).toHaveURL(/#\/more\/all$/);
  await expect(page.locator(`#planning-scheduled-${source.id}`)).toHaveValue(savedDate);
  expect(taskPatches).toHaveLength(0);

  prompt = await clickProjectBreadcrumb();
  await prompt.getByRole("button", { name: "Speichern", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(taskPatches).toHaveLength(1);
  expect(taskPatches[0]).toMatchObject({
    taskId: source.id,
    body: { scheduledDate: "2026-12-21" },
  });
  expect((await (await page.request.get(`/api/tasks/${source.id}`)).json()).scheduledDate).toBe("2026-12-21");

  const destinationPlanning = await openProjectTaskWorkflow(page, prerequisite.id, "s");
  await destinationPlanning.locator(`[aria-controls="planning-editor-scheduled-${prerequisite.id}"]`).click();
  await expect(page.locator(`#planning-scheduled-${prerequisite.id}`)).toBeFocused();
  await expect(page.locator(`#planning-scheduled-${source.id}`)).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/#\/more\/all$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/#\/more\/all$/);
  await openSourcePlanner();

  const discardedDate = "24.12.2026";
  await setDraftDate(discardedDate);
  prompt = await navigateToDestination();
  await prompt.getByRole("button", { name: "Verwerfen", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(taskPatches).toHaveLength(1);
  expect((await (await page.request.get(`/api/tasks/${source.id}`)).json()).scheduledDate).toBe("2026-12-21");

  const destinationWaiting = await openProjectTaskWorkflow(page, prerequisite.id, "w");
  await expect(destinationWaiting.locator(`#planning-editor-waiting-${prerequisite.id}`)).toBeVisible();
  await expect(page.locator(`#planning-waiting-${prerequisite.id}`)).toBeFocused();
  await expect(page.locator(`#planning-waiting-${source.id}`)).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/#\/more\/all$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#\\/projects\\/${project.id}$`));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(taskPatches).toHaveLength(1);
});

test("pending detail writes retain enabled disclosure navigation and modal boundaries", async ({ page }) => {
  const item = await task(page);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/tasks/${item.id}`, async route => {
    if (route.request().method() === "PATCH") {
      await held;
    }
    await route.continue();
  });

  await page.goto(`/#/tasks/${item.id}`);
  const titleField = page.locator(".task-detail-title-field");
  await expect(titleField).toBeVisible();
  await titleField.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  const titleInput = titleField.locator("#task-title");
  await titleInput.fill(`${item.title} pending`);
  const patch = page.waitForRequest(request =>
    request.url().endsWith(`/api/tasks/${item.id}`) && request.method() === "PATCH",
  );
  await page.locator(".sheet-header").getByRole("button", { name: "Speichern", exact: true }).click();
  await patch;

  const content = page.locator("fieldset.task-detail-content");
  await expect(content).toHaveAttribute("disabled", "");
  const close = page.getByRole("button", { name: "Schließen", exact: true });
  const summaries = page.getByRole("dialog").locator("summary");
  await expect(summaries.first()).toBeVisible();
  const firstSummary = summaries.first();
  const disabledInput = content.locator("input").first();
  await expect(disabledInput).toBeDisabled();
  await disabledInput.focus();
  await expect(disabledInput).not.toBeFocused();

  await firstSummary.focus();
  await expect(firstSummary).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("dialog")).toContainText("Teilaufgaben");

  const lastSummary = page.getByRole("dialog").locator("summary:visible").last();
  await expect(lastSummary).toBeVisible();
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(lastSummary).toBeFocused();
  await lastSummary.focus();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();

  release();
  await expect(page.getByRole("heading", { name: `${item.title} pending`, exact: true })).toBeVisible();
  await expect(content).not.toHaveAttribute("disabled");
});

test("attachment dialog returns focus to the stable actions trigger", async ({ page }) => {
  const item = await task(page);
  await page.goto(`/#/tasks/${item.id}`);
  const actions = page.getByRole("button", { name: "Weitere Aktionen", exact: true });
  await actions.click();
  await page.getByRole("button", { name: "Anhang hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(actions).toBeFocused();
});

test("a direct attachment and subsequent checklist toggle use consecutive task revisions", async ({ page }) => {
  const item = await task(page, { notes: "- [ ] Check receipt" });
  await page.route("**/api/integrations/paperless/documents", route => route.fulfill({
    json: { id: 91, title: "receipt", originalFileName: "receipt.pdf", mimeType: "application/pdf" },
  }));
  try {
    await page.goto(`/#/tasks/${item.id}`);
    await page.getByRole("button", { name: "Weitere Aktionen", exact: true }).click();
    await page.getByRole("button", { name: "Anhang hinzufügen", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Anhang" });
    const attachmentWrite = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/tasks/${item.id}` && response.request().method() === "PATCH");
    await dialog.getByLabel("Datei auswählen").setInputFiles({
      name: "receipt.pdf", mimeType: "application/pdf", buffer: Buffer.from("sample"),
    });
    const attachmentResponse = await attachmentWrite;
    expect(attachmentResponse.status()).toBe(200);
    expect(attachmentResponse.request().postDataJSON().expectedRevision).toBe(item.revision);
    const attached = await attachmentResponse.json();
    expect(attached.revision).toBe(item.revision + 1);
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await (await page.request.get(`/api/tasks/${item.id}`)).json()).revision)
      .toBe(attached.revision);
    const checkbox = page.getByRole("checkbox", { name: "Check receipt" });
    await expect(checkbox).toBeEnabled();
    const checklistWrite = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/tasks/${item.id}` && response.request().method() === "PATCH");
    await checkbox.click();
    const checklistResponse = await checklistWrite;
    expect(checklistResponse.status()).toBe(200);
    expect(checklistResponse.request().postDataJSON().expectedRevision).toBe(attached.revision);
    const checked = await (await page.request.get(`/api/tasks/${item.id}`)).json();
    expect(checked.revision).toBe(attached.revision + 1);
    expect(checked.notes).toContain("- [x] Check receipt");
    expect(checked.notes).toContain("[receipt.pdf](paperless:91)");
  } finally {
    expect((await page.request.delete(`/api/tasks/${item.id}`)).ok()).toBe(true);
  }
});

test("two real app sessions converge after another client saves", async ({ page, browser }) => {
  const item = await task(page);
  await page.goto(`/#/tasks/${item.id}`);
  await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
  const second = await browser.newContext();
  try {
    const other = await second.newPage();
    const member = await page.evaluate(() => localStorage.getItem("machbar:identity-member-id"));
    await other.addInitScript(id => { localStorage.setItem("machbar:identity-member-id", id!); localStorage.setItem("machbar:locale", "de"); }, member);
    await other.goto(page.url());
    await expect(other.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
    const changed = `Changed in another session ${randomUUID()}`;
    await other.evaluate(async ({ id, title, revision }) => {
      const response = await fetch(`/api/tasks/${id}`, { method: "PATCH", headers: { "content-type": "application/json", "x-machbar-client-id": "other-session" }, body: JSON.stringify({ title, expectedRevision: revision }) });
      if (!response.ok) throw new Error(await response.text());
    }, { id: item.id, title: changed, revision: item.revision });
    await expect(page.getByRole("heading", { name: changed, exact: true })).toBeVisible({ timeout: 10000 });
    await expect(other.getByRole("heading", { name: changed, exact: true })).toBeVisible();
    const stale = await page.request.patch(`/api/tasks/${item.id}`, { data: { title: "Stale", expectedRevision: item.revision } });
    expect(stale.status()).toBe(409);
    await page.context().setOffline(true);
    const current = await (await other.request.get(`/api/tasks/${item.id}`)).json();
    const afterReconnect = `Saved while disconnected ${randomUUID()}`;
    expect((await other.request.patch(`/api/tasks/${item.id}`, { data: { title: afterReconnect, expectedRevision: current.revision } })).ok()).toBeTruthy();
    await expect(page.getByRole("heading", { name: changed, exact: true })).toBeVisible();
    await page.context().setOffline(false);
    await expect(page.getByRole("heading", { name: afterReconnect, exact: true })).toBeVisible({ timeout: 10000 });
  } finally { await second.close(); }
});

test("changing identity retires a held read in the real app provider tree", async ({ page }) => {
  const created = await page.request.post("/api/projects", {
    data: { title: `Old identity read ${randomUUID()}` },
  });
  expect(created.status()).toBe(201);
  const project = await created.json();
  const memberResponse = await page.request.post("/api/members", {
    data: { name: `Replacement identity ${randomUUID()}` },
  });
  expect(memberResponse.status()).toBe(201);
  const member = await memberResponse.json();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  let finished = false;
  let reads = 0;
  await page.route(`**/api/projects/${project.id}`, async route => {
    if (route.request().method() !== "GET" || ++reads !== 1) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    started = true;
    await held;
    await route.fulfill({ response });
    finished = true;
  });
  try {
    await page.goto(`/#/projects/${project.id}`);
    await expect.poll(() => started).toBe(true);
    const title = `Current identity read ${randomUUID()}`;
    expect((await page.request.patch(`/api/projects/${project.id}`, {
      data: { title, expectedRevision: project.revision },
    })).ok()).toBeTruthy();
    await page.evaluate(id => {
      const key = "machbar:identity-member-id";
      localStorage.setItem(key, String(id));
      window.dispatchEvent(new StorageEvent("storage", {
        key, newValue: String(id), storageArea: localStorage,
      }));
    }, member.id);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    release();
    await expect.poll(() => finished).toBe(true);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: project.title, exact: true })).toHaveCount(0);
  } finally {
    release();
  }
});

test("a denied criterion edit discards its draft despite an authorized task refresh", async ({ page }) => {
  const item = await task(page);
  const added = await page.request.post(`/api/tasks/${item.id}/criteria`, {
    data: { text: "Saved criterion" },
  });
  expect(added.ok()).toBeTruthy();
  const detail = await added.json();
  const criterion = detail.acceptanceCriteria.find((entry: { text: string }) => entry.text === "Saved criterion");
  expect(criterion).toBeDefined();
  const path = `/api/tasks/${item.id}`;
  await page.route(`**${path}/criteria/${criterion.id}`, route => {
    if (route.request().method() !== "PATCH") return route.continue();
    return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Write denied." } } });
  });
  await page.goto(`/#/tasks/${item.id}`);
  const row = page.locator(".criterion-row").filter({
    has: page.getByRole("checkbox", { name: criterion.text, exact: true }),
  });
  await page.getByPlaceholder("Erledigt, wenn …", { exact: true }).fill("Discard this new criterion too");
  await row.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  const input = row.getByRole("textbox");
  await input.fill("Discard this criterion draft");
  const denied = page.waitForResponse(response =>
    new URL(response.url()).pathname === `${path}/criteria/${criterion.id}` && response.status() === 403,
  );
  await row.getByRole("button", { name: "Speichern", exact: true }).click();
  await (await denied).finished();
  const refresh = page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === "GET",
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  expect((await refresh).status()).toBe(200);
  await expect(input).toHaveAttribute("readonly", "");
  await expect(input).toHaveValue(criterion.text);
  await expect(page.getByPlaceholder("Erledigt, wenn …", { exact: true })).toHaveValue("");
  await expect(page.locator(".capture-error[role=alert]")).toBeVisible();
  await row.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  await expect(input).toHaveValue(criterion.text);
});

test("a confirmed split consumes its submitted draft across identity replacement", async ({ page }) => {
  const item = await task(page, { status: "captured" });
  const otherResponse = await page.request.post("/api/members", { data: { name: `Replacement ${randomUUID()}` } });
  expect(otherResponse.ok()).toBeTruthy();
  const other = await otherResponse.json();
  const path = `/api/tasks/${item.id}/children/batch`;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let committed = false;
  await page.route(`**${path}`, async route => {
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    committed = true;
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.goto(`/#/tasks/${item.id}`);
    const memberId = await page.evaluate(() => localStorage.getItem("machbar:identity-member-id"));
    const storageKey = `machbar:steps:task-${item.id}-member-${memberId}`;
    await page.getByRole("button", { name: "Teilaufgaben hinzufügen", exact: true }).click();
    await page.getByPlaceholder("Schritt …").nth(0).fill("Already created first step");
    await page.getByPlaceholder("Schritt …").nth(1).fill("Already created second step");
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storageKey)).not.toBeNull();
    await page.getByRole("button", { name: "2 Teilaufgaben anlegen", exact: true }).click();
    await expect.poll(() => committed).toBe(true);
    await page.evaluate(id => {
      const key = "machbar:identity-member-id";
      localStorage.setItem(key, String(id));
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: String(id), storageArea: localStorage }));
    }, other.id);
    await expect(page.getByPlaceholder("Schritt …")).toHaveCount(0);
    const confirmation = page.waitForResponse(response => new URL(response.url()).pathname === path);
    release();
    await (await confirmation).finished();
    await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), storageKey)).toBeNull();
    await page.evaluate(id => {
      const key = "machbar:identity-member-id";
      localStorage.setItem(key, id);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: id, storageArea: localStorage }));
    }, memberId!);
    await page.getByRole("button", { name: "Aufgabe aufteilen", exact: true }).click();
    await expect(page.getByPlaceholder("Schritt …")).toHaveCount(1);
    await expect(page.getByPlaceholder("Schritt …").nth(0)).toHaveValue("");
    const stored = await (await page.request.get(`/api/tasks/${item.id}`)).json();
    expect(stored.status).toBe("actionable");
    expect(stored.children.map((child: { title: string }) => child.title)).toEqual([
      "Already created first step", "Already created second step",
    ]);
  } finally {
    release();
  }
});

test("a stale project deadline can reload after an outage without replaying the save", async ({ page }) => {
  const created = await page.request.post("/api/projects", { data: { title: `Deadline retry ${randomUUID()}` } });
  expect(created.status()).toBe(201);
  const project = await created.json();
  const path = `/api/projects/${project.id}`;
  let offline = false;
  let writes = 0;
  await page.route(`**${path}`, route => {
    if (route.request().method() === "PATCH") {
      writes += 1;
      if (writes === 1) {
        offline = true;
        return route.fulfill({ status: 409, json: { error: { code: "stale_write_conflict", message: "Changed project." } } });
      }
    } else if (offline && route.request().method() === "GET") {
      return route.fulfill({ status: 503, json: { error: { code: "internal_error", message: "Offline." } } });
    }
    return route.continue();
  });
  await page.goto(`/#/projects/${project.id}`);
  await page.getByRole("button", { name: "+ Deadline hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Projekt-Deadline", exact: true });
  const date = dialog.getByLabel("Fällig", { exact: true });
  await date.fill("31.04.2024");
  await date.press("Tab");
  await expect(dialog.getByRole("alert")).toHaveText("Datum nicht erkannt");
  await expect(date).toHaveValue("31.04.2024");
  await expect(date).toHaveAttribute("aria-invalid", "true");
  await date.fill("15.12.2099");
  await date.press("Enter");
  const retry = dialog.getByRole("button", { name: "Erneut versuchen", exact: true });
  await expect(retry).toBeVisible();
  await expect(date).toHaveValue("15.12.2099");
  expect(writes).toBe(1);
  offline = false;
  const successfulReload = page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === "GET" && response.status() === 200,
  );
  await retry.click();
  await successfulReload;
  await expect(retry).toBeEnabled();
  expect(writes).toBe(1);
  await expect(date).toHaveValue("15.12.2099");
  await retry.click();
  await expect.poll(async () => {
    const saved = await (await page.request.get(path)).json();
    return { dueDate: saved.dueDate, status: saved.status };
  }).toEqual({ dueDate: "2099-12-15", status: "backlog" });
  expect(writes).toBe(2);
  await expect(retry).toHaveCount(0);
});

test("a superseded dependency search cannot discard the current planning draft", async ({ page }) => {
  const item = await task(page);
  const candidate = await task(page, { title: `New dependency ${randomUUID()}` });
  const oldQuery = `Obsolete query ${randomUUID()}`;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  let writes = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/tasks/") && request.method() !== "GET") writes += 1;
  });
  await page.route("**/api/search?**", async route => {
    if (new URL(route.request().url()).searchParams.get("text") !== oldQuery) return route.continue();
    started = true;
    await held;
    return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Obsolete search denial." } } });
  });
  try {
    await page.goto(`/#/tasks/${item.id}`);
    await page.getByRole("button", { name: "Wartet auf …", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Planung", exact: true });
    const waiting = dialog.getByRole("textbox", { name: "Wartet auf", exact: true });
    await waiting.fill("Keep the current planning draft");
    await dialog.locator(`[aria-controls="planning-editor-dependencies-${item.id}"]`).click();
    const search = dialog.getByPlaceholder("Aufgabe suchen, die zuerst erledigt werden muss");
    await search.fill(oldQuery);
    await expect.poll(() => started).toBe(true);
    await search.fill(candidate.title);
    const result = dialog.getByRole("button", { name: `Abhängigkeit hinzufügen: ${candidate.title}`, exact: true });
    await expect(result).toBeVisible();
    const obsolete = page.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/search" && response.status() === 403,
    );
    release();
    await (await obsolete).finished();
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(waiting).toHaveValue("Keep the current planning draft");
    await expect(result).toBeVisible();
    expect(writes).toBe(0);
    expect((await (await page.request.get(`/api/tasks/${item.id}`)).json()).externalWait).toBeNull();
  } finally {
    release();
  }
});

for (const targetType of ["task", "project"] as const) {
  test(`a denied ${targetType} title write ends editing despite an authorized refresh`, async ({ page }) => {
    const created = await page.request.post(`/api/${targetType}s`, {
      data: { title: `Saved title ${randomUUID()}` },
    });
    expect(created.status()).toBe(201);
    const item = await created.json();
    const path = `/api/${targetType}s/${item.id}`;
    let status = 403;
    let writes = 0;
    await page.route(`**${path}`, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      writes += 1;
      return route.fulfill({
        status,
        json: { error: { code: status === 403 ? "forbidden" : "internal_error", message: "Write failed." } },
      });
    });
    await page.goto(`/#/${targetType}s/${item.id}`);
    const heading = page.getByRole("heading", { name: item.title, exact: true });
    await expect(heading).toBeVisible();
    const section = page.locator(targetType === "task" ? ".field" : ".page-header").filter({ has: heading });
    await section.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    const input = page.getByRole("textbox", { name: targetType === "task" ? "Titel" : "Projekttitel", exact: true });
    await input.fill("Discard this denied draft");
    const refresh = page.waitForResponse(response =>
      new URL(response.url()).pathname === path && response.request().method() === "GET",
    );
    await page.getByRole("button", { name: "Speichern", exact: true }).click();
    expect((await refresh).status()).toBe(200);
    await expect(input).toHaveCount(0);
    await expect(page.locator(".detail-inline-error[role=alert]")).toBeVisible();
    await expect(heading).toBeVisible();
    expect(writes).toBe(1);
    expect((await (await page.request.get(path)).json()).title).toBe(item.title);

    await section.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    await expect(input).toHaveValue(item.title);
    await input.fill("Keep this network-failure draft");
    status = 503;
    const failure = page.waitForResponse(response =>
      new URL(response.url()).pathname === path && response.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Speichern", exact: true }).click();
    const response = await failure;
    expect(response.status()).toBe(503);
    await response.finished();
    await expect(page.locator(".detail-inline-error[role=alert]")).toBeVisible();
    await expect(page.getByRole("button", { name: "Speichern", exact: true })).toBeEnabled();
    await expect(input).toHaveValue("Keep this network-failure draft");
    expect(writes).toBe(2);
  });

  test(`a canceled tag read cannot end the current ${targetType} tag editor`, async ({ page }) => {
    const created = await page.request.post(`/api/${targetType}s`, {
      data: { title: `Tag cancellation ${randomUUID()}` },
    });
    expect(created.status()).toBe(201);
    const item = await created.json();
    const tagResponse = await page.request.post("/api/tags", {
      data: { name: `Cancellation tag ${randomUUID()}`, kind: "plain" },
    });
    expect(tagResponse.status()).toBe(201);
    const tag = await tagResponse.json();
    let phase: "initial" | "held" | "fresh" = "initial";
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    await page.route("**/api/tags", async route => {
      if (route.request().method() !== "GET" || phase !== "held") return route.continue();
      started = true;
      await held;
      return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Obsolete denial." } } });
    });
    try {
      await page.goto(`/#/${targetType}s/${item.id}`);
      await page.getByRole("button", { name: "+ Tags", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Tags", exact: true });
      const choice = dialog.getByRole("button", { name: tag.name, exact: true });
      await expect(choice).toBeVisible();
      phase = "held";
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(() => started).toBe(true);
      phase = "fresh";
      const replacement = page.waitForResponse(response =>
        new URL(response.url()).pathname === "/api/tags" && response.status() === 200,
      );
      await choice.click();
      await (await replacement).finished();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      const obsolete = page.waitForResponse(response =>
        new URL(response.url()).pathname === "/api/tags" && response.status() === 403,
      );
      release();
      await (await obsolete).finished();
      await page.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      await expect(dialog).toBeVisible();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      const saved = await (await page.request.get(`/api/${targetType}s/${item.id}`)).json();
      const savedTags = targetType === "task" ? saved.explicitTags : saved.tags;
      expect(savedTags.map((entry: { id: number }) => entry.id)).toContain(tag.id);
    } finally {
      release();
    }
  });

  test(`changing identity retires a held ${targetType} refinement continuation`, async ({ page }) => {
    const created = await page.request.post(`/api/${targetType}s`, {
      data: { title: `Refinement identity ${randomUUID()}` },
    });
    expect(created.status()).toBe(201);
    const item = await created.json();
    const memberResponse = await page.request.post("/api/members", {
      data: { name: `Replacement refinement identity ${randomUUID()}` },
    });
    expect(memberResponse.status()).toBe(201);
    const member = await memberResponse.json();
    const jobId = randomUUID();
    const path = `/api/intake/refinement/${targetType}/${item.id}`;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    let staleJobReads = 0;
    page.on("request", request => {
      if (new URL(request.url()).pathname === `/api/intake/${jobId}`) staleJobReads += 1;
    });
    await page.route(`**${path}`, async route => {
      started = true;
      await held;
      await route.fulfill({ status: 201, json: { id: jobId } });
    });
    try {
      await page.goto(`/#/${targetType}s/${item.id}`);
      await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Mit KI klären…", exact: true }).click();
      await page.getByRole("button", { name: "Vorschlag vorbereiten", exact: true }).click();
      await expect.poll(() => started).toBe(true);
      const newScopeRead = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/${targetType}s/${item.id}` &&
        response.request().method() === "GET",
      );
      await page.evaluate(id => {
        const key = "machbar:identity-member-id";
        localStorage.setItem(key, String(id));
        window.dispatchEvent(new StorageEvent("storage", {
          key, newValue: String(id), storageArea: localStorage,
        }));
      }, member.id);
      expect((await newScopeRead).status()).toBe(200);
      await expect(page.getByRole("button", { name: "Vorschlag vorbereiten", exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
      const response = page.waitForResponse(response =>
        new URL(response.url()).pathname === path && response.request().method() === "POST",
      );
      release();
      await (await response).finished();
      await page.evaluate(() => new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      await expect(page).toHaveURL(new RegExp(`#/${targetType}s/${item.id}$`));
      expect(staleJobReads).toBe(0);
      await expect(page.getByRole("heading", { name: item.title, exact: true })).toBeVisible();
    } finally {
      release();
    }
  });
}

test("Discussion renders real tasks/projects and live changes", async ({ page }) => {
  let item = await task(page);
  item = await (await page.request.patch(`/api/tasks/${item.id}`, { data: { discussionRequested: true, expectedRevision: item.revision } })).json();
  const response = await page.request.post("/api/projects", { data: { title: `Discussion project ${randomUUID()}`, discussionRequested: true } });
  expect(response.ok()).toBeTruthy();
  let project = await response.json();
  project = await (await page.request.patch(`/api/projects/${project.id}`, { data: { discussionRequested: true, expectedRevision: project.revision } })).json();
  await page.goto("/#/more/discussion");
  await expect(page.getByRole("button", { name: item.title, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(project.title) })).toBeVisible();
  await page.request.patch(`/api/tasks/${item.id}`, { data: { discussionRequested: false, expectedRevision: item.revision } });
  await expect(page.getByRole("button", { name: item.title, exact: true })).toHaveCount(0);
});

test("Discussion retains focused rows through an outage and retries without writes", async ({ page }) => {
  let item = await task(page);
  item = await (await page.request.patch(`/api/tasks/${item.id}`, {
    data: { discussionRequested: true, expectedRevision: item.revision },
  })).json();
  const created = await page.request.post("/api/projects", { data: { title: `Discussion retry ${randomUUID()}` } });
  expect(created.status()).toBe(201);
  let project = await created.json();
  project = await (await page.request.patch(`/api/projects/${project.id}`, {
    data: { discussionRequested: true, expectedRevision: project.revision },
  })).json();
  await page.goto("/#/more/discussion");
  const discussion = page.locator(".discussion-page");
  const row = discussion.getByRole("button", { name: item.title, exact: true });
  const projectRow = discussion.getByRole("button", { name: new RegExp(project.title) });
  await expect(row).toBeVisible();
  await expect(projectRow).toBeVisible();
  let offline = true;
  await page.route("**/api/discussion", async route => {
    if (offline) await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Unavailable" }) });
    else await route.continue();
  });
  await row.focus();
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/discussion" && response.status() === 503);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await failed;
  await expect(discussion.getByRole("alert")).toBeVisible();
  await expect(row).toBeVisible();
  await expect(projectRow).toBeVisible();
  await expect(discussion.getByRole("button", { name: "Erneut versuchen", exact: true })).toBeFocused();
  const writes: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/") && !["GET", "HEAD"].includes(request.method())) {
      writes.push(`${request.method()} ${request.url()}`);
    }
  });
  offline = false;
  const retried = page.waitForResponse(response => new URL(response.url()).pathname === "/api/discussion" && response.request().method() === "GET" && response.status() === 200);
  await discussion.getByRole("button", { name: "Erneut versuchen", exact: true }).click();
  await retried;
  await expect(discussion.getByRole("alert")).toHaveCount(0);
  await expect(row).toBeVisible();
  await expect(projectRow).toBeVisible();
  await expect(row).toBeFocused();
  expect(writes).toEqual([]);
  expect(await (await page.request.get(`/api/tasks/${item.id}`)).json()).toMatchObject({
    revision: item.revision, discussionRequested: true,
  });
  expect(await (await page.request.get(`/api/projects/${project.id}`)).json()).toMatchObject({
    revision: project.revision, discussionRequested: true,
  });
});

test("a real service worker activates and controls a reloaded app", async ({ page }) => {
  await page.goto("/#/today");
  const result = await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js", { type: "module" });
    const registration = await navigator.serviceWorker.ready;
    return { active: registration.active?.state, scope: registration.scope };
  });
  expect(result.active).toBe("activated");
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await expect(page.getByRole("main")).toBeVisible();
});

for (const kind of ["task", "project"] as const) {
  test(`${kind} form retries its own lost creation response`, async ({ page }) => {
    const path = kind === "task" ? "/api/tasks" : "/api/projects";
    let dropped = false;
    let committedId: number | undefined;
    await page.route(`**${path}`, async route => {
      if (route.request().method() !== "POST" || dropped) { await route.continue(); return; }
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      committedId = (await response.json()).id;
      dropped = true;
      await route.abort("failed");
    });
    await page.goto(kind === "task" ? "/#/inbox" : "/#/projects");
    await page.getByRole("button", { name: kind === "task" ? "Schnell hinzufügen" : "Projekt anlegen", exact: true }).click();
    const dialog = page.getByRole("dialog").last();
    const title = `Lost ${kind} response ${randomUUID()}`;
    await (kind === "task" ? dialog.locator("#capture-title") : dialog.getByLabel("Projekttitel")).fill(title);
    const save = dialog.getByRole("button", { name: kind === "task" ? "Erstellen" : "Projekt anlegen", exact: true });
    await save.click();
    await expect.poll(() => dropped).toBe(true);
    await expect(save).toBeEnabled();
    const retried = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === "POST");
    await save.click();
    const response = await retried;
    expect(response.status()).toBe(200);
    expect((await response.json()).id).toBe(committedId);
    if (kind === "project") await expect(page).toHaveURL(new RegExp(`#/projects/${committedId}$`));
    else await expect(dialog.locator("#capture-title")).toHaveValue("");
    const rows = await (await page.request.get(kind === "task" ? "/api/inbox?scope=all" : "/api/projects")).json();
    expect(rows.filter((row: { title: string }) => row.title === title)).toHaveLength(1);
  });
}

test("capture Create stays usable while content scrolls in a reduced viewport", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/#/inbox");
  const opener = page.getByRole("button", { name: "Schnell hinzufügen", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog").last();
  const title = dialog.locator("#capture-title");
  const taskTitle = `Keyboard viewport ${randomUUID()}`;
  await title.fill(taskTitle);
  await page.setViewportSize({ width: 360, height: 350 });
  const create = dialog.getByRole("button", { name: "Erstellen", exact: true });
  const before = (await create.boundingBox())!;
  const body = dialog.locator(".sheet-body");
  const scrolled = await body.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(scrolled).toBeGreaterThan(0);
  const after = (await create.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThan(1);
  expect(after.y).toBeGreaterThanOrEqual(0);
  expect(after.y + after.height).toBeLessThanOrEqual(350);
  await expect(dialog.getByRole("button", { name: "Material ablegen" })).toBeInViewport({ ratio: 1 });
  await create.click();
  await expect(title).toHaveValue("");
  const inbox = await (await page.request.get("/api/inbox?scope=all")).json();
  expect(inbox.filter((item: { title: string }) => item.title === taskTitle)).toHaveLength(1);
  await dialog.getByRole("button", { name: "Schließen", exact: true }).first().click();
  await expect(opener).toBeFocused();
});

test("capture title Enter submits once with the header action outside the form", async ({ page }) => {
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  const title = `Enter capture ${randomUUID()}`;
  const input = dialog.locator("#capture-title");
  await input.fill(title);
  await input.press("Enter");
  await expect(input).toHaveValue("");
  const inbox = await (await page.request.get("/api/inbox?scope=all")).json();
  expect(inbox.filter((item: { title: string }) => item.title === title)).toHaveLength(1);
});

test("Quick Add rejects material without a project before uploading", async ({ page }) => {
  let writes = 0;
  page.on("request", request => {
    if (request.method() === "POST" && (
      request.url().endsWith("/api/tasks") ||
      request.url().includes("/api/integrations/paperless/documents")
    )) writes += 1;
  });
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  await dialog.locator("#capture-title").fill("Material without project");
  await dialog.locator('input[type="file"][aria-label="Datei auswählen"]').setInputFiles({
    name: "attachment.pdf", mimeType: "application/pdf", buffer: Buffer.from("sample"),
  });
  await dialog.getByRole("button", { name: "Material ablegen", exact: true }).click();
  await dialog.getByRole("textbox", { name: "Titel", exact: true }).fill("Separate material");
  await dialog.getByRole("button", { name: "Als Material speichern", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Wähle ein verfügbares Projekt für Material.");
  await expect(dialog.locator("#capture-title")).toHaveValue("Material without project");
  expect(writes).toBe(0);
});

test("Quick Add files literal material under the exact nested target without replacing a task draft", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Project ${randomUUID()}` },
  })).json();
  const folder = await task(page, { title: `Folder ${randomUUID()}`, kind: "reference", projectId: project.id, status: undefined });
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  await dialog.locator("#capture-title").fill("Task draft");
  await dialog.getByRole("button", { name: "Material ablegen" }).click();
  const title = `Literal morgen ${randomUUID()}`;
  await dialog.getByRole("textbox", { name: "Titel", exact: true }).fill(title);
  await dialog.getByRole("button", { name: "Ziel suchen …" }).click();
  await page.setViewportSize({ width: 360, height: 350 });
  await dialog.getByRole("searchbox").fill(folder.title);
  await dialog.getByRole("button", { name: new RegExp(folder.title) }).click();
  await expect(dialog.locator(".share-current-destination")).toContainText(`${project.title} › ${folder.title}`);
  await dialog.getByRole("button", { name: "Ziel suchen …" }).click();
  await dialog.getByRole("searchbox").fill(project.title);
  await dialog.getByRole("searchbox").press("Enter");
  await expect(dialog.getByRole("textbox", { name: "Titel", exact: true })).toHaveValue(title);
  await expect(dialog.locator(".share-current-destination")).toContainText(folder.title);
  const save = dialog.locator(".sheet-header").getByRole("button", { name: "Als Material speichern" });
  await expect(save).toBeInViewport({ ratio: 1 });
  const created = page.waitForResponse(r => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await save.click();
  const response = await created;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  const persisted = await page.request.get(`/api/tasks/${saved.id}`);
  expect(await persisted.json()).toMatchObject({ kind: "reference", title, projectId: project.id, parentTaskId: folder.id });
  await dialog.getByRole("button", { name: "Ansehen", exact: true }).click();
  await dialog.getByRole("button", { name: "Weiter bearbeiten" }).click();
  await dialog.getByRole("button", { name: "Direkt" }).click();
  await expect(dialog.locator("#capture-title")).toHaveValue("Task draft");
});

test("creates, copies, displays, downloads, and observes authoritative SEPA changes and clear", async ({ page, context }) => {
  const iban = "DE36000000000000000000";
  const title = `SEPA task ${randomUUID()}`;
  const createdIds: number[] = [];
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  try {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
    const capture = page.getByRole("dialog").last();
    await capture.locator("#capture-title").fill(title);
    await expect(capture.getByText("SEPA-Überweisung")).toHaveCount(0);
    await expect(capture.getByLabel("IBAN", { exact: true })).toHaveCount(0);
    await capture.getByRole("button", { name: "Aktiv", exact: true }).click();
    const createResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/tasks" && response.request().method() === "POST",
    );
    await capture.getByRole("button", { name: "Erstellen", exact: true }).click();
    const captured = await (await createResponse).json();
    createdIds.push(captured.id);
    expect(captured.sepaTransfer).toBeNull();
    await capture.getByRole("button", { name: "Öffnen", exact: true }).click();

    const detail = page.getByRole("dialog").last();
    const payment = detail.locator(".sepa-transfer");
    await expect(detail.getByText(title, { exact: true })).toBeVisible();
    await expect(payment).toHaveCount(0);
    await expect(detail.getByText("Zahlungsdaten hinzufügen")).toHaveCount(0);
    const added = await page.request.patch(`/api/tasks/${captured.id}`, {
      data: { expectedRevision: captured.revision, sepaTransfer: {
        recipient: "Synthetic Example", iban, amountCents: 12345, remittance: "Rechnung Ä-17",
      } },
    });
    expect(added.status()).toBe(200);
    const created = await added.json();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(payment).toContainText("Synthetic Example");
    await expect(payment.getByRole("textbox")).toHaveCount(0);
    await payment.getByText("Zahlungsdetails anzeigen").click();
    for (const [label, expectedText] of [
      ["Empfänger", "Synthetic Example"],
      ["IBAN", iban],
      ["Betrag in EUR", "123,45 €"],
      ["Verwendungszweck", "Rechnung Ä-17"],
    ]) {
      const copyButton = payment.getByRole("button", { name: `${label} kopieren` });
      await copyButton.click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expectedText);
    }

    await payment.getByRole("button", { name: "GiroCode anzeigen" }).click();
    const codeDialog = page.getByRole("dialog", { name: "GiroCode anzeigen" });
    await expect(codeDialog.getByRole("img")).toBeVisible();
    let releaseRead!: () => void;
    const heldRead = new Promise<void>(resolve => { releaseRead = resolve; });
    const holdPaymentRead = async (route: import("@playwright/test").Route) => {
      if (route.request().method() === "GET") await heldRead;
      await route.continue();
    };
    await page.route(`**/api/tasks/${created.id}`, holdPaymentRead);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(codeDialog).toHaveCount(0);
    await expect(payment).not.toContainText("Synthetic Example");
    releaseRead();
    await expect(codeDialog.getByRole("img")).toBeVisible();
    await expect(page.locator(".sepa-transfer-details")).toHaveAttribute("open", "");
    await page.unroute(`**/api/tasks/${created.id}`, holdPaymentRead);
    await codeDialog.getByRole("button", { name: "Schließen", exact: true }).last().click();

    const downloadPayload = async () => {
      const download = page.waitForEvent("download");
      await payment.getByRole("button", { name: "PNG speichern" }).click();
      const image = PNG.sync.read(await readFile((await (await download).path())!));
      return jsQR(new Uint8ClampedArray(image.data), image.width, image.height)?.data;
    };
    expect(await downloadPayload()).toBe("BCD\n002\n1\nSCT\n\nSynthetic Example\nDE36000000000000000000\nEUR123.45\n\n\nRechnung Ä-17");

    let failReads = false;
    const failPaymentRead = async (route: import("@playwright/test").Route) => {
      if (failReads && route.request().method() === "GET") {
        await route.fulfill({ status: 503, json: { error: { code: "service_unavailable", message: "Synthetic read failure" } } });
      } else {
        await route.continue();
      }
    };
    await page.route(`**/api/tasks/${created.id}`, failPaymentRead);
    await page.evaluate(() => {
      const original = HTMLCanvasElement.prototype.toBlob;
      const state = window as typeof window & { releasePaymentExport?: () => void };
      HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
        HTMLCanvasElement.prototype.toBlob = original;
        original.call(this, blob => {
          state.releasePaymentExport = () => callback(blob);
        }, ...args);
      };
    });
    const downloads: string[] = [];
    page.on("download", download => downloads.push(download.suggestedFilename()));
    await payment.getByRole("button", { name: "PNG speichern" }).click();
    await expect.poll(() => page.evaluate(() =>
      typeof (window as typeof window & { releasePaymentExport?: () => void }).releasePaymentExport,
    )).toBe("function");
    failReads = true;
    const failedRead = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/tasks/${created.id}` &&
      response.request().method() === "GET" && response.status() === 503,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await failedRead;
    await expect(detail.getByText("Details konnten nicht aktualisiert werden.", { exact: false })).toBeVisible();
    await expect(payment).not.toContainText("Synthetic Example");
    await expect(payment.getByRole("button", { name: /kopieren|GiroCode anzeigen|PNG speichern/ })).toHaveCount(0);
    await page.evaluate(() => (window as typeof window & { releasePaymentExport: () => void }).releasePaymentExport());
    failReads = false;
    await detail.getByRole("button", { name: "Erneut versuchen" }).click();
    await expect(payment).toContainText("123,45");
    await page.unroute(`**/api/tasks/${created.id}`, failPaymentRead);

    const beforeChange = await (await page.request.get(`/api/tasks/${created.id}`)).json();
    const changed = await page.request.patch(`/api/tasks/${created.id}`, {
      data: {
        expectedRevision: beforeChange.revision,
        sepaTransfer: { ...beforeChange.sepaTransfer, amountCents: 12500 },
      },
    });
    expect(changed.status()).toBe(200);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(payment).toContainText("125,00");
    expect(downloads).toHaveLength(0);
    expect(await downloadPayload()).toBe("BCD\n002\n1\nSCT\n\nSynthetic Example\nDE36000000000000000000\nEUR125.00\n\n\nRechnung Ä-17");
    expect(downloads).toHaveLength(1);

    const beforeClear = await (await page.request.get(`/api/tasks/${created.id}`)).json();
    const cleared = await page.request.patch(`/api/tasks/${created.id}`, {
      data: { expectedRevision: beforeClear.revision, sepaTransfer: null },
    });
    expect(cleared.status()).toBe(200);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(payment).toHaveCount(0);

    const afterClear = await (await page.request.get(`/api/tasks/${created.id}`)).json();
    const restored = await page.request.patch(`/api/tasks/${created.id}`, {
      data: {
        expectedRevision: afterClear.revision,
        sepaTransfer: { ...created.sepaTransfer, amountCents: 12346 },
      },
    });
    expect(restored.status()).toBe(200);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(payment).toContainText("123,46");
    await expect(codeDialog).toHaveCount(0);
    await detail.getByRole("button", { name: "Schließen", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    for (const id of createdIds) await page.request.delete(`/api/tasks/${id}`);
  }
});

test("held payment exports retire with their detail opening or denied access", async ({ page }) => {
  const item = await task(page, {
    dueDate: "2000-01-01",
    sepaTransfer: {
      recipient: "Synthetic Example", iban: "DE36000000000000000000",
      amountCents: 12345, remittance: "Rechnung Ä-17",
    },
  });
  try {
    await page.goto("/#/today");
    const row = page.locator(`[data-workitem-id="${item.id}"]`).first();
    const detail = page.getByRole("dialog", { name: "Details" });
    const payment = detail.locator(".sepa-transfer");
    const open = async () => {
      await row.locator(".task-row-main").click();
      await expect(payment).toContainText("Synthetic Example");
      await expect(payment.getByRole("textbox")).toHaveCount(0);
    };
    const close = async () => {
      await detail.getByRole("button", { name: "Schließen", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    };
    const holdExport = async () => {
      await page.evaluate(() => {
        const original = HTMLCanvasElement.prototype.toBlob;
        const state = window as typeof window & { releasePaymentExport?: () => void };
        delete state.releasePaymentExport;
        HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
          HTMLCanvasElement.prototype.toBlob = original;
          original.call(this, blob => { state.releasePaymentExport = () => callback(blob); }, ...args);
        };
      });
      await payment.getByRole("button", { name: "PNG speichern" }).click();
      await expect.poll(() => page.evaluate(() =>
        typeof (window as typeof window & { releasePaymentExport?: () => void }).releasePaymentExport,
      )).toBe("function");
    };
    const releaseExport = async () => {
      await page.evaluate(async () => {
        (window as typeof window & { releasePaymentExport: () => void }).releasePaymentExport();
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    };
    const downloads: string[] = [];
    page.on("download", download => downloads.push(download.suggestedFilename()));
    await page.evaluate(() => {
      const state = window as typeof window & { paymentAnchorClicks: number };
      state.paymentAnchorClicks = 0;
      const original = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.download.startsWith("girocode-")) state.paymentAnchorClicks++;
        return original.call(this);
      };
    });
    const expectNoExport = async () => {
      expect(await page.evaluate(() => (window as typeof window & { paymentAnchorClicks: number }).paymentAnchorClicks)).toBe(0);
      expect(downloads).toEqual([]);
      await expect(page.locator(".sepa-transfer [role=alert], .sepa-transfer [role=status]")).toHaveCount(0);
    };

    await open();
    await holdExport();
    await close();
    await open();
    await releaseExport();
    await expectNoExport();

    await holdExport();
    const denyRead = async (route: import("@playwright/test").Route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Access denied." } } });
      } else {
        await route.continue();
      }
    };
    await page.route(`**/api/tasks/${item.id}`, denyRead);
    const denied = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/tasks/${item.id}` &&
      response.request().method() === "GET" && response.status() === 403,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await denied;
    await expect(detail.getByRole("alert")).toBeVisible();
    await expect(payment).toHaveCount(0);
    await releaseExport();
    await expectNoExport();
    await close();
    await page.unroute(`**/api/tasks/${item.id}`, denyRead);
    await open();

    const download = page.waitForEvent("download");
    await payment.getByRole("button", { name: "PNG speichern" }).click();
    const image = PNG.sync.read(await readFile((await (await download).path())!));
    expect(jsQR(new Uint8ClampedArray(image.data), image.width, image.height)?.data)
      .toBe("BCD\n002\n1\nSCT\n\nSynthetic Example\nDE36000000000000000000\nEUR123.45\n\n\nRechnung Ä-17");
    expect(downloads).toHaveLength(1);
    await close();
  } finally {
    expect((await page.request.delete(`/api/tasks/${item.id}`)).ok()).toBe(true);
  }
});

test("standalone manual capture separates Inbox from active work and resets its choice", async ({ page }) => {
  const inboxTitle = `Inbox choice ${randomUUID()}`;
  const activeTitle = `Active choice ${randomUUID()}`;
  const ids: number[] = [];
  try {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
    const dialog = page.getByRole("dialog").last();
    const input = dialog.locator("#capture-title");
    const inbox = dialog.getByRole("button", { name: "Inbox", exact: true });
    const active = dialog.getByRole("button", { name: "Aktiv", exact: true });
    const create = dialog.getByRole("button", { name: "Erstellen", exact: true });
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await input.fill(activeTitle);
    await active.press("Enter");
    await dialog.getByRole("button", { name: "Text / KI", exact: true }).click();
    await dialog.getByRole("button", { name: "Direkt", exact: true }).click();
    await expect(active).toHaveAttribute("aria-pressed", "true");
    const activeWrite = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await create.click();
    const activeTask = await (await activeWrite).json();
    ids.push(activeTask.id);
    expect(activeTask).toMatchObject({ title: activeTitle, status: "actionable", needsClarification: false });
    await expect(input).toHaveValue("");
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await input.fill(inboxTitle);
    const inboxWrite = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await create.click();
    const inboxTask = await (await inboxWrite).json();
    ids.push(inboxTask.id);
    expect(inboxTask).toMatchObject({ title: inboxTitle, status: "captured", needsClarification: true });
    const inboxItems = await (await page.request.get("/api/inbox?scope=all")).json();
    expect(inboxItems.filter((item: { id: number }) => item.id === inboxTask.id)).toHaveLength(1);
    expect(inboxItems.filter((item: { id: number }) => item.id === activeTask.id)).toHaveLength(0);
    const agenda = await (await page.request.get("/api/agenda/today?scope=all")).json();
    expect(agenda.unscheduled.filter((item: { id: number }) => item.id === activeTask.id)).toHaveLength(1);
    expect(agenda.unscheduled.filter((item: { id: number }) => item.id === inboxTask.id)).toHaveLength(0);
  } finally {
    for (const id of ids) await page.request.delete(`/api/tasks/${id}`);
  }
});

test("standalone capture uses deliberate planning signals and retains a same-state override across retry", async ({ page }) => {
  const ids: number[] = [];
  const created = async (dialog: Locator) => {
    const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
    const response = await write;
    expect(response.status()).toBe(201);
    const result = await response.json();
    ids.push(result.id);
    return page.request.get(`/api/tasks/${result.id}`).then(item => item.json());
  };
  try {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
    const dialog = page.getByRole("dialog").last();
    const input = dialog.locator("#capture-title");
    const details = dialog.getByRole("button", { name: "Zusätzliche Angaben", exact: true });
    const inbox = dialog.getByRole("button", { name: "Inbox", exact: true });
    const active = dialog.getByRole("button", { name: "Aktiv", exact: true });

    await input.fill(`Effort ${randomUUID()} :M`);
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await details.click();
    await dialog.getByRole("button", { name: "1 – höchste", exact: true }).click();
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    const sizes = dialog.getByRole("group", { name: "Aufwand" });
    await sizes.getByRole("button", { name: "XL", exact: true }).click();
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await sizes.getByRole("button", { name: "Aufwand entfernen", exact: true }).click();
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await sizes.getByRole("button", { name: "XL", exact: true }).click();
    await expect(active).toHaveAttribute("aria-pressed", "true");
    expect(await created(dialog)).toMatchObject({ status: "actionable", priority: 1, size: "XL" });

    await input.fill(`Assigned ${randomUUID()}`);
    await details.click();
    await dialog.getByRole("button", { name: "+ Person", exact: true }).click();
    const owner = dialog.getByRole("button", { name: memberNames.get(page)!, exact: true });
    await owner.click();
    await expect(active).toHaveAttribute("aria-pressed", "true");
    expect(await created(dialog)).toMatchObject({
      status: "actionable", ownerMemberId: memberIds.get(page),
    });

    await input.fill(`Deadline ${randomUUID()}`);
    await details.click();
    const deadline = dialog.getByLabel("Fällig");
    await deadline.fill("15.09.2027");
    await deadline.press("Tab");
    await expect(active).toHaveAttribute("aria-pressed", "true");
    expect(await created(dialog)).toMatchObject({ status: "actionable", dueDate: "2027-09-15" });

    await input.fill(`Explicit Inbox ${randomUUID()}`);
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await inbox.click();
    await details.click();
    const retryDeadline = dialog.getByLabel("Fällig");
    await retryDeadline.fill("16.09.2027");
    await retryDeadline.press("Tab");
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await retryDeadline.clear();
    await retryDeadline.press("Tab");
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    await retryDeadline.fill("16.09.2027");
    await retryDeadline.press("Tab");
    await expect(inbox).toHaveAttribute("aria-pressed", "true");

    let failFirst = true;
    await page.route("**/api/tasks", async route => {
      if (failFirst && route.request().method() === "POST") {
        failFirst = false;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "temporary failure" }),
        });
      } else {
        await route.continue();
      }
    });
    const failedWrite = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.status() === 503);
    await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
    await failedWrite;
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    expect(await created(dialog)).toMatchObject({ status: "captured", dueDate: "2027-09-16" });
  } finally {
    await page.unroute("**/api/tasks");
    for (const id of ids) await page.request.delete(`/api/tasks/${id}`);
  }
});

test("standalone capture removes a cleared execution date from the persisted task", async ({ page }) => {
  const taskIds: number[] = [];
  try {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
    const dialog = page.getByRole("dialog").last();
    const input = dialog.locator("#capture-title");
    const inbox = dialog.getByRole("button", { name: "Inbox", exact: true });
    const active = dialog.getByRole("button", { name: "Aktiv", exact: true });
    await input.fill(`Scheduled ${randomUUID()}`);
    await dialog.getByRole("button", { name: "Zusätzliche Angaben", exact: true }).click();
    await dialog.getByRole("button", { name: "+ Planen", exact: true }).click();
    const scheduleDate = dialog.locator("#capture-scheduled-date");
    await scheduleDate.fill("17.09.2027");
    await scheduleDate.press("Tab");
    await expect(active).toHaveAttribute("aria-pressed", "true");
    const scheduledWrite = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
    const scheduledResponse = await scheduledWrite;
    expect(scheduledResponse.status()).toBe(201);
    const scheduledId = (await scheduledResponse.json()).id;
    taskIds.push(scheduledId);
    expect(await (await page.request.get(`/api/tasks/${scheduledId}`)).json()).toMatchObject({
      status: "actionable", scheduledDate: "2027-09-17",
    });

    await input.fill(`Cleared schedule ${randomUUID()} ~2027-09-18`);
    await dialog.getByRole("button", { name: "Zusätzliche Angaben", exact: true }).click();
    await dialog.getByRole("button", { name: "+ Planen", exact: true }).click();
    await scheduleDate.fill("19.09.2027");
    await scheduleDate.press("Tab");
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await dialog.getByRole("button", { name: "+ Planen", exact: true }).click();
    await scheduleDate.clear();
    await scheduleDate.press("Tab");
    await expect(inbox).toHaveAttribute("aria-pressed", "true");
    const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
    const response = await write;
    expect(response.status()).toBe(201);
    const clearedId = (await response.json()).id;
    taskIds.push(clearedId);
    expect(await (await page.request.get(`/api/tasks/${clearedId}`)).json()).toMatchObject({
      status: "captured", scheduledDate: null,
    });
  } finally {
    for (const id of taskIds) await page.request.delete(`/api/tasks/${id}`);
  }
});

test("standalone capture preserves confirmed project and owner after clearing an earlier schedule", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `CaptureProject${randomUUID()}` },
  })).json();
  const ownerName = `CaptureOwner${randomUUID()}`;
  const owner = await (await page.request.post("/api/members", {
    data: { name: ownerName },
  })).json();
  let taskId: number | undefined;
  try {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
    const dialog = page.getByRole("dialog").last();
    const title = dialog.locator("#capture-title");
    await title.fill(`Keep work ~tomorrow >${project.title}`);
    await dialog.getByRole("button", { name: new RegExp(project.title) }).click();
    await title.fill(`Keep work ~tomorrow >${project.title} @${ownerName}`);
    await dialog.getByRole("button", { name: ownerName, exact: true }).click();
    await dialog.getByRole("button", { name: "Zusätzliche Angaben", exact: true }).click();
    await dialog.getByRole("button", { name: "+ Planen", exact: true }).click();
    const schedule = dialog.locator("#capture-scheduled-date");
    await expect(schedule).not.toHaveValue("");
    await schedule.clear();
    await schedule.press("Tab");
    await expect(dialog.locator(".capture-destination")).toContainText(project.title);
    const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
    const response = await write;
    expect(response.status()).toBe(201);
    taskId = (await response.json()).id;
    expect(await (await page.request.get(`/api/tasks/${taskId}`)).json()).toMatchObject({
      title: "Keep work",
      projectId: project.id,
      ownerMemberId: owner.id,
      scheduledDate: null,
      status: "actionable",
    });
  } finally {
    if (taskId !== undefined) await page.request.delete(`/api/tasks/${taskId}`);
    await page.request.delete(`/api/projects/${project.id}?deleteTasks=true`);
    await page.request.delete(`/api/members/${owner.id}`);
  }
});

test("standalone capture clears parsed effort after deliberate effort removal", async ({ page }) => {
  let taskId: number | undefined;
  try {
    await page.goto("/#/inbox");
    await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
    const dialog = page.getByRole("dialog").last();
    await dialog.locator("#capture-title").fill(`Clear effort ${randomUUID()} :M`);
    await dialog.getByRole("button", { name: "Zusätzliche Angaben", exact: true }).click();
    await dialog.getByRole("button", { name: "1 – höchste", exact: true }).click();
    const sizes = dialog.getByRole("group", { name: "Aufwand" });
    await sizes.getByRole("button", { name: "XL", exact: true }).click();
    await sizes.getByRole("button", { name: "Aufwand entfernen", exact: true }).click();
    await expect(sizes.getByRole("button", { name: "M", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(dialog.locator("#capture-title")).toHaveValue(/^Clear effort /);
    const write = page.waitForResponse(response => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
    const response = await write;
    expect(response.status()).toBe(201);
    taskId = (await response.json()).id;
    expect(await (await page.request.get(`/api/tasks/${taskId}`)).json()).toMatchObject({
      title: expect.stringMatching(/^Clear effort /),
      status: "captured",
      priority: 1,
      size: null,
    });
  } finally {
    if (taskId !== undefined) await page.request.delete(`/api/tasks/${taskId}`);
  }
});

test("Quick Add keeps Create in its header and preserves capture alternatives", async ({ page }, testInfo) => {
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  const title = `Simple capture ${randomUUID()}`;
  const input = dialog.locator("#capture-title");
  await input.fill(title);
  const create = dialog.getByRole("button", { name: "Erstellen", exact: true });
  const material = dialog.getByRole("button", { name: "Material ablegen", exact: true });
  const cancel = dialog.getByRole("button", { name: "Abbrechen", exact: true });
  const direct = dialog.getByRole("button", { name: "Direkt", exact: true });
  const text = dialog.getByRole("button", { name: "Text / KI", exact: true });
  const media = dialog.getByRole("button", { name: "Foto / Datei", exact: true });
  const process = dialog.getByRole("button", { name: "Verarbeiten", exact: true });
  const photo = dialog.getByRole("button", { name: "Foto erfassen", exact: true });
  const file = dialog.getByRole("button", { name: "Datei erfassen", exact: true });
  for (const control of [create, material, cancel, direct, text, media]) await expect(control).toBeVisible();
  const createBounds = (await create.boundingBox())!;
  const inputBounds = (await input.boundingBox())!;
  expect(createBounds.y).toBeLessThan(inputBounds.y);
  expect(createBounds.y).toBeLessThan((await material.boundingBox())!.y);
  expect(createBounds.y).toBeLessThan((await cancel.boundingBox())!.y);
  await media.click();
  for (const control of [photo, file]) await expect(control).toBeVisible();
  await expect(input).toBeHidden();
  await dialog.getByRole("button", { name: "Mit KI verarbeiten", exact: true }).click();
  await expect(process).toBeVisible();
  const headerBounds = (await dialog.locator(".sheet-header").boundingBox())!;
  const processBounds = (await process.boundingBox())!;
  const photoBounds = (await photo.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(processBounds.y).toBeGreaterThanOrEqual(headerBounds.y);
  expect(processBounds.y + processBounds.height).toBeLessThanOrEqual(headerBounds.y + headerBounds.height);
  expect(processBounds.x).toBeGreaterThanOrEqual(0);
  expect(processBounds.x + processBounds.width).toBeLessThanOrEqual(viewport.width);
  expect(processBounds.y).toBeGreaterThanOrEqual(0);
  expect(processBounds.y + processBounds.height).toBeLessThanOrEqual(viewport.height);
  expect(headerBounds.y + headerBounds.height).toBeLessThanOrEqual(photoBounds.y);
  await text.click();
  const source = dialog.getByRole("textbox", { name: "Text", exact: true });
  await source.fill("Source draft");
  await direct.click();
  await expect(input).toHaveValue(title);
  await text.click();
  await expect(source).toHaveValue("Source draft");
  await direct.click();
  await page.screenshot({ path: testInfo.outputPath("capture-hierarchy.png") });
  await create.click();
  await expect(input).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "Öffnen", exact: true })).toBeVisible();
  const inbox = await (await page.request.get("/api/inbox?scope=all")).json();
  expect(inbox.filter((item: { title: string }) => item.title === title)).toHaveLength(1);
});

test("Quick Add searches duplicate project names by breadcrumb and files to the exact project", async ({ page }) => {
  const firstParent = await (await page.request.post("/api/projects", {
    data: { title: `Home ${randomUUID()}` },
  })).json();
  const secondParent = await (await page.request.post("/api/projects", {
    data: { title: `Travel ${randomUUID()}` },
  })).json();
  const first = await (await page.request.post("/api/projects", {
    data: { title: "Planning", parentId: firstParent.id },
  })).json();
  const second = await (await page.request.post("/api/projects", {
    data: { title: "Planning", parentId: secondParent.id },
  })).json();
  const catalogTerm = `Catalog ${randomUUID()}`;
  const catalog = await Promise.all(Array.from({ length: 30 }, (_, index) =>
    page.request.post("/api/projects", {
      data: { title: `${catalogTerm} ${index}` },
    }),
  ));
  expect(catalog.every(response => response.status() === 201)).toBe(true);

  await page.goto(`/#/projects/${second.id}`);
  await page.evaluate(id => {
    localStorage.setItem("machbar:recent-destinations:project", JSON.stringify([id]));
  }, first.id);
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  const title = `Exact project capture ${randomUUID()}`;
  let taskWrites = 0;
  page.on("request", request => {
    if (request.url().endsWith("/api/tasks") && request.method() === "POST") taskWrites++;
  });
  await dialog.locator("#capture-title").fill(title);
  await expect(dialog.locator(".capture-destination")).toContainText(`${secondParent.title} › ${second.title}`);
  await dialog.getByRole("button", { name: "+ Projekt" }).click();
  const search = dialog.getByRole("searchbox", { name: "Projekte suchen" });
  await expect(dialog.getByRole("button", { name: "Eingang", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: `${second.title} ${secondParent.title}` })).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: `${first.title} ${firstParent.title}` })).toBeVisible();

  await dialog.getByRole("button", { name: "Eingang", exact: true }).click();
  await expect(dialog.locator(".capture-destination")).toContainText("Eingang");
  await dialog.getByRole("button", { name: "+ Projekt" }).click();
  await dialog.getByRole("button", { name: `${first.title} ${firstParent.title}` }).click();
  await expect(dialog.locator(".capture-destination")).toContainText(`${firstParent.title} › ${first.title}`);
  await dialog.getByRole("button", { name: "+ Projekt" }).click();

  await search.fill(catalogTerm);
  await expect(dialog.locator(".destination-row").filter({ hasText: catalogTerm })).toHaveCount(30);
  await search.press("Enter");
  expect(taskWrites).toBe(0);
  await expect(dialog.locator("#capture-title")).toHaveValue(title);

  await search.fill(secondParent.title);
  await expect(dialog.getByRole("button", { name: `${second.title} ${secondParent.title}` })).toBeVisible();
  await expect(dialog.getByRole("button", { name: `${first.title} ${firstParent.title}` })).toHaveCount(0);
  await dialog.getByRole("button", { name: `${second.title} ${secondParent.title}` }).click();
  await expect(dialog.locator(".capture-destination")).toContainText(`${secondParent.title} › ${second.title}`);

  const created = page.waitForResponse(response =>
    response.url().endsWith("/api/tasks") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Erstellen", exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const saved = await response.json();
  try {
    expect(await (await page.request.get(`/api/tasks/${saved.id}`)).json()).toMatchObject({
      title,
      projectId: second.id,
    });
  } finally {
    expect((await page.request.delete(`/api/tasks/${saved.id}`)).ok()).toBe(true);
  }
});

test("Quick Add retains a project capture draft when its destination disappears during attachment upload", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Temporary destination ${randomUUID()}` },
  })).json();
  let releaseUpload!: () => void;
  let markUploadStarted!: () => void;
  const uploadHeld = new Promise<void>(resolve => { releaseUpload = resolve; });
  const uploadStarted = new Promise<void>(resolve => { markUploadStarted = resolve; });
  await page.route("**/api/integrations/paperless/documents", async route => {
    markUploadStarted();
    await uploadHeld;
    await route.fulfill({
      json: { id: 501, title: "source", originalFileName: "source.pdf", mimeType: "application/pdf" },
    });
  });
  let taskWrites = 0;
  page.on("request", request => {
    if (request.url().endsWith("/api/tasks") && request.method() === "POST") taskWrites++;
  });

  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  const title = `Retained capture ${randomUUID()}`;
  await dialog.locator("#capture-title").fill(title);
  await dialog.getByRole("button", { name: "+ Projekt" }).click();
  await dialog.getByRole("searchbox", { name: "Projekte suchen" }).fill(project.title);
  await dialog.getByRole("button", { name: project.title, exact: true }).click();
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  ));
  const notes = dialog.locator("#capture-notes");
  await notes.click();
  await page.keyboard.insertText("Keep these notes");
  await dialog.getByRole("button", { name: "Foto / Datei", exact: true }).click();
  await dialog.locator('input[type="file"][aria-label="Datei auswählen"]').setInputFiles({
    name: "source.pdf", mimeType: "application/pdf", buffer: Buffer.from("sample source"),
  });
  await dialog.getByRole("button", { name: "Direkt", exact: true }).click();
  await dialog.locator(".sheet-header").getByRole("button", { name: "Erstellen", exact: true }).click();
  await uploadStarted;

  const deletion = await page.request.delete(`/api/projects/${project.id}?deleteTasks=true`);
  expect(deletion.ok()).toBe(true);
  releaseUpload();

  await expect(dialog.locator(".capture-error").first()).toHaveText(
    "Das ausgewählte Projekt ist nicht mehr verfügbar. Wähle ein anderes Ziel.",
  );
  await expect(dialog.locator("#capture-title")).toHaveValue(title);
  await expect(notes).toContainText("Keep these notes");
  await expect(dialog.getByText("source.pdf")).toBeVisible();
  await expect(dialog.locator(".capture-destination")).toContainText(
    "Das ausgewählte Projekt ist nicht mehr verfügbar",
  );
  expect(taskWrites).toBe(0);
});

test("Quick Add brings manual and assisted drafts back from review and protects dirty exits", async ({ page }) => {
  const inboxTask = await task(page, { status: "captured" });
  const id = randomUUID();
  const title = `Manual ${randomUUID()}`;
  const text = "Review this\nwithout creating anything\n".repeat(40);
  const bodies: string[] = [];
  let taskWrites = 0;
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/tasks") taskWrites++;
  });
  await page.route("**/api/intake", async route => {
    bodies.push(route.request().postDataBuffer()!.toString("utf8"));
    await route.fulfill({ status: 201, json: { id } });
  });
  await page.route(`**/api/intake/${id}`, route => route.fulfill({ json: {
    id, status: "queued", revision: 1, text, draft: null, attachments: [],
    homeAssistant: { workerOnline: true }, paperlessAvailable: false,
  } }));
  await page.goto("/#/inbox");
  await expect(page.locator(`[data-workitem-id="${inboxTask.id}"]`).first()).toBeVisible();
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  await dialog.locator("#capture-title").fill(title);
  await dialog.getByRole("button", { name: "Zusätzliche Angaben" }).click();
  await dialog.getByRole("button", { name: "1 – höchste" }).click();
  const notes = dialog.getByRole("textbox", { name: "Notizen" });
  await notes.focus();
  await page.keyboard.insertText("Manual notes");
  await dialog.getByRole("button", { name: "Text / KI" }).click();
  const source = dialog.getByRole("textbox", { name: "Text", exact: true });
  await source.fill(text);
  await dialog.locator(".intake-composer input[type=file]").setInputFiles({
    name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("notes source"),
  });
  await dialog.getByRole("button", { name: "Verarbeiten", exact: true }).click();
  await expect(page.getByText("Die Verarbeitung wartet auf Home Assistant.")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("notes.pdf");
  await page.getByRole("button", { name: "Zurück zur Quelle" }).focus();
  await page.keyboard.press("j");
  await page.keyboard.press("s");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const warnings: string[] = [];
  page.once("dialog", async warning => {
    warnings.push(warning.message());
    await warning.dismiss();
  });
  await page.locator('a[href="#/today"]').click();
  expect(warnings).toEqual(["Beim Verlassen gehen deine ungespeicherten Entwürfe verloren."]);
  await expect(page).toHaveURL(new RegExp(`/intake/${id}$`));
  expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
  await page.getByRole("button", { name: "Zurück zur Quelle" }).click();
  await expect(source).toHaveValue(text);
  await expect(dialog.getByText("notes.pdf")).toBeVisible();
  await dialog.getByRole("button", { name: "Direkt" }).click();
  await expect(dialog.locator("#capture-title")).toHaveValue(title);
  await expect(notes).toHaveText("Manual notes");
  await expect(dialog.getByRole("button", { name: "1 – höchste" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Weiter bearbeiten" }).click();
  await expect(dialog.locator("#capture-title")).toHaveValue(title);
  await dialog.getByRole("button", { name: "Schließen", exact: true }).first().click();
  await page.getByRole("button", { name: "Verwerfen", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Schnell hinzufügen", exact: true })).toBeFocused();
  expect(taskWrites).toBe(0);
  expect((await page.request.delete(`/api/tasks/${inboxTask.id}`)).ok()).toBe(true);
});

test("Quick Add media keeps explicit actions and drafts across failure", async ({ page }) => {
  const project = await (await page.request.post("/api/projects", {
    data: { title: `Media project ${randomUUID()}` },
  })).json();
  const intakeBodies: string[] = [];
  let taskWrites = 0;
  await page.route("**/api/intake", async route => {
    if (route.request().method() !== "POST") return route.continue();
    intakeBodies.push(route.request().postDataBuffer()?.toString("utf8") ?? "");
    await route.fulfill({ status: 503, json: { error: "offline" } });
  });
  await page.route("**/api/integrations/paperless/documents", route => route.fulfill({
    json: { id: 501, title: "source", originalFileName: "source.pdf", mimeType: "application/pdf" },
  }));
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/tasks") taskWrites++;
  });
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  const title = `Media task ${randomUUID()}`;
  await dialog.locator("#capture-title").fill(title);
  await dialog.getByRole("button", { name: "Foto / Datei", exact: true }).click();
  const file = dialog.getByRole("button", { name: "Datei erfassen", exact: true });
  await expect(file).toBeVisible();
  await expect(dialog.locator("#capture-title")).toBeHidden();
  await dialog.locator('input[type="file"][aria-label="Datei auswählen"]').setInputFiles({
    name: "source.pdf", mimeType: "application/pdf", buffer: Buffer.from("sample source"),
  });
  await dialog.getByRole("button", { name: "Mit KI verarbeiten", exact: true }).click();
  await dialog.getByLabel("Anweisung zur Quelle (optional)").fill("Read the source");
  const process = dialog.locator(".sheet-header").getByRole("button", { name: "Verarbeiten", exact: true });
  await page.setViewportSize({ width: 360, height: 350 });
  const before = (await process.boundingBox())!;
  await dialog.locator(".sheet-body").evaluate(element => { element.scrollTop = element.scrollHeight; });
  const after = (await process.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThan(1);
  expect(after.y + after.height).toBeLessThanOrEqual(350);
  expect(intakeBodies).toHaveLength(0);
  expect(taskWrites).toBe(0);
  await process.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(intakeBodies).toHaveLength(1);
  expect(intakeBodies[0]).toContain("source.pdf");
  expect(intakeBodies[0]).toContain("sample source");
  expect(intakeBodies[0]).toContain("Read the source");
  await dialog.getByRole("button", { name: "An Aufgabe anhängen", exact: true }).click();
  await expect(dialog.locator("#capture-title")).toHaveValue(title);
  await dialog.getByRole("button", { name: "+ Projekt" }).click();
  await dialog.getByRole("searchbox", { name: "Projekte suchen" }).fill(project.title);
  await dialog.getByRole("button", { name: project.title, exact: true }).click();
  await expect(dialog.locator(".capture-destination")).toContainText(project.title);
  const create = dialog.locator(".sheet-header").getByRole("button", { name: "Erstellen", exact: true });
  expect((await file.boundingBox())!.y).toBeLessThan((await dialog.locator("#capture-title").boundingBox())!.y);
  const created = page.waitForResponse(response =>
    response.url().endsWith("/api/tasks") && response.request().method() === "POST",
  );
  await create.click();
  const response = await created;
  expect(response.status()).toBe(201);
  await expect(dialog.getByRole("status")).toContainText(title);
  expect(taskWrites).toBe(1);
  expect(intakeBodies).toHaveLength(1);
  const saved = await response.json();
  expect(await (await page.request.get(`/api/tasks/${saved.id}`)).json()).toMatchObject({
    title,
    projectId: project.id,
    notes: expect.stringContaining("[source.pdf](paperless:501)"),
  });
});

test("Quick Add processes the cropped source from its header", async ({ page }) => {
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lq8AAAAASUVORK5CYII=", "base64");
  let intakeBody = "";
  await page.route("**/api/integrations/paperless/documents/prepare-image", route =>
    route.fulfill({ contentType: "image/png", body: image }));
  await page.route("**/api/intake", async route => {
    intakeBody = route.request().postDataBuffer()?.toString("latin1") ?? "";
    await route.fulfill({ status: 503, json: { error: "offline" } });
  });
  await page.goto("/#/inbox");
  await page.getByRole("button", { name: "Schnell hinzufügen", exact: true }).click();
  const dialog = page.getByRole("dialog").last();
  await dialog.getByRole("button", { name: "Foto / Datei", exact: true }).click();
  await dialog.locator('input[type="file"][aria-label="Datei auswählen"]').setInputFiles({
    name: "source.png", mimeType: "image/png", buffer: image,
  });
  await dialog.getByRole("button", { name: "Foto zuschneiden", exact: true }).click();
  const crop = page.getByRole("dialog").last();
  await crop.getByRole("button", { name: "Ausschnitt verwenden", exact: true }).click();
  await expect(dialog.getByText("source-cropped.jpg")).toBeVisible();
  await dialog.getByRole("button", { name: "Mit KI verarbeiten", exact: true }).click();
  await dialog.getByLabel("Anweisung zur Quelle (optional)").fill("Read image");
  await dialog.locator(".sheet-header").getByRole("button", { name: "Verarbeiten", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(intakeBody).toContain('filename="source-cropped.jpg"');
  expect(intakeBody).toContain("Read image");
  expect(intakeBody.match(/filename="/g)).toHaveLength(1);
});

test("project task entry precedes context and returns focus after an atomic batch", async ({ page }, testInfo) => {
  const title = `Project flow ${randomUUID()}`;
  const response = await page.request.post("/api/projects", {
    data: { title, notes: "Measure first; keep these constraints before the task outline." },
  });
  expect(response.status()).toBe(201);
  const project = await response.json();
  await page.goto(`/#/projects/${project.id}`);
  const add = page.getByRole("button", { name: "Aufgaben hinzufügen", exact: true });
  await expect(add).toHaveCount(1);
  await expect(add).toBeVisible();
  const notes = page.getByRole("heading", { name: "Notizen", exact: true });
  expect((await add.boundingBox())!.y).toBeLessThan((await notes.boundingBox())!.y);
  await page.screenshot({ path: testInfo.outputPath("project-entry.png") });
  await add.click();
  const dialog = page.getByRole("dialog").last();
  await dialog.getByPlaceholder("Schritt …").nth(0).fill("Measure the available space");
  await dialog.getByPlaceholder("Schritt …").nth(1).fill("Prepare the materials");
  await dialog.getByRole("button", { name: "2 Aufgaben hinzufügen", exact: true }).click();
  await expect(dialog.getByText("Measure the available space", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Schließen", exact: true }).last().click();
  await expect(add).toBeFocused();
  const stored = await (await page.request.get(`/api/projects/${project.id}`)).json();
  expect(stored.status).toBe("backlog");
  expect(stored.tasks.map((item: { title: string }) => item.title)).toEqual([
    "Measure the available space", "Prepare the materials",
  ]);
});

test("project activation ends on denial and an explicit reopen starts with empty choices", async ({ page }) => {
  const title = `Activation recovery ${randomUUID()}`;
  const created = await page.request.post("/api/projects", {
    data: { title, status: "backlog" },
  });
  expect(created.status()).toBe(201);
  const project = await created.json();
  const initialDetail = await (await page.request.get(`/api/projects/${project.id}`)).json();
  expect(initialDetail.activationReadiness.requiredDecisions).toEqual(expect.arrayContaining(["driver", "progressPath"]));

  await page.goto(`/#/projects/${project.id}`);
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  let phase: "initial" | "denied" | "restored" = "initial";
  let requests = 0;
  let activationWrites = 0;
  page.on("request", request => {
    if (request.url().endsWith(`/api/projects/${project.id}/activate`) &&
      request.method() === "POST") activationWrites += 1;
  });
  await page.route(`**/api/projects/${project.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    requests += 1;
    if (phase === "initial") {
      phase = "denied";
      return route.fulfill({ status: 200, json: initialDetail });
    }
    if (phase === "denied") {
      return route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "forbidden", message: "Access denied." } }),
      });
    }
    return route.continue();
  });

  await page.getByRole("button", { name: "Status ändern", exact: true }).click();
  await page.locator('[data-workflow-action="activate"]').click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel(/Verantwortlich für/)).toBeVisible();
  const memberId = await page.evaluate(() => localStorage.getItem("machbar:identity-member-id"));
  await dialog.locator("#activation-driver").selectOption(memberId!);
  await dialog.locator("#activation-next-action").fill("Confirm the insurance details");

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => requests).toBeGreaterThan(1);
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Erneut versuchen" })).toHaveCount(0);
  await expect(dialog).not.toContainText(title);
  expect(await dialog.locator("input, select, textarea").count()).toBe(0);
  expect(await dialog.locator("input, select, textarea").evaluateAll((controls) =>
    controls.flatMap((control) => Array.from(control.attributes, (attribute) => attribute.value)),
  )).toEqual([]);

  expect(activationWrites).toBe(0);
  expect((await (await page.request.get(`/api/projects/${project.id}`)).json()).status).toBe("backlog");

  await dialog.getByRole("button", { name: "Schließen", exact: true }).last().click();
  await expect(dialog).toHaveCount(0);
  phase = "restored";
  await page.getByRole("button", { name: "Erneut versuchen", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Status ändern", exact: true }).click();
  await page.locator('[data-workflow-action="activate"]').click();
  await expect(dialog.locator("#activation-driver")).toHaveValue("");
  await expect(dialog.locator("#activation-next-action")).toHaveValue("");
  expect(activationWrites).toBe(0);
  expect((await (await page.request.get(`/api/projects/${project.id}`)).json()).status).toBe("backlog");

  await dialog.locator("#activation-driver").selectOption(memberId!);
  await dialog.locator("#activation-next-action").fill("Confirm the insurance details");
  await dialog.getByRole("button", { name: "Projekt starten", exact: true }).click();
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${project.id}`)).json()).status).toBe("active");
  expect(activationWrites).toBe(1);
});

test("captured work opens the existing subtask composer without choosing a project", async ({ page }, testInfo) => {
  const item = await task(page, { status: "captured" });
  await page.goto(`/#/tasks/${item.id}`);
  const add = page.getByRole("button", { name: "Teilaufgaben hinzufügen", exact: true });
  await expect(add).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("capture-subtasks.png") });
  await add.click();
  const dialog = page.getByRole("dialog").last();
  await expect(dialog.getByRole("checkbox", { name: "Als Projekt behandeln", exact: true })).not.toBeChecked();
  await dialog.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(add).toBeFocused();
  await add.click();
  await dialog.getByPlaceholder("Schritt …").nth(0).fill("First known step");
  await dialog.getByPlaceholder("Schritt …").nth(1).fill("Second known step");
  await dialog.getByRole("button", { name: "2 Teilaufgaben anlegen", exact: true }).click();
  await expect.poll(async () => {
    const stored = await (await page.request.get(`/api/tasks/${item.id}`)).json();
    return { status: stored.status, children: stored.children.map((child: { title: string }) => child.title) };
  }).toEqual({ status: "actionable", children: ["First known step", "Second known step"] });
  await dialog.getByRole("button", { name: "Schließen", exact: true }).click();
  await expect(page.locator(".task-detail-title-row").getByRole("button", { name: "Bearbeiten", exact: true })).toBeFocused();
});

test("waiting is directly reachable and revisit precedes the single follow-up commit", async ({ page }, testInfo) => {
  const item = await task(page);
  await page.goto(`/#/tasks/${item.id}`);
  const start = page.getByRole("button", { name: "Wartet auf …", exact: true });
  await start.click();
  let dialog = page.getByRole("dialog", { name: "Planung", exact: true });
  await expect(dialog.getByLabel("Wartet auf", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Abbrechen", exact: true }).click();
  await expect(start).toBeFocused();
  expect((await (await page.request.get(`/api/tasks/${item.id}`)).json()).externalWait).toBeNull();

  const response = await page.request.put(`/api/tasks/${item.id}/external-wait`, {
    data: { expectedRevision: item.revision, waitingFor: "Supplier response", revisitDate: "2099-05-01" },
  });
  expect(response.ok()).toBeTruthy();
  await page.reload();
  await page.getByRole("button", { name: /Wartet auf.*Supplier response/ }).click();
  dialog = page.getByRole("dialog", { name: "Planung", exact: true });
  const revisit = dialog.locator(".task-planning-inline-hint").filter({ hasText: "Erst wieder anzeigen ab" });
  const followUp = dialog.getByRole("button", { name: "Rückmeldung speichern", exact: true });
  await expect(revisit).toBeVisible();
  expect((await revisit.boundingBox())!.y).toBeLessThan((await followUp.boundingBox())!.y);
  await page.screenshot({ path: testInfo.outputPath("follow-up-order.png") });
  await dialog.getByLabel("Was ist passiert?", { exact: true }).fill("Supplier confirmed the new delivery window.");
  await revisit.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  const date = dialog.locator(`#planning-availability-date-${item.id}`);
  await date.fill("10.05.2099");
  await date.press("Tab");
  const committed = page.waitForResponse(result => result.url().endsWith(`/api/tasks/${item.id}/external-wait/follow-up`) && result.request().method() === "POST");
  await followUp.click();
  expect((await committed).ok()).toBeTruthy();
  await expect(dialog).not.toBeVisible();
  const stored = await (await page.request.get(`/api/tasks/${item.id}`)).json();
  const { timezone } = await (await page.request.get("/api/settings/household")).json();
  expect(calendarDateForInstant(stored.revisitAt, timezone)).toBe("2099-05-10");
  expect(stored.externalWait.waitingFor).toBe("Supplier response");
  expect(stored.notes).toContain("Supplier confirmed the new delivery window.");
});

for (const plannerChoice of ["clean", "discard", "save"] as const) {
test(`browser Back preserves authored detail drafts through a ${plannerChoice} planner decision`, async ({ page }) => {
  const item = await task(page, { notes: "Original notes", scheduledDate: "2099-05-01" });
  try {
    await page.goto("/#/more/activity");
    await page.getByRole("link", { name: item.title, exact: true }).first().click();
    await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
    const titleField = page.locator(".task-detail-title-field");
    await titleField.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    const title = titleField.locator("#task-title");
    await title.fill(`${item.title} draft`);
    const notesSection = page.locator(".task-notes-section");
    await notesSection.getByRole("button", { name: "Bearbeiten", exact: true }).click();
    const notes = notesSection.locator("#task-notes");
    await notes.press("ControlOrMeta+a");
    await page.keyboard.insertText("Draft notes");
    await expect(notes).toHaveText("Draft notes");
    await page.getByRole("button", { name: /Geplant.*01\.05\.2099/ }).click();
    const planning = page.getByRole("dialog", { name: "Planung", exact: true });
    const date = planning.getByLabel("Geplant für", { exact: true });
    await expect(date).toHaveValue("01.05.2099");
    if (plannerChoice !== "clean") {
      await date.fill("10.05.2099");
      await date.press("Tab");
    }

    await page.goBack();
    const prompt = page.getByRole("dialog", { name: "Verwerfen", exact: true });
    await expect(prompt).toContainText(plannerChoice === "clean"
      ? "Es gibt ungespeicherte Änderungen."
      : "Hier sind noch ungespeicherte Gedanken.");
    await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
    await expect(title).toHaveValue(`${item.title} draft`);
    await expect(notes).toHaveText("Draft notes");
    await expect(date).toHaveValue(plannerChoice === "clean" ? "01.05.2099" : "10.05.2099");

    await page.goBack();
    if (plannerChoice !== "clean") {
      const saved = plannerChoice === "save" ? page.waitForResponse(response =>
        response.url().endsWith(`/api/tasks/${item.id}`) && response.request().method() === "PATCH",
      ) : null;
      await prompt.getByRole("button", {
        name: plannerChoice === "save" ? "Speichern" : "Verwerfen", exact: true,
      }).click();
      if (saved) expect((await saved).ok()).toBeTruthy();
    }
    await expect(prompt).toContainText("Es gibt ungespeicherte Änderungen.");
    if (plannerChoice === "save") {
      await prompt.getByRole("button", { name: "Abbrechen", exact: true }).click();
      await expect(prompt).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
      await expect(date).toHaveValue("10.05.2099");
      await page.goBack();
      await expect(prompt).toContainText("Es gibt ungespeicherte Änderungen.");
    }
    await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
    await expect(title).toHaveValue(`${item.title} draft`);
    await expect(notes).toHaveText("Draft notes");
    const saveText = plannerChoice === "clean";
    await prompt.getByRole("button", { name: saveText ? "Speichern" : "Verwerfen", exact: true }).click();
    await expect(page).toHaveURL(/#\/more\/activity$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const stored = await (await page.request.get(`/api/tasks/${item.id}`)).json();
    expect(stored).toMatchObject({
      title: saveText ? `${item.title} draft` : item.title,
      notes: saveText ? "Draft notes" : "Original notes",
      scheduledDate: plannerChoice === "save" ? "2099-05-10" : "2099-05-01",
    });
  } finally {
    await page.request.delete(`/api/tasks/${item.id}`);
  }
});
}

test("dirty planning navigation keeps the portaled choice explicit after a failed save", async ({ page }) => {
  const item = await task(page);
  await page.goto(`/#/tasks/${item.id}`);
  const waiting = await page.request.put(`/api/tasks/${item.id}/external-wait`, {
    data: { expectedRevision: item.revision, waitingFor: "Supplier response", revisitDate: "2099-05-01" },
  });
  expect(waiting.ok()).toBeTruthy();
  await page.reload();
  await page.getByRole("button", { name: /Wartet auf.*Supplier response/ }).click();
  const planning = page.locator('[role="dialog"]').filter({
    has: page.locator('h2:text-is("Planung")'),
  });
  const activePlanning = page.locator('[role="dialog"]:not([aria-hidden="true"])').filter({
    has: page.locator('h2:text-is("Planung")'),
  });
  const itemPlanning = activePlanning.filter({
    has: page.locator(`#planning-availability-date-${item.id}`),
  });
  await itemPlanning.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  await itemPlanning.locator(`#planning-availability-date-${item.id}`).fill("10.05.2099");
  await itemPlanning.locator(`#planning-availability-date-${item.id}`).press("Tab");

  await page.route(`**/api/tasks/${item.id}`, async route => {
    if (route.request().method() === "PATCH") {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "stale_write_conflict", message: "Stale draft." } }),
      });
      return;
    }
    await route.continue();
  });
  await page.locator('a[href="#/today"]').first().evaluate((element) => (element as HTMLElement).click());
  const prompt = page.getByRole("dialog", { name: "Verwerfen", exact: true });
  await expect(prompt).toBeVisible();
  await expect(prompt.getByRole("button", { name: "Abbrechen", exact: true })).toBeFocused();
  await prompt.getByRole("button", { name: "Speichern", exact: true }).click();
  await expect(prompt).toBeVisible();
  await expect(planning.last().locator(`#planning-availability-date-${item.id}`)).toHaveValue("10.05.2099");
  await expect(prompt.getByRole("alert")).toBeVisible();
  await expect(prompt.getByRole("button", { name: "Abbrechen", exact: true })).toBeEnabled();
  await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));

  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await expect(activePlanning).toBeVisible();
  await page.locator('a[href="#/today"]').first().evaluate((element) => (element as HTMLElement).click());
  await page.getByRole("dialog", { name: "Verwerfen", exact: true })
    .getByRole("button", { name: "Verwerfen", exact: true }).click();
  await expect(planning).toHaveCount(0);
  await expect(page).toHaveURL(/#\/today$/);
});

test("dirty planning dismissal saves and closes without navigation", async ({ page }) => {
  const item = await task(page);
  const waiting = await page.request.put(`/api/tasks/${item.id}/external-wait`, {
    data: { expectedRevision: item.revision, waitingFor: "Supplier response", revisitDate: "2099-05-01" },
  });
  expect(waiting.ok()).toBeTruthy();
  await page.goto(`/#/tasks/${item.id}`);
  await page.getByRole("button", { name: /Wartet auf.*Supplier response/ }).click();
  const planning = page.getByRole("dialog", { name: "Planung", exact: true });
  await planning.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  await planning.locator(`#planning-availability-date-${item.id}`).fill("10.05.2099");
  await planning.locator(`#planning-availability-date-${item.id}`).press("Tab");

  await page.keyboard.press("Escape");
  const prompt = page.getByRole("dialog", { name: "Verwerfen", exact: true });
  await expect(prompt).toBeVisible();
  const saved = page.waitForResponse(response =>
    response.url().endsWith(`/api/tasks/${item.id}`) && response.request().method() === "PATCH",
  );
  await prompt.getByRole("button", { name: "Speichern", exact: true }).click();
  expect((await saved).ok()).toBeTruthy();
  await expect(prompt).toHaveCount(0);
  await expect(planning).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
});

test("dirty browser Back saves to the destination and Forward does not reopen planning", async ({ page }) => {
  const item = await task(page);
  const waiting = await page.request.put(`/api/tasks/${item.id}/external-wait`, {
    data: { expectedRevision: item.revision, waitingFor: "Supplier response", revisitDate: "2099-05-01" },
  });
  expect(waiting.ok()).toBeTruthy();
  await page.goto("/#/more/activity");
  const taskLink = page.getByRole("link", { name: item.title, exact: true }).first();
  await expect(taskLink).toBeVisible();
  await taskLink.click();
  await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
  await page.reload();
  await page.getByRole("button", { name: /Wartet auf.*Supplier response/ }).click();
  const planning = page.getByRole("dialog", { name: "Planung", exact: true });
  await planning.getByRole("button", { name: "Bearbeiten", exact: true }).click();
  await planning.locator(`#planning-availability-date-${item.id}`).fill("10.05.2099");
  await planning.locator(`#planning-availability-date-${item.id}`).press("Tab");
  await expect(planning.locator(`#planning-availability-date-${item.id}`)).toHaveValue("10.05.2099");
  await page.waitForTimeout(100);

  await page.goBack();
  const prompt = page.getByRole("dialog", { name: "Verwerfen", exact: true });
  await expect(prompt).toBeVisible();
  const saved = page.waitForResponse(response =>
    response.url().endsWith(`/api/tasks/${item.id}`) && response.request().method() === "PATCH",
  );
  await prompt.getByRole("button", { name: "Speichern", exact: true }).click();
  expect((await saved).ok()).toBeTruthy();
  await expect(prompt).toHaveCount(0);
  await expect(planning).toHaveCount(0);
  await expect(page).toHaveURL(/#\/more\/activity$/);

  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`#/tasks/${item.id}$`));
  await expect(page.getByRole("dialog", { name: "Planung", exact: true })).toHaveCount(0);
});

test("Review keeps one routine inspection, explicit Keep and a separate repair", async ({ page }, testInfo) => {
  const title = `Routine project ${randomUUID()}`;
  const response = await page.request.post("/api/projects", { data: { title } });
  expect(response.status()).toBe(201);
  const project = await response.json();
  const repairTask = await task(page, { size: "XL" });
  const routineItem: ReviewItem = {
    entityType: "project",
    entityId: project.id,
    entityTitle: title,
    projectId: project.id,
    projectTitle: title,
    category: "reconsider",
    reason: "backlog_stale",
    suggestedAction: { code: "review_project" },
  };
  // Only the age-triggered card is injected; repairs, details and mutations use the real API.
  await page.route("**/api/review", async route => {
    const response = await route.fetch();
    const items = await response.json();
    await route.fulfill({
      response,
      json: [...items, routineItem],
    });
  });
  await page.goto("/#/more/review");
  const routine = page.locator("article.review-item").filter({ hasText: title });
  await expect(routine.getByRole("button", { name: "Details öffnen", exact: true })).toHaveCount(1);
  await expect(routine.getByRole("button", { name: "So beibehalten", exact: true })).toBeVisible();
  const repair = page.locator("article.review-item").filter({ hasText: repairTask.title });
  await expect(repair.getByRole("button", { name: "Teilaufgabe hinzufügen", exact: true })).toBeVisible();
  await expect(repair.getByRole("button", { name: "Details öffnen", exact: true })).toBeVisible();
  const openDetails = routine.getByRole("button", { name: "Details öffnen", exact: true });
  if (testInfo.project.use.isMobile) {
    // Playwright's touch viewport can scroll this control underneath adjacent
    // review content. Test the native button activation path on mobile without
    // depending on a coordinate-based tap against overlapping content.
    await openDetails.focus();
    await page.keyboard.press("Enter");
  } else {
    await openDetails.click();
  }
  await expect(page).toHaveURL(new RegExp(`#/projects/${project.id}$`));
  await page.getByRole("link", { name: "← Review", exact: true }).click();
  await expect(routine).toBeFocused();
  expect((await (await page.request.get(`/api/projects/${project.id}`)).json()).reviewedAt).toBeNull();
});
