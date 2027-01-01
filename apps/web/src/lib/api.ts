import { ACTIVITY_ACTOR_HEADER } from "@machbar/shared";
import type {
  AvailabilityRule,
  SepaTransfer,
  ActivityPage,
  ReflectionBriefing,
  ReflectionBriefingScope,
  ActivityDigest,
  HouseholdAiContext,
  Agenda,
  ApiErrorCode,
  ApiErrorResponse,
  AuthStatus,
  CleanupRoundActionRequest,
  CleanupRoundRecord,
  ContributionSummary,
  DebugMetrics,
  HomeAssistantIntegrationStatus,
  HomeAssistantPairingCode,
  ExternalWorkItemRef,
  Goal,
  GoalArea,
  GoalSuggestionProposal,
  GoalWithInterventions,
  AssessmentProposal,
  Intervention,
  InterventionAssessment,
  InterventionType,
  AssessmentBand,
  IntakeDraft,
  IntakeRecord,
  InheritanceMode,
  McpAgent,
  McpAgentToken,
  Member,
  MoreCounts,
  PaperlessDocumentSummary,
  PaperlessIntegrationStatus,
  Project,
  ProjectActivationReadiness,
  ProjectAgendaEntry,
  ProjectStatus,
  PushConfig,
  PushNotificationPreferences,
  PushSubscriptionRegistration,
  ReviewItem,
  SearchFilters,
  StuckProject,
  Tag,
  TagGroupingMode,
  TagKind,
  Task,
  TaskKind,
  TaskRecurrenceHistory,
  TaskReminderInput,
  TaskSize,
  TaskStatus,
  WaitingEntry,
  WeekAgenda,
  WeekAgendaDay,
  WeekWorkItemSummary,
  WorkItemAncestor,
  WorkItemScope,
} from "@machbar/shared";
import { readRequestActorMemberId } from "./identityStorage";
import { getClientId } from "./clientId";

/**
 * The real `apps/api` backend (see `apps/api/src/app.ts` / `static.ts`)
 * always mounts its JSON routes at the absolute path `/api/...`, no
 * matter which `BASE_PATH` the built web app is served from — only the
 * static assets/index.html move under a configurable sub-path prefix.
 * So the frontend's own asset URLs stay relative (`vite.config.ts` sets
 * `base: './'`, and we use a `HashRouter` so client-side routes never
 * change the document path), but API calls must use an absolute `/api`
 * path to reach the backend under any Ingress prefix.
 */
const API_ROOT = "/api";
export const apiUrl = (path: string): string => `${API_ROOT}${path}`;
export const changeStreamUrl = () =>
  apiUrl(`/changes?clientId=${encodeURIComponent(getClientId())}`);

function selectedActorHeader(method = "GET"): Record<string, string> {
  if (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD") {
    return {};
  }
  return selectedMemberHeader();
}

function selectedMemberHeader(): Record<string, string> {
  const memberId = readRequestActorMemberId();
  return memberId === null
    ? {}
    : { [ACTIVITY_ACTOR_HEADER]: String(memberId) };
}

function clientHeader(method = "GET"): Record<string, string> {
  return method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD"
    ? {}
    : { "X-Machbar-Client-Id": getClientId() };
}

export class ApiError extends Error {
  status: number;
  code?: ApiErrorCode | undefined;
  details?: Record<string, unknown> | undefined;
  constructor(
    status: number,
    message: string,
    code?: ApiErrorCode,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.name = "ApiError";
  }
}

/**
 * Only defaults `Content-Type: application/json` when the request actually
 * carries a body. Fastify's JSON body parser raises `FST_ERR_CTP_EMPTY_JSON_BODY`
 * (a 400) whenever it sees that content type on a bodyless request — which
 * every bodyless `DELETE` call (e.g. `deleteMember`/`deleteTask`) used to
 * trigger, since this header was previously sent unconditionally. Any header
 * explicitly supplied by the caller (via `init.headers`) still wins, since it
 * is spread in after this default.
 */
export type ApiResponseType = "json" | "blob";

export async function request<T>(
  path: string,
  init?: RequestInit,
  responseType: ApiResponseType = "json",
): Promise<T> {
  const url = apiUrl(path);
  const isFormData =
    typeof FormData !== "undefined" && init?.body instanceof FormData;
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body !== undefined && !isFormData
        ? { "Content-Type": "application/json" }
        : {}),
      ...selectedActorHeader(init?.method),
      ...clientHeader(init?.method),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event("machbar:authentication-required"));
    }
    let message = res.statusText;
    let code: ApiErrorCode | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as Partial<ApiErrorResponse>;
      if (body?.error?.message) message = body.error.message;
      code = body?.error?.code;
      details = body?.error?.details;
    } catch {
      /* ignore non-JSON error bodies */
    }
    throw new ApiError(res.status, message || "Request failed", code, details);
  }
  if (res.status === 204) return undefined as T;
  if (responseType === "blob") return (await res.blob()) as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** One caller-owned creation operation. Keep this object through retries;
 * use a new object for another form/intent, even when its content is identical. */
export interface CreationIntent {
  requestKey?: string;
  fingerprint?: string;
}

async function requestCreation<T>(path: string, input: unknown, intent: CreationIntent): Promise<T> {
  const body = JSON.stringify(input);
  const fingerprint = JSON.stringify([readRequestActorMemberId(), path, body]);
  if (intent.fingerprint !== fingerprint || !intent.requestKey) {
    intent.fingerprint = fingerprint;
    intent.requestKey = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
  }
  const key = intent.requestKey;
  const finish = () => {
    // A later draft may already have started another request on this form.
    if (intent.requestKey === key) { delete intent.requestKey; delete intent.fingerprint; }
  };
  try {
    const result = await request<T>(path, { method: "POST", body, headers: { "Idempotency-Key": key } });
    finish();
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status >= 400 && error.status < 500) finish();
    throw error;
  }
}

function query(
  params: Record<string, string | number | boolean | undefined | null | number[]>,
) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length) usp.set(key, value.join(","));
    } else {
      usp.set(key, String(value));
    }
  }
  const s = usp.toString();
  return s ? `?${s}` : "";
}

/** Matches the transactional task lifecycle policy accepted by complete/cancel. */
export type TaskDescendantsPolicy =
  | "leave_open"
  | "complete_children"
  | "cancel_children";

export interface MoveTaskInput {
  parentTaskId?: number | null;
  projectId?: number | null;
  position?: number;
  expectedRevision: number;
}

export interface CreateTaskInput {
  title: string;
  notes?: string;
  sepaTransfer?: SepaTransfer | null;
  kind?: TaskKind;
  needsClarification?: boolean;
  projectId?: number | null;
  parentTaskId?: number | null;
  expectedParentProjectId?: number;
  status?: TaskStatus;
  ownerMemberId?: number | null;
  ownerInheritanceMode?: InheritanceMode;
  createdByMemberId?: number | null;
  dueDate?: string | null;
  scheduledDate?: string | null;
  revisitAt?: string | null;
  availabilityRule?: AvailabilityRule | null;
  /** @deprecated Use revisitAt. */
  notBeforeAt?: string | null;
  /** @deprecated Use revisitAt. */
  notBeforeDate?: string | null;
  priority?: number | null;
  size?: TaskSize | null;
  repeatAfterDays?: number | null;
  allowedDeviationDays?: number | null;
  reminders?: TaskReminderInput[];
  tagIds?: number[];
  contextIds?: number[];
  contextInheritanceMode?: InheritanceMode;
  /** Only meaningful for a root task (no parent/project); a child/successor
   * always inherits its parent's scope regardless of this field. */
  scope?: WorkItemScope;
}

/** Body for `POST /api/tasks/:id/children` (no `projectId`/`parentTaskId`, both implied). */
export type CreateChildTaskInput = Omit<CreateTaskInput, "projectId" | "parentTaskId" | "expectedParentProjectId">;

export interface CreateTaskStepBatchInput {
  steps: Array<{ title: string; dueDate?: string | null; scheduledDate?: string | null }>;
  expectedRevision: number;
  convertParentToProject?: boolean;
}

export type ProjectRevisionSnapshot = Pick<Project, "id" | "revision" | "title" | "status"> & {
  ancestors?: WorkItemAncestor[];
  hierarchyRevisions?: Array<{ id: number; revision: number }>;
};

export interface CreateTaskStepBatchResult {
  tasks: TaskDetail[];
  /** Fresh target snapshot after this batch; omitted when the target converted to a project. */
  parent?: TaskDetail;
  /** Current project state/chain for another batch in the same editor. */
  projectSnapshot?: ProjectRevisionSnapshot | null;
  convertedProject?: ProjectWithActions | null;
}

export type UpdateTaskInput = Partial<Omit<CreateTaskInput, "parentTaskId" | "projectId" | "expectedParentProjectId">> & {
  discussionRequested?: boolean;
  externalWait?: { waitingFor: string | null; revisitDate?: string | null } | null;
  additionalNextAction?: boolean;
  excludedTagIds?: number[];
  expectedRevision?: number;
  completedOn?: string;
};

export interface ConvertTaskToStoryInput {
  status: "active" | "backlog";
  title?: string;
  notes?: string;
  preservedStepTitle?: string;
  dependencyMappings?: Array<{ dependencyId: number; targetTaskId: number; sourceEndpoint: "task" | "dependsOnTask" }>;
  expectedDescendantRevisions?: Array<{ taskId: number; revision: number }>;
  expectedRevision?: number;
  expectedHierarchyRevisions?: Array<{ id: number; revision: number }>;
}

export interface ConvertStoryToTaskInput {
  title?: string;
  notes?: string;
  expectedRevision?: number;
  expectedHierarchyRevisions?: Array<{ id: number; revision: number }>;
}

/**
 * Project notes hold free-form context independently from the structured
 * "Erledigt, wenn …" checklist.
 */
export interface CreateProjectInput {
  title: string;
  notes?: string;
  parentId?: number | null;
  status?: ProjectStatus;
  ownerMemberId?: number | null;
  /** Only meaningful for a root project (no `parentId`); a nested project
   * always inherits its parent's scope regardless of this field. */
  scope?: WorkItemScope;
  dueDate?: string | null;
  scheduledDate?: string | null;
  revisitAt?: string | null;
  tagIds?: number[];
  contextIds?: number[];
}

export type UpdateProjectInput = Partial<CreateProjectInput> & {
  discussionRequested?: boolean;
  position?: number;
  expectedRevision?: number;
};

/** Matches `apps/api/src/domain/storyWorkflow.ts::ProjectWorkflowAction`. */
export type ProjectWorkflowAction =
  | "activate"
  | "return_to_backlog"
  | "complete"
  | "reopen"
  | "archive";

/**
 * Every project/story API response carries `availableActions` (see
 * `apps/api/src/domain/graph.ts::ProjectRecord`) alongside the shared
 * `Project`/`StuckProject` fields — the single source of truth for which
 * lifecycle transitions are currently legal, so the UI never has to
 * reimplement the backlog/active/completed/archived state machine itself.
 */
export type ProjectWithActions = Project & {
  availableActions: ProjectWorkflowAction[];
  activationReadiness: ProjectActivationReadiness;
  ancestors?: WorkItemAncestor[];
};
export type StuckProjectWithActions = StuckProject & {
  availableActions: ProjectWorkflowAction[];
  activationReadiness: ProjectActivationReadiness;
};
export type ProjectDetail = ProjectWithActions & {
  tasks: Task[];
  childStories?: ProjectWithActions[];
  ancestors?: WorkItemAncestor[];
  hierarchyRevisions?: Array<{ id: number; revision: number }>;
  externalRefs?: ExternalWorkItemRef[];
};

export interface DiscussionListResponse {
  tasks: Task[];
  projects: ProjectWithActions[];
}

/** Detail-only task response (`GET /api/tasks/:id`); list/tree tasks never carry ancestors. */
export type TaskDetail = Task & {
  childStories?: ProjectWithActions[];
  ancestors?: WorkItemAncestor[];
  hierarchyRevisions?: Array<{ id: number; revision: number }>;
  externalRefs?: ExternalWorkItemRef[];
};

export type WeekPlanningItem = Omit<WeekWorkItemSummary, "task" | "project"> &
  (
    | { role: "task"; task: Task; project: null }
    | { role: "story"; task: null; project: ProjectWithActions }
  );

export type WeekAgendaResponse = Omit<WeekAgenda, "days" | "unplanned"> & {
  days: Array<Omit<WeekAgendaDay, "items"> & { items: WeekPlanningItem[] }>;
  unplanned: WeekPlanningItem[];
};

/** Body for `POST /api/projects/:id/activate` (matches `activateProjectSchema`). */
export interface ProjectWorkflowInput {
  expectedRevision: number;
  revisitAt?: string | null;
  expectedTaskRevisions?: Array<{ taskId: number; revision: number }>;
  criteriaToCheck?: number[];
  descendantResolutions?: Array<{
    taskId: number;
    action: "cancel" | "move_to_inbox";
    expectedRevision: number;
  }>;
}

export interface ActivateProjectInput extends ProjectWorkflowInput {
  ownerMemberId?: number | null;
  nextActionTitle?: string;
}

/**
 * Owner×size aggregation row for the refinement matrix (see
 * `apps/api/src/repo/refinementRepo.ts::OwnerSizeCounts`). `ownerId: null`
 * is the shared/unassigned bucket.
 */
export interface OwnerSizeCounts {
  ownerId: number | null;
  ownerName: string | null;
  S: number;
  M: number;
  L: number;
  XL: number;
  unestimated: number;
  total: number;
}

/** Matches `apps/api/src/repo/refinementRepo.ts::RefinementTaskRow`. */
export interface RefinementTaskRow {
  id: number;
  revision: number;
  parentTaskId: number | null;
  title: string;
  status: TaskStatus;
  size: TaskSize | null;
  projectId: number | null;
  projectTitle: string | null;
  ownerMemberId: number | null;
  ownerInheritanceMode: InheritanceMode;
  effectiveOwnerId: number | null;
  effectiveOwnerSource: "task" | "parent" | "project" | "none";
  inheritedOwnerId: number | null;
  position: number;
  updatedAt: string;
  blocked: boolean;
  executable: boolean;
  externalWait: Task["externalWait"];
  nextBlockerAttentionDate: string | null;
  blockers: Task["blockers"];
  dependencies: Task["dependencies"];
  effectiveTags: Tag[];
}

export interface ExternalWaitInput {
  waitingFor?: string | null;
  revisitAt?: string | null;
  /** @deprecated Use revisitAt. */
  revisitDate?: string | null;
  expectedRevision?: number;
}

export type ExternalWaitFollowUpInput =
  | {
      action: "resolve";
      content: string;
      expectedRevision: number;
    }
  | {
      action: "continue";
      content: string;
      waitingFor?: string | null;
      revisitAt?: string | null;
      /** @deprecated Use revisitAt. */
      revisitDate?: string | null;
      expectedRevision: number;
    };

/** Matches `apps/api/src/routes/refinement.ts`'s query params. */
export interface RefinementFilters {
  /** A positive member id, or the literal `"none"` for the shared/unassigned bucket. */
  ownerId?: number | "none";
  projectId?: number;
  tagIds?: number[];
}

export interface ActivityFilters {
  cursor?: string;
  limit?: number;
  memberId?: number | null;
  actorId?: number;
  taskId?: number;
  projectId?: number;
}

export type { ActivityEvent, ActivityPage } from "@machbar/shared";

export interface UpdateTagInput {
  name?: string;
  kind?: TagKind;
  groupingMode?: TagGroupingMode;
  sortPosition?: number | null;
}

export interface CreateMemberInput {
  name: string;
}

export type UpdateMemberInput = Partial<CreateMemberInput>;

export function browserCalendarDate(now = new Date()): string {
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

export type AgendaResponse = Agenda & {
  followUp?: Task[];
};

export interface ResponsibilityHandoff {
  id: number;
  entityType: "task" | "project";
  workItemId: number;
  requesterMemberId: number;
  recipientMemberId: number;
  requestedAt: string;
  resolvedAt: string | null;
  attentionAcknowledgedAt: string | null;
  status: "pending" | "accepted" | "declined" | "withdrawn" | "superseded" | "stale";
  direction: "incoming" | "outgoing";
  needsAttention: boolean;
  item: {
    title: string;
    status: string;
    dueDate: string | null;
    scheduledDate: string | null;
    revisitAt: string | null;
    currentOwnerMemberId: number | null;
    inheritedTaskCount: number;
  } | null;
}

type ResponsibilityHandoffMutationResult = Omit<ResponsibilityHandoff, "direction" | "item" | "needsAttention">;

export type AgendaScope = "mine" | "all" | "work";

export interface CreateGoalInput {
  title: string;
  notes?: string;
  area?: GoalArea;
  ownerMemberId?: number | null;
}

export interface UpdateGoalInput {
  title?: string;
  notes?: string;
  area?: GoalArea;
  expectedRevision?: number;
}

export interface StartInterventionInput {
  reminderEnabled?: boolean;
  observationPlan?: import("@machbar/shared").ObservationPlan;
  type: InterventionType;
  commitment: string;
  rationale?: string;
  startDate: string;
  revisitDate: string;
}

export interface AdjustInterventionInput {
  reminderEnabled?: boolean;
  observationPlan?: import("@machbar/shared").ObservationPlan;
  type?: InterventionType;
  commitment?: string;
  rationale?: string;
  startDate?: string;
  revisitDate?: string;
  expectedRevision?: number;
}

export interface ManualAssessmentInput {
  reminderEnabled?: boolean;
  countedObservationIds?: number[];
  reviewKey?: string; decision?: "continue" | "adjust" | "stop"; benefit?: "helped" | "not_helped" | "uncertain";
  obstacle?: string; expectedRevision?: number; nextRevisitDate?: string; backingCleanup?: "keep" | "stop";
  observationPlan?: import("@machbar/shared").ObservationPlan; commitment?: string;
  band: AssessmentBand;
  rationaleMd: string;
  countedItemIds?: number[];
  digestWindowStart: string;
  digestWindowEnd: string;
}

export interface AcceptGoalSuggestionInput {
  observationPlan?: import("@machbar/shared").ObservationPlan;
  tasks?: import("@machbar/shared").InterventionTaskPlan[];
  index?: number;
  type?: InterventionType;
  commitment?: string;
  rationale?: string;
  startDate?: string;
  revisitDate?: string;
}

export type AcceptAssessmentProposalInput = Partial<Omit<ManualAssessmentInput, "digestWindowStart" | "digestWindowEnd" | "reviewKey">>;

export interface BackInterventionInput {
  tasks?: import("@machbar/shared").InterventionTaskPlan[];
  title?: string;
  scheduledDate?: string;
  repeatAfterDays?: number;
  allowedDeviationDays?: number;
  expectedRevision?: number;
}

export type BackingCleanup = "keep" | "stop";

export type { Goal, GoalWithInterventions, Intervention, InterventionAssessment };

export type { ProjectAgendaEntry };

const paperlessDocumentsPath = "/integrations/paperless/documents";

export function paperlessDocumentThumbnailUrl(id: number): string {
  return `${API_ROOT}${paperlessDocumentsPath}/${id}/thumbnail`;
}

export function paperlessDocumentPreviewUrl(id: number): string {
  return `${API_ROOT}${paperlessDocumentsPath}/${id}/preview`;
}

export function paperlessDocumentDownloadUrl(id: number): string {
  return `${API_ROOT}${paperlessDocumentsPath}/${id}/download`;
}

export const api = {
  recordForegroundPresence: async (signal: AbortSignal) => {
    const response = await fetch(apiUrl("/presence/foreground"), {
      method: "POST",
      signal,
    });
    if (response.status === 401 && !signal.aborted && typeof window !== "undefined") {
      window.dispatchEvent(new Event("machbar:authentication-required"));
    }
    if (!response.ok) throw new Error("Foreground presence update failed.");
  },
  getAuthStatus: () => request<AuthStatus>("/auth/status"),
  getResponsibilityHandoffs: () => request<ResponsibilityHandoff[]>("/responsibility-handoffs"),
  offerResponsibility: (input: { entityType: "task" | "project"; workItemId: number; recipientMemberId: number; expectedRevision: number }) =>
    request<ResponsibilityHandoffMutationResult>("/responsibility-handoffs", { method: "POST", body: JSON.stringify(input) }),
  resolveResponsibilityHandoff: (id: number, decision: "accept" | "decline" | "withdraw" | "retain") =>
    request<ResponsibilityHandoffMutationResult>(`/responsibility-handoffs/${id}/resolve`, { method: "POST", body: JSON.stringify({ decision }) }),
  logout: () => request<void>("/auth/logout", { method: "POST" }),
  getPushConfig: () => request<PushConfig>("/push/config"),
  getPushNotificationPreferences: () =>
    request<PushNotificationPreferences>("/push/preferences"),
  updatePushNotificationPreferences: (input: PushNotificationPreferences) =>
    request<PushNotificationPreferences>("/push/preferences", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  registerPushSubscription: (input: PushSubscriptionRegistration) =>
    request<void>("/push/subscription", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  unregisterPushSubscription: (endpoint: string) =>
    request<void>("/push/subscription", {
      method: "DELETE",
      body: JSON.stringify({ endpoint }),
    }),
  sendTestPushNotification: (endpoint: string) =>
    request<void>("/push/test", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
  uploadPaperlessDocument: (file: File) => {
    const body = new FormData();
    body.append("document", file, file.name);
    return request<PaperlessDocumentSummary>(paperlessDocumentsPath, {
      method: "POST",
      body,
    });
  },
  createIntake: (input: {
    text?: string | null;
    files?: readonly File[];
    scope?: "household" | "work";
  }) => {
    const body = new FormData();
    if (input.text?.trim()) body.append("text", input.text);
    if (input.scope) body.append("scope", input.scope);
    for (const file of input.files ?? []) body.append("files", file, file.name);
    return request<{ id: string }>("/intake", { method: "POST", body });
  },
  startTaskBreakdown: (taskId: number, body: { expectedRevision: number; instruction?: string }) =>
    request<{ id: string }>(`/intake/task/${taskId}`, {
      method: "POST", body: JSON.stringify(body),
    }),
  startWorkRefinement: (targetType: "task" | "project", targetId: number, body: { expectedRevision: number; intent: "improve" | "next_action" | "structure"; instruction?: string }) =>
    request<{ id: string }>(`/intake/refinement/${targetType}/${targetId}`, {
      method: "POST", body: JSON.stringify(body),
    }),
  getIntake: (id: string) => request<IntakeRecord>(`/intake/${encodeURIComponent(id)}`, {
    headers: selectedMemberHeader(),
  }),
  updateIntakeDraft: (
    id: string,
    body: { expectedRevision: number; draft: IntakeDraft },
  ) =>
    request<IntakeRecord>(`/intake/${encodeURIComponent(id)}/plan`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  applyIntake: (
    id: string,
    body: {
      expectedRevision: number;
      draft?: IntakeDraft;
      acceptIncomplete?: boolean;
      timezone?: string;
    },
  ) =>
    request<IntakeRecord>(`/intake/${encodeURIComponent(id)}/apply`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  retryIntake: (id: string, hint?: string | null) =>
    request<IntakeRecord>(`/intake/${encodeURIComponent(id)}/retry`, {
      method: "POST",
      body: JSON.stringify(hint === undefined ? {} : { hint: hint?.trim() || null }),
    }),
  updateWorkRefinement: (id: string, body: { expectedRevision: number; proposal: NonNullable<IntakeRecord["refinement"]>["proposal"] }) =>
    request<IntakeRecord>(`/intake/${encodeURIComponent(id)}/refinement`, { method: "PATCH", body: JSON.stringify(body) }),
  applyWorkRefinement: (id: string, body: { expectedRevision: number }) =>
    request<IntakeRecord>(`/intake/${encodeURIComponent(id)}/refinement/apply`, { method: "POST", body: JSON.stringify(body) }),
  deleteIntake: (id: string) =>
    request<void>(`/intake/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createCleanupRound: () =>
    request<{ id: string }>("/cleanup-rounds", { method: "POST", body: "{}" }),
  getCleanupRound: (id: string) =>
    request<CleanupRoundRecord>(`/cleanup-rounds/${encodeURIComponent(id)}`),
  retryCleanupRound: (id: string) =>
    request<CleanupRoundRecord>(`/cleanup-rounds/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  dismissCleanupRound: (id: string) =>
    request<CleanupRoundRecord>(`/cleanup-rounds/${encodeURIComponent(id)}/dismiss`, { method: "POST" }),
  resolveCleanupRoundItem: (id: string, itemId: string, resolution: "dismiss" | "mark-reviewed") =>
    request<CleanupRoundRecord>(
      `/cleanup-rounds/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/${resolution}`,
      { method: "POST" },
    ),
  applyCleanupRoundAction: (id: string, itemId: string, { action, ...body }: CleanupRoundActionRequest) =>
    request<CleanupRoundRecord>(
      `/cleanup-rounds/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/actions/${action}`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  preparePaperlessImageForCrop: (file: File, signal?: AbortSignal) => {
    const body = new FormData();
    body.append("document", file, file.name);
    return request<Blob>(
      `${paperlessDocumentsPath}/prepare-image`,
      { method: "POST", body, ...(signal ? { signal } : {}) },
      "blob",
    );
  },
  searchPaperlessDocuments: (search: string) =>
    request<PaperlessDocumentSummary[]>(
      `${paperlessDocumentsPath}${query({ query: search })}`,
    ),
  getPaperlessStatus: () =>
    request<PaperlessIntegrationStatus>("/integrations/paperless/status"),
  getPaperlessDocumentPreview: (id: number) =>
    request<Blob>(`${paperlessDocumentsPath}/${id}/preview`, undefined, "blob"),

  getMembers: () => request<Member[]>("/members"),
  createMember: (input: CreateMemberInput) =>
    request<Member>("/members", { method: "POST", body: JSON.stringify(input) }),
  updateMember: (id: number, patch: UpdateMemberInput) =>
    request<Member>(`/members/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteMember: (id: number) => request<void>(`/members/${id}`, { method: "DELETE" }),

  getTags: () => request<Tag[]>("/tags"),
  createTag: (name: string, kind: TagKind = "plain") =>
    request<Tag>("/tags", { method: "POST", body: JSON.stringify({ name, kind }) }),
  updateTag: (id: number, patch: UpdateTagInput) =>
    request<Tag>(`/tags/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteTag: (id: number) => request<void>(`/tags/${id}`, { method: "DELETE" }),

  getProjects: () => request<ProjectWithActions[]>("/projects"),
  getProject: (id: number) => request<ProjectDetail>(`/projects/${id}`),
  createProject: (input: CreateProjectInput, intent: CreationIntent) =>
    requestCreation<ProjectWithActions>("/projects", input, intent),
  updateProject: (id: number, patch: UpdateProjectInput) =>
    request<ProjectWithActions>(`/projects/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  appendProjectNotes: (id: number, content: string) =>
    request<ProjectWithActions>(`/projects/${id}/notes`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  deleteProject: (id: number, options?: { deleteTasks?: boolean }) =>
    request<void>(
      `/projects/${id}${options?.deleteTasks ? "?deleteTasks=true" : ""}`,
      { method: "DELETE" },
    ),

  // --- explicit workflow transitions (see `ProjectWorkflowAction` above) --
  activateProject: (id: number, input?: ActivateProjectInput) =>
    request<ProjectWithActions>(`/projects/${id}/activate`, {
      method: "POST",
      body: JSON.stringify(input ?? {}),
    }),
  returnProjectToBacklog: (id: number, input: ProjectWorkflowInput) =>
    request<ProjectWithActions>(`/projects/${id}/return-to-backlog`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  completeProject: (id: number, input: ProjectWorkflowInput) =>
    request<ProjectWithActions>(`/projects/${id}/complete`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reopenProject: (id: number, input: ActivateProjectInput) =>
    request<ProjectWithActions>(`/projects/${id}/reopen`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  archiveProject: (id: number, input: ProjectWorkflowInput) =>
    request<ProjectWithActions>(`/projects/${id}/archive`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  acknowledgeProjectReview: (id: number, input: ProjectWorkflowInput) =>
    request<ProjectWithActions>(`/projects/${id}/review`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // --- acceptance criteria (shared by projects and converted action tasks) ---
  addCriterion: (ownerType: "project" | "task", workItemId: number, text: string) =>
    request<ProjectWithActions | Task>(`/${ownerType === "project" ? "projects" : "tasks"}/${workItemId}/criteria`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  updateCriterion: (ownerType: "project" | "task", workItemId: number, criterionId: number, text: string) =>
    request<ProjectWithActions | Task>(`/${ownerType === "project" ? "projects" : "tasks"}/${workItemId}/criteria/${criterionId}`, {
      method: "PATCH",
      body: JSON.stringify({ text }),
    }),
  checkCriterion: (ownerType: "project" | "task", workItemId: number, criterionId: number, checked: boolean) =>
    request<ProjectWithActions | Task>(`/${ownerType === "project" ? "projects" : "tasks"}/${workItemId}/criteria/${criterionId}/check`, {
      method: "POST",
      body: JSON.stringify({ checked }),
    }),
  reorderCriteria: (ownerType: "project" | "task", workItemId: number, orderedCriterionIds: number[]) =>
    request<ProjectWithActions | Task>(`/${ownerType === "project" ? "projects" : "tasks"}/${workItemId}/criteria/${ownerType === "project" ? "reorder" : "order"}`, {
      method: "POST",
      body: JSON.stringify({ orderedCriterionIds }),
    }),
  removeCriterion: (ownerType: "project" | "task", workItemId: number, criterionId: number) =>
    request<ProjectWithActions | Task>(`/${ownerType === "project" ? "projects" : "tasks"}/${workItemId}/criteria/${criterionId}`, {
      method: "DELETE",
    }),

  // --- refinement (owner×size matrix + task list; see `apps/api/src/routes/refinement.ts`) ---
  getRefinementOwners: (filters?: RefinementFilters) =>
    request<OwnerSizeCounts[]>(
      `/refinement/owners${query({ ownerId: filters?.ownerId, projectId: filters?.projectId, tagIds: filters?.tagIds })}`,
    ),
  getRefinementTasks: (filters?: RefinementFilters) =>
    request<RefinementTaskRow[]>(
      `/refinement/tasks${query({ ownerId: filters?.ownerId, projectId: filters?.projectId, tagIds: filters?.tagIds })}`,
    ),
  getReviewItems: () => request<ReviewItem[]>("/review"),
  getReflectionBriefing: (memberId: number, days: 30 | 90 | 180, scope: ReflectionBriefingScope) =>
    request<ReflectionBriefing>(
      `/reflection/briefing${query({ memberId, days, scope })}`,
      { headers: { [ACTIVITY_ACTOR_HEADER]: String(memberId) } },
    ),
  getMoreCounts: () =>
    request<MoreCounts>("/views/more-counts"),
  getHouseholdAiContext: () =>
    request<HouseholdAiContext>("/settings/ai-context"),
  getHouseholdTimezone: () =>
    request<{ timezone: string }>("/settings/household"),
  updateHouseholdTimezone: (timezone: string) =>
    request<{ timezone: string }>("/settings/household", {
      method: "PUT",
      body: JSON.stringify({ timezone }),
    }),
  updateHouseholdAiContext: (input: HouseholdAiContext) =>
    request<HouseholdAiContext>("/settings/ai-context", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  getActivity: (filters?: ActivityFilters) =>
    request<ActivityPage>(
      `/activity${query({
        cursor: filters?.cursor,
        limit: filters?.limit,
        memberId: filters?.memberId,
        actorId: filters?.actorId,
        taskId: filters?.taskId,
        projectId: filters?.projectId,
      })}`,
    ),
  getActivityDigest: (memberId?: number | null, timezone?: string) =>
    request<ActivityDigest>(
      `/activity/digest${query({ memberId, timezone })}`,
    ),
  acknowledgeActivityDigest: (
    throughEventId: number,
    memberId?: number | null,
  ) =>
    request<{ acknowledgedThroughEventId: number }>("/activity/digest/ack", {
      method: "POST",
      body: JSON.stringify({ throughEventId, memberId }),
    }),

  getContributionSummary: () => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    return request<ContributionSummary>(
      `/contributions/summary?timezone=${encodeURIComponent(timezone)}`,
    );
  },

  getDebugMetrics: () => request<DebugMetrics>("/debug/metrics"),

  /**
   * `mine` scopes the agenda to the current member plus shared work.
   * `all` deliberately omits `memberId` and asks for the whole household
   * agenda. This only changes the read projection; mutation actor identity
   * remains session/header-bound elsewhere in the client and API.
   */
  getAgenda: (
    memberId?: number | null,
    scope: AgendaScope = "mine",
    date = browserCalendarDate(),
  ) => {
    return request<AgendaResponse>(
      `/agenda/today${query({
        memberId: scope === "all" ? undefined : memberId,
        scope,
        date,
      })}`,
    );
  },
  getWeekAgenda: (
    start: string,
    memberId?: number | null,
    scope: AgendaScope = "mine",
  ) =>
    request<WeekAgendaResponse>(
      `/agenda/week${query({
        start,
        memberId: scope === "all" ? undefined : memberId,
        scope,
      })}`,
    ),
  getInbox: (memberId?: number | null, scope: AgendaScope = "mine") =>
    request<Task[]>(
      `/inbox${query({
        memberId: scope === "all" ? undefined : memberId,
        scope,
      })}`,
    ),
  getDiscussion: () => request<DiscussionListResponse>("/discussion"),
  getWaiting: (memberId?: number | null, scope: AgendaScope = "mine") =>
    request<WaitingEntry[]>(
      `/waiting${query({
        memberId: scope === "all" ? undefined : memberId,
        scope,
      })}`,
    ),
  getHomeAssistantStatus: () =>
    request<HomeAssistantIntegrationStatus>(
      "/integrations/home-assistant/status",
    ),
  createHomeAssistantPairingCode: () =>
    request<HomeAssistantPairingCode>(
      "/integrations/home-assistant/pairing-code",
      { method: "POST" },
    ),
  revokeHomeAssistant: () =>
    request<void>("/integrations/home-assistant/connection", {
      method: "DELETE",
    }),
  setHomeAssistantMemberMapping: (
    externalId: string,
    memberId: number | null,
  ) =>
    request<void>(
      `/integrations/home-assistant/people/${encodeURIComponent(externalId)}/mapping`,
      { method: "PUT", body: JSON.stringify({ memberId }) },
    ),
  listMcpAgents: () =>
    request<McpAgent[]>("/integrations/mcp/agents"),
  createMcpAgent: (
    name: string,
    scope: "household" | "work",
    mapping?: {
      credentialType: "pocket_id";
      issuerUrl: string;
      clientId: string;
      canRead: boolean;
      canWrite: boolean;
    },
  ) =>
    request<McpAgentToken>("/integrations/mcp/agents", {
      method: "POST",
      body: JSON.stringify({ name, scope, ...mapping }),
    }),
  revokeMcpAgent: (id: number) =>
    request<void>(`/integrations/mcp/agents/${id}`, {
      method: "DELETE",
    }),
  searchTasks: (filters: SearchFilters, signal?: AbortSignal, compact = false, viewerMemberId?: number | null) =>
    request<Task[]>(
      `/search${query({
        text: filters.text,
        ownerId: filters.ownerId,
        projectId: filters.projectId,
        tagIds: filters.tagIds,
        status: filters.status,
        dueFrom: filters.dueFrom,
        dueTo: filters.dueTo,
        scheduledFrom: filters.scheduledFrom,
        scheduledTo: filters.scheduledTo,
        blocked: filters.blocked,
        externalWait: filters.externalWait,
        includeTerminal: filters.includeTerminal,
        compact: compact || undefined,
        kinds: filters.kinds?.join(","),
      })}`,
      {
        ...(signal ? { signal } : {}),
        headers: viewerMemberId == null ? {} : { [ACTIVITY_ACTOR_HEADER]: String(viewerMemberId) },
      },
    ),

  getTask: (id: number) => request<TaskDetail>(`/tasks/${id}`),
  acknowledgeTaskReview: (id: number, expectedRevision: number) =>
    request<Task>(`/tasks/${id}/review`, {
      method: "POST",
      body: JSON.stringify({ expectedRevision }),
    }),
  getTaskRecurrenceHistory: (id: number) =>
    request<TaskRecurrenceHistory>(`/tasks/${id}/recurrence-history`),
  createTask: (input: CreateTaskInput, intent: CreationIntent) =>
    requestCreation<Task>("/tasks", input, intent),
  createChildTask: (parentId: number, input: CreateChildTaskInput) =>
    request<Task>(`/tasks/${parentId}/children`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createTaskStepBatchForTask: (parentId: number, input: CreateTaskStepBatchInput) =>
    request<CreateTaskStepBatchResult>(`/tasks/${parentId}/children/batch`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createTaskStepBatchForProject: (projectId: number, input: CreateTaskStepBatchInput) =>
    request<{ tasks: TaskDetail[]; project: ProjectWithActions }>(`/projects/${projectId}/tasks/batch`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createTaskSuccessor: (predecessorId: number, input: CreateChildTaskInput) =>
    request<Task>(`/tasks/${predecessorId}/successors`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateTask: (id: number, patch: UpdateTaskInput) =>
    request<Task>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deferTaskClarification: (id: number, clarificationRevisitDate: string, expectedRevision: number) =>
    request<Task>(`/tasks/${id}/clarification-revisit`, {
      method: "POST",
      body: JSON.stringify({ clarificationRevisitDate, expectedRevision }),
    }),
  convertTaskToStory: (id: number, input: ConvertTaskToStoryInput) =>
    request<ProjectWithActions>(`/tasks/${id}/convert-to-story`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  convertStoryToTask: (id: number, input: ConvertStoryToTaskInput = {}) =>
    request<Task>(`/projects/${id}/convert-to-task`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  makeTaskAction: (id: number, expectedRevision?: number) =>
    request<Task>(`/tasks/${id}/make-action`, {
      method: "POST",
      body: JSON.stringify({ expectedRevision }),
    }),
  setExternalWait: (id: number, input: ExternalWaitInput) =>
    request<Task>(`/tasks/${id}/external-wait`, {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  resolveExternalWait: (id: number, expectedRevision?: number) =>
    request<Task>(`/tasks/${id}/external-wait`, {
      method: "DELETE",
      body: JSON.stringify(
        expectedRevision === undefined ? {} : { expectedRevision },
      ),
    }),
  followUpExternalWait: (id: number, input: ExternalWaitFollowUpInput) =>
    request<Task>(`/tasks/${id}/external-wait/follow-up`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  transitionTaskStatus: (
    id: number,
    status: TaskStatus,
    completedOn?: string,
    expectedRevision?: number,
  ) =>
    request<Task>(`/tasks/${id}/status`, {
      method: "POST",
      body: JSON.stringify({
        status,
        ...(completedOn ? { completedOn } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      }),
    }),
  clarifyTask: (id: number, expectedRevision?: number) =>
    request<Task>(`/tasks/${id}/clarify`, {
      method: "POST",
      body: JSON.stringify(
        expectedRevision === undefined ? {} : { expectedRevision },
      ),
    }),
  appendTaskNotes: (id: number, content: string) =>
    request<Task>(`/tasks/${id}/notes`, {
      method: "POST",
      body: JSON.stringify({ content }),
    }),
  deleteTask: (id: number) => request<void>(`/tasks/${id}`, { method: "DELETE" }),

  completeTask: (
    id: number,
    descendantsPolicy?: TaskDescendantsPolicy,
    completedOn?: string,
    expectedRevision?: number,
    criteriaToCheck?: number[],
  ) =>
    request<Task>(`/tasks/${id}/complete`, {
      method: "POST",
      body: JSON.stringify({
        ...(descendantsPolicy !== undefined ? { descendantsPolicy } : {}),
        ...(completedOn ? { completedOn } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        ...(criteriaToCheck !== undefined ? { criteriaToCheck } : {}),
      }),
    }),
  cancelTask: (
    id: number,
    descendantsPolicy?: TaskDescendantsPolicy,
    expectedRevision?: number,
  ) =>
    request<Task>(`/tasks/${id}/cancel`, {
      method: "POST",
      body: JSON.stringify({
        ...(descendantsPolicy !== undefined ? { descendantsPolicy } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      }),
    }),
  reopenTask: (id: number, expectedRevision?: number) =>
    request<Task>(`/tasks/${id}/reopen`, {
      method: "POST",
      body: JSON.stringify(
        expectedRevision === undefined ? {} : { expectedRevision },
      ),
    }),

  moveProject: (id: number, input: { parentId: number | null; expectedRevision: number; expectedHierarchyRevisions: Array<{ id: number; revision: number }> }) =>
    request<ProjectWithActions>(`/projects/${id}/move`, { method: "POST", body: JSON.stringify(input) }),
  moveTask: (id: number, input: MoveTaskInput) =>
    request<Task>(`/tasks/${id}/move`, { method: "POST", body: JSON.stringify(input) }),

  addDependency: (taskId: number, dependsOnTaskId: number, expectedRevision: number) =>
    request<Task>(`/tasks/${taskId}/dependencies`, {
      method: "POST",
      body: JSON.stringify({ dependsOnTaskId, expectedRevision }),
    }),
  removeDependency: (taskId: number, dependsOnTaskId: number, expectedRevision: number) =>
    request<Task>(`/tasks/${taskId}/dependencies/${dependsOnTaskId}`, {
      method: "DELETE",
      body: JSON.stringify({ expectedRevision }),
    }),

  addTag: (taskId: number, tagId: number) =>
    request<Task>(`/tasks/${taskId}/tags`, {
      method: "POST",
      body: JSON.stringify({ tagId }),
    }),
  removeTag: (taskId: number, tagId: number) =>
    request<Task>(`/tasks/${taskId}/tags/${tagId}`, { method: "DELETE" }),
  addExcludedTag: (taskId: number, tagId: number) =>
    request<Task>(`/tasks/${taskId}/excluded-tags`, {
      method: "POST",
      body: JSON.stringify({ tagId }),
    }),
  removeExcludedTag: (taskId: number, tagId: number) =>
    request<Task>(`/tasks/${taskId}/excluded-tags/${tagId}`, { method: "DELETE" }),

  // --- Goals & interventions (feature spec §9) -----------------------------
  interventionEvidence: (id: number, startDate?: string, endDate?: string) => request<import("@machbar/shared").InterventionEvidence>(`/interventions/${id}/evidence?${new URLSearchParams({ ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) })}`),
  observationHistory: (id: number) => request<import("@machbar/shared").InterventionObservationHistory>(`/interventions/${id}/observations`),
  recordObservation: (id: number, input: { referenceDate: string; answer: import("@machbar/shared").ObservationAnswer; notes?: string; expectedRevision: number }) => request<import("@machbar/shared").InterventionObservation>(`/interventions/${id}/observations`, { method: "PUT", body: JSON.stringify(input) }),
  listGoals: () => request<GoalWithInterventions[]>("/goals"),
  getGoal: (id: number) => request<GoalWithInterventions>(`/goals/${id}`),
  createGoal: (input: CreateGoalInput) =>
    request<GoalWithInterventions>("/goals", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateGoal: (id: number, input: UpdateGoalInput) =>
    request<GoalWithInterventions>(`/goals/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  concludeGoal: (id: number, expectedRevision?: number) =>
    request<GoalWithInterventions>(`/goals/${id}/conclude`, {
      method: "POST",
      body: JSON.stringify(
        expectedRevision === undefined ? {} : { expectedRevision },
      ),
    }),
  deleteGoal: (id: number, expectedRevision?: number) =>
    request<void>(`/goals/${id}`, {
      method: "DELETE",
      body: JSON.stringify(expectedRevision === undefined ? {} : { expectedRevision }),
    }),
  requestGoalSuggestion: (id: number, input?: { locale?: "de" | "en"; clarificationRequestId?: string; clarificationAnswer?: string; retryRequestId?: string }) =>
    request<GoalSuggestionProposal>(`/goals/${id}/suggest`, { method: "POST", body: JSON.stringify(input ?? {}) }),
  getGoalSuggestion: (id: number, requestId: string) =>
    request<GoalSuggestionProposal>(`/goals/${id}/suggest/${requestId}`),
  acceptGoalSuggestion: (
    id: number,
    requestId: string,
    input: AcceptGoalSuggestionInput,
  ) =>
    request<Intervention>(`/goals/${id}/suggest/${requestId}/accept`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  startIntervention: (goalId: number, input: StartInterventionInput) =>
    request<Intervention>(`/goals/${goalId}/interventions`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  adjustIntervention: (id: number, input: AdjustInterventionInput) =>
    request<Intervention>(`/interventions/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  backIntervention: (id: number, input: BackInterventionInput) =>
    request<Intervention>(`/interventions/${id}/backing`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  concludeIntervention: (
    id: number,
    expectedRevision?: number,
    backingCleanup?: BackingCleanup,
  ) =>
    request<Intervention>(`/interventions/${id}/conclude`, {
      method: "POST",
      body: JSON.stringify({
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(backingCleanup === undefined ? {} : { backingCleanup }),
      }),
    }),
  deleteIntervention: (id: number, expectedRevision?: number) =>
    request<void>(`/interventions/${id}`, {
      method: "DELETE",
      body: JSON.stringify(expectedRevision === undefined ? {} : { expectedRevision }),
    }),
  assessIntervention: (id: number, input: ManualAssessmentInput) =>
    request<InterventionAssessment>(`/interventions/${id}/assessments`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  requestAssessmentProposal: (id: number, input?: { locale?: "de" | "en"; benefit?: "helped" | "not_helped" | "uncertain"; obstacle?: string }) =>
    request<AssessmentProposal>(`/interventions/${id}/assess`, { method: "POST", body: JSON.stringify(input ?? {}) }),
  getAssessmentProposal: (id: number, requestId: string) =>
    request<AssessmentProposal>(`/interventions/${id}/assess/${requestId}`),
  acceptAssessmentProposal: (
    id: number,
    requestId: string,
    input: AcceptAssessmentProposalInput,
  ) =>
    request<InterventionAssessment>(
      `/interventions/${id}/assess/${requestId}/accept`,
      { method: "POST", body: JSON.stringify(input) },
    ),
};
