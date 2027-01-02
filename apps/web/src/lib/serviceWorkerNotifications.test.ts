import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EPISODE_ID = 52;
const expiresAt = new Date(Date.now() + 60_000).toISOString();
const payload = {
  version: 1,
  kind: "context_entered",
  title: "Laden starten",
  body: "Die PV-Überschuss-Situation ist verfügbar.",
  tag: "member:2:task:42:context",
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

  it("bounds held validity checks and coalesces wakes without starving expiry or reminders", async () => {
    vi.useFakeTimers();
    try {
      const stale = notification(payload, payload.tag);
      const reminder = notification({ ...payload, kind: "task_reminder", context: undefined }, "reminder");
      registration.shown.push(stale, reminder);
      fetchMock.mockImplementationOnce(() => new Promise(() => {}));
      fetchMock.mockResolvedValue(response([]));

      const first = dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const wakes = Array.from({ length: 30 }, () =>
        dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.all([first, ...wakes]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(stale.close).toHaveBeenCalledTimes(1);
      expect(reminder.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a wake after an intervening push even when an earlier wake is queued", async () => {
    const stale = notification(payload, payload.tag);
    registration.shown.push(stale);
    let release!: (value: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
    fetchMock.mockImplementation(async (_url, init) => {
      const { episodes } = JSON.parse(init.body);
      return response(episodes.map((episode: { id: number }) => episode.id).filter((id: number) => id !== EPISODE_ID || !registration.showNotification.mock.calls.length));
    });

    const first = dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const before = dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    const newer = { ...payload, entity: { type: "task", id: 43 }, tag: "member:2:task:43:context", context: { ...payload.context, episodeId: 53 } };
    const push = dispatch("push", { data: { json: () => newer } });
    const after = dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    release(response([EPISODE_ID]));
    await Promise.all([first, before, push, after]);

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(registration.showNotification).toHaveBeenCalledTimes(1);
    expect(stale.close).toHaveBeenCalledTimes(1);
    expect(registration.shown.find((item) => item.tag === newer.tag)?.close).not.toHaveBeenCalled();
  });

  it("does not display a push when its validity request times out", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(() => new Promise(() => {}));
      const push = dispatch("push", { data: { json: () => payload } });
      await vi.advanceTimersByTimeAsync(10_000);
      await push;
      expect(registration.showNotification).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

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
      { ...payload, recipientMemberId: 3, tag: "member:3:task:42:context", context: { episodeId: 53, expiresAt } },
      "member:3:task:42:context",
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
    fetchMock.mockImplementation(async (_url, init) => {
      const { recipientMemberId } = JSON.parse(init.body);
      return response(recipientMemberId === 3 ? [53] : []);
    });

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

  it("keeps notifications on offline sync, then closes after reconnect", async () => {
    const displayed = notification(payload, payload.tag);
    registration.shown.push(displayed);
    fetchMock
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(response([]));
    const syncMessage = {
      data: {
        type: "machbar:reconcile-context-notifications",
        recipientMemberId: 2,
      },
    };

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

  it("does not replace a newer displayed episode with a delayed older push", async () => {
    const newer = notification({
      ...payload,
      context: { episodeId: 53, expiresAt },
    }, payload.tag);
    registration.shown.push(newer);
    fetchMock.mockImplementation(async () => response([EPISODE_ID]));

    await dispatch("push", { data: { json: () => payload } });

    expect(registration.showNotification).not.toHaveBeenCalled();
    expect(newer.close).not.toHaveBeenCalled();
  });

  it("withdraws an episode invalidated during the awaited show", async () => {
    let finishShow!: () => void;
    registration.showNotification.mockImplementationOnce(async (_title, options) => {
      registration.shown.push(notification(options.data, options.tag));
      await new Promise<void>((resolve) => { finishShow = resolve; });
    });
    fetchMock.mockResolvedValueOnce(response([EPISODE_ID]))
      .mockResolvedValueOnce(response([], 401));

    const push = dispatch("push", { data: { json: () => payload } });
    await vi.waitFor(() => expect(registration.showNotification).toHaveBeenCalledOnce());
    finishShow();
    await push;

    expect(registration.shown[0]?.close).toHaveBeenCalledOnce();
  });

  it("treats a wake as identity-free and closes definitively unauthorized local episodes", async () => {
    const displayed = notification(payload, payload.tag);
    registration.shown.push(displayed);
    fetchMock.mockResolvedValue(response([], 204));

    await dispatch("message", {
      data: { type: "machbar:reconcile-context-notifications" },
    });

    expect(displayed.close).toHaveBeenCalledOnce();
  });

  it("rejects malformed null context without throwing", async () => {
    await expect(dispatch("push", {
      data: { json: () => ({ ...payload, context: null }) },
    })).resolves.toBeDefined();
    expect(registration.showNotification).not.toHaveBeenCalled();
  });

  it("upgrades the old task-only tag without touching another member or a reminder", async () => {
    const old = notification({ ...payload, tag: "task:42:context" }, "task:42:context");
    const other = notification({
      ...payload, recipientMemberId: 3, tag: "member:3:task:42:context",
      context: { episodeId: 54, expiresAt },
    }, "member:3:task:42:context");
    registration.shown.push(old, other);
    fetchMock.mockImplementation(async () => response([EPISODE_ID]));

    await dispatch("push", { data: { json: () => ({ ...payload, tag: "task:42:context" }) } });

    expect(old.close).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
    expect(registration.showNotification).toHaveBeenCalledWith(
      payload.title,
      expect.objectContaining({ tag: payload.tag, data: payload }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([401, 204])("withdraws a local candidate on definite auth response %i", async (status) => {
    const displayed = notification(payload, payload.tag);
    registration.shown.push(displayed);
    fetchMock.mockResolvedValue(response([], status));
    await dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    expect(displayed.close).toHaveBeenCalledOnce();
  });

  it("withdraws without a local subscription but retains on a server error", async () => {
    const displayed = notification(payload, payload.tag);
    registration.shown.push(displayed);
    fetchMock.mockResolvedValue(response([], 503));
    await dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    expect(displayed.close).not.toHaveBeenCalled();
    registration.pushManager.getSubscription.mockResolvedValue(null);
    await dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    expect(displayed.close).toHaveBeenCalledOnce();
  });

  it("closes an identifiable legacy context notification on wake", async () => {
    const legacy = notification({ ...payload, tag: "task:42:context", context: undefined }, "task:42:context");
    registration.shown.push(legacy);
    await dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    expect(legacy.close).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechecks binding after show and withdraws if it disappeared", async () => {
    let finishShow!: () => void;
    registration.showNotification.mockImplementationOnce(async (_title, options) => {
      registration.shown.push(notification(options.data, options.tag));
      await new Promise<void>((resolve) => { finishShow = resolve; });
    });
    fetchMock.mockResolvedValue(response([EPISODE_ID]));
    const push = dispatch("push", { data: { json: () => payload } });
    await vi.waitFor(() => expect(registration.showNotification).toHaveBeenCalledOnce());
    registration.pushManager.getSubscription.mockResolvedValue(null);
    finishShow();
    await push;
    expect(registration.shown[0]?.close).toHaveBeenCalledOnce();
  });

  it("reconciles all local recipients despite an older wake carrying another member", async () => {
    const first = notification(payload, payload.tag);
    const second = notification({
      ...payload, recipientMemberId: 3, tag: "member:3:task:42:context",
      context: { episodeId: 53, expiresAt },
    }, "member:3:task:42:context");
    registration.shown.push(first, second);
    fetchMock.mockImplementation(async (_url, init) => {
      const { recipientMemberId } = JSON.parse(init.body);
      return recipientMemberId === 2 ? response([EPISODE_ID]) : response([], 204);
    });
    await dispatch("message", {
      data: { type: "machbar:reconcile-context-notifications", recipientMemberId: 3 },
    });
    expect(first.close).not.toHaveBeenCalled();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it("deduplicates old and new tags for the same episode before checking the server", async () => {
    const legacy = notification({ ...payload, tag: "task:42:context" }, "task:42:context");
    const current = notification(payload, payload.tag);
    registration.shown.push(legacy, current);
    fetchMock.mockResolvedValue(response([EPISODE_ID]));
    await dispatch("message", { data: { type: "machbar:reconcile-context-notifications" } });
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).episodes).toEqual([
      { id: EPISODE_ID, taskId: 42 },
    ]);
    expect(current.close).not.toHaveBeenCalled();
  });
});
