const ACTOR_HEADER = "x-machbar-actor-member-id";
const SHARE_DATABASE = "machbar-share-targets";
const SHARE_STORE = "pending-shares";
const SHARE_DATABASE_VERSION = 1;
const SHARE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CONTEXT_OPPORTUNITY_TTL_MS = 5 * 60 * 1000;
const CONTEXT_VALIDITY_BATCH_SIZE = 100;
const CONTEXT_VALIDITY_TIMEOUT_MS = 5000;
const CONTEXT_RECONCILE_MESSAGE = "machbar:reconcile-context-notifications";

let contextNotificationQueue = Promise.resolve();
let pendingContextReconciliation = null;

function serializeContextNotificationWork(work) {
  const result = contextNotificationQueue.then(work, work);
  contextNotificationQueue = result.catch(() => undefined);
  return result;
}

function scheduleContextReconciliation(registration) {
  if (pendingContextReconciliation) return pendingContextReconciliation;
  const result = serializeContextNotificationWork(() => {
    if (pendingContextReconciliation === result) pendingContextReconciliation = null;
    return reconcileContextNotifications(registration);
  });
  pendingContextReconciliation = result;
  return result;
}

function openShareDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SHARE_DATABASE, SHARE_DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(SHARE_STORE)) {
        request.result.createObjectStore(SHARE_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not open pending shares."));
  });
}

export async function storePendingShareTarget(record) {
  const database = await openShareDatabase();
  try {
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(SHARE_STORE, "readwrite");
      const store = transaction.objectStore(SHARE_STORE);
      const cutoff = Date.now() - SHARE_MAX_AGE_MS;
      const cursorRequest = store.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        if (Date.parse(cursor.value.createdAt) < cutoff) cursor.delete();
        cursor.continue();
      };
      store.put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("Could not store pending share."));
      transaction.onabort = transaction.onerror;
    });
  } finally {
    database.close();
  }
}

export function shareTargetDocumentUrl(scope, id) {
  const url = new URL(scope);
  url.searchParams.set("shareId", id);
  url.hash = "#/share";
  return url.href;
}

export function shareTargetFailureUrl(scope) {
  const url = new URL(scope);
  url.searchParams.set("shareError", "storage");
  url.hash = "#/share";
  return url.href;
}

export function isShareTargetRequest(request, scope) {
  if (request.method !== "POST") return false;
  const requestUrl = new URL(request.url);
  const targetUrl = new URL("share-target", scope);
  return (
    requestUrl.origin === targetUrl.origin &&
    requestUrl.pathname === targetUrl.pathname
  );
}

export async function handleShareTargetRequest(
  request,
  scope = self.registration.scope,
  store = storePendingShareTarget,
  createId = () => crypto.randomUUID(),
) {
  const form = await request.formData();
  const id = createId();
  const files = form
    .getAll("files")
    .filter((value) => typeof File !== "undefined" && value instanceof File);
  await store({
    id,
    createdAt: new Date().toISOString(),
    title: String(form.get("title") ?? ""),
    text: String(form.get("text") ?? ""),
    url: String(form.get("url") ?? ""),
    files,
  });
  return Response.redirect(shareTargetDocumentUrl(scope, id), 303);
}

export async function handleShareTargetFetch(
  request,
  scope = self.registration.scope,
  handle = handleShareTargetRequest,
) {
  try {
    return await handle(request, scope);
  } catch (cause) {
    console.error("Could not stage incoming shared content.", cause);
    return Response.redirect(shareTargetFailureUrl(scope), 303);
  }
}

export function notificationDocumentUrl(scope, entity) {
  const url = new URL(scope);
  url.hash = entity
    ? `#/${entity.type === "task" ? "tasks" : "projects"}/${entity.id}`
    : "#/today";
  return url.href;
}

export function notificationIconUrl(scope) {
  return new URL("icon-192.png", scope).href;
}

export function validPayload(value) {
  const validBase =
    value !== null &&
    typeof value === "object" &&
    value.version === 1 &&
    typeof value.title === "string" &&
    typeof value.body === "string" &&
    typeof value.tag === "string" &&
    Number.isSafeInteger(value.recipientMemberId) &&
    value.recipientMemberId > 0 &&
    (value.entity === null ||
      (typeof value.entity === "object" &&
        (value.entity.type === "task" || value.entity.type === "project") &&
        Number.isSafeInteger(value.entity.id) &&
        value.entity.id > 0)) &&
    Array.isArray(value.actions) &&
    value.actions.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        (item.action === "today" ||
          item.action === "open" ||
          item.action === "complete") &&
        typeof item.title === "string",
    );
  if (!validBase) return false;
  if (value.kind === "context_entered") {
    if (value.entity?.type !== "task") return false;
    if (value.context === undefined) return true;
    return (
      value.context !== null &&
      typeof value.context === "object" &&
      Number.isSafeInteger(value.context.episodeId) &&
      value.context.episodeId > 0 &&
      typeof value.context.expiresAt === "string" &&
      Number.isFinite(Date.parse(value.context.expiresAt))
    );
  }
  return value.context === undefined;
}

function currentContextEpisode(payload, now = Date.now()) {
  return (
    payload.kind === "context_entered" &&
    payload.context !== undefined &&
    Date.parse(payload.context.expiresAt) > now
  );
}

function subscriptionBinding(subscription) {
  const value = subscription?.toJSON?.();
  if (!value?.endpoint || !value.keys?.p256dh || !value.keys?.auth) return null;
  return {
    endpoint: value.endpoint,
    p256dh: value.keys.p256dh,
    auth: value.keys.auth,
  };
}

async function requestValidContextEpisodes(recipientMemberId, episodes, registration) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      fetchValidContextEpisodes(recipientMemberId, episodes, registration, controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Context notification check timed out."));
        }, CONTEXT_VALIDITY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchValidContextEpisodes(recipientMemberId, episodes, registration, signal) {
  const subscription = await registration.pushManager.getSubscription();
  const binding = subscriptionBinding(subscription);
  if (!binding) return new Set();
  const response = await fetch("/api/push/context-validity", {
    method: "POST",
    signal,
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      [ACTOR_HEADER]: String(recipientMemberId),
    },
    body: JSON.stringify({
      recipientMemberId,
      ...binding,
      episodes,
    }),
  });
  if (response.status === 204 || response.status === 401 || response.status === 403) {
    return new Set();
  }
  if (!response.ok) throw new Error(`Context notification check failed: ${response.status}`);
  const result = await response.json();
  if (
    result === null ||
    typeof result !== "object" ||
    !Array.isArray(result.validEpisodeIds) ||
    !result.validEpisodeIds.every((id) => Number.isSafeInteger(id) && id > 0)
  ) {
    throw new Error("Context notification check returned an invalid response.");
  }
  return new Set(result.validEpisodeIds);
}

async function closeContextEpisodeIfCurrent(
  registration,
  staleNotification,
  recipientMemberId,
  episodeId,
) {
  const current = await registration.getNotifications({
    tag: staleNotification.tag,
  });
  const matching = current.find((notification) => {
    const payload = notification.data;
    return (
      validPayload(payload) &&
      payload.kind === "context_entered" &&
      payload.recipientMemberId === recipientMemberId &&
      payload.entity.id === staleNotification.data.entity.id &&
      payload.context?.episodeId === episodeId
    );
  });
  matching?.close();
}

async function reconcileContextNotifications(registration) {
  const now = Date.now();
  const notifications = await registration.getNotifications();
  const groups = new Map();
  for (const notification of notifications) {
    const payload = notification.data;
    if (
      !validPayload(payload) ||
      payload.kind !== "context_entered"
    ) {
      continue;
    }
    if (payload.context === undefined) {
      await closeContextEpisodeIfCurrent(registration, notification, payload.recipientMemberId, undefined);
      continue;
    }
    if (!currentContextEpisode(payload, now)) {
      await closeContextEpisodeIfCurrent(
        registration,
        notification,
        payload.recipientMemberId,
        payload.context.episodeId,
      );
      continue;
    }
    const episodes = groups.get(payload.recipientMemberId) ?? [];
    episodes.push({ notification, payload });
    groups.set(payload.recipientMemberId, episodes);
  }

  for (const [recipientMemberId, episodes] of groups) {
    for (let index = 0; index < episodes.length; index += CONTEXT_VALIDITY_BATCH_SIZE) {
      const batch = episodes.slice(index, index + CONTEXT_VALIDITY_BATCH_SIZE);
      let validEpisodeIds;
      try {
        const candidates = new Map(batch.map(({ payload }) => [
          payload.context.episodeId,
          { id: payload.context.episodeId, taskId: payload.entity.id },
        ]));
        validEpisodeIds = await requestValidContextEpisodes(
          recipientMemberId,
          [...candidates.values()],
          registration,
        );
      } catch {
        validEpisodeIds = null;
      }
      for (const { notification, payload } of batch) {
        if (
          (validEpisodeIds && !validEpisodeIds.has(payload.context.episodeId)) ||
          !currentContextEpisode(payload)
        ) {
          await closeContextEpisodeIfCurrent(
            registration,
            notification,
            recipientMemberId,
            payload.context.episodeId,
          );
        }
      }
    }
  }
}

async function showContextNotification(payload, registration) {
  if (!currentContextEpisode(payload)) return;
  const tag = `member:${payload.recipientMemberId}:task:${payload.entity.id}:context`;
  const displayed = await registration.getNotifications({ tag });
  const legacy = await registration.getNotifications({
    tag: `task:${payload.entity.id}:context`,
  });
  if (legacy.some((notification) => {
    const current = notification.data;
    return validPayload(current) &&
      current.kind === "context_entered" &&
      current.recipientMemberId === payload.recipientMemberId &&
      current.entity.id === payload.entity.id &&
      current.context?.episodeId > payload.context.episodeId;
  })) return;
  if (displayed.some((notification) => {
    const current = notification.data;
    return validPayload(current) &&
      current.kind === "context_entered" &&
      current.recipientMemberId === payload.recipientMemberId &&
      current.entity.id === payload.entity.id &&
      current.context?.episodeId >= payload.context.episodeId;
  })) return;
  const validEpisodeIds = await requestValidContextEpisodes(
    payload.recipientMemberId,
    [{ id: payload.context.episodeId, taskId: payload.entity.id }],
    registration,
  );
  if (
    !validEpisodeIds?.has(payload.context.episodeId) ||
    !currentContextEpisode(payload)
  ) {
    return;
  }
  const normalizedPayload = { ...payload, tag };
  await registration.showNotification(payload.title, {
    body: payload.body,
    icon: notificationIconUrl(registration.scope),
    tag,
    actions: payload.actions,
    timestamp: Date.parse(payload.context.expiresAt) - CONTEXT_OPPORTUNITY_TTL_MS,
    data: normalizedPayload,
  });
  let validAfterShow;
  try {
    validAfterShow = await requestValidContextEpisodes(
      payload.recipientMemberId,
      [{ id: payload.context.episodeId, taskId: payload.entity.id }],
      registration,
    );
  } catch {
    validAfterShow = null;
  }
  if (!currentContextEpisode(payload) || (validAfterShow && !validAfterShow.has(payload.context.episodeId))) {
    await closeContextEpisodeIfCurrent(
      registration,
      { tag, data: normalizedPayload },
      payload.recipientMemberId,
      payload.context.episodeId,
    );
  }
  for (const notification of legacy) {
    const current = notification.data;
    if (
      validPayload(current) &&
      current.kind === "context_entered" &&
      current.recipientMemberId === payload.recipientMemberId &&
      current.entity.id === payload.entity.id
    ) {
      await closeContextEpisodeIfCurrent(
        registration,
        notification,
        payload.recipientMemberId,
        current.context?.episodeId,
      );
    }
  }
}

function localCalendarDate(date = new Date()) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

async function runQuickAction(payload, action) {
  const headers = {
    "Content-Type": "application/json",
    [ACTOR_HEADER]: String(payload.recipientMemberId),
  };
  if (
    action === "today" &&
    payload.entity.type === "task" &&
    Number.isSafeInteger(payload.taskRevision) &&
    payload.recurringTask === false
  ) {
    const response = await fetch(`/api/tasks/${payload.entity.id}`, {
      method: "PATCH",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({
        scheduledDate: localCalendarDate(),
        expectedRevision: payload.taskRevision,
      }),
    });
    if (!response.ok) throw new Error(`Today action failed: ${response.status}`);
    return;
  }
  if (
    action === "complete" &&
    payload.entity.type === "task" &&
    Number.isSafeInteger(payload.taskRevision) &&
    payload.recurringTask === false
  ) {
    const response = await fetch(`/api/tasks/${payload.entity.id}/complete`, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({
        descendantsPolicy: "leave_open",
        expectedRevision: payload.taskRevision,
      }),
    });
    if (!response.ok) {
      throw new Error(`Complete action failed: ${response.status}`);
    }
    return;
  }
  throw new Error("Unsupported notification action.");
}

async function openEntity(payload, scope, clientManager) {
  const url = notificationDocumentUrl(scope, payload.entity);
  const scopeUrl = new URL(scope);
  const windows = await clientManager.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const existing = windows.find((client) => {
    const clientUrl = new URL(client.url);
    return (
      clientUrl.origin === scopeUrl.origin &&
      clientUrl.pathname.startsWith(scopeUrl.pathname)
    );
  });
  if (existing) {
    if ("navigate" in existing) await existing.navigate(url);
    return existing.focus();
  }
  return clientManager.openWindow(url);
}

export async function handleNotificationClick(
  payload,
  action,
  scope = self.registration.scope,
  clientManager = clients,
) {
  if (action && action !== "open") {
    try {
      await runQuickAction(payload, action);
      return;
    } catch {
      // A failed quick action must leave the user in the normal UI.
    }
  }
  await openEntity(payload, scope, clientManager);
}

if (typeof self !== "undefined" && "addEventListener" in self) {
  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener("fetch", (event) => {
    if (isShareTargetRequest(event.request, self.registration.scope)) {
      event.respondWith(handleShareTargetFetch(event.request));
    }
  });

  self.addEventListener("push", (event) => {
    let payload;
    try {
      payload = event.data?.json();
    } catch {
      return;
    }
    if (!validPayload(payload)) return;
    if (payload.kind === "context_entered" && payload.context === undefined) return;
    if (payload.kind === "context_entered") {
      pendingContextReconciliation = null;
      event.waitUntil(
        serializeContextNotificationWork(() =>
          showContextNotification(payload, self.registration),
        ).catch(() => undefined),
      );
      return;
    }
    event.waitUntil(
      self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: notificationIconUrl(self.registration.scope),
        tag: payload.tag,
        actions: payload.actions,
        data: payload,
      }),
    );
  });

  self.addEventListener("message", (event) => {
    const message = event.data;
    if (message?.type !== CONTEXT_RECONCILE_MESSAGE) {
      return;
    }
    event.waitUntil(
      scheduleContextReconciliation(self.registration).catch(() => undefined),
    );
  });

  self.addEventListener("notificationclick", (event) => {
    const payload = event.notification.data;
    if (!validPayload(payload)) return;
    if (payload.kind === "context_entered") {
      pendingContextReconciliation = null;
      event.waitUntil(
        serializeContextNotificationWork(async () => {
          if (payload.context === undefined || !currentContextEpisode(payload)) {
            await closeContextEpisodeIfCurrent(
              self.registration,
              event.notification,
              payload.recipientMemberId,
              payload.context?.episodeId,
            );
            return;
          }
          const validEpisodeIds = await requestValidContextEpisodes(
            payload.recipientMemberId,
            [{ id: payload.context.episodeId, taskId: payload.entity.id }],
            self.registration,
          );
          if (
            !validEpisodeIds?.has(payload.context.episodeId) ||
            !currentContextEpisode(payload)
          ) {
            await closeContextEpisodeIfCurrent(
              self.registration,
              event.notification,
              payload.recipientMemberId,
              payload.context.episodeId,
            );
            return;
          }
          event.notification.close();
          await handleNotificationClick(payload, event.action);
        }).catch(() => undefined),
      );
      return;
    }
    event.notification.close();
    event.waitUntil(handleNotificationClick(payload, event.action));
  });
}
