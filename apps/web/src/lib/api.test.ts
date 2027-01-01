import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import { api, request } from "./api";
import { setRequestActorMemberId } from "./identityStorage";

function mockFetchOnce(response: Partial<Response> & { body?: unknown } = {}) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 204,
    statusText: "No Content",
    text: async () => "",
    json: async () => ({}),
    ...response,
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function headersOf(fetchMock: ReturnType<typeof vi.fn>): Record<string, string> {
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  return { ...(init?.headers as Record<string, string> | undefined) };
}

describe("api request() Content-Type handling", () => {
  afterEach(() => {
    window.localStorage.clear();
    setRequestActorMemberId(null);
    vi.unstubAllGlobals();
  });

  it("only reports a presence authentication failure for a live request", async () => {
    let resolveFetch!: (response: Partial<Response>) => void;
    const fetchMock = vi.fn().mockImplementation(() => new Promise<Partial<Response>>((resolve) => {
      resolveFetch = resolve;
    }));
    vi.stubGlobal("fetch", fetchMock);
    const onAuthenticationRequired = vi.fn();
    window.addEventListener("machbar:authentication-required", onAuthenticationRequired);
    try {
      const controller = new AbortController();
      const stale = api.recordForegroundPresence(controller.signal);
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal: controller.signal });
      controller.abort();
      resolveFetch({ ok: false, status: 401 });
      await expect(stale).rejects.toThrow();
      expect(onAuthenticationRequired).not.toHaveBeenCalled();

      const current = api.recordForegroundPresence(new AbortController().signal);
      resolveFetch({ ok: false, status: 401 });
      await expect(current).rejects.toThrow();
      expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("machbar:authentication-required", onAuthenticationRequired);
    }
  });

  it("omits Content-Type for a bodyless deleteMember request", async () => {
    const fetchMock = mockFetchOnce();
    await api.deleteMember(1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/members/1");
    expect(init.method).toBe("DELETE");
    expect(headersOf(fetchMock)).not.toHaveProperty("Content-Type");
  });

  it("omits Content-Type for a bodyless deleteTask request", async () => {
    const fetchMock = mockFetchOnce();
    await api.deleteTask(1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/tasks/1");
    expect(init.method).toBe("DELETE");
    expect(headersOf(fetchMock)).not.toHaveProperty("Content-Type");
  });

  it("sends a stable tab client ID on mutations but not reads", async () => {
    window.sessionStorage.clear();
    const mutationFetch = mockFetchOnce();
    await request("/tasks/1", { method: "PATCH", body: "{}" });
    const clientId = headersOf(mutationFetch)["X-Machbar-Client-Id"];
    expect(clientId).toBeTruthy();

    const readFetch = mockFetchOnce();
    await request("/tasks/1");
    expect(headersOf(readFetch)).not.toHaveProperty("X-Machbar-Client-Id");
  });

  it("binds a reflection briefing request to its selected member", async () => {
    const fetchMock = mockFetchOnce({ text: async () => JSON.stringify({}) });
    await api.getReflectionBriefing(7, 30, "work");

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/reflection/briefing?memberId=7&days=30&scope=work");
    expect(headersOf(fetchMock)).toMatchObject({ [ACTIVITY_ACTOR_HEADER]: "7" });
  });

  it("passes material kind filters to global search", async () => {
    const fetchMock = mockFetchOnce({ text: async () => "[]" });

    await api.searchTasks({ kinds: ["reference"] });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/search?kinds=reference");
  });

  it("uses an explicitly selected viewer only for the requested search", async () => {
    setRequestActorMemberId(9);
    const fetchMock = mockFetchOnce({ text: async () => "[]" });
    await api.searchTasks({ includeTerminal: true }, undefined, true, 7);
    expect(headersOf(fetchMock)).toMatchObject({ [ACTIVITY_ACTOR_HEADER]: "7" });
    const bootstrapRead = mockFetchOnce({ text: async () => "[]" });
    await api.searchTasks({});
    expect(headersOf(bootstrapRead)).not.toHaveProperty(ACTIVITY_ACTOR_HEADER);
    const nullRead = mockFetchOnce({ text: async () => "[]" });
    await api.searchTasks({}, undefined, true, null);
    expect(headersOf(nullRead)).not.toHaveProperty(ACTIVITY_ACTOR_HEADER);
  });

  it("binds intake reads to the committed initiating identity, without trusting raw local storage", async () => {
    setRequestActorMemberId(7);
    window.localStorage.setItem("machbar:identity-member-id", "999");
    const fetchMock = mockFetchOnce({ text: async () => JSON.stringify({}) });
    await api.getIntake("proposal");
    expect(headersOf(fetchMock)).toMatchObject({ [ACTIVITY_ACTOR_HEADER]: "7" });
    setRequestActorMemberId(null);
    const anonymousFetch = mockFetchOnce({ text: async () => JSON.stringify({}) });
    await api.getIntake("proposal");
    expect(headersOf(anonymousFetch)).not.toHaveProperty(ACTIVITY_ACTOR_HEADER);
  });

  describe("api request() activity actor header", () => {
    afterEach(() => {
      window.localStorage.clear();
      setRequestActorMemberId(null);
      vi.unstubAllGlobals();
    });

    it("sends the locally selected member through the dedicated header", async () => {
      setRequestActorMemberId(7);
      const fetchMock = mockFetchOnce();

      await request("/tasks/1", { method: "DELETE" });

      expect(headersOf(fetchMock)).toMatchObject({
        [ACTIVITY_ACTOR_HEADER]: "7",
      });
    });

    it("uses the identity committed by the provider rather than raw cross-tab storage", async () => {
      setRequestActorMemberId(1);
      window.localStorage.setItem("machbar:identity-member-id", "2");
      const fetchMock = mockFetchOnce();

      await request("/tasks/1", { method: "PATCH", body: "{}" });

      expect(headersOf(fetchMock)).toMatchObject({
        [ACTIVITY_ACTOR_HEADER]: "1",
      });
    });

    it("omits the actor header when no local identity is selected", async () => {
      const fetchMock = mockFetchOnce();

      await request("/health");

      expect(headersOf(fetchMock)).not.toHaveProperty(ACTIVITY_ACTOR_HEADER);
    });

    it("omits the actor header on reads so a deleted local identity can be refreshed", async () => {
      setRequestActorMemberId(7);
      const fetchMock = mockFetchOnce();

      await request("/members");

      expect(headersOf(fetchMock)).not.toHaveProperty(ACTIVITY_ACTOR_HEADER);
    });
  });

  it("omits Content-Type for a bodyless deleteProject request", async () => {
    const fetchMock = mockFetchOnce();
    await api.deleteProject(7);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/projects/7");
    expect(init.method).toBe("DELETE");
    expect(headersOf(fetchMock)).not.toHaveProperty("Content-Type");
  });

  it("still sends Content-Type: application/json for requests with a JSON body", async () => {
    const fetchMock = mockFetchOnce({
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ id: 1, name: "Lea" }),
    });

    await api.createMember({ name: "Lea" });

    expect(headersOf(fetchMock)).toMatchObject({ "Content-Type": "application/json" });
  });

  it("lets the browser set the multipart boundary for Paperless uploads", async () => {
    const fetchMock = mockFetchOnce({
      status: 201,
      text: async () =>
        JSON.stringify({
          id: 17,
          title: "Photo",
          originalFileName: "photo.jpg",
          mimeType: "image/jpeg",
        }),
    });

    const file = new File(["photo"], "photo.jpg", { type: "image/jpeg" });

    await api.uploadPaperlessDocument(file);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("document")).toEqual(file);
    expect(init.signal).toBeUndefined();
    expect(headersOf(fetchMock)).not.toHaveProperty("Content-Type");
  });

  it("requests a bounded crop source without setting the multipart boundary", async () => {
    const blob = new Blob(["prepared"], { type: "image/jpeg" });
    const fetchMock = mockFetchOnce({
      status: 200,
      blob: async () => blob,
    });
    const file = new File(["photo"], "photo.jpg", { type: "image/jpeg" });

    const controller = new AbortController();
    await expect(
      api.preparePaperlessImageForCrop(file, controller.signal),
    ).resolves.toBe(blob);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/integrations/paperless/documents/prepare-image");
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get("document")).toEqual(file);
    expect(init.signal).toBe(controller.signal);
    expect(headersOf(fetchMock)).not.toHaveProperty("Content-Type");
  });

  it("uses the Paperless document collection route for search", async () => {
    const fetchMock = mockFetchOnce({
      status: 200,
      text: async () => "[]",
    });

    await api.searchPaperlessDocuments("rent & utilities");

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/integrations/paperless/documents?query=rent+%26+utilities",
    );
  });

  it("can return a binary Paperless response", async () => {
    const blob = new Blob(["preview"], { type: "application/pdf" });
    const fetchMock = mockFetchOnce({
      status: 200,
      blob: async () => blob,
    });

    await expect(api.getPaperlessDocumentPreview(17)).resolves.toBe(blob);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/integrations/paperless/documents/17/preview",
    );
  });

  it("uses dedicated external-wait endpoints with revision-safe JSON bodies", async () => {
    const putFetch = mockFetchOnce();
    await api.setExternalWait(9, {
      waitingFor: "Vermieter",
      revisitDate: "2026-09-05",
      expectedRevision: 3,
    });
    expect(putFetch.mock.calls[0]?.[0]).toBe("/api/tasks/9/external-wait");
    expect(putFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify({
        waitingFor: "Vermieter",
        revisitDate: "2026-09-05",
        expectedRevision: 3,
      }),
    });

    const deleteFetch = mockFetchOnce();
    await api.resolveExternalWait(9, 4);
    expect(deleteFetch.mock.calls[0]?.[0]).toBe("/api/tasks/9/external-wait");
    expect(deleteFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "DELETE",
      body: JSON.stringify({ expectedRevision: 4 }),
    });

    const continueFetch = mockFetchOnce();
    await api.followUpExternalWait(9, {
      action: "continue",
      content: "Noch einmal angerufen.",
      waitingFor: "Vermieter",
      revisitDate: "2026-09-12",
      expectedRevision: 5,
    });
    expect(continueFetch.mock.calls[0]?.[0]).toBe(
      "/api/tasks/9/external-wait/follow-up",
    );
    expect(continueFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        action: "continue",
        content: "Noch einmal angerufen.",
        waitingFor: "Vermieter",
        revisitDate: "2026-09-12",
        expectedRevision: 5,
      }),
    });

    const resolveFetch = mockFetchOnce();
    await api.followUpExternalWait(9, {
      action: "resolve",
      content: "Antwort erhalten.",
      expectedRevision: 6,
    });
    expect(resolveFetch.mock.calls[0]?.[0]).toBe(
      "/api/tasks/9/external-wait/follow-up",
    );
    expect(resolveFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        action: "resolve",
        content: "Antwort erhalten.",
        expectedRevision: 6,
      }),
    });
  });

  it("sends revisions for prerequisite add and remove operations", async () => {
    const addFetch = mockFetchOnce();
    await api.addDependency(12, 18, 7);
    expect(addFetch.mock.calls[0]?.[0]).toBe("/api/tasks/12/dependencies");
    expect(addFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ dependsOnTaskId: 18, expectedRevision: 7 }),
    });

    const removeFetch = mockFetchOnce();
    await api.removeDependency(12, 18, 8);
    expect(removeFetch.mock.calls[0]?.[0]).toBe("/api/tasks/12/dependencies/18");
    expect(removeFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "DELETE",
      body: JSON.stringify({ expectedRevision: 8 }),
    });
  });

  it("sends revision-safe task lifecycle commands", async () => {
    const fetchMock = mockFetchOnce();

    await api.completeTask(9, "cancel_children", "2026-09-12", 4);
    await api.cancelTask(9, "complete_children", 5);
    await api.reopenTask(9, 6);
    await api.clarifyTask(9, 7);

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual([
      "/api/tasks/9/complete",
      "/api/tasks/9/cancel",
      "/api/tasks/9/reopen",
      "/api/tasks/9/clarify",
    ]);
    expect(calls.map(([, init]) => init.body)).toEqual([
      JSON.stringify({
        descendantsPolicy: "cancel_children",
        completedOn: "2026-09-12",
        expectedRevision: 4,
      }),
      JSON.stringify({
        descendantsPolicy: "complete_children",
        expectedRevision: 5,
      }),
      JSON.stringify({ expectedRevision: 6 }),
      JSON.stringify({ expectedRevision: 7 }),
    ]);
  });

  it("omits an unspecified descendants policy so the server can require a decision", async () => {
    const fetchMock = mockFetchOnce();

    await api.completeTask(12, undefined, undefined, 7);
    await api.cancelTask(13, undefined, 8);

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual([
      "/api/tasks/12/complete",
      "/api/tasks/13/cancel",
    ]);
    expect(calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
      { expectedRevision: 7 },
      { expectedRevision: 8 },
    ]);
  });

  it("lets an explicitly supplied header override the default (including for bodyless requests)", async () => {
    const fetchMock = mockFetchOnce();
    await request("/tasks/1", { method: "DELETE", headers: { "Content-Type": "text/plain" } });

    expect(headersOf(fetchMock)).toMatchObject({ "Content-Type": "text/plain" });
  });

  it("does not add a default header at all when the caller supplies unrelated headers on a bodyless request", async () => {
    const fetchMock = mockFetchOnce();
    await request("/tasks/1", { method: "DELETE", headers: { "X-Test": "1" } });

    const headers = headersOf(fetchMock);
    expect(headers).not.toHaveProperty("Content-Type");
    expect(headers).toMatchObject({ "X-Test": "1" });
  });

  it("preserves structured API error codes, details, and the English fallback", async () => {
    mockFetchOnce({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: async () => ({
        error: {
          code: "member_name_conflict",
          message: "A member with this name already exists.",
          details: { name: "Mira", conflictingMemberId: 7 },
        },
      }),
    });

    await expect(request("/members", { method: "POST" })).rejects.toMatchObject({
      name: "ApiError",
      status: 409,
      code: "member_name_conflict",
      message: "A member with this name already exists.",
      details: { name: "Mira", conflictingMemberId: 7 },
    });
  });
});

describe("api.getAgenda memberId scoping", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("api.getContributionSummary", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("sends the browser timezone for fixed local-day buckets", async () => {
      const fetchMock = mockFetchOnce({
        text: async () => JSON.stringify({ pulse: [] }),
      });

      await api.getContributionSummary();

      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
        `/api/contributions/summary?timezone=${encodeURIComponent(timezone)}`,
      );
    });
  });

  describe("api.getActivity pagination and filters", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("serializes cursor, limit, and entity filters", async () => {
      const fetchMock = mockFetchOnce({
        text: async () => JSON.stringify({ items: [], nextCursor: null }),
      });

      await api.getActivity({
        cursor: "opaque_cursor",
        limit: 25,
        actorId: 2,
        taskId: 3,
        projectId: 4,
      });

      expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
        "/api/activity?cursor=opaque_cursor&limit=25&actorId=2&taskId=3&projectId=4",
      );
    });
  });

  it("serializes the given memberId and browser-local date as query params", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2030, 0, 2, 0, 30));
    const fetchMock = mockFetchOnce({
      text: async () => JSON.stringify({ planned: [], overdue: [], dueToday: [], dueSoon: [], shared: [] }),
    });
    await api.getAgenda(7);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "/api/agenda/today?memberId=7&scope=mine&date=2030-01-02",
    );
  });

  it("uses the captured selection date when requesting a Today projection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-03T00:30:00.000Z"));
    const fetchMock = mockFetchOnce({
      text: async () => JSON.stringify({ planned: [], overdue: [], dueToday: [], dueSoon: [], shared: [] }),
    });
    await api.getAgenda(7, "mine", "2030-01-02");

    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      "/api/agenda/today?memberId=7&scope=mine&date=2030-01-02",
    );
  });

  it("omits only memberId for a mine request with null or no member", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2030, 0, 2, 0, 30));
    const fetchMock = mockFetchOnce({
      text: async () => JSON.stringify({ planned: [], overdue: [], dueToday: [], dueSoon: [], shared: [] }),
    });
    await api.getAgenda(null);
    await api.getAgenda();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      "/api/agenda/today?scope=mine&date=2030-01-02",
    );
    expect((fetchMock.mock.calls[1] as [string])[0]).toBe(
      "/api/agenda/today?scope=mine&date=2030-01-02",
    );
  });

  it("requests the household scope without sending a memberId", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2030, 0, 2, 0, 30));
    const fetchMock = mockFetchOnce({
      text: async () => JSON.stringify({ planned: [] }),
    });

    await api.getAgenda(7, "all");

    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      "/api/agenda/today?scope=all&date=2030-01-02",
    );
  });
});

describe("api project workflow/criteria/refinement contracts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hits the explicit workflow transition endpoints (backlog <-> active -> completed, archive)", async () => {
    const fetchMock = mockFetchOnce({ text: async () => JSON.stringify({}) });
    await api.activateProject(1, { ownerMemberId: 2, expectedRevision: 7 });
    await api.returnProjectToBacklog(1, { expectedRevision: 8 });
    await api.completeProject(1, { expectedRevision: 9 });
    await api.reopenProject(1, { expectedRevision: 10 });
    await api.archiveProject(1, { expectedRevision: 11 });

    const urls = fetchMock.mock.calls.map((c) => (c as [string, RequestInit])[0]);
    expect(urls).toEqual([
      "/api/projects/1/activate",
      "/api/projects/1/return-to-backlog",
      "/api/projects/1/complete",
      "/api/projects/1/reopen",
      "/api/projects/1/archive",
    ]);
    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([, init]) => init.method)).toEqual([
      "POST",
      "POST",
      "POST",
      "POST",
      "POST",
    ]);
    expect(calls.map(([, init]) => init.body)).toEqual([
      JSON.stringify({ ownerMemberId: 2, expectedRevision: 7 }),
      JSON.stringify({ expectedRevision: 8 }),
      JSON.stringify({ expectedRevision: 9 }),
      JSON.stringify({ expectedRevision: 10 }),
      JSON.stringify({ expectedRevision: 11 }),
    ]);
  });

  it("hits the ordered acceptance-criteria endpoints", async () => {
    const fetchMock = mockFetchOnce({ text: async () => JSON.stringify({}) });
    await api.addCriterion("project", 1, "Kisten gepackt");
    await api.updateCriterion("project", 1, 9, "Kisten sind gepackt");
    await api.checkCriterion("project", 1, 9, true);
    await api.reorderCriteria("project", 1, [9, 8]);
    await api.removeCriterion("project", 1, 9);

    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.map(([url, init]) => [url, init.method])).toEqual([
      ["/api/projects/1/criteria", "POST"],
      ["/api/projects/1/criteria/9", "PATCH"],
      ["/api/projects/1/criteria/9/check", "POST"],
      ["/api/projects/1/criteria/reorder", "POST"],
      ["/api/projects/1/criteria/9", "DELETE"],
    ]);
    expect(calls[3]?.[1].body).toBe(JSON.stringify({ orderedCriterionIds: [9, 8] }));
  });

  it("serializes refinement filters (owner id, the 'none' literal, and project id)", async () => {
    const fetchMock = mockFetchOnce({ text: async () => JSON.stringify([]) });
    await api.getRefinementOwners({ ownerId: 3 });
    await api.getRefinementOwners({ ownerId: "none" });
    await api.getRefinementTasks({ projectId: 5 });
    await api.getRefinementTasks();

    const urls = fetchMock.mock.calls.map((c) => (c as [string])[0]);
    expect(urls).toEqual([
      "/api/refinement/owners?ownerId=3",
      "/api/refinement/owners?ownerId=none",
      "/api/refinement/tasks?projectId=5",
      "/api/refinement/tasks",
    ]);
  });
});
