import { sql } from "drizzle-orm";
import type {
  AvailabilityRule,
  ActivityEntityType,
  ActivityEventKind,
  ActivityEventMetadata,
  ContributionCategory,
  ContributionEntityType,
  ContributionReason,
  NotificationEntityType,
  NotificationKind,
  PushLocale,
} from "@machbar/shared";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const activityEventKinds = [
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
] as const satisfies readonly ActivityEventKind[];

const activityEntityTypes = [
  "task",
  "project",
] as const satisfies readonly ActivityEntityType[];

const contributionEntityTypes = [
  "task",
  "project",
  "task_occurrence",
] as const satisfies readonly ContributionEntityType[];

const contributionCategories = [
  "completion",
  "planning",
] as const satisfies readonly ContributionCategory[];

const contributionReasons = [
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
] as const satisfies readonly ContributionReason[];

const notificationKinds = [
  "task_assigned",
  "project_assigned",
  "task_reminder",
  "context_entered",
  "responsibility_handoff_batch",
  "critical_attention_batch",
] as const satisfies readonly NotificationKind[];

const notificationEntityTypes = [
  "task",
  "project",
] as const satisfies readonly NotificationEntityType[];

const pushLocales = ["de", "en"] as const satisfies readonly PushLocale[];

/**
 * Members of the household / team. Tasks and projects can be
 * owned (explicitly or via inheritance) by a member.
 */
export const members = sqliteTable("members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  color: text("color").notNull(),
});

export const memberForegroundPresence = sqliteTable("member_foreground_presence", {
  memberId: integer("member_id")
    .primaryKey()
    .references(() => members.id, { onDelete: "cascade" }),
  lastForegroundAt: text("last_foreground_at").notNull(),
});

export const memberActivityDigestState = sqliteTable(
  "member_activity_digest_state",
  {
    memberId: integer("member_id")
      .primaryKey()
      .references(() => members.id, { onDelete: "cascade" }),
    acknowledgedThroughEventId: integer("acknowledged_through_event_id")
      .notNull()
      .default(0),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
);

export const householdAiContext = sqliteTable("household_ai_context", {
  id: integer("id").primaryKey(),
  householdDescription: text("household_description"),
  longTermDirection: text("long_term_direction"),
  suggestionGuidance: text("suggestion_guidance"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

export const householdSettings = sqliteTable("household_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

export const memberOidcIdentities = sqliteTable(
  "member_oidc_identities",
  {
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    memberId: integer("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    email: text("email"),
    preferredUsername: text("preferred_username"),
    pictureUrl: text("picture_url"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    primaryKey({ columns: [t.issuer, t.subject] }),
    unique("member_oidc_identities_member_unique").on(t.memberId),
  ],
);

export const oidcAuthFlows = sqliteTable("oidc_auth_flows", {
  stateHash: text("state_hash").primaryKey(),
  nonce: text("nonce").notNull(),
  pkceVerifier: text("pkce_verifier").notNull(),
  returnTo: text("return_to").notNull(),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

export const authSessions = sqliteTable(
  "auth_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    memberId: integer("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    lastSeenAt: text("last_seen_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [index("auth_sessions_member_idx").on(t.memberId)],
);

export const homeAssistantPairingCodes = sqliteTable("home_assistant_pairing_codes", {
  codeHash: text("code_hash").primaryKey(),
  expiresAt: text("expires_at").notNull(),
  consumedAt: text("consumed_at"),
  createdByMemberId: integer("created_by_member_id").references(() => members.id, {
    onDelete: "set null",
  }),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

export const homeAssistantIntegrations = sqliteTable(
  "home_assistant_integrations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    instanceId: text("instance_id").notNull().unique(),
    tokenHash: text("token_hash").notNull().unique(),
    protocolVersion: integer("protocol_version").notNull(),
    connectedAt: text("connected_at").notNull(),
    lastUpdateAt: text("last_update_at"),
    capabilitiesJson: text("capabilities_json"),
    lastRequestPollAt: text("last_request_poll_at"),
    revokedAt: text("revoked_at"),
  },
  (t) => [index("home_assistant_integrations_active_idx").on(t.revokedAt)],
);

/** Operational reverse bridge state; rows are short-lived work leases. */
export const homeAssistantRequests = sqliteTable(
  "home_assistant_requests",
  {
    id: text("id").primaryKey(),
    integrationId: integer("integration_id")
      .notNull()
      .references(() => homeAssistantIntegrations.id, { onDelete: "cascade" }),
    /** Exactly one of `intakeJobId` and `cleanupRoundId` owns a request. */
    intakeJobId: text("intake_job_id")
      .references(() => intakeJobs.id, { onDelete: "cascade" }),
    cleanupRoundId: text("cleanup_round_id")
      .references(() => cleanupRounds.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: [
        "intake_analyze",
        "calendar_create",
        "cleanup_round_analyze",
        "goal_suggest",
        "goal_assess",
      ],
    }).notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status", {
      enum: ["queued", "leased", "succeeded", "failed"],
    })
      .notNull()
      .default("queued"),
    attempts: integer("attempts").notNull().default(0),
    leaseToken: text("lease_token"),
    leaseExpiresAt: text("lease_expires_at"),
    resultJson: text("result_json"),
    error: text("error"),
    createdAt: text("created_at").notNull(),
    completedAt: text("completed_at"),
  },
  (t) => [
    index("home_assistant_requests_status_lease_idx").on(
      t.status,
      t.leaseExpiresAt,
    ),
    index("home_assistant_requests_intake_job_idx").on(t.intakeJobId),
    index("home_assistant_requests_cleanup_round_idx").on(t.cleanupRoundId),
  ],
);

/** 24-hour scratch state for one human-triggered intake operation. */
export const intakeJobs = sqliteTable(
  "intake_jobs",
  {
    id: text("id").primaryKey(),
    createdByMemberId: integer("created_by_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    actorMemberId: integer("actor_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    scope: text("scope", { enum: ["household", "work"] }).notNull().default("household"),
    status: text("status").notNull(),
    revision: integer("revision").notNull().default(1),
    text: text("text"),
    retryHint: text("retry_hint"),
    breakdownTaskId: integer("breakdown_task_id"),
    breakdownSnapshotJson: text("breakdown_snapshot_json"),
    breakdownInstruction: text("breakdown_instruction"),
    refinementTargetType: text("refinement_target_type", { enum: ["task", "project"] }),
    refinementTargetId: integer("refinement_target_id"),
    refinementIntent: text("refinement_intent"),
    refinementInstruction: text("refinement_instruction"),
    refinementSnapshotJson: text("refinement_snapshot_json"),
    refinementJson: text("refinement_json"),
    planJson: text("plan_json"),
    draftJson: text("draft_json"),
    acceptedDraftJson: text("accepted_draft_json"),
    applyClaimToken: text("apply_claim_token"),
    applyClaimExpiresAt: text("apply_claim_expires_at"),
    errorJson: text("error_json"),
    applyResultsJson: text("apply_results_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [index("intake_jobs_expires_idx").on(t.expiresAt)],
);

export const intakeAttachments = sqliteTable(
  "intake_attachments",
  {
    id: text("id").primaryKey(),
    intakeJobId: text("intake_job_id")
      .notNull()
      .references(() => intakeJobs.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: text("created_at").notNull(),
  },
);

/**
 * 24-hour scratch state for one human-triggered Klärungsrunde (AI coaching
 * over a small sample of existing work items). Results are advisory and
 * never mutate work items by themselves.
 */
export const cleanupRounds = sqliteTable(
  "cleanup_rounds",
  {
    id: text("id").primaryKey(),
    createdByMemberId: integer("created_by_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    actorMemberId: integer("actor_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    scope: text("scope", { enum: ["household", "work"] }).notNull().default("household"),
    status: text("status", {
      enum: ["queued", "analyzing", "ready", "partial", "failed", "dismissed", "completed"],
    }).notNull(),
    revision: integer("revision").notNull().default(1),
    contextJson: text("context_json").notNull(),
    rawResponseJson: text("raw_response_json"),
    resultJson: text("result_json"),
    errorJson: text("error_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [index("cleanup_rounds_expires_idx").on(t.expiresAt)],
);

export const cleanupRoundItems = sqliteTable(
  "cleanup_round_items",
  {
    id: text("id").primaryKey(),
    cleanupRoundId: text("cleanup_round_id")
      .notNull()
      .references(() => cleanupRounds.id, { onDelete: "cascade" }),
    targetType: text("target_type", { enum: ["task", "project"] }).notNull(),
    targetId: integer("target_id").notNull(),
    targetRevision: integer("target_revision").notNull(),
    contextJson: text("context_json").notNull(),
    resultJson: text("result_json"),
    status: text("status", {
      enum: ["pending", "ready", "failed", "dismissed", "reviewed"],
    }).notNull(),
    position: integer("position").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("cleanup_round_items_round_idx").on(t.cleanupRoundId),
    index("cleanup_round_items_target_idx").on(t.targetType, t.targetId),
  ],
);

export const mcpAgents = sqliteTable(
  "mcp_agents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    memberId: integer("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    scope: text("scope", { enum: ["household", "work"] }).notNull(),
    credentialType: text("credential_type", {
      enum: ["bearer", "pocket_id"],
    })
      .notNull()
      .default("bearer"),
    tokenHash: text("token_hash").unique(),
    issuerUrl: text("issuer_url"),
    clientId: text("client_id"),
    canRead: integer("can_read", { mode: "boolean" }).notNull().default(true),
    canWrite: integer("can_write", { mode: "boolean" }).notNull().default(true),
    iatNotBefore: integer("iat_not_before"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
  },
  (t) => [
    index("mcp_agents_member_idx").on(t.memberId),
    index("mcp_agents_active_idx").on(t.revokedAt),
    uniqueIndex("mcp_agents_active_client_idx")
      .on(t.issuerUrl, t.clientId)
      .where(sql`credential_type = 'pocket_id' AND revoked_at IS NULL`),
  ],
);

export const mcpAgentAudit = sqliteTable(
  "mcp_agent_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    memberId: integer("member_id").notNull(),
    agentId: integer("agent_id"),
    clientId: text("client_id"),
    credentialType: text("credential_type", {
      enum: ["bearer", "pocket_id", "delegated"],
    }).notNull(),
    scope: text("scope", { enum: ["household", "work"] }).notNull(),
    toolName: text("tool_name").notNull(),
    succeeded: integer("succeeded", { mode: "boolean" }).notNull(),
  },
  (t) => [
    index("mcp_agent_audit_created_at_idx").on(t.createdAt, t.id),
    index("mcp_agent_audit_member_idx").on(t.memberId, t.createdAt, t.id),
    index("mcp_agent_audit_agent_idx").on(t.agentId, t.createdAt, t.id),
  ],
);

export const mcpClientReservations = sqliteTable(
  "mcp_client_reservations",
  {
    issuerUrl: text("issuer_url").notNull(),
    clientId: text("client_id").notNull(),
    ownerMemberId: integer("owner_member_id"),
    lastObservedAt: integer("last_observed_at"),
    lastAcceptedIat: integer("last_accepted_iat"),
  },
  (t) => [primaryKey({ columns: [t.issuerUrl, t.clientId] })],
);

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    endpoint: text("endpoint").notNull().unique(),
    memberId: integer("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    locale: text("locale", { enum: pushLocales }).notNull(),
    timezone: text("timezone"),
    contextEventCutoff: integer("context_event_cutoff").notNull().default(0),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [index("push_subscriptions_member_idx").on(t.memberId)],
);

export const pushNotificationPreferences = sqliteTable(
  "push_notification_preferences",
  {
    memberId: integer("member_id")
      .primaryKey()
      .references(() => members.id, { onDelete: "cascade" }),
    projectAssigned: integer("project_assigned", { mode: "boolean" })
      .notNull()
      .default(true),
    taskReminder: integer("task_reminder", { mode: "boolean" })
      .notNull()
      .default(true),
    contextEntered: integer("context_entered", { mode: "boolean" })
      .notNull()
      .default(true),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
);

export const tags = sqliteTable("tags", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  color: text("color").notNull().default("#64748b"),
  kind: text("kind").notNull().default("plain"),
  groupingMode: text("grouping_mode").notNull().default("auto"),
  sortPosition: integer("sort_position"),
});

export const physicalContexts = sqliteTable(
  "physical_contexts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    source: text("source", { enum: ["home_assistant"] }).notNull(),
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    kind: text("kind", { enum: ["zone", "boolean"] })
      .notNull()
      .default("zone"),
    applicability: text("applicability", {
      enum: ["household", "person"],
    })
      .notNull()
      .default("person"),
    personExternalId: text("person_external_id"),
    notifyOnAvailable: integer("notify_on_available", { mode: "boolean" })
      .notNull()
      .default(true),
    state: text("state", { enum: ["on", "off", "unknown"] })
      .notNull()
      .default("unknown"),
    observedAt: text("observed_at"),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    unique("physical_contexts_source_external_unique").on(
      t.source,
      t.externalId,
    ),
  ],
);

/**
 * The unified WorkItem table: every task and every story ("project") is one
 * row here, distinguished by `role`. Nesting is a single self-referencing
 * `parentId` chain of arbitrary depth for both roles (a story can contain
 * stories and/or tasks; a task can contain tasks) — this replaces the old
 * `tasks.parentTaskId` (task-under-task nesting) and `tasks.projectId` (the
 * flat "which story do I ultimately belong to" shortcut) with one edge.
 * "Which story does this task/story ultimately belong to" is answered with
 * a recursive CTE walking `parentId` (see `repo/treeRepo.ts`), not a
 * denormalized column — the household-scale data volume this app runs at
 * makes that CTE cheap, and it removes an invariant the domain layer would
 * otherwise have to keep in sync by hand.
 *
 * `status` stores the shared lifecycle vocabulary (`captured | backlog |
 * active | done | cancelled`), not the role-specific wire vocabulary
 * (`actionable`/`someday`/`completed`/etc.) that `@machbar/shared`'s
 * `TaskStatus`/`ProjectStatus` types and the `/api/tasks`+`/api/projects`
 * response shapes still use — `domain/workItem.ts`'s lifecycle mapping
 * functions translate at the read/write boundary, keeping the external API
 * surface stable while the storage layer uses one vocabulary for both
 * roles.
 *
 * `archivedAt` is an orthogonal flag, not a fifth status value: a story can
 * be archived from any non-archived status and reactivated back into
 * whichever status is requested, without archival itself ever being what
 * `status` holds.
 *
 * Task-only columns (`size`, `priority`, recurrence/reminder fields,
 * `needsClarification`) stay nullable on this shared table rather than
 * living in a side table — they are a small, stable set of scalars, every
 * call site already reads them directly off the row, and a side table
 * would reintroduce the role-branching join complexity this merge exists
 * to remove. The domain/mutation layer is responsible for rejecting writes
 * to task-only columns when `role !== "task"`.
 */
export const workItems = sqliteTable(
  "work_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    revision: integer("revision").notNull().default(1),
    parentId: integer("parent_id").references((): any => workItems.id, {
      onDelete: "cascade",
    }),
    role: text("role", { enum: ["task", "story"] }).notNull(),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    // captured | backlog | active | done | cancelled
    status: text("status").notNull().default("captured"),
    archivedAt: text("archived_at"),
    // Whether this item needs an explicit clarification pass is independent
    // of its lifecycle status. Captured items start in this state, but active
    // commitments may also need clarification without being demoted.
    needsClarification: integer("needs_clarification", { mode: "boolean" })
      .notNull()
      .default(false),
    clarificationRevisitDate: text("clarification_revisit_date"),
    discussionRequested: integer("discussion_requested", { mode: "boolean" })
      .notNull()
      .default(false),
    ownerMemberId: integer("owner_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    // Durable privacy, independent of household/work placement. Internal creation only.
    privacyOwnerMemberId: integer("privacy_owner_member_id"),
    ownerInheritanceMode: text("owner_inheritance_mode")
      .notNull()
      .default("inherit"), // inherit | explicit | none
    physicalContextInheritanceMode: text("physical_context_inheritance_mode")
      .notNull()
      .default("inherit"), // inherit | explicit | none
    // household | work. Set once at creation (inherited from parent, or
    // explicit for a root item) and uniform down the whole subtree by
    // construction. "work" items are always owner-only (never visible to
    // any other member) and never contribute to the household points
    // system; see Graph.load and contributionRepo.recordContribution.
    scope: text("scope", { enum: ["household", "work"] })
      .notNull()
      .default("household"),
    createdByMemberId: integer("created_by_member_id").references(
      () => members.id,
      { onDelete: "set null" },
    ),
    dueDate: text("due_date"),
    scheduledDate: text("scheduled_date"),
    revisitAt: text("revisit_at"),
    availabilityRule: text("availability_rule", { mode: "json" }).$type<AvailabilityRule | null>(),
    notBeforeAt: text("not_before_at"),
    notBeforeDate: text("not_before_date"),
    priority: integer("priority"),
    size: text("size"), // task-only, nullable S | M | L | XL
    // task-only, nullable. "action" = actionable work (the historical
    // default for every role="task" row); "reference" = non-actionable
    // outline material (headings, links, documents, notes). Null for
    // role="story" rows. Domain code must treat "reference" as transparent
    // for outline/tree purposes but excluded from every work projection
    // (Today/Week/Waiting/Review/Refinement/Inbox), next-action selection,
    // dependencies, and contribution bookkeeping — see Graph.allActions()/
    // actionsForProject() and taskKindGuard.ts.
    taskKind: text("task_kind", { enum: ["action", "reference"] }),
    sepaTransfer: text("sepa_transfer"),
    position: integer("position").notNull().default(0),
    completedAt: text("completed_at"),
    cancelledAt: text("cancelled_at"),
    recurrenceRuleLegacy: text("recurrence_rule"), // task-only
    repeatAfterDays: integer("repeat_after_days"), // task-only
    allowedDeviationDays: integer("allowed_deviation_days"), // task-only
    // Legacy storage only. Superseded by the `task_reminders` relation
    // (multiple explicit reminders per task); domain/API code no longer
    // reads or writes this column. Kept physically present, and nulled
    // out during the migration that introduced `task_reminders`, so this
    // large unified table does not need to be rebuilt just to drop it.
    reminderAt: text("reminder_at"), // task-only, legacy
    additionalNextAction: integer("additional_next_action", {
      mode: "boolean",
    })
      .notNull()
      .default(false), // task-only, explicit opt-in for extra concurrent next-action eligibility
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    reviewedAt: text("reviewed_at"),
  },
  (t) => [
    index("work_items_parent_idx").on(t.parentId),
    index("work_items_role_idx").on(t.role),
    index("work_items_status_idx").on(t.status),
    index("work_items_size_idx").on(t.size),
    // Legacy index for the retired `reminder_at` column; unused by any
    // query after the `task_reminders` migration but harmless to keep.
    index("work_items_reminder_idx").on(t.reminderAt, t.status),
  ],
);

/**
 * Structured completion criteria complementing a work item's free-form
 * notes. Each row is one checkable "Erledigt, wenn …" line, ordered by
 * `position`. Project criteria stay attached when a project converts into a
 * task, where the same completion guard applies.
 */
export const workItemAcceptanceCriteria = sqliteTable(
  "work_item_acceptance_criteria",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workItemId: integer("work_item_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    checked: integer("checked", { mode: "boolean" }).notNull().default(false),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [index("work_item_acceptance_criteria_work_item_idx").on(t.workItemId)],
);

export const workItemTags = sqliteTable(
  "work_item_tags",
  {
    workItemId: integer("work_item_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    tagId: integer("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.workItemId, t.tagId] })],
);

export const workItemPhysicalContexts = sqliteTable(
  "work_item_physical_contexts",
  {
    workItemId: integer("work_item_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    contextId: integer("context_id")
      .notNull()
      .references(() => physicalContexts.id, { onDelete: "restrict" }),
  },
  (t) => [primaryKey({ columns: [t.workItemId, t.contextId] })],
);

export const taskExternalWaits = sqliteTable("task_external_waits", {
  taskId: integer("task_id")
    .primaryKey()
    .references(() => workItems.id, { onDelete: "cascade" }),
  waitingFor: text("waiting_for"),
  revisitDate: text("revisit_date"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

export const taskRecurrenceOccurrences = sqliteTable(
  "task_recurrence_occurrences",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    scheduledDate: text("scheduled_date").notNull(),
    deadlineDate: text("deadline_date").notNull(),
    completedOn: text("completed_on").notNull(),
    completedAt: text("completed_at").notNull(),
    result: text("result", { enum: ["hit", "miss"] }).notNull(),
  },
  (t) => [
    index("task_recurrence_occurrences_task_history_idx").on(
      t.taskId,
      t.completedAt,
      t.id,
    ),
  ],
);

/**
 * `entityId` alone is sufficient to join back to `work_items` (ids are
 * never reused across roles), but `entityType` is kept: it records which
 * role the item had *at the time of the event*, which matters once role
 * conversion exists (a historical "this was completed while it was still
 * a task" record stays meaningful even if the item is later converted).
 */
export const activityEvents = sqliteTable(
  "activity_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    actorMemberId: integer("actor_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    kind: text("kind", { enum: activityEventKinds }).notNull(),
    entityId: integer("entity_id").references(() => workItems.id, {
      onDelete: "set null",
    }),
    entityType: text("entity_type", { enum: activityEntityTypes }).notNull(),
    entityTitle: text("entity_title").notNull(),
    metadata: text("metadata", { mode: "json" })
      .$type<ActivityEventMetadata>()
      .notNull()
      .default({}),
  },
  (t) => [
    index("activity_events_created_at_idx").on(t.createdAt, t.id),
    index("activity_events_actor_idx").on(
      t.actorMemberId,
      t.createdAt,
      t.id,
    ),
    index("activity_events_entity_idx").on(
      t.entityId,
      t.createdAt,
      t.id,
    ),
  ],
);

export const notificationEvents = sqliteTable(
  "notification_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind", { enum: notificationKinds }).notNull(),
    recipientMemberId: integer("recipient_member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    actorMemberId: integer("actor_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    entityType: text("entity_type", { enum: notificationEntityTypes }).notNull(),
    entityId: integer("entity_id").notNull(),
    entityTitle: text("entity_title").notNull(),
    sourceKey: text("source_key").notNull().unique(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    processedAt: text("processed_at"),
    contextRetiredAt: text("context_retired_at"),
  },
  (t) => [
    index("notification_events_pending_idx").on(t.processedAt, t.id),
    index("notification_events_recipient_idx").on(t.recipientMemberId, t.id),
  ],
);

/** Durable, privacy-scoped responsibility offers and their resolution history. */
export const responsibilityHandoffs = sqliteTable(
  "responsibility_handoffs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workItemId: integer("work_item_id").notNull(),
    entityType: text("entity_type", { enum: ["task", "project"] }).notNull(),
    requesterMemberId: integer("requester_member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
    recipientMemberId: integer("recipient_member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["pending", "accepted", "declined", "withdrawn", "superseded", "stale"] }).notNull(),
    requestedAt: text("requested_at").notNull(),
    resolvedAt: text("resolved_at"),
    resolvedByMemberId: integer("resolved_by_member_id").references(() => members.id, { onDelete: "set null" }),
    revisionAtRequest: integer("revision_at_request").notNull(),
    overduePushCoveredAt: text("overdue_push_covered_at"),
    attentionAcknowledgedAt: text("attention_acknowledged_at"),
  },
  (t) => [
    index("responsibility_handoffs_recipient_idx").on(t.recipientMemberId, t.status, t.requestedAt),
    index("responsibility_handoffs_requester_idx").on(t.requesterMemberId, t.status, t.requestedAt),
    uniqueIndex("responsibility_handoffs_one_pending_per_item").on(t.workItemId).where(sql`${t.status} = 'pending'`),
  ],
);

export const contributionEvents = sqliteTable(
  "contribution_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    activityEventId: integer("activity_event_id")
      .notNull()
      .references(() => activityEvents.id, { onDelete: "cascade" }),
    actorMemberId: integer("actor_member_id").references(() => members.id, {
      onDelete: "set null",
    }),
    category: text("category", { enum: contributionCategories }).notNull(),
    reason: text("reason", { enum: contributionReasons }).notNull(),
    entityType: text("entity_type", { enum: contributionEntityTypes }).notNull(),
    entityId: integer("entity_id").notNull(),
    policyPoints: integer("policy_points").notNull(),
    sharedPoints: integer("shared_points").notNull(),
    personalPoints: integer("personal_points").notNull(),
    neutralizedAt: text("neutralized_at"),
    neutralizedByActivityEventId: integer(
      "neutralized_by_activity_event_id",
    ).references(() => activityEvents.id, { onDelete: "set null" }),
  },
  (t) => [
    unique("contribution_events_activity_reason_unique").on(
      t.activityEventId,
      t.reason,
    ),
    index("contribution_events_window_idx").on(t.createdAt, t.id),
    index("contribution_events_actor_cap_idx").on(
      t.actorMemberId,
      t.createdAt,
      t.category,
    ),
    index("contribution_events_entity_reason_idx").on(
      t.entityType,
      t.entityId,
      t.reason,
      t.createdAt,
    ),
  ],
);

export const taskExcludedTags = sqliteTable(
  "task_excluded_tags",
  {
    taskId: integer("task_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    tagId: integer("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.tagId] })],
);


export const homeAssistantPeople = sqliteTable(
  "home_assistant_people",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    integrationId: integer("integration_id")
      .notNull()
      .references(() => homeAssistantIntegrations.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    state: text("state", { enum: ["known", "unknown"] }).notNull(),
    observedAt: text("observed_at").notNull(),
  },
  (t) => [
    unique("home_assistant_people_integration_external_unique").on(
      t.integrationId,
      t.externalId,
    ),
  ],
);

export const homeAssistantPersonContexts = sqliteTable(
  "home_assistant_person_contexts",
  {
    personId: integer("person_id")
      .notNull()
      .references(() => homeAssistantPeople.id, { onDelete: "cascade" }),
    contextId: integer("context_id")
      .notNull()
      .references(() => physicalContexts.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.personId, t.contextId] })],
);

export const homeAssistantMemberMappings = sqliteTable(
  "home_assistant_member_mappings",
  {
    memberId: integer("member_id")
      .primaryKey()
      .references(() => members.id, { onDelete: "cascade" }),
    externalPersonId: text("external_person_id").notNull().unique(),
  },
);

export const externalTaskLinks = sqliteTable(
  "external_task_links",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    source: text("source").notNull(),
    sourceKey: text("source_key").notNull(),
    taskId: integer("task_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    state: text("state", { enum: ["active", "withdrawn"] })
      .notNull()
      .default("active"),
    withdrawnTaskRevision: integer("withdrawn_task_revision"),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    unique("external_task_links_identity_unique").on(t.source, t.sourceKey),
    index("external_task_links_task_idx").on(t.taskId),
  ],
);

/** Routine membership outlives the current reconciliation target. In particular,
 * the pre-occurrence legacy task must still be found if a person reopens it. */
export const externalTaskRoutineMembers = sqliteTable("external_task_routine_members", {
  source: text("source").notNull(),
  sourceKey: text("source_key").notNull(),
  taskId: integer("task_id").notNull().references(() => workItems.id, { onDelete: "cascade" }),
}, t => [primaryKey({ columns: [t.source, t.sourceKey, t.taskId] })]);

/** Durable external routine receipts. Deletion leaves a replay tombstone. */
export const externalTaskOccurrences = sqliteTable("external_task_occurrences", {
  source: text("source").notNull(),
  sourceKey: text("source_key").notNull(),
  occurrenceKey: text("occurrence_key").notNull(),
  scheduledDate: text("scheduled_date").notNull(),
  taskId: integer("task_id").references(() => workItems.id, { onDelete: "set null" }),
}, t => [primaryKey({ columns: [t.source, t.sourceKey, t.occurrenceKey] })]);

/**
 * Provenance for calendar objects created by intake. This is not lifecycle
 * authority; unlike externalTaskLinks it never reconciles or withdraws work.
 */
export const externalWorkItemRefs = sqliteTable(
  "external_work_item_refs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workItemId: integer("work_item_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    metadataJson: text("metadata_json").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    unique("external_work_item_refs_unique").on(
      t.workItemId,
      t.source,
      t.externalId,
    ),
    index("external_work_item_refs_source_external_idx").on(
      t.source,
      t.externalId,
    ),
    index("external_work_item_refs_work_item_idx").on(t.workItemId),
  ],
);

export const taskDependencies = sqliteTable(
  "task_dependencies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    dependsOnTaskId: integer("depends_on_task_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("task_dependencies_unique").on(t.taskId, t.dependsOnTaskId),
    index("task_dependencies_task_idx").on(t.taskId),
    index("task_dependencies_depends_on_idx").on(t.dependsOnTaskId),
  ],
);

/**
 * One explicit reminder for a task. A task may have any number of these,
 * of two kinds:
 *
 * - `absolute`: fires at a fixed instant (`at`); unaffected by later
 *   changes to the task's deadline.
 * - `deadline_relative`: fires `daysBefore` calendar days before the
 *   task's `dueDate`, at the local wall-clock `time` in `timezone`.
 *   Dormant (never enqueued) while the task has no `dueDate`; reactivates
 *   and repositions automatically if a deadline is later set/changed. Its
 *   occurrence is always recomputed from the current deadline, never
 *   stored as a resolved instant.
 *
 * Reminder ids are stable across edits (see `taskCrud.ts`'s update diff)
 * because they double as the notification dedup/cancellation key.
 */
export const taskReminders = sqliteTable(
  "task_reminders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["absolute", "deadline_relative"] }).notNull(),
    at: text("at"), // absolute only: ISO instant
    daysBefore: integer("days_before"), // deadline_relative only
    time: text("time"), // deadline_relative only: "HH:mm" local wall-clock
    timezone: text("timezone"), // deadline_relative only: IANA zone name
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    index("task_reminders_task_idx").on(t.taskId),
    index("task_reminders_absolute_due_idx").on(t.kind, t.at),
  ],
);

export const externalTaskLinkManagedReminders = sqliteTable(
  "external_task_link_managed_reminders",
  {
    externalTaskLinkId: integer("external_task_link_id")
      .notNull()
      .references(() => externalTaskLinks.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    reminderId: integer("reminder_id")
      .notNull()
      .references(() => taskReminders.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique("external_task_link_managed_reminders_link_key_unique").on(
      t.externalTaskLinkId,
      t.key,
    ),
    unique("external_task_link_managed_reminders_reminder_unique").on(t.reminderId),
    index("external_task_link_managed_reminders_link_idx").on(t.externalTaskLinkId),
  ],
);

/**
 * Per-(notification event, push subscription) delivery marker. Exists
 * purely so `dispatchNotificationEvents` can retry a transiently-failed
 * Web Push send on a later runner pass without re-sending to
 * subscriptions that already succeeded — see `notifications/delivery.ts`.
 * A row here means "this event has already been successfully pushed to
 * this subscription"; it carries no other meaning and is never read
 * outside delivery/retry bookkeeping.
 */
export const notificationDeliveries = sqliteTable(
  "notification_deliveries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    notificationEventId: integer("notification_event_id")
      .notNull()
      .references(() => notificationEvents.id, { onDelete: "cascade" }),
    pushSubscriptionId: integer("push_subscription_id")
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: "cascade" }),
    deliveredAt: text("delivered_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    uniqueIndex("notification_deliveries_event_subscription_idx").on(
      t.notificationEventId,
      t.pushSubscriptionId,
    ),
  ],
);

export const contextNotificationDeliveries = sqliteTable(
  "context_notification_deliveries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    notificationEventId: integer("notification_event_id")
      .notNull()
      .references(() => notificationEvents.id, { onDelete: "cascade" }),
    pushSubscriptionId: integer("push_subscription_id").notNull(),
    deliveredAt: text("delivered_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    uniqueIndex("context_notification_deliveries_event_subscription_idx").on(
      t.notificationEventId,
      t.pushSubscriptionId,
    ),
  ],
);

export const criticalAttentionCoverage = sqliteTable(
  "critical_attention_coverage",
  {
    memberId: integer("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    coverageKey: text("coverage_key").notNull(),
    notificationEventId: integer("notification_event_id")
      .notNull()
      .references(() => notificationEvents.id, { onDelete: "cascade" }),
    coveredAt: text("covered_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.coverageKey] }),
    index("critical_attention_coverage_event_idx").on(t.notificationEventId),
  ],
);

/**
 * Goals & interventions (feature spec: docs/goals-and-interventions.md §4).
 *
 * A goal is a long-horizon intention. It is deliberately NOT a `work_items`
 * role and there is no `goal_id` on `work_items` and no join table — the
 * goal↔activity relevance is inferred semantically, not stored (§2, §4).
 * Interventions are time-boxed behavioral experiments belonging to one goal;
 * each assessment is an append-only history row so a goal reads as an arc.
 *
 * Stored lifecycle `status` is only `active | concluded`. The user-facing
 * `running / finished / reviewed` progression is derived at read time from
 * `revisitDate` and whether an assessment row exists — never stored, no cron
 * (§4, §5).
 */
export const goals = sqliteTable("goals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  revision: integer("revision").notNull().default(1),
  ownerMemberId: integer("owner_member_id").references(() => members.id, {
    onDelete: "set null",
  }),
  // personal | work. A goal is always owner-scoped per-user (never
  // household-shared in v1, §3); `area` is decoupled from ownership and only
  // decides where the Heute focus strip appears — personal-area goals in the
  // owner's personal Heute, work-area goals in their work Heute, and neither in
  // the shared household overview (§6).
  area: text("area", { enum: ["personal", "work"] })
    .notNull()
    .default("personal"),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  status: text("status", { enum: ["active", "concluded"] })
    .notNull()
    .default("active"),
  concludedAt: text("concluded_at"),
  createdByMemberId: integer("created_by_member_id").references(
    () => members.id,
    { onDelete: "set null" },
  ),
  createdAt: text("created_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
});

export const interventions = sqliteTable(
  "interventions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    revision: integer("revision").notNull().default(1),
    goalId: integer("goal_id")
      .notNull()
      .references(() => goals.id, { onDelete: "cascade" }),
    type: text("type", {
      enum: [
        "frequency_habit",
        "obstacle_removal",
        "commitment_stake",
        "exploration_step",
        "composition_ratio",
      ],
    }).notNull(),
    // One-line behavioral commitment (if-then phrased, §7.1).
    commitment: text("commitment").notNull(),
    rationale: text("rationale").notNull().default(""),
    startDate: text("start_date").notNull(),
    // End of the period = end of the digest window passed to the assess pass;
    // drives Today surfacing. Strict YYYY-MM-DD.
    revisitDate: text("revisit_date").notNull(),
    reviewWindowStart: text("review_window_start"),
    reminderEnabled: integer("reminder_enabled", { mode: "boolean" }).notNull().default(true),
    status: text("status", { enum: ["active", "concluded"] })
      .notNull()
      .default("active"),
    concludedAt: text("concluded_at"),
    // Loose, optional pointer to a single recurring/check-in task created by
    // this intervention (frequency types only, §8). NOT the per-task goal
    // link §2 forbids; set null if that task is deleted.
    backingTaskId: integer("backing_task_id").references(() => workItems.id, {
      onDelete: "set null",
    }),
    source: text("source", { enum: ["coach", "manual"] }).notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
    updatedAt: text("updated_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [index("interventions_goal_idx").on(t.goalId)],
);

export const interventionAssessments = sqliteTable(
  "intervention_assessments",
  {
    countedObservationIdsJson: text("counted_observation_ids_json").notNull().default("[]"),
    reviewKey: text("review_key"),
    decision: text("decision", { enum: ["continue", "adjust", "stop"] }),
    benefit: text("benefit", { enum: ["helped", "not_helped", "uncertain"] }),
    obstacle: text("obstacle").notNull().default(""),
    evidence: text("evidence", { mode: "json" }).$type<import("@machbar/shared").InterventionEvidence | null>(),
    id: integer("id").primaryKey({ autoIncrement: true }),
    interventionId: integer("intervention_id")
      .notNull()
      .references(() => interventions.id, { onDelete: "cascade" }),
    assessedAt: text("assessed_at").notNull(),
    // Qualitative band, never a numeric %.
    band: text("band", {
      enum: [
        "no_evidence",
        "attempted_partial",
        "mostly_achieved",
        "achieved",
        "exceeded",
      ],
    }).notNull(),
    // The after-action review: what was counted, what was inferred, caveats.
    rationaleMd: text("rationale_md").notNull(),
    digestWindowStart: text("digest_window_start").notNull(),
    digestWindowEnd: text("digest_window_end").notNull(),
    // JSON array of work-item ids the coach deemed relevant, shown for
    // sanity-checking.
    countedItemIdsJson: text("counted_item_ids_json").notNull(),
    source: text("source", { enum: ["coach", "manual"] }).notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    index("intervention_assessments_intervention_idx").on(t.interventionId),
    uniqueIndex("intervention_review_key_idx").on(t.interventionId, t.reviewKey),
  ],
);

/** Immutable prospective plan snapshots: old observations retain their meaning. */
export const interventionObservationPlans = sqliteTable("intervention_observation_plans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  interventionId: integer("intervention_id").notNull().references(() => interventions.id, { onDelete: "cascade" }),
  effectiveFrom: text("effective_from").notNull(), timezone: text("timezone").notNull(),
  commitment: text("commitment").notNull(),
  plan: text("plan", { mode: "json" }).$type<import("@machbar/shared").ObservationPlan>().notNull(),
  createdAt: text("created_at").notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
}, (t) => [uniqueIndex("observation_plan_effective_idx").on(t.interventionId, t.effectiveFrom)]);
export const interventionObservations = sqliteTable("intervention_observations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  interventionId: integer("intervention_id").notNull().references(() => interventions.id, { onDelete: "cascade" }),
  planVersionId: integer("plan_version_id").notNull().references(() => interventionObservationPlans.id),
  revision: integer("revision").notNull().default(1), referenceDate: text("reference_date").notNull(),
  submittedAt: text("submitted_at").notNull(), updatedAt: text("updated_at").notNull(),
  answer: text("answer", { enum: ["met", "not_met", "unknown", "no_opportunity"] }).notNull(),
  notes: text("notes").notNull().default(""),
}, (t) => [uniqueIndex("observation_reference_idx").on(t.interventionId, t.referenceDate)]);

export const interventionTasks = sqliteTable("intervention_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  interventionId: integer("intervention_id").notNull().references(() => interventions.id, { onDelete: "cascade" }),
  key: text("task_key").notNull(),
  taskId: integer("task_id").references(() => workItems.id, { onDelete: "set null" }),
  originalTaskId: integer("original_task_id").notNull(), title: text("title").notNull(),
  input: text("input", { mode: "json" }).$type<import("@machbar/shared").InterventionTaskPlan>().notNull(),
  createdAt: text("created_at").notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
}, (t) => [uniqueIndex("intervention_task_key_idx").on(t.interventionId, t.key)]);

/** Durable, actor-scoped receipts for ordinary task/project creation retries. */
export const creationReceipts = sqliteTable("creation_receipts", {
  requestKey: text("request_key").notNull(),
  route: text("route").notNull(),
  viewerKey: text("viewer_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  workItemId: integer("work_item_id").references(() => workItems.id, { onDelete: "set null" }),
}, table => [primaryKey({ columns: [table.requestKey, table.route, table.viewerKey] })]);
