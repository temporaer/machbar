export const taskStatuses = [
  "captured",
  "actionable",
  "someday",
  "done",
  "cancelled",
] as const;

export const projectStatuses = [
  "backlog",
  "active",
  "completed",
  "archived",
] as const;
export const inheritanceModes = ["inherit", "explicit", "none"] as const;
export const workItemScopes = ["household", "work"] as const;
export const taskSizes = ["S", "M", "L", "XL"] as const;
export const taskKinds = ["action", "reference"] as const;
export const tagKinds = ["area", "actor", "plain"] as const;
export const tagGroupingModes = ["auto", "pinned", "hidden"] as const;
export const activityEventKinds = [
  "task_created",
  "task_updated",
  "task_deleted",
  "task_status_changed",
  "task_descendants_status_changed",
  "task_moved",
  "task_dependencies_changed",
  "task_external_wait_started",
  "task_external_wait_updated",
  "task_external_wait_resolved",
  "task_tags_changed",
  "task_contexts_changed",
  "project_created",
  "project_updated",
  "project_deleted",
  "project_status_changed",
  "project_tags_changed",
  "project_contexts_changed",
  "project_acceptance_criterion_added",
  "project_acceptance_criterion_updated",
  "project_acceptance_criterion_checked",
  "project_acceptance_criterion_removed",
  "task_acceptance_criterion_added",
  "task_acceptance_criterion_updated",
  "task_acceptance_criterion_checked",
  "task_acceptance_criterion_removed",
  "work_item_role_converted",
  "task_kind_changed",
] as const;
export const activityEntityTypes = ["task", "project"] as const;
export const contributionCategories = ["completion", "planning"] as const;
export const contributionReasons = [
  "task_completed",
  "recurrence_missed",
  "project_completed",
  "task_clarified",
  "task_assigned",
  "task_estimated",
  "task_planned",
  "waiting_followup_added",
  "task_broken_down",
  "project_outcome_added",
  "project_driver_assigned",
  "project_next_action_added",
  "project_due_plan_added",
] as const;
export const ACTIVITY_ACTOR_HEADER = "x-machbar-actor-member-id";
export const notificationKinds = [
  "task_assigned",
  "project_assigned",
  "task_reminder",
  "context_entered",
  "responsibility_handoff_batch",
  "critical_attention_batch",
] as const;
export const pushNotificationPreferenceKinds = [
  "task_reminder",
  "context_entered",
] as const;
export const notificationEntityTypes = ["task", "project"] as const;
export const pushLocales = ["de", "en"] as const;

export {
  buildEpcTransferPayload,
  parseEuroAmountToCents,
  SepaTransferValidationError,
  validateSepaTransfer,
} from "./sepaTransfer.js";
export type { SepaTransfer, SepaTransferField } from "./sepaTransfer.js";

export type TaskStatus = (typeof taskStatuses)[number];
export type ProjectStatus = (typeof projectStatuses)[number];
export type InheritanceMode = (typeof inheritanceModes)[number];
/** household = shared with the household; work = owner-only, never
 * contributes to household points. Uniform down an item's whole subtree. */
export type WorkItemScope = (typeof workItemScopes)[number];
export interface HouseholdAiContext {
  householdDescription: string | null;
  longTermDirection: string | null;
  suggestionGuidance: string | null;
}
export type TaskSize = (typeof taskSizes)[number];
/** "action" = actionable work, the default for a task node. "reference" =
 * non-actionable outline material (headings, links, documents, notes) that
 * participates in the outline hierarchy but never in the work/task
 * lifecycle, next-action selection, dependencies, or contribution points. */
export type TaskKind = (typeof taskKinds)[number];
export type TagKind = (typeof tagKinds)[number];
export type TagGroupingMode = (typeof tagGroupingModes)[number];
export type ActivityEventKind = (typeof activityEventKinds)[number];
export type ActivityEntityType = (typeof activityEntityTypes)[number];
export type ContributionEntityType = ActivityEntityType | "task_occurrence";
export type ContributionCategory = (typeof contributionCategories)[number];
export type ContributionReason = (typeof contributionReasons)[number];
export type NotificationKind = (typeof notificationKinds)[number];
export type PushNotificationPreferenceKind =
  (typeof pushNotificationPreferenceKinds)[number];
export type NotificationEntityType = (typeof notificationEntityTypes)[number];
export type PushLocale = (typeof pushLocales)[number];
export type ContributionPulseLevel =
  | "negative"
  | "none"
  | "low"
  | "medium"
  | "high";

export type ApiErrorCode =
  | "acceptance_criteria_order_invalid"
  | "acceptance_criterion_not_found"
  | "acceptance_criterion_text_required"
  | "completion_criteria_invalid"
  | "activity_actor_invalid"
  | "activity_actor_not_found"
  | "activity_cursor_invalid"
  | "activity_query_invalid"
  | "activity_digest_query_invalid"
  | "activity_digest_ack_invalid"
  | "activity_digest_member_required"
  | "agenda_query_invalid"
  | "contribution_query_invalid"
  | "authentication_required"
  | "auth_return_target_invalid"
  | "auth_query_invalid"
  | "descendants_policy_required"
  | "external_wait_recurring_forbidden"
  | "external_wait_status_invalid"
  | "handoff_already_resolved"
  | "handoff_not_actionable"
  | "handoff_owner_required"
  | "handoff_participant_required"
  | "handoff_recipient_invalid"
  | "handoff_stale"
  | "handoff_not_found"
  | "member_required"
  | "internal_error"
  | "integration_authentication_required"
  | "integration_token_revoked"
  | "identifier_invalid"
  | "malformed_request"
  | "member_active_projects_conflict"
  | "member_name_conflict"
  | "member_name_required"
  | "member_not_found"
  | "reflection_briefing_query_invalid"
  | "reflection_work_scope_forbidden"
  | "member_oidc_managed"
  | "mcp_agent_client_already_registered"
  | "mcp_agent_permission_required"
  | "mcp_agent_reregistration_not_allowed"
  | "mcp_oauth_insufficient_scope"
  | "mcp_oauth_invalid_token"
  | "mcp_oauth_invalid_issuer"
  | "mcp_oauth_member_unlinked"
  | "mcp_oauth_not_configured"
  | "mcp_oauth_provider_unavailable"
  | "mcp_rate_limit_exceeded"
  | "oidc_callback_rejected"
  | "oidc_browser_mismatch"
  | "oidc_flow_expired"
  | "oidc_identity_orphaned"
  | "oidc_member_already_linked"
  | "oidc_name_conflict"
  | "oidc_name_missing"
  | "oidc_not_configured"
  | "oidc_provider_error"
  | "oidc_username_ambiguous"
  | "paperless_authentication_failed"
  | "paperless_document_not_found"
  | "paperless_file_too_large"
  | "paperless_not_configured"
  | "paperless_processing_timeout"
  | "paperless_query_invalid"
  | "paperless_response_invalid"
  | "paperless_unavailable"
  | "paperless_upload_rejected"
  | "pairing_code_expired"
  | "pairing_code_invalid"
  | "pairing_code_used"
  | "physical_context_not_found"
  | "project_driver_locked"
  | "project_driver_required"
  | "project_backlog_owner_forbidden"
  | "project_activation_not_ready"
  | "project_completion_resolution_required"
  | "project_completion_resolution_invalid"
  | "task_reopen_required"
  | "project_completion_criteria_incomplete"
  | "task_completion_criteria_incomplete"
  | "project_not_found"
  | "project_title_required"
  | "project_transition_invalid"
  | "push_member_required"
  | "push_not_configured"
  | "push_subscription_missing"
  | "reference_field_not_allowed"
  | "reference_action_not_allowed"
  | "reference_promotion_invalid"
  | "reference_dependency_not_allowed"
  | "refinement_filters_invalid"
  | "request_body_invalid"
  | "request_origin_forbidden"
  | "recurrence_configuration_invalid"
  | "recurrence_completion_date_required"
  | "recurrence_completion_revision_required"
  | "recurring_descendant_completion_required"
  | "recurring_parent_forbidden"
  | "recurring_task_leaf_required"
  | "recurring_task_scheduled_required"
  | "route_not_found"
  | "search_query_invalid"
  | "stale_write_conflict"
  | "tag_kind_conflict"
  | "tag_name_conflict"
  | "tag_name_required"
  | "tag_not_found"
  | "task_already_root"
  | "task_dependency_cycle"
  | "task_dependency_self"
  | "task_hierarchy_cycle"
  | "task_indent_unavailable"
  | "task_not_found"
  | "task_schedule_before_available"
  | "task_availability_date_required"
  | "clarification_revisit_invalid"
  | "task_parent_self"
  | "task_promotion_invalid"
  | "task_step_batch_invalid"
  | "task_reminder_invalid"
  | "scope_mismatch"
  | "scope_edit_root_only"
  | "role_conversion_invalid"
  | "task_transition_invalid"
  | "task_title_required"
  | "external_wait_reason_required"
  | "external_wait_followup_content_required"
  | "external_task_title_required"
  | "waiting_query_invalid"
  | "inbox_query_invalid"
  | "unsupported_protocol_version"
  | "snapshot_observation_out_of_window"
  | "home_assistant_not_connected"
  | "home_assistant_protocol_outdated"
  | "ai_task_not_configured"
  | "ai_task_attachments_unsupported"
  | "ai_task_failed"
  | "ai_task_invalid_response"
  | "intake_plan_invalid"
  | "calendar_not_configured"
  | "calendar_not_writable"
  | "calendar_create_failed"
  | "calendar_uid_not_recovered"
  | "intake_apply_partial"
  | "intake_attachment_download_failed"
  | "intake_not_found"
  | "intake_expired"
  | "intake_input_required"
  | "intake_file_rejected"
  | "intake_file_too_large"
  | "intake_too_many_files"
  | "intake_draft_invalid"
  | "intake_state_conflict"
  | "intake_source_retention_failed"
  | "home_assistant_request_lease_lost"
  | "home_assistant_request_exhausted"
  | "home_assistant_request_not_found"
  | "cleanup_round_not_found"
  | "cleanup_round_expired"
  | "cleanup_round_state_conflict"
  | "cleanup_round_item_not_found"
  | "cleanup_round_no_candidates"
  | "cleanup_round_target_mismatch"
  | "cleanup_round_action_no_change"
  | "cleanup_round_action_surface_mismatch"
  | "goal_not_found"
  | "goal_title_required"
  | "goal_transition_invalid"
  | "goal_query_invalid"
  | "intervention_not_found"
  | "intervention_commitment_required"
  | "intervention_revisit_invalid"
  | "intervention_transition_invalid"
  | "intervention_assessment_invalid"
  | "intervention_backing_unavailable"
  | "intervention_already_backed"
  | "goal_owner_required"
  | "coach_request_not_found"
  | "coach_proposal_not_ready";

export interface ApiErrorPayload {
  code: ApiErrorCode;
  /** English fallback for logs and clients without localized error copy. */
  message: string;
  /** Translation parameters and machine-readable validation context. */
  details?: Record<string, unknown>;
}

export interface ApiErrorResponse {
  error: ApiErrorPayload;
}

export interface PaperlessDocumentSummary {
  id: number;
  title: string;
  originalFileName: string;
  mimeType: string | null;
}

export interface PaperlessIntegrationStatus {
  configured: boolean;
  documentUiBaseUrl: string | null;
}

export interface ActivityEventMetadata {
  changedFields?: string[];
  responsibilityHandoffId?: number;
  previousStatus?: TaskStatus | ProjectStatus;
  nextStatus?: TaskStatus | ProjectStatus;
  before?: ActivityStateSnapshot;
  after?: ActivityStateSnapshot;
  affectedWorkItemId?: number;
  affectedEntityType?: ActivityEntityType;
  projectContextId?: number | null;
  scope?: WorkItemScope;
  checked?: boolean;
  affectedCount?: number;
  relatedTaskIds?: number[];
  relatedTaskTitles?: string[];
  relatedTaskOwnerIds?: Array<number | null>;
  newlyExecutableTaskIds?: number[];
  relatedProjectIds?: number[];
  relatedProjectTitles?: string[];
  recurrenceOccurrenceId?: number;
  recurrenceResult?: RecurrenceOccurrenceResult;
  occurrenceScheduledDate?: string;
  occurrenceDeadlineDate?: string;
  occurrenceCompletedOn?: string;
  nextScheduledDate?: string;
  nextDeadlineDate?: string;
}

/** Stable, privacy-safe state used to interpret activity after later edits. */
export interface ActivityStateSnapshot {
  privacyOwnerMemberId?: number | null;
  status?: TaskStatus | ProjectStatus;
  ownerMemberId?: number | null;
  effectiveOwnerId?: number | null;
  dueDate?: string | null;
  scheduledDate?: string | null;
  revisitAt?: string | null;
  notBeforeAt?: string | null;
  notBeforeDate?: string | null;
  executable?: boolean;
  blocked?: boolean;
  taskKind?: TaskKind;
  projectId?: number | null;
  externalWait?: {
    title: string;
    revisitDate: string | null;
  } | null;
}

export const activityDigestCategories = [
  "personal",
  "milestone",
  "progress",
  "plan",
  "new_work",
] as const;
export type ActivityDigestCategory = (typeof activityDigestCategories)[number];

export const activityDigestEntryKinds = [
  "responsibility_handoff_accepted",
  "task_assigned",
  "task_unassigned",
  "task_executable",
  "task_completed",
  "project_completed",
  "project_reopened",
  "project_activated",
  "project_progress",
  "project_assignment",
  "plan_changed",
  "wait_started",
  "wait_resolved",
  "new_work",
] as const;
export type ActivityDigestEntryKind =
  (typeof activityDigestEntryKinds)[number];

export interface ActivityDigestPerson {
  id: number;
  name: string;
}

export interface ActivityDigestActorCount {
  actor: ActivityDigestPerson | null;
  count: number;
}

export interface ActivityDigestReference {
  type: ActivityEntityType;
  id: number | null;
  title: string;
}

export interface ActivityDigestParams {
  [key: string]:
    | string
    | string[]
    | number
    | boolean
    | null
    | ActivityDigestPerson
    | ActivityDigestPerson[]
    | ActivityDigestActorCount[]
    | ActivityDigestReference
    | ActivityDigestReference[];
}

export interface ActivityDigestEntry {
  key: string;
  category: ActivityDigestCategory;
  priority: 1 | 2 | 3 | 4 | 5;
  kind: ActivityDigestEntryKind;
  params: ActivityDigestParams;
  actor: ActivityActor | null;
  project: ActivityDigestReference | null;
  primary: ActivityDigestReference | null;
  related: ActivityDigestReference[];
  eventIds: number[];
  latestEventAt: string;
}

export interface ActivityDigest {
  acknowledgedThroughEventId: number;
  throughEventId: number;
  entries: ActivityDigestEntry[];
  totalEntryCount: number;
  hiddenEntryCount: number;
}

export interface ActivityActor {
  id: number;
  name: string;
  color: string;
  pictureUrl: string | null;
}

export interface ActivityEntity {
  type: ActivityEntityType;
  title: string;
  taskId: number | null;
  projectId: number | null;
}

export interface ActivityEvent {
  id: number;
  createdAt: string;
  kind: ActivityEventKind;
  actor: ActivityActor | null;
  entity: ActivityEntity;
  metadata: ActivityEventMetadata;
}

export interface ActivityPage {
  items: ActivityEvent[];
  nextCursor: string | null;
}

export type ReflectionBriefingScope = "household" | "work" | "all";

export interface ReflectionWorkItemFact {
  id: number;
  type: "task" | "project";
  title: string;
  notes?: string | null;
  status: string;
  privacyOwnerMemberId?: number | null;
  scope: WorkItemScope;
  href: string;
  owner: { id: number; name: string } | null;
  areaTags: string[];
  dueDate: string | null;
  scheduledDate: string | null;
  revisitAt: string | null;
  notBeforeAt?: string | null;
  notBeforeDate?: string | null;
  project: { id: number; title: string } | null;
  waitingFor?: string | null;
  dependencies?: Array<{ id: number; title: string; resolved: boolean }>;
  completionCriteria?: Array<{ text: string; checked: boolean }>;
}

export interface ReflectionBriefing {
  generatedAt: string;
  subject: { id: number; name: string };
  scope: ReflectionBriefingScope;
  timezone: string;
  window: { days: number; startDate: string; endDate: string };
  current: {
    activeProjects: ReflectionWorkItemFact[];
    executableNextActions: ReflectionWorkItemFact[];
    waitingItems: ReflectionWorkItemFact[];
    backlog: ReflectionWorkItemFact[];
    areaCommitments: ReflectionWorkItemFact[];
  };
  history: {
    finiteCompletions: Array<{
      id: number | null;
      type: "task" | "project";
      title: string;
      date: string;
      href: string | null;
      currentItemAvailable: boolean;
    }>;
    bulkCompletionGroups: Array<{
      id: number;
      title: string;
      date: string;
      count: number;
      href: string | null;
    }>;
    recurringWork: Array<{
      taskId: number;
      title: string;
      completed: number;
      missed: number;
      representatives: Array<{ date: string; result: "hit" | "miss" }>;
    }>;
    progress: {
      lastOutcomeProgressAt: string | null;
      lastWorkEnablingProgressAt: string | null;
      lastActivityAt: string | null;
      projectsWithRecordedChildOutcomes: Array<{ id: number; title: string; date: string; occurredAt: string; childId: number; childTitle: string }>;
      checkedAcceptanceCriteria: Array<{ projectId: number; projectTitle: string; date: string }>;
      verifiedUnblocking: Array<{ id: number; type: "task" | "project"; title: string; date: string; reason: string; href: string | null }>;
    };
    inactiveWork: Array<{
      id: number;
      type: "task" | "project";
      title: string;
      href: string;
      classification: "actionable_no_recorded_progress" | "intentional_wait" | "future_planned" | "insufficient_evidence";
      status: string | "unavailable";
      lastOutcomeProgressAt: string | null;
      lastWorkEnablingProgressAt: string | null;
      lastActivityAt: string | null;
      scheduledDate: string | null;
      revisitAt: string | null;
      dueDate: string | null;
      waitingReason: string | null;
      evidenceLimitations: string[];
    }>;
    postponements: Array<{
      id: number;
      type: "task" | "project";
      title: string;
      date: string;
      from: string;
      to: string;
      href: string | null;
    }>;
    activityCounts: { administrative: number; finiteOutcomes: number; milestones: number; recurringOccurrences: number; explicitPostponements: number; unresolvedActiveWork: number };
    evidence: {
      incomplete: boolean;
      notes: string[];
    };
  };
  markdown: string;
}

export interface ContributionCategoryTotals {
  completion: number;
  planning: number;
}

export interface MemberContributionSummary {
  member: ActivityActor;
  total: number;
  categories: ContributionCategoryTotals;
}

export interface ContributionPulseBucket {
  startedAt: string;
  endedAt: string;
  level: ContributionPulseLevel;
}

export interface ContributionSummary {
  windowStartedAt: string;
  windowEndedAt: string;
  sharedTotal: number;
  sharedOnlyTotal: number;
  sharedCategories: ContributionCategoryTotals;
  members: MemberContributionSummary[];
  pulse: ContributionPulseBucket[];
}

export interface Member {
  id: number;
  name: string;
  color: string;
  pictureUrl: string | null;
  managedByOidc?: boolean;
}

export interface AuthStatus {
  enabled: boolean;
  authenticated: boolean;
  member: Member | null;
}

export interface PushConfig {
  enabled: boolean;
  publicKey: string | null;
}

export type PushNotificationPreferences = Record<
  PushNotificationPreferenceKind,
  boolean
>;

export interface PushSubscriptionRegistration {
  endpoint: string;
  p256dh: string;
  auth: string;
  locale: PushLocale;
  timezone?: string | null;
}

export interface PushSubscriptionRemoval {
  endpoint: string;
}

export type PushNotificationAction = "today" | "open" | "complete";

interface PushNotificationPayloadBase {
  version: 1;
  title: string;
  body: string;
  tag: string;
  entity: {
    type: NotificationEntityType;
    id: number;
  } | null;
  recipientMemberId: number;
  actions: Array<{
    action: PushNotificationAction;
    title: string;
  }>;
  taskRevision?: number;
  recurringTask?: boolean;
}

export type PushNotificationPayload = PushNotificationPayloadBase & (
  | {
      kind: "context_entered";
      entity: { type: "task"; id: number };
      context: { episodeId: number; expiresAt: string };
    }
  | {
      kind: Exclude<NotificationKind, "context_entered"> | "test";
      context?: never;
    }
);

export interface Tag {
  id: number;
  name: string;
  color: string;
  kind: TagKind;
  groupingMode: TagGroupingMode;
  sortPosition: number | null;
}

export interface PhysicalContext {
  id: number;
  source: "home_assistant";
  externalId: string;
  name: string;
  active: boolean;
  updatedAt: string;
  kind?: "zone" | "boolean";
  applicability?: "household" | "person";
  personExternalId?: string | null;
  personName?: string | null;
  mappedMemberId?: number | null;
  notifyOnAvailable?: boolean;
  state?: "on" | "off" | "unknown";
  observedAt?: string | null;
}

export type ContextAvailabilityStatus =
  | "available"
  | "unavailable"
  | "unknown";

export interface ContextAvailability {
  status: ContextAvailabilityStatus;
  availableNow: boolean;
  missingContexts: PhysicalContext[];
}

export interface AcceptanceCriterion {
  id: number;
  workItemId: number;
  /** @deprecated Use workItemId; retained for older project-facing clients. */
  projectId?: number;
  text: string;
  checked: boolean;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectActivationReadiness {
  ready: boolean;
  hasDriver: boolean;
  hasViableProgressPath: boolean;
  hasHealthyFutureWaiting: boolean;
  hasHealthyFutureRevisit?: boolean;
  requiredDecisions?: Array<"driver" | "progressPath">;
}

export interface Project {
  /** Today deadline attention: null means an ancestor is not visible. */
  effectivelyDeferred?: boolean | null;
  id: number;
  revision: number;
  parentId: number | null;
  title: string;
  notes: string;
  status: ProjectStatus;
  /** Shared, persistent nomination for a future conversation. */
  discussionRequested: boolean;
  archivedAt: string | null;
  ownerMemberId: number | null;
  privacyOwnerMemberId?: number | null;
  scope: WorkItemScope;
  dueDate: string | null;
  scheduledDate: string | null;
  revisitAt: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  tags: Tag[];
  contexts: PhysicalContext[];
  effectiveTags: Tag[];
  effectiveAreaTags: Tag[];
  primaryAreaTag: Tag | null;
  acceptanceCriteria: AcceptanceCriterion[];
  openCount?: number;
  doneCount?: number;
  nextAction?: Task | null;
  /** The earliest canonical next-action candidate deferred only by future availability. */
  deferredNextAction?: Task | null;
  /**
   * Tasks explicitly opted in via `additionalNextAction` that are currently
   * genuinely eligible (active, unblocked) alongside the canonical
   * `nextAction` — see `Graph.additionalSelectedNextActionsFor`. Stored
   * intent (`task.additionalNextAction === true`) survives even when a task
   * is not currently in this list (e.g. blocked); this list only reflects
   * current derived eligibility.
   */
  additionalNextActions?: Task[];
  stuckReason?: StuckReason | null;
  waitingOn?: string[];
  waitingUntil?: string | null;
}

export interface Dependency {
  id: number;
  taskId: number;
  dependsOnTaskId: number;
  title?: string;
  resolved?: boolean;
}

export interface ExternalWait {
  waitingFor: string | null;
  /** Historical compatibility only; current task responses use Task.revisitAt. */
  revisitDate?: string | null;
}

export type TaskBlockerSummary =
  | {
      type: "external";
      waitingFor: string | null;
    }
  | {
      type: "dependency";
      taskId: number;
      title?: string;
      scheduledDate?: string | null;
      resolved: boolean;
    };

/**
 * One explicit reminder for a task. `absolute` fires at a fixed instant
 * and never moves. `deadline_relative` fires `daysBefore` calendar days
 * before the task's `dueDate`, at the local wall-clock `time` in
 * `timezone`; it is dormant while the task has no `dueDate` and
 * automatically repositions if the deadline changes — its occurrence is
 * never resolved/stored ahead of time. `id` is stable across edits so it
 * can double as the notification dedup/cancellation key.
 */
export type TaskReminder =
  | {
      id: number;
      kind: "absolute";
      at: string;
    }
  | {
      id: number;
      kind: "deadline_relative";
      daysBefore: number;
      time: string;
      timezone: string;
    };

/** Execution availability in the household timezone; null means anytime. */
export type AvailabilityRule = {
  kind: "weekly";
  match: "inside" | "outside";
  windows: Array<{ weekdays: number[]; start: string; end: string }>;
};

export interface Task {
  /** Today deadline attention: null means an ancestor is not visible. */
  effectivelyDeferred?: boolean | null;
  /** This view includes the task's deadline for project accountability, not execution ownership. */
  delegatedDeadline?: boolean;
  /** Legacy upgrade/input compatibility; current API projections omit these. */
  notBeforeAt?: string | null;
  notBeforeDate?: string | null;
  id: number;
  revision: number;
  projectId: number | null;
  parentTaskId: number | null;
  title: string;
  notes: string;
  status: TaskStatus;
  /** "action" = actionable work; "reference" = non-actionable outline
   * material. See TaskKind. */
  kind: TaskKind;
  sepaTransfer: import("./sepaTransfer.js").SepaTransfer | null;
  needsClarification: boolean;
  /** Date on which a deferred clarification request re-enters the Inbox. */
  clarificationRevisitDate: string | null;
  /** Shared, persistent nomination for a future conversation. */
  discussionRequested: boolean;
  ownerMemberId: number | null;
  ownerInheritanceMode: InheritanceMode;
  contextInheritanceMode: InheritanceMode;
  privacyOwnerMemberId?: number | null;
  scope: WorkItemScope;
  createdByMemberId: number | null;
  dueDate: string | null;
  scheduledDate: string | null;
  revisitAt: string | null;
  availabilityRule: AvailabilityRule | null;
  externalWait: ExternalWait | null;
  priority: number | null;
  size: TaskSize | null;
  position: number;
  completedAt: string | null;
  cancelledAt: string | null;
  repeatAfterDays: number | null;
  allowedDeviationDays: number | null;
  reminders: TaskReminder[];
  additionalNextAction: boolean;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  effectiveOwnerId: number | null;
  effectiveOwnerSource: "task" | "parent" | "project" | "none";
  inheritedOwnerId: number | null;
  inheritedTags: Tag[];

  effectiveTags: Tag[];
  effectiveAreaTags: Tag[];
  effectiveActorTags: Tag[];
  explicitTags: Tag[];
  excludedTagIds: number[];
  /** Tasks that are blocked on this task; only viewer-visible dependents are included. */
  incomingDependencies: Dependency[];
  explicitContexts: PhysicalContext[];
  inheritedContexts: PhysicalContext[];
  effectiveContexts: PhysicalContext[];
  blocked: boolean;
  executable: boolean;
  nextBlockerAttentionDate: string | null;
  blockers: TaskBlockerSummary[];
  acceptanceCriteria: AcceptanceCriterion[];
  dependencies: Dependency[];
  children: Task[];
  projectTitle?: string | null;
  projectOwnerMemberId?: number | null;
  projectDueDate?: string | null;
}

/**
 * One entry in a task's or project's hierarchy chain, ordered
 * outermost-first (see `Graph.taskAncestorsFor`/`Graph.ancestorsFor` in
 * `apps/api/src/domain/graph.ts`). `role` distinguishes a containing
 * project/story from a containing parent task so breadcrumb navigation can
 * route each kind through its own canonical open path (`workItem.open`).
 * Never includes the item itself, only its ancestors.
 */
export interface WorkItemAncestor {
  id: number;
  role: "story" | "task";
  title: string;
  /** Revision for conflict-safe commands whose destination spans the chain. */
  revision?: number;
}

export type RecurrenceOccurrenceResult = "hit" | "miss";

export interface TaskRecurrenceConfig {
  repeatAfterDays: number;
  allowedDeviationDays: number;
}

export interface TaskRecurrenceOccurrence {
  id: number;
  taskId: number;
  scheduledDate: string;
  deadlineDate: string;
  completedOn: string;
  completedAt: string;
  result: RecurrenceOccurrenceResult;
}

export interface TaskRecurrenceSummary {
  hitCount: number;
  missCount: number;
  totalCount: number;
  hitRate: number | null;
}

export interface TaskRecurrenceHistory {
  summary: TaskRecurrenceSummary;
  occurrences: TaskRecurrenceOccurrence[];
}

export type StuckReason =
  | "no_next_action"
  | "waiting_without_followup"
  | "blocked_without_clear_path"
  // An `active` project whose tasks are all `done`/`cancelled`: it is not
  // "stuck" from a next-action standpoint, but it needs a human decision
  // (complete/reopen/archive) before it can move on.
  | "completion_review";

export interface StuckProject extends Project {
  stuckReason: StuckReason;
}

export type ProjectAgendaQualification = "due" | "scheduled" | "both";

/**
 * Which existing Today temporal section a project's attention entry belongs
 * in, mirroring the Task bucket vocabulary (`overdue`/`dueToday`/`dueSoon`/
 * `planned`) so the client can place a project alongside matching tasks
 * without recomputing date math itself. Independent of `qualification`,
 * which governs whether/why a project is selected at all; `attentionBucket`
 * only says where the one resulting entry is displayed. When a project
 * qualifies via both a due-date window and a reached `scheduledDate`,
 * `planned` wins (matching how Task's own `planned` bucket is resolved
 * before its due-date buckets).
 */
export type ProjectAgendaBucket =
  | "overdue"
  | "dueToday"
  | "dueSoon"
  | "planned";

export interface ProjectAgendaEntry {
  project: Project;
  qualification: ProjectAgendaQualification;
  attentionBucket: ProjectAgendaBucket;
  nextAction: Task | null;
  nextActionContextAvailability: ContextAvailability | null;
  additionalNextActions: Task[];
  stuck: {
    reason: StuckReason;
  } | null;
}

export type WaitingReason =
  | {
      type: "external";
      waitingFor: string | null;
      revisitAt?: string | null;
      revisitDate?: string | null;
    }
  | {
      type: "context";
      contexts: PhysicalContext[];
    };

export interface WaitingEntry {
  task: Task;
  reasons: WaitingReason[];
}

export interface HomeAssistantPerson {
  externalId: string;
  name: string;
  state: "known" | "unknown";
  contexts: PhysicalContext[];
  mappedMemberId: number | null;
  observedAt: string;
}

export interface HomeAssistantIntegrationStatus {
  connected: boolean;
  instanceId: string | null;
  protocolVersion: number | null;
  connectedAt: string | null;
  lastUpdateAt: string | null;
  stale: boolean;
  contexts: PhysicalContext[];
  people: HomeAssistantPerson[];
  supportedProtocolVersion: number;
  protocolOutdated: boolean;
  lastRequestPollAt: string | null;
  workerOnline: boolean;
  intake: HomeAssistantContextSnapshot["intake"] | null;
  intakeReady: boolean;
}

export interface HomeAssistantPairingCode {
  code: string;
  expiresAt: string;
}

export interface HomeAssistantPairingResponse {
  token: string;
  instanceId: string;
  protocolVersion: 3 | 4;
}

export interface McpAgent {
  id: number;
  name: string;
  memberId: number;
  privacyOwnerMemberId?: number | null;
  scope: WorkItemScope;
  credentialType: "bearer" | "pocket_id";
  issuerUrl: string | null;
  clientId: string | null;
  canRead: boolean;
  canWrite: boolean;
  canReregister?: boolean;
  resetUnsafe?: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface McpAgentToken {
  agent: McpAgent;
  token: string | null;
  endpoint: string;
}

export interface HomeAssistantContextSnapshot {
  protocolVersion: 4;
  observedAt: string;
  allowTransitionNotifications: boolean;
  contexts: Array<{
    externalId: string;
    name: string;
    notifyOnAvailable: boolean;
  }>;
  booleanContexts: Array<{
    registrationId: string;
    name: string;
    applicability: "household" | "person";
    personExternalId: string | null;
    notifyOnAvailable: boolean;
    active: boolean;
    state: "on" | "off" | "unknown";
    observedAt: string;
  }>;
  people: Array<{
    externalId: string;
    name: string;
    state: "known" | "unknown";
    contexts: string[];
  }>;
  intake: {
    aiTask: {
      entityId: string | null;
      state: "ok" | "not_configured" | "missing" | "no_generate_data";
      supportsAttachments: boolean;
    };
    calendar: {
      entityId: string | null;
      state: "ok" | "not_configured" | "missing" | "not_writable";
    };
  };
}

export interface ExternalWorkItemRef {
  source: "home_assistant_calendar";
  calendarEntityId: string;
  uid: string;
  recurrenceId: string | null;
  summary: string;
  start: string;
  end: string;
}

export {
  isPaperlessImage,
  markdownLabel,
  paperlessMarkdownReference,
} from "./paperlessMarkdown.js";

export interface Agenda {
  projects: ProjectAgendaEntry[];
  missedPlans: Task[];
  planned: Task[];
  overdue: Task[];
  dueToday: Task[];
  dueSoon: Task[];
  shared: Task[];
  unscheduled: Task[];
  /**
   * Tasks with a direct external wait whose canonical revisitAt is today or earlier.
   * They reappear here as an attention signal even though they remain blocked.
   */
  revisit: Task[];
  /** Top-level task rows completed on the selected calendar date. */
  completedToday: Task[];
  /**
   * Goals & interventions standing-focus section (feature spec §6). This is a
   * sibling of the task buckets above: entries here are never task candidates,
   * never consume a Heute slot, and never join the derived Review queue. The
   * running strip and the finished-unreviewed review call-to-action are derived
   * at read time from the Phase 1 intervention state in the household timezone.
   */
  interventions: AgendaInterventionFocus;
}

/**
 * One intervention surfaced in the Heute standing-focus section, already
 * carrying its read-time derived state and period progress so the client only
 * renders. `periodDay`/`periodLength` express "Tag {periodDay} von
 * {periodLength}" over the inclusive-exclusive start..revisit span.
 */
export interface AgendaIntervention {
  goalId: number;
  goalTitle: string;
  goalArea: GoalArea;
  interventionId: number;
  revision: number;
  type: InterventionType;
  commitment: string;
  startDate: string;
  revisitDate: string;
  /** 1-based day within the start..revisit period, clamped to [1, periodLength]. */
  periodDay: number;
  /** Length of the start..revisit period in days, at least 1. */
  periodLength: number;
  derivedState: InterventionDerivedState;
  withinReviewWindow: boolean;
  /**
   * Phase 4 recurring-task backing (§8): when a `frequency_habit` intervention
   * is backed by a canonical recurring check-in task, this carries that task's
   * id and its crisp hit/miss tally over the period so far. The backing task is
   * the real Heute presence — the soft strip is replaced by the completable
   * check-in. `null` for unbacked interventions (every non-`frequency_habit`
   * type is always `null`).
   */
  backing: AgendaInterventionBacking | null;
}

/** Crisp recurring hit/miss signal for a backed intervention (§8). */
export interface AgendaInterventionBacking {
  taskId: number;
  hits: number;
  misses: number;
}

/**
 * The two mutually exclusive Heute intervention surfaces (§6): `running`
 * standing-focus strips and `review` finished-unreviewed call-to-actions that
 * are still inside the 7-day window. Reviewed interventions appear in neither.
 */
export interface AgendaInterventionFocus {
  reports?: import("./interventionObservation.js").DueInterventionReport[];
  running: AgendaIntervention[];
  review: AgendaIntervention[];
}

export type WeekWorkItemRole = "task" | "story";

export * from "./intake.js";
export * from "./workRefinement.js";
export * from "./taskReminder.js";
export * from "./cleanupRound.js";
export * from "./inputNormalization.js";
export * from "./revisit.js";

export type WeekWorkItemPlacement =
  | "scheduled"
  | "due"
  | "revisit"
  | "unplanned";

export interface WeekWorkItemSummary {
  id: number;
  revision: number;
  role: WeekWorkItemRole;
  title: string;
  status: TaskStatus | ProjectStatus;
  ownerMemberId: number | null;
  scheduledDate: string | null;
  dueDate: string | null;
  externalWait: Task["externalWait"];
  placement: WeekWorkItemPlacement;
  /**
   * The projected/display date this item is shown under. This is the
   * semantic source date (scheduledDate/dueDate/revisitAt,
   * matching `placement`) clamped forward to "today" when it has passed,
   * so unfinished attention keeps showing up instead of disappearing off
   * the front of the rolling window. The original source date stays
   * untouched and visible as metadata/chips.
   */
  attentionDate: string | null;
  projectId: number | null;
  projectTitle: string | null;
  parentId: number | null;
  parentTitle: string | null;
  tags: Tag[];
  contexts: PhysicalContext[];
  blocked: boolean;
  executable: boolean;
  stuckReason: StuckReason | null;
  task: Task | null;
  project: Project | null;
}

export interface WeekAgendaDay {
  date: string;
  items: WeekWorkItemSummary[];
}

export interface WeekAgenda {
  start: string;
  end: string;
  days: WeekAgendaDay[];
  unplanned: WeekWorkItemSummary[];
}

export interface WeekAttentionCandidates {
  scheduledDate: string | null;
  dueDate: string | null;
  revisitDate: string | null;
}

export interface WeekAttentionProjection {
  placement: Exclude<WeekWorkItemPlacement, "unplanned">;
  attentionDate: string;
}

const weekAttentionPlacementPriority: Record<
  Exclude<WeekWorkItemPlacement, "unplanned">,
  number
> = {
  scheduled: 0,
  revisit: 1,
  due: 2,
};

/**
 * Projects a work item's current single attention placement + display date
 * from its raw source dates (scheduledDate/dueDate/revisitAt).
 * Any candidate date before `today` is clamped forward to `today` so
 * unfinished attention carries forward into view instead of disappearing
 * once its stored date falls before the visible window - without mutating
 * the stored date itself. When multiple candidates land on the same
 * (clamped) day, ties break scheduled > revisit > due; but a candidate that
 * is genuinely earlier after clamping always wins, so an earlier deadline
 * is not silently deprioritized behind a later scheduled/revisit date.
 *
 * Pass only the candidates that are semantically applicable for the item
 * (e.g. a directly-waiting task should omit `scheduledDate`). Returns null when no candidate date
 * exists at all.
 */
export function projectWeekAttention(
  candidates: WeekAttentionCandidates,
  today: string,
): WeekAttentionProjection | null {
  const options: Array<{
    placement: Exclude<WeekWorkItemPlacement, "unplanned">;
    raw: string;
  }> = [];
  if (candidates.scheduledDate) {
    options.push({ placement: "scheduled", raw: candidates.scheduledDate });
  }
  if (candidates.revisitDate) {
    options.push({ placement: "revisit", raw: candidates.revisitDate });
  }
  if (candidates.dueDate) {
    options.push({ placement: "due", raw: candidates.dueDate });
  }
  if (options.length === 0) return null;

  const projected = options.map((option) => ({
    placement: option.placement,
    attentionDate: option.raw < today ? today : option.raw,
  }));
  projected.sort((a, b) => {
    if (a.attentionDate !== b.attentionDate) {
      return a.attentionDate.localeCompare(b.attentionDate);
    }
    return (
      weekAttentionPlacementPriority[a.placement] -
      weekAttentionPlacementPriority[b.placement]
    );
  });
  return projected[0]!;
}

export interface MoreCounts {
  review: number;
}

export interface GraphLoadMetrics {
  totalLoads: number;
  recentSamples: number;
  averageMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  lastMs: number | null;
  lastTaskCount: number | null;
  lastProjectCount: number | null;
}

export interface DebugMetrics {
  generatedAt: string;
  processStartedAt: string;
  processUptimeSeconds: number;
  database: {
    allocatedBytes: number;
    usedBytes: number;
    pageSizeBytes: number;
    pageCount: number;
    freelistPages: number;
    counts: {
      members: number;
      projects: number;
      tasks: number;
      tags: number;
      dependencies: number;
      externalWaits: number;
      activityEvents: number;
      contributionEvents: number;
    };
    taskStatusCounts: Record<TaskStatus, number>;
    projectStatusCounts: Record<ProjectStatus, number>;
    maxTaskDepth: number;
    tasksCreatedToday: number;
    tasksCreatedLast7Days: number;
    activityEventsCreatedLast7Days: number;
  };
  graphLoads: GraphLoadMetrics;
}

export type ReviewCategory =
  | "clarification_repair"
  | "reconsider"
  | "completion";

export type ReviewReason =
  | "missing_driver"
  | "no_viable_progress_path"
  | "waiting_without_followup"
  | "broken_blocker_path"
  | "xl_without_children"
  | "completion_review"
  | "active_stale"
  | "backlog_stale"
  | "backlog_due"
  | "backlog_revisit_reached"
  | "project_revisit_reached"
  | "standalone_someday_stale"
  | "backlog_planned_work"
  | "task_scheduled_before_resurface"
  | "task_due_before_resurface"
  | "project_due_before_resurface"
  | "completed_project_open_work";

export type ReviewActionCode =
  | "assign_driver"
  | "add_next_action"
  | "plan_task"
  | "defer_project"
  | "activate_project"
  | "project_lifecycle"
  | "set_followup"
  | "resolve_blocker"
  | "add_child"
  | "review_completion"
  | "review_project"
  | "review_task";

export interface ReviewAction {
  code: ReviewActionCode;
  targetEntityType?: "project" | "task";
  targetEntityId?: number;
}

export interface ReviewItem {
  entityType: "project" | "task";
  entityId: number;
  entityTitle: string;
  projectId: number | null;
  projectTitle: string | null;
  category: ReviewCategory;
  reason: ReviewReason;
  suggestedAction: ReviewAction;
}

export interface SearchFilters {
  text?: string;
  ownerId?: number | null;
  projectId?: number;
  tagIds?: number[];
  status?: TaskStatus;
  dueFrom?: string;
  dueTo?: string;
  scheduledFrom?: string;
  scheduledTo?: string;
  blocked?: boolean;
  externalWait?: boolean;
  /**
   * Opts an exhaustive-inventory view (e.g. the All page) into seeing
   * done/cancelled tasks without the caller picking a specific `status`.
   * Focused pickers (dependency selection, move destinations, etc.) omit
   * this and get done/cancelled excluded by default.
   */
  includeTerminal?: boolean;
  /**
   * Restricts results to the given task kinds. Omitted (default) includes
   * both actions and references — appropriate for global/Share-destination
   * search. Operational pickers that only make sense for actionable work
   * (dependencies, refinement, other action-only pickers) should pass
   * `["action"]` explicitly rather than relying on the caller to filter
   * references out of the result set themselves.
   */
  kinds?: TaskKind[];
}

/**
 * Goals & interventions contract (feature spec: docs/goals-and-interventions.md).
 *
 * Shared vocabulary for the goals/interventions journal so the API and web
 * app agree on one set of enums and DTOs. These mirror the `goals`,
 * `interventions`, and `intervention_assessments` tables exactly.
 *
 * Stored lifecycle is only `active | concluded`; the user-facing
 * `running | finished | reviewed` progression is derived at read time from
 * the revisit date and whether an assessment row exists (§4, §5), hence the
 * separate `InterventionDerivedState`.
 */
export const goalStatuses = ["active", "concluded"] as const;
export type GoalStatus = (typeof goalStatuses)[number];

/**
 * A goal's `area` is decoupled from its (always per-user) ownership: it does
 * not change visibility, only which of the owner's Heute views surfaces the
 * intervention focus strip (§3/§6). `personal` is the default.
 */
export const goalAreas = ["personal", "work"] as const;
export type GoalArea = (typeof goalAreas)[number];

export const interventionTypes = [
  "frequency_habit",
  "obstacle_removal",
  "commitment_stake",
  "exploration_step",
  "composition_ratio",
] as const;
export type InterventionType = (typeof interventionTypes)[number];

export const interventionStatuses = ["active", "concluded"] as const;
export type InterventionStatus = (typeof interventionStatuses)[number];

export const interventionSources = ["coach", "manual"] as const;
export type InterventionSource = (typeof interventionSources)[number];

/** Derived at read time, never stored (§4, §5). */
export const interventionDerivedStates = [
  "running",
  "finished",
  "reviewed",
] as const;
export type InterventionDerivedState =
  (typeof interventionDerivedStates)[number];

export const assessmentBands = [
  "no_evidence",
  "attempted_partial",
  "mostly_achieved",
  "achieved",
  "exceeded",
] as const;
export type AssessmentBand = (typeof assessmentBands)[number];

export interface Goal {
  id: number;
  revision: number;
  ownerMemberId: number | null;
  area: GoalArea;
  title: string;
  notes: string;
  status: GoalStatus;
  concludedAt: string | null;
  createdByMemberId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface Intervention {
  reminderEnabled?: boolean;
  reviewWindowStart?: string | null;
  generatedTasks?: import("./interventionObservation.js").InterventionGeneratedTask[];
  observationPlan?: import("./interventionObservation.js").ObservationPlan;
  id: number;
  revision: number;
  goalId: number;
  type: InterventionType;
  commitment: string;
  rationale: string;
  startDate: string;
  revisitDate: string;
  status: InterventionStatus;
  concludedAt: string | null;
  backingTaskId: number | null;
  source: InterventionSource;
  createdAt: string;
  updatedAt: string;
}

export interface InterventionAssessment {
  countedObservationIds?: number[];
  reviewKey?: string | null;
  decision?: import("./interventionObservation.js").InterventionReviewDecision | null;
  benefit?: import("./interventionObservation.js").InterventionBenefit | null;
  obstacle?: string;
  evidence?: import("./interventionObservation.js").InterventionEvidence | null;
  id: number;
  interventionId: number;
  assessedAt: string;
  band: AssessmentBand;
  rationaleMd: string;
  digestWindowStart: string;
  digestWindowEnd: string;
  countedItemIds: number[];
  source: InterventionSource;
  createdAt: string;
}

/**
 * An intervention enriched with its read-time derived state (§5) and its
 * assessment history. `derivedState` and `withinReviewWindow` are computed per
 * request in the household timezone and are never persisted.
 */
export interface InterventionView extends Intervention {
  derivedState: InterventionDerivedState;
  /**
   * True while a finished intervention is still within the 7-day Heute review
   * window (`today <= revisit_date + 7`). Always false once reviewed or while
   * running. Phase 2 consumes this to drive the finished-unreviewed Heute card.
   */
  withinReviewWindow: boolean;
  assessments: InterventionAssessment[];
}

/** A goal together with its interventions (each carrying derived state). */
export interface GoalWithInterventions extends Goal {
  interventions: InterventionView[];
}

/**
 * Lifecycle of an advisory coach AI pass (§7/§9). The proposal is produced by
 * the Home Assistant AI Task asynchronously and is *never applied* until an
 * explicit accept. `queued`/`analyzing` are transient; `ready` means a valid
 * proposal is stored and awaiting accept; `failed` means the request errored or
 * the model returned something unusable.
 */
export const coachRequestStatuses = [
  "queued",
  "analyzing",
  "ready",
  "failed",
] as const;
export type CoachRequestStatus = (typeof coachRequestStatuses)[number];

/**
 * One proposed intervention inside a `goal_suggest` proposal. Mirrors the
 * manual authoring surface (type + commitment + rationale + the two-week
 * default period) so accepting it is a single `startIntervention` write.
 */
export interface ProposedIntervention {
  observationPlan?: import("./interventionObservation.js").ObservationPlan;
  tasks?: import("./interventionObservation.js").InterventionTaskPlan[];
  type: InterventionType;
  /** The if-then implementation intention / single observable behaviour (§7.1). */
  commitment: string;
  rationale: string;
  startDate: string;
  revisitDate: string;
}

/**
 * Stored-not-applied result of a `goal_suggest` pass (§7.1). Advisory only:
 * accepting one entry authors a real coach-sourced intervention.
 */
export interface GoalSuggestionProposal {
  clarificationQuestion?: string | null;
  requestId: string;
  goalId: number;
  status: CoachRequestStatus;
  /** Present only when `status === "ready"`. */
  interventions: ProposedIntervention[];
  /** Present when `status === "failed"`. */
  error: string | null;
  /** Safe structured validation feedback for a failed AI response. */
  errorDetails?: {
    issues: Array<{
      path: Array<string | number>;
      code: string;
      message: string;
    }>;
  } | null;
}

/**
 * Stored-not-applied result of an `intervention_assess` pass (§7.2). The band
 * is always paired with a qualitative after-action review; there is never a
 * numeric percentage. `countedItemIds` cites the digest items the review drew
 * on so the user can sanity-check the evidence.
 */
export interface AssessmentProposal {
  reminderEnabled?: boolean;
  evidence?: import("./interventionObservation.js").InterventionEvidence;
  countedObservationIds?: number[];
  recommendedDecision?: import("./interventionObservation.js").InterventionReviewDecision;
  observationPlan?: import("./interventionObservation.js").ObservationPlan;
  commitment?: string;
  nextRevisitDate?: string;
  requestId: string;
  interventionId: number;
  status: CoachRequestStatus;
  /** Present only when `status === "ready"`. */
  band: AssessmentBand | null;
  rationaleMd: string | null;
  countedItemIds: number[];
  windowStart: string | null;
  windowEnd: string | null;
  /** Optional forward-looking suggestion: continue / adjust / conclude (§7.2). */
  nextMove: string | null;
  /** Present when `status === "failed"`. */
  error: string | null;
}

export * from "./interventionObservation.js";
