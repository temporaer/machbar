import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EPISODE_ID = 52;
const expiresAt = new Date(Date.now() + 60_000).toISOString();
const payload = {
  version: 1,
  kind: "context_entered",
  title: "Laden starten",
  body: "Die PV-Überschuss-Situation ist verfügbar.",
  tag: "task:42:context",
  recipientMemberId: 2,
  entity: { type: "task", id: 42 },
  context: { episodeId: EPISODE_ID, expiresAt },
  actions: [],
};

function notification(data: unknown, tag: string, timestamp = Date.now()) {
  return {
    data,
    tag,
    timestamp,
    close: vi.fn(),
  };
}

function response(validEpisodeIds: number[], status = 200) {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify({ validEpisodeIds }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("service worker context notification lifecycle", () => {
  let registration: {
    scope: string;
    pushManager: { getSubscription: ReturnType<typeof vi.fn> };
    getNotifications: ReturnType<typeof vi.fn>;
    showNotification: ReturnType<typeof vi.fn>;
    shown: ReturnType<typeof notification>[];
  };
  let listeners: Map<string, (event: any) => void>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    listeners = new Map();
    const shown: ReturnType<typeof notification>[] = [];
    registration = {
      scope: "https://machbar.example/household/",
      pushManager: {
        getSubscription: vi.fn(async () => ({
          toJSON: () => ({
            endpoint: "https://push.example/subscription",
            keys: { p256dh: "key", auth: "auth" },
          }),
        })),
      },
      getNotifications: vi.fn(async ({ tag }: { tag?: string } = {}) =>
        shown.filter((item) => !tag || item.tag === tag),
      ),
      showNotification: vi.fn(async (title, options) => {
        for (const previous of shown.filter((item) => item.tag === options.tag)) {
          shown.splice(shown.indexOf(previous), 1);
        }
        shown.push(Object.assign(notification(options.data, options.tag, options.timestamp), {
          title,
          options,
        }));
      }),
      shown,
    };
    vi.stubGlobal("self", {
      registration,
      clients: {},
      addEventListener: vi.fn((type: string, listener: (event: any) => void) => {
        listeners.set(type, listener);
      }),
      skipWaiting: vi.fn(),
    });
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    // @ts-ignore public JavaScript has no declaration file
    await import("../../public/sw.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  function dispatch(type: string, event: Record<string, unknown>) {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)?.({
      ...event,
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
    });
    return Promise.all(waits);
  }

  it("validates a context push against its bound device before showing it", async () => {
    fetchMock.mockResolvedValue(response([EPISODE_ID]));

    await dispatch("push", { data: { json: () => payload } });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/push/context-validity",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: JSON.stringify({
          recipientMemberId: 2,
          endpoint: "https://push.example/subscription",
          p256dh: "key",
          auth: "auth",
          episodes: [{ id: EPISODE_ID, taskId: 42 }],
        }),
      }),
    );
    expect(registration.showNotification).toHaveBeenCalledWith(
      payload.title,
      expect.objectContaining({
        body: payload.body,
        tag: payload.tag,
        data: payload,
        timestamp: Date.parse(expiresAt) - 5 * 60 * 1000,
      }),
    );
  });

  it("does not display stale, expired, or unverifiable context pushes", async () => {
    fetchMock
      .mockResolvedValueOnce(response([]))
      .mockRejectedValueOnce(new Error("offline"));

    await dispatch("push", { data: { json: () => payload } });
    await dispatch("push", {
      data: {
        json: () => ({
          ...payload,
          context: {
            ...payload.context,
            expiresAt: new Date(Date.now() - 1).toISOString(),
          },
        }),
      },
    });
    await dispatch("push", { data: { json: () => payload } });

    expect(registration.showNotification).not.toHaveBeenCalled();
  });

  it("closes only stale notifications for the requested recipient", async () => {
    const staleForTwo = notification(payload, payload.tag);
    const otherMember = notification(
      { ...payload, recipientMemberId: 3, context: { episodeId: 53, expiresAt } },
      payload.tag,
    );
    const reminder = notification(
      {
        ...payload,
        kind: "task_reminder",
        tag: "task:42:reminder:now",
        context: undefined,
      },
      "task:42:reminder:now",
    );
    registration.shown.push(staleForTwo, otherMember, reminder);
    fetchMock.mockResolvedValue(response([]));

    await dispatch("message", {
      data: {
        type: "machbar:reconcile-context-notifications",
        recipientMemberId: 2,
      },
    });

    expect(staleForTwo.close).toHaveBeenCalledOnce();
    expect(otherMember.close).not.toHaveBeenCalled();
    expect(reminder.close).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).episodes).toEqual([
      { id: EPISODE_ID, taskId: 42 },
    ]);
  });

  it("keeps notifications on identity mismatch or offline sync, then closes after reconnect", async () => {
    const displayed = notification(payload, payload.tag);
    registration.shown.push(displayed);
    fetchMock
      .mockResolvedValueOnce(response([], 204))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(response([]));
    const syncMessage = {
      data: {
        type: "machbar:reconcile-context-notifications",
        recipientMemberId: 2,
      },
    };

    await dispatch("message", syncMessage);
    await dispatch("message", syncMessage);
    expect(displayed.close).not.toHaveBeenCalled();

    await dispatch("message", syncMessage);
    expect(displayed.close).toHaveBeenCalledOnce();
    expect(registration.showNotification).not.toHaveBeenCalled();
  });

  it("reconciles the displayed fresh episode, not an earlier episode for its task", async () => {
    const freshPayload = {
      ...payload,
      context: { episodeId: 53, expiresAt },
    };
    const displayed = notification(freshPayload, payload.tag);
    registration.shown.push(displayed);
    fetchMock.mockResolvedValue(response([53]));

    await dispatch("message", {
      data: {
        type: "machbar:reconcile-context-notifications",
        recipientMemberId: 2,
      },
    });

    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).episodes).toEqual([
      { id: 53, taskId: 42 },
    ]);
    expect(displayed.close).not.toHaveBeenCalled();
  });

  it("keeps a fresh episode when an older sync finishes before its push", async () => {
    const oldPayload = {
      ...payload,
      context: { episodeId: 51, expiresAt },
    };
    const oldNotification = notification(oldPayload, payload.tag);
    registration.shown.push(oldNotification);
    let finishSync!: (result: Response) => void;
    fetchMock
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => {
          finishSync = resolve;
        }),
      )
      .mockResolvedValueOnce(response([EPISODE_ID]));

    const sync = dispatch("message", {
      data: {
        type: "machbar:reconcile-context-notifications",
        recipientMemberId: 2,
      },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const push = dispatch("push", { data: { json: () => payload } });
    finishSync(response([]));
    await Promise.all([sync, push]);

    expect(oldNotification.close).toHaveBeenCalledOnce();
    expect(registration.shown).toHaveLength(1);
    expect((registration.shown[0]?.data as typeof payload).context.episodeId).toBe(
      EPISODE_ID,
    );
  });

  it("keeps durable push display independent of context validation", async () => {
    const reminder = {
      ...payload,
      kind: "task_reminder",
      tag: "task:42:reminder:now",
      context: undefined,
    };

    await dispatch("push", { data: { json: () => reminder } });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(registration.showNotification).toHaveBeenCalledWith(
      reminder.title,
      expect.objectContaining({ tag: reminder.tag, data: reminder }),
    );
  });
});
