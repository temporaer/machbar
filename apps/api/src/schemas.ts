import { z } from "zod";
import {
  CLEANUP_TEXT_LIMITS,
  cleanupConfidences,
  cleanupInferredFlows,
  cleanupInferredWorkTypes,
  cleanupProposalKinds,
  cleanupResolutionSurfaces,
  cleanupSuggestedShapes,
  intakeDraftIssues,
  intakePlanIssues,
  inheritanceModes,
  pushNotificationPreferenceKinds,
  pushLocales,
  projectStatuses,
  tagGroupingModes,
  tagKinds,
  taskKinds,
  taskSizes,
  taskStatuses,
  workItemScopes,
  goalAreas,
  interventionTypes,
  assessmentBands,
  isoCalendarDateSchema,
  isoDateTimeSchema,
  taskRemindersSchema,
} from "@machbar/shared";
import type { IntakeDraft, IntakePlan } from "@machbar/shared";

const isoDate = isoCalendarDateSchema;
const isoDateTime = isoDateTimeSchema;
const queryBoolean = z
  .union([z.boolean(), z.enum(["true", "false"])])
  .transform((value) => value === true || value === "true");

export function isValidIanaTimezone(value: string): boolean {
  try {
    // Throws a RangeError for an unrecognized IANA zone name.
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const deadlineRelativeReminderSchema = z.object({
  daysBefore: z.number().int().min(0),
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must use HH:mm format."),
  timezone: z
    .string()
    .min(1)
    .refine(isValidIanaTimezone, "Timezone must be a valid IANA zone name."),
});

const managedDeadlineReminderSchema = deadlineRelativeReminderSchema.extend({
  key: z.string().min(1),
});

const managedDeadlineRemindersSchema = z
  .array(managedDeadlineReminderSchema)
  .superRefine((reminders, context) => {
    const keys = new Set<string>();
    for (const reminder of reminders) {
      if (keys.has(reminder.key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Managed reminder keys must be unique.",
        });
      }
      keys.add(reminder.key);
    }
  });

export const homeAssistantSyncTaskSchema = z
  .object({
    sourceKey: z.string().min(1),
    occurrenceKey: z.string().trim().min(1).max(128).optional(),
    relevant: z.boolean(),
    title: z.string().min(1).optional(),
    person: z.string().min(1).nullable().optional(),
    scheduledDate: isoDate.nullable().optional(),
    dueDate: isoDate.nullable().optional(),
    revisitAt: isoDateTime.nullable().optional(),
    notes: z.string().nullable().optional(),
    reactivateCompleted: z.boolean().optional(),
    overwriteNotes: z.boolean().optional(),
    deadlineReminder: deadlineRelativeReminderSchema.nullable().optional(),
    deadlineReminders: managedDeadlineRemindersSchema.nullable().optional(),
    priority: z.number().int().min(1).max(5).nullable().optional(),
    size: z.enum(taskSizes).nullable().optional(),
  })
  .superRefine((input, context) => {
    if (input.occurrenceKey !== undefined && (!input.relevant || !input.title?.trim() || !input.scheduledDate || input.reactivateCompleted === true)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["occurrenceKey"], message: "Routine occurrences require a title, relevant=true, scheduledDate and no reactivation." });
    }
    if (input.deadlineReminder !== undefined && input.deadlineReminders !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deadlineReminders"],
        message: "Use either deadlineReminder or deadlineReminders, not both.",
      });
    }
  });

export const createProjectSchema = z.object({
  title: z.string().min(1, "Project title must not be empty."),
  notes: z.string().optional(),
  parentId: z.number().int().nullable().optional(),
  status: z.enum(projectStatuses).optional(),
  ownerMemberId: z.number().int().nullable().optional(),
  scope: z.enum(workItemScopes).optional(),
  dueDate: isoDate.nullable().optional(),
  revisitAt: isoDateTime.nullable().optional(),
  tagIds: z.array(z.number().int()).optional(),
  contextIds: z.array(z.number().int().positive()).optional(),
});

export const updateProjectSchema = z.object({
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  discussionRequested: z.boolean().optional(),
  ownerMemberId: z.number().int().nullable().optional(),
  scope: z.enum(workItemScopes).optional(),
  dueDate: isoDate.nullable().optional(),
  revisitAt: isoDateTime.nullable().optional(),
  position: z.number().int().optional(),
  tagIds: z.array(z.number().int()).optional(),
  contextIds: z.array(z.number().int().positive()).optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const appendNotesSchema = z.object({
  content: z.string(),
});

export const activateProjectSchema = z.object({
  ownerMemberId: z.number().int().nullable().optional(),
  expectedRevision: z.number().int().positive().optional(),
  nextActionTitle: z.string().trim().min(1).optional(),
});

export const projectLifecycleSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});

export const returnProjectToBacklogSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
  revisitAt: isoDateTime.nullable().optional(),
});

export const acknowledgeReviewSchema = projectLifecycleSchema;

export const createCleanupRoundSchema = z.object({
  scope: z.enum(workItemScopes).optional(),
}).strict();

const cleanupActionText = z.string().trim().min(1);
const cleanupActionTitle = z.string().trim().min(1);

/** Narrow, explicit Klärungsrunde micro-flow payloads (no generic AI apply). */
export const cleanupRenameActionSchema = z.object({
  title: cleanupActionTitle,
  expectedRevision: z.number().int().positive().optional(),
}).strict();

export const cleanupCreateTaskActionSchema = z.object({
  title: cleanupActionTitle,
  purpose: z.enum(["decision", "firstSlice", "followup"]),
}).strict();

export const cleanupAddDoneWhenActionSchema = z.object({
  text: cleanupActionText,
}).strict();

export const cleanupClarifyAdminActionSchema = z.object({
  title: z.string().trim().optional(),
  notes: z.string().trim().optional(),
  expectedRevision: z.number().int().positive().optional(),
}).strict();

const nullableCleanupText = (max: number) => z.string().min(1).max(max).nullable();

/**
 * Structural contract for one AI triage entry. Boundary normalization
 * (trimming, truncation, textual nulls) happens before this schema in
 * `apps/api/src/cleanupRound/validate.ts`; target membership is checked
 * there against the sampled items.
 */
export const cleanupTriageResultSchema = z.object({
  targetType: z.enum(["task", "project"]),
  targetId: z.number().int().positive(),
  proposal: z.enum(cleanupProposalKinds),
  resolutionSurface: z.enum(cleanupResolutionSurfaces),
  inferredWorkType: z.enum(cleanupInferredWorkTypes),
  inferredFlow: z.enum(cleanupInferredFlows),
  confidence: z.enum(cleanupConfidences),
  reason: z.string().min(1).max(CLEANUP_TEXT_LIMITS.reason),
  question: z.string().min(1).max(CLEANUP_TEXT_LIMITS.question),
  suggestedDefault: nullableCleanupText(CLEANUP_TEXT_LIMITS.suggestedDefault),
  suggestedTitle: nullableCleanupText(CLEANUP_TEXT_LIMITS.suggestedTitle),
  suggestedShape: z.enum(cleanupSuggestedShapes).nullable(),
}).strict();

export const addCriterionSchema = z.object({
  text: z.string().min(1, "Acceptance criterion text must not be empty."),
});

export const updateCriterionSchema = z.object({
  text: z.string().min(1, "Acceptance criterion text must not be empty."),
});

export const checkCriterionSchema = z.object({
  checked: z.boolean(),
});

export const reorderCriteriaSchema = z.object({
  orderedCriterionIds: z.array(z.number().int()).min(1),
});

// Only the current business-hours preset is writable; the stored weekly shape
// can support future split windows without another migration.
export const availabilityRuleSchema = z.object({
  kind: z.literal("weekly"),
  match: z.enum(["inside", "outside"]),
  windows: z.tuple([z.object({
    weekdays: z.tuple([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
    start: z.literal("09:00"),
    end: z.literal("17:00"),
  }).strict()]),
}).strict();

const sepaTransferSchema = z.object({
  recipient: z.string(),
  iban: z.string(),
  bic: z.string().optional(),
  amountCents: z.number().int(),
  remittance: z.string().optional(),
}).strict();

export const createTaskSchema = z.object({
  projectId: z.number().int().nullable().optional(),
  parentTaskId: z.number().int().nullable().optional(),
  expectedParentProjectId: z.number().int().positive().optional(),
  title: z.string().min(1, "Task title must not be empty."),
  notes: z.string().optional(),
  kind: z.enum(taskKinds).optional(),
  sepaTransfer: sepaTransferSchema.nullable().optional(),
  status: z.enum(taskStatuses).optional(),
  needsClarification: z.boolean().optional(),
  ownerMemberId: z.number().int().nullable().optional(),
  ownerInheritanceMode: z.enum(inheritanceModes).optional(),
  contextInheritanceMode: z.enum(inheritanceModes).optional(),
  createdByMemberId: z.number().int().nullable().optional(),
  /** Only meaningful for a root task (no parent/project); a child/
   * successor always inherits its parent's scope regardless. */
  scope: z.enum(workItemScopes).optional(),
  dueDate: isoDate.nullable().optional(),
  scheduledDate: isoDate.nullable().optional(),
  revisitAt: isoDateTime.nullable().optional(),
  availabilityRule: availabilityRuleSchema.nullable().optional(),
  priority: z.number().int().nullable().optional(),
  size: z.enum(taskSizes).nullable().optional(),
  repeatAfterDays: z.number().int().min(1).nullable().optional(),
  allowedDeviationDays: z.number().int().min(0).nullable().optional(),
  reminders: taskRemindersSchema.optional(),
  tagIds: z.array(z.number().int()).optional(),
  contextIds: z.array(z.number().int().positive()).optional(),
});

export const createChildTaskSchema = createTaskSchema.omit({
  projectId: true,
  parentTaskId: true,
  expectedParentProjectId: true,
});

export const taskStepBatchSchema = z.object({
  steps: z.array(z.object({
    title: z.string().trim().min(1),
    dueDate: isoDate.nullable().optional(),
    scheduledDate: isoDate.nullable().optional(),
  }).strict()).min(1).max(30),
  expectedRevision: z.number().int().positive(),
  convertParentToProject: z.boolean().optional(),
}).strict();

export const updateTaskSchema = z.object({
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  sepaTransfer: sepaTransferSchema.nullable().optional(),
  status: z.enum(taskStatuses).optional(),
  needsClarification: z.boolean().optional(),
  discussionRequested: z.boolean().optional(),
  ownerMemberId: z.number().int().nullable().optional(),
  ownerInheritanceMode: z.enum(inheritanceModes).optional(),
  contextInheritanceMode: z.enum(inheritanceModes).optional(),
  scope: z.enum(workItemScopes).optional(),
  dueDate: isoDate.nullable().optional(),
  scheduledDate: isoDate.nullable().optional(),
  revisitAt: isoDateTime.nullable().optional(),
  availabilityRule: availabilityRuleSchema.nullable().optional(),
  externalWait: z
    .object({
      waitingFor: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  priority: z.number().int().nullable().optional(),
  size: z.enum(taskSizes).nullable().optional(),
  repeatAfterDays: z.number().int().min(1).nullable().optional(),
  allowedDeviationDays: z.number().int().min(0).nullable().optional(),
  reminders: taskRemindersSchema.optional(),
  additionalNextAction: z.boolean().optional(),
  tagIds: z.array(z.number().int()).optional(),
  excludedTagIds: z.array(z.number().int()).optional(),
  contextIds: z.array(z.number().int().positive()).optional(),
  expectedRevision: z.number().int().positive().optional(),
  completedOn: isoDate.optional(),
});

export const deferTaskClarificationSchema = z.object({
  clarificationRevisitDate: isoDate,
  expectedRevision: z.number().int().positive(),
});

export const transitionTaskStatusSchema = z.object({
  status: z.enum(taskStatuses),
  completedOn: isoDate.optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const convertTaskToStorySchema = z.object({
  status: z.enum(["active", "backlog"]),
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  preservedStepTitle: z.string().trim().min(1).optional(),
  dependencyMappings: z.array(z.object({
    dependencyId: z.number().int().positive(),
    targetTaskId: z.number().int().positive(),
    sourceEndpoint: z.enum(["task", "dependsOnTask"]),
  }).strict()).default([]),
  expectedDescendantRevisions: z.array(z.object({
    taskId: z.number().int().positive(),
    revision: z.number().int().positive(),
  }).strict()).optional(),
  expectedHierarchyRevisions: z.array(z.object({ id: z.number().int().positive(), revision: z.number().int().positive() }).strict()).optional(),
  expectedRevision: z.number().int().positive().optional(),
}).strict();

export const convertStoryToTaskSchema = z.object({
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  expectedHierarchyRevisions: z.array(z.object({ id: z.number().int().positive(), revision: z.number().int().positive() }).strict()).optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const completeTaskSchema = z.object({
  descendantsPolicy: z
    .enum(["leave_open", "complete_children", "cancel_children"])
    .optional(),
  completedOn: isoDate.optional(),
  expectedRevision: z.number().int().positive().optional(),
  criteriaToCheck: z.array(z.number().int().positive()).optional(),
});

export const completeProjectSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
  criteriaToCheck: z.array(z.number().int().positive()).optional(),
  expectedTaskRevisions: z.array(z.object({ taskId: z.number().int().positive(), revision: z.number().int().positive() }).strict()).optional(),
  descendantResolutions: z.array(z.object({
    taskId: z.number().int().positive(),
    action: z.enum(["cancel", "move_to_inbox"]),
    expectedRevision: z.number().int().positive(),
  }).strict()).optional(),
});

export const cancelTaskSchema = z.object({
  descendantsPolicy: z
    .enum(["leave_open", "complete_children", "cancel_children"])
    .optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const taskLifecycleSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});

export const moveTaskSchema = z.object({
  parentTaskId: z.number().int().nullable().optional(),
  projectId: z.number().int().nullable().optional(),
  position: z.number().int().min(0).optional(),
  expectedRevision: z.number().int().positive(),
});

export const dependencySchema = z.object({
  dependsOnTaskId: z.number().int(),
  expectedRevision: z.number().int().positive().optional(),
});

export const upsertExternalWaitSchema = z.object({
  waitingFor: z.string().nullable().optional(),
  revisitAt: isoDateTime.nullable().optional(),
  /** @deprecated Compatibility for older clients; normalized by the route. */
  revisitDate: isoDate.nullable().optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const resolveExternalWaitSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});

const externalWaitFollowUpBaseSchema = z.object({
  content: z.string().trim().min(1),
  expectedRevision: z.number().int().positive().optional(),
});

export const externalWaitFollowUpSchema = z.discriminatedUnion("action", [
  externalWaitFollowUpBaseSchema.extend({
    action: z.literal("resolve"),
  }),
  externalWaitFollowUpBaseSchema.extend({
    action: z.literal("continue"),
    waitingFor: z.string().nullable().optional(),
    revisitAt: isoDateTime.nullable().optional(),
    /** @deprecated Compatibility for older clients; normalized by the route. */
    revisitDate: isoDate.nullable().optional(),
  }),
]);

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url(),
  p256dh: z.string().min(1),
  auth: z.string().min(1),
  locale: z.enum(pushLocales),
  timezone: z.string().min(1).max(255).nullable().optional(),
});

export const pushSubscriptionRemovalSchema = z.object({
  endpoint: z.string().url(),
});

export const pushContextValiditySchema = z.object({
  recipientMemberId: z.number().int().positive().safe(),
  endpoint: z.string().url().max(4096),
  p256dh: z.string().min(1).max(1024),
  auth: z.string().min(1).max(1024),
  episodes: z.array(z.object({
    id: z.number().int().positive().safe(),
    taskId: z.number().int().positive().safe(),
  }).strict()).max(100).refine(
    (episodes) => new Set(episodes.map((episode) => episode.id)).size === episodes.length,
  ),
}).strict();

export const pushNotificationPreferencesSchema = z.object(
  Object.fromEntries(
    pushNotificationPreferenceKinds.map((kind) => [kind, z.boolean()]),
  ) as Record<(typeof pushNotificationPreferenceKinds)[number], z.ZodBoolean>,
);

export const tagRefSchema = z.object({
  tagId: z.number().int(),
});

export const createTagSchema = z.object({
  name: z.string().min(1, "Tag name must not be empty."),
  kind: z.enum(tagKinds).optional(),
});

export const updateTagSchema = z.object({
  name: z.string().min(1, "Tag name must not be empty.").optional(),
  kind: z.enum(tagKinds).optional(),
  groupingMode: z.enum(tagGroupingModes).optional(),
  sortPosition: z.number().int().nullable().optional(),
});

export const homeAssistantPairSchema = z.object({
  pairingCode: z.string().min(1),
  protocolVersion: z.number().int(),
});

const homeAssistantIntakeSnapshotSchema = z
  .object({
    aiTask: z
      .object({
        entityId: z.string().trim().min(1).nullable(),
        state: z.enum(["ok", "not_configured", "missing", "no_generate_data"]),
        supportsAttachments: z.boolean(),
      })
      .strict(),
    calendar: z
      .object({
        entityId: z.string().trim().min(1).nullable(),
        state: z.enum(["ok", "not_configured", "missing", "not_writable"]),
      })
      .strict(),
  })
  .strict();

export const homeAssistantLegacySnapshotSchema = z
  .object({
    protocolVersion: z.literal(3),
    observedAt: isoDateTime,
    contexts: z.array(
      z
        .object({
          externalId: z.string().regex(/^zone\.[a-z0-9_]+$/).max(255),
          name: z.string().trim().min(1).max(255),
        })
        .strict(),
    ),
    people: z.array(
      z
        .object({
          externalId: z.string().regex(/^person\.[a-z0-9_]+$/).max(255),
          name: z.string().trim().min(1).max(255),
          state: z.enum(["known", "unknown"]),
          contexts: z.array(z.string().regex(/^zone\.[a-z0-9_]+$/).max(255)),
        })
        .strict(),
    ),
    intake: homeAssistantIntakeSnapshotSchema,
  })
  .strict()
  .superRefine((snapshot, refinement) => {
    const ensureUnique = (values: string[], path: (string | number)[]) => {
      if (new Set(values).size !== values.length) {
        refinement.addIssue({ code: "custom", message: "Snapshot IDs must be unique.", path });
      }
    };
    ensureUnique(snapshot.contexts.map(({ externalId }) => externalId), ["contexts"]);
    ensureUnique(snapshot.people.map(({ externalId }) => externalId), ["people"]);
    snapshot.people.forEach((person, index) =>
      ensureUnique(person.contexts, ["people", index, "contexts"]),
    );
  });

export const homeAssistantSnapshotSchema = z
  .object({
    protocolVersion: z.literal(4),
    observedAt: isoDateTime,
    allowTransitionNotifications: z.boolean(),
    contexts: z.array(
      z
        .object({
          externalId: z.string().regex(/^zone\.[a-z0-9_]+$/).max(255),
          name: z.string().trim().min(1).max(255),
          notifyOnAvailable: z.boolean(),
        })
        .strict(),
    ),
    people: z.array(
      z
        .object({
          externalId: z.string().regex(/^person\.[a-z0-9_]+$/).max(255),
          name: z.string().trim().min(1).max(255),
          state: z.enum(["known", "unknown"]),
          contexts: z.array(z.string().regex(/^zone\.[a-z0-9_]+$/).max(255)),
        })
        .strict(),
    ),
    booleanContexts: z.array(
      z
        .object({
          registrationId: z.string().uuid().transform((value) => value.toLowerCase()),
          name: z.string().trim().min(1).max(255),
          applicability: z.enum(["household", "person"]),
          personExternalId: z
            .string()
            .regex(/^person\.[a-z0-9_]+$/)
            .max(255)
            .nullable(),
          notifyOnAvailable: z.boolean(),
          active: z.boolean(),
          state: z.enum(["on", "off", "unknown"]),
          observedAt: isoDateTime,
        })
        .strict()
        .superRefine((context, refinement) => {
          if (
            (context.applicability === "household" &&
              context.personExternalId !== null) ||
            (context.applicability === "person" &&
              context.personExternalId === null)
          ) {
            refinement.addIssue({
              code: "custom",
              message: "Boolean context applicability does not match its person.",
            });
          }
          if (!context.active && context.state !== "unknown") {
            refinement.addIssue({
              code: "custom",
              message: "Retired boolean contexts must have unknown state.",
            });
          }
        }),
    ),
    intake: homeAssistantIntakeSnapshotSchema,
  })
  .strict()
  .superRefine((snapshot, refinement) => {
    const ensureUnique = (values: string[], path: (string | number)[]) => {
      if (new Set(values).size !== values.length) {
        refinement.addIssue({
          code: "custom",
          message: "Snapshot registrations and entity IDs must be unique.",
          path,
        });
      }
    };
    ensureUnique(snapshot.contexts.map(({ externalId }) => externalId), ["contexts"]);
    ensureUnique(snapshot.people.map(({ externalId }) => externalId), ["people"]);
    ensureUnique(
      snapshot.booleanContexts.map(({ registrationId }) => registrationId),
      ["booleanContexts"],
    );
    snapshot.people.forEach((person, index) =>
      ensureUnique(person.contexts, ["people", index, "contexts"]),
    );
  });

export const homeAssistantCalendarEventRefSchema = z.object({
  calendarEntityId: z.string().min(1),
  uid: z.string().min(1),
  recurrenceId: z.string().nullable(),
  summary: z.string(),
  start: z.string(),
  end: z.string(),
  correlationId: z.string().uuid(),
}).strict();

export const homeAssistantRequestCompletionSchema = z.discriminatedUnion("outcome", [
  z.object({
    leaseToken: z.string().min(1),
    outcome: z.literal("succeeded"),
    result: z.unknown(),
  }),
  z.object({
    leaseToken: z.string().min(1),
    outcome: z.literal("failed"),
    error: z.object({
      code: z.string().min(1),
      message: z.string().min(1),
      details: z.object({
        path: z.array(z.union([z.string(), z.number().int().nonnegative()])).optional(),
        expectedType: z.string().min(1).optional(),
        actualType: z.string().min(1).optional(),
        valuePreview: z.string().max(120).optional(),
        issues: z.array(z.object({
          path: z.array(z.union([z.string(), z.number().int().nonnegative()])),
          code: z.string().min(1),
          message: z.string().min(1),
        }).strict()).max(50).optional(),
      }).strict().optional(),
    }).strict(),
  }),
]);

const intakeShapeDateSchema = z.string().nullable();
const intakeShapeDateTimeSchema = z.string().nullable();
const intakeShapeReminderSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.number().int().positive().optional(),
    kind: z.literal("absolute"),
    at: z.string(),
  }),
  z.object({
    id: z.number().int().positive().optional(),
    kind: z.literal("deadline_relative"),
    daysBefore: z.number().int().nonnegative(),
    time: z.string(),
    timezone: z.string().min(1),
  }),
]);
const intakeCalendarEventSchema = z
  .object({
    key: z.string(),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(4000).nullable().optional(),
    location: z.string().max(300).nullable().optional(),
    allDay: z.boolean().optional(),
    startDate: intakeShapeDateSchema.optional(),
    endDate: intakeShapeDateSchema.optional(),
    startDateTime: intakeShapeDateTimeSchema.optional(),
    endDateTime: intakeShapeDateTimeSchema.optional(),
    relatedWorkKeys: z.array(z.string()).optional(),
  })
  .strip();
const intakeWorkItemSchema = z
  .object({
    key: z.string(),
    kind: z.enum(["action", "project", "reference"]),
    title: z.string().trim().min(1).max(200),
    notes: z.string().max(8000).nullable().optional(),
    parentKey: z.string().nullable().optional(),
    existingProjectId: z.number().int().positive().nullable().optional(),
    ownerName: z.string().nullable().optional(),
    dueDate: intakeShapeDateSchema.optional(),
    scheduledDate: intakeShapeDateSchema.optional(),
    revisitAt: intakeShapeDateTimeSchema.optional(),
    notBeforeDate: intakeShapeDateSchema.optional(),
    notBeforeAt: intakeShapeDateTimeSchema.optional(),
    reminders: z.array(intakeShapeReminderSchema).optional(),
    needsClarification: z.boolean().optional(),
    relatedCalendarKeys: z.array(z.string()).optional(),
  })
  .strip();
export const intakePlanStructureSchema = z
  .object({
    summary: z.string().max(1000),
    calendarEvents: z.array(intakeCalendarEventSchema).max(20),
    workItems: z.array(intakeWorkItemSchema).max(50),
    warnings: z.array(z.object({ message: z.string().trim().min(1).max(500) }).strip()).max(20),
  })
  .strip();

const intakeCalendarEventCanonicalSchema = intakeCalendarEventSchema.required().strict();
const intakeWorkItemCanonicalSchema = intakeWorkItemSchema
  .required()
  .extend({ revisitAt: intakeShapeDateTimeSchema.optional(), existingProjectId: z.number().int().positive().nullable().optional() })
  .strict();
const intakeWarningSchema = z.object({ message: z.string().trim().min(1).max(500) }).strict();

export const intakePlanSchema = z
  .object({
    summary: z.string().max(1000),
    calendarEvents: z.array(intakeCalendarEventCanonicalSchema).max(20),
    workItems: z.array(intakeWorkItemCanonicalSchema).max(50),
    warnings: z.array(intakeWarningSchema).max(20),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const item of intakePlanIssues(value as IntakePlan)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: item.path,
        message: item.message,
        params: { code: item.code },
      });
    }
  });

const intakeDraftCalendarEventSchema = intakeCalendarEventCanonicalSchema.extend({
  enabled: z.boolean(),
  durationAssumed: z.boolean(),
}).strict();
const intakeDraftWorkItemSchema = intakeWorkItemCanonicalSchema.omit({ ownerName: true }).extend({
  enabled: z.boolean(),
  ownerMemberId: z.number().int().positive().nullable(),
  existingProjectRevision: z.number().int().positive().nullable().optional(),
}).strict();
export const intakeDraftStructureSchema = z
  .object({
    existingProjectIndexComplete: z.boolean().optional(),
    summary: z.string().max(1000),
    calendarEvents: z.array(intakeDraftCalendarEventSchema).max(20),
    workItems: z.array(intakeDraftWorkItemSchema).max(50),
    warnings: z.array(intakeWarningSchema).max(20),
    retainSourceInPaperless: z.boolean(),
  })
  .strict();

export const intakeDraftSchema = intakeDraftStructureSchema
  .superRefine((value, ctx) => {
    const memberIds = value.workItems
      .map((item) => item.ownerMemberId)
      .filter((id): id is number => id !== null);
    for (const item of intakeDraftIssues(value as IntakeDraft, {
      memberIds,
      paperlessAvailable: true,
      hasFiles: true,
    })) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: item.path,
        message: item.message,
        params: { code: item.code },
      });
    }
  });

export const homeAssistantMappingSchema = z.object({
  memberId: z.number().int().positive().nullable(),
});

export const createMcpAgentSchema = z.object({
  name: z.string().trim().min(1).max(100),
  scope: z.enum(workItemScopes),
  credentialType: z.enum(["bearer", "pocket_id"]).optional(),
  issuerUrl: z.string().url().optional(),
  clientId: z.string().trim().min(1).max(255).optional(),
  canRead: z.boolean().optional(),
  canWrite: z.boolean().optional(),
}).superRefine((value, context) => {
  if (value.credentialType !== "pocket_id") return;
  for (const field of ["issuerUrl", "clientId", "canRead", "canWrite"] as const) {
    if (value[field] === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: "This field is required for a Pocket ID client mapping.",
      });
    }
  }
  if (value.canRead === false && value.canWrite === false) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["canRead"],
      message: "Select at least one operation permission.",
    });
  }
});

export const createMemberSchema = z.object({
  name: z.string().min(1, "Member name must not be empty."),
});

export const renameMemberSchema = z.object({
  name: z.string().min(1, "Member name must not be empty."),
});

export const searchQuerySchema = z.object({
  text: z.string().optional(),
  ownerId: z.coerce.number().int().optional(),
  projectId: z.coerce.number().int().optional(),
  tagIds: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(",")
            .map((s) => Number.parseInt(s.trim(), 10))
            .filter((n) => !Number.isNaN(n))
        : undefined,
    ),
  status: z.enum(taskStatuses).optional(),
  dueFrom: isoDate.optional(),
  dueTo: isoDate.optional(),
  scheduledFrom: isoDate.optional(),
  scheduledTo: isoDate.optional(),
  blocked: queryBoolean.optional(),
  externalWait: queryBoolean.optional(),
  includeTerminal: queryBoolean.optional(),
  compact: queryBoolean.optional(),
  kinds: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(",").map((s) => s.trim()) : undefined))
    .pipe(z.array(z.enum(taskKinds)).optional()),
});

export const activityQuerySchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  memberId: z.coerce.number().int().positive().optional(),
  actorId: z.coerce.number().int().positive().optional(),
  taskId: z.coerce.number().int().positive().optional(),
  projectId: z.coerce.number().int().positive().optional(),
});

export const moveProjectSchema = z.object({
  parentId: z.number().int().positive().nullable(),
  expectedRevision: z.number().int().positive(),
  expectedHierarchyRevisions: z.array(z.object({ id: z.number().int().positive(), revision: z.number().int().positive() }).strict()),
}).strict();

// --- Goals & interventions (docs/goals-and-interventions.md §9) -------------

export const createGoalSchema = z.object({
  title: z.string().min(1, "A goal needs a title."),
  notes: z.string().optional(),
  area: z.enum(goalAreas).optional(),
  ownerMemberId: z.number().int().positive().nullable().optional(),
});

export const updateGoalSchema = z.object({
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  area: z.enum(goalAreas).optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const goalLifecycleSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});

/** Explicit bounded observation plans, validated equally for manual and AI input. */
export const observationTargetSchema = z.object({
  successfulDays: z.number().int().min(1).max(7),
  window: z.enum(["calendar_week", "seven_days"]),
  anchorDate: isoDate.optional(),
}).strict().refine((v) => v.window !== "seven_days" || v.anchorDate !== undefined, {
  message: "A seven-day target requires an explicit anchor date.",
});
export const observationPlanSchema = z.union([
  z.object({ method: z.enum(["task_evidence", "reflection"]) }).strict(),
  z.object({
    method: z.literal("daily_report"), question: z.string().trim().min(1).max(500),
    reference: z.enum(["day", "night"]), reportDayOffset: z.union([z.literal(0), z.literal(1)]),
    availableAfter: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    opportunityBased: z.boolean(), target: observationTargetSchema.optional(),
  }).strict().refine((v) => v.reference !== "night" || v.reportDayOffset === 1, {
    message: "A night report is available the following day.",
  }),
]);
export const setObservationPlanSchema = z.object({
  plan: observationPlanSchema, expectedRevision: z.number().int().positive(),
});
export const recordObservationSchema = z.object({
  referenceDate: isoDate, answer: z.enum(["met", "not_met", "unknown", "no_opportunity"]),
  notes: z.string().max(2000).optional(), expectedRevision: z.number().int().nonnegative(),
});

export const startInterventionSchema = z.object({
  reminderEnabled: z.boolean().optional(),
  observationPlan: observationPlanSchema.optional(),
  type: z.enum(interventionTypes),
  commitment: z.string().min(1, "An intervention needs a commitment."),
  rationale: z.string().optional(),
  startDate: isoDate,
  revisitDate: isoDate,
});

export const adjustInterventionSchema = z.object({
  reminderEnabled: z.boolean().optional(),
  observationPlan: observationPlanSchema.optional(),
  type: z.enum(interventionTypes).optional(),
  commitment: z.string().min(1).optional(),
  rationale: z.string().optional(),
  startDate: isoDate.optional(),
  revisitDate: isoDate.optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const interventionLifecycleSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
  backingCleanup: z.enum(["keep", "stop"]).optional(),
});

/**
 * Back a frequency_habit intervention with a recurring check-in (§8). Cadence
 * defaults to a daily check-in; a title defaults to the commitment.
 */
export const interventionTaskPlanSchema = z.object({
  key: z.string().min(1).max(80), title: z.string().trim().min(1).max(500), notes: z.string().max(4000).optional(),
  scheduledDate: isoDate.optional(), dueDate: isoDate.optional(),
  repeatAfterDays: z.number().int().positive().optional(), allowedDeviationDays: z.number().int().nonnegative().optional(),
  reminders: taskRemindersSchema.optional(),
}).strict();
export const backInterventionSchema = z.object({
  tasks: z.array(interventionTaskPlanSchema).min(1).max(8).optional(),
  title: z.string().min(1).optional(),
  scheduledDate: isoDate.optional(),
  repeatAfterDays: z.number().int().positive().optional(),
  allowedDeviationDays: z.number().int().min(0).optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export const manualAssessmentSchema = z.object({
  reminderEnabled: z.boolean().optional(),
  countedObservationIds: z.array(z.number().int().positive()).optional(),
  reviewKey: z.string().min(1).max(100).optional(), decision: z.enum(["continue", "adjust", "stop"]).optional(),
  benefit: z.enum(["helped", "not_helped", "uncertain"]).optional(), obstacle: z.string().max(2000).optional(),
  expectedRevision: z.number().int().positive().optional(), nextRevisitDate: isoDate.optional(),
  backingCleanup: z.enum(["keep", "stop"]).optional(), observationPlan: observationPlanSchema.optional(), commitment: z.string().trim().min(1).optional(),
  band: z.enum(assessmentBands),
  rationaleMd: z.string().min(1, "An assessment needs a rationale."),
  countedItemIds: z.array(z.number().int().positive()).optional(),
  digestWindowStart: isoDate,
  digestWindowEnd: isoDate,
});

// --- Coach AI passes (proposal-not-applied, §7/§9) --------------------------

/** Accept a suggested intervention; all fields are optional user overrides. */
export const acceptSuggestionSchema = z.object({
  observationPlan: observationPlanSchema.optional(),
  tasks: z.array(interventionTaskPlanSchema).max(8).optional(),
  index: z.number().int().min(0).optional(),
  type: z.enum(interventionTypes).optional(),
  commitment: z.string().min(1).optional(),
  rationale: z.string().optional(),
  startDate: isoDate.optional(),
  revisitDate: isoDate.optional(),
});

/** Accept an assessment proposal; all fields are optional user overrides. */
export const acceptAssessmentSchema = manualAssessmentSchema.omit({ digestWindowStart: true, digestWindowEnd: true, reviewKey: true }).partial();
export const requestAssessmentSchema = z.object({
  locale: z.enum(["de", "en"]).optional(),
  benefit: z.enum(["helped", "not_helped", "uncertain"]).optional(), obstacle: z.string().max(2000).optional(),
}).strict();

export const requestGoalSuggestionSchema = z.object({
  locale: z.enum(["de", "en"]).optional(),
  clarificationRequestId: z.string().min(1).optional(), clarificationAnswer: z.string().trim().min(1).max(2000).optional(),
  retryRequestId: z.string().min(1).optional(),
}).strict().refine((v) => Boolean(v.clarificationRequestId) === Boolean(v.clarificationAnswer), { message: "A clarification answer needs its source question request." });
