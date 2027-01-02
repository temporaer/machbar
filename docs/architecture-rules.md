# Architecture rules

This is Machbar's normative architecture document. It defines stable contributor
rules and canonical implementation paths. For design details and product
internals, see [Architecture](architecture.md).

Read this document before significant behavioral changes. When implementation
and this document disagree, either fix the implementation or deliberately
update this document in the same pull request.

## Search before adding

Before introducing a component, hook, action, mutation helper, API endpoint,
domain command, picker, editor, gesture, or persistence abstraction, search for
the same conceptual operation.

Extend, reuse, or consolidate an existing implementation by default. A parallel
implementation requires a concrete explanation of why the canonical path
cannot express the required semantics.

## Editing contracts

Classify an interaction before implementing it.

### Atomic property

Selection commits immediately. Owner, driver, tags, dates, and other simple
metadata use this contract. Do not add an extra Save step around one selection.

### Authored content

Text a person composes uses explicit Edit, Save, and Cancel. Titles, notes, and
criterion text use this contract. Cancel must not persist a draft.

### Domain command

The command itself commits. Complete, cancel, reopen, activate, archive,
external-wait resolution, and hierarchy movement use this contract. A guard may
collect additional information only when required by domain semantics.

## State ownership and lifecycle

Every stateful interaction has one authoritative owner for its transitions and
lifetime. Identify that owner before adding shared state, contexts, reducers,
machines, or synchronization effects. Other components may observe or derive
state, but must not keep separately synchronized copies of the same authority;
derive values rather than storing them when possible.

Define how an interaction is created, replaced, cancelled, affected by route
navigation, retired when access or identity changes, and disposed. Delayed
callbacks must not change a retired interaction or its replacement. When
multiple owners need to coordinate, use semantic intents and explicit boundary
contracts rather than reciprocal effects that infer meaning from incidental
location keys, mount timing, or state snapshots.

Keep local ephemeral state local. Add a coordinator or state machine only for a
concrete protocol spanning owners, not as a default controller for ordinary UI
state. For example, the Router owns location and history, a workflow host owns
the active workflow, task detail owns which task is open, a planning interaction
owns its unsaved draft, and the server owns persisted task values. These
authorities may coordinate through explicit navigation, open-task, and planning
intents; a draft's save, discard, or stay outcome is explicit, and committed
values continue through the canonical mutation and read-invalidation paths.

## Version bumps

Every change intended to ship must bump the version of the root Machbar
application and each affected workspace package in its `package.json`, using
the matching `package-lock.json` metadata. Choose the smallest SemVer increment
that communicates the change: patch for compatible fixes, minor for
backward-compatible features, and major for breaking changes.

Any change to `custom_components/machbar/` must also bump its HACS version in
`custom_components/machbar/manifest.json`. Keep that version independently
SemVer-compliant; do not rely on the Machbar server version or commit SHA to
signal that Home Assistant must download an integration update. Changes to the
HA integration require the user to install the updated component and restart
Home Assistant before the new Python code is loaded. Bump only packages
affected by the shipped change.

## Mutation architecture

One domain operation has one canonical mutation path.

Different UI contexts may use different presentation and navigation.
They must not independently implement the same domain
mutation, revision handling, conflict behavior, or refresh policy.

Presentation components call domain actions or commands. Those actions call API
transport:

```text
pages / components
        |
        v
domain actions / commands
        |
        v
API transport
```

Presentation-only wrappers may differ when they do not duplicate mutation
semantics. `useItemMutations` supplies pending/error handling and successful-write
invalidation. Do not retain optimistic or confirmed DTO overlays, timed row
holds, or interaction leases.

### Read invalidation

`refresh.tsx` owns invalidation transport and a scope-local Query client.
`useAsync.ts` is the localized presentation facade over native `useQuery`, not
another read runner or value store. Its keys identify each mounted read and its
logical dependencies; responses are whole view/endpoint results, not a normalized
client graph. Unmounted reads are not retained for navigation reuse.

Successful writes cancel pre-write reads before invalidating and refetching
active queries. A closed consumer still invalidates its captured refresh scope;
identity retirement must not redirect that invalidation to the replacement
identity. Mutation DTOs do not patch other cached projections. Other views
may briefly show their previous result while refetching. External events use the
existing bounded leading/trailing cadence; an initial read may finish followed
by one shared trailing revalidation, so repeated events cannot starve loading.
`queryClient.ts` contains this native cancellation/invalidation integration.
Do not add per-component throttles, revision floors, publication traversals or
confirmed-result maps.

Side-effecting read fetchers must qualify callbacks with the native cancellation
signal supplied by `useAsync`. Filtering returned values alone cannot stop a
canceled transport's later denial from discarding a current editor.

Ordinary network/server errors preserve usable data and authored drafts with
visible retry feedback. Access-denied/missing reads (401/403/404) remove cached
content. Access loss ends the focused workflow; reopening starts a fresh
decision. A stale compound command never auto-retries: refresh its prerequisites
and require explicit reconfirmation. There is no cross-read activation authority
or draft-restoration protocol after access revocation.

The production read/action/workflow subtree is remounted when the effective
actor or authentication state changes. Its Query client, pending/error state and
editors cannot carry values or delayed callbacks into another identity.
Authentication/member bootstrap and independent explicit polling retain their
existing owners; this is not a claim that every imperative GET is cached.
Query retries, focus/reconnect refetch and offline queuing are disabled; the
existing transport and explicit retries own those triggers.

### Task mutations

`taskMutations.ts` owns pure revision-safe task metadata execution and owner
assignment semantics. `useTaskActions.ts` owns server-confirmed task
lifecycle commands, external-wait commands, and Review
acknowledgement.

The optional Review planning tools also call the pure task
mutation functions. They must not reproduce the raw
`api.updateTask` contract.

### Project mutations

`useProjectActions.ts` owns project metadata updates and lifecycle commands,
including Review acknowledgement and revision handling. Successful commands
invalidate reads; no client projection predicts legal lifecycle actions.
Presentation code must not reproduce those raw API calls.

`SharePage` presents conflicts but has no raw mutation exception.
`appendSharedNotes` uses the append endpoints or `taskMutations.updateTask`
with the confirmed target revision for an atomic calendar deadline and notes.

### Task hierarchy

`POST /api/tasks/:id/move` is the sole task-move mutation. Reorder, indent,
outdent, reparent, and cross-project movement are destination calculations, not
separate backend commands.

`taskTreeMove.ts` owns pure geometry and tree projection.
`useOutlineOrganize.tsx` owns drag/keyboard destination calculation and pending
feedback; `MoveTaskSheet.tsx` owns explicit destination selection.
Both execute through `useTaskActions.move`, sharing the same task-ID concurrency gate and invalidation
as other task commands. Row errors and dismissal use that same action owner,
not a second outline error map. Only that canonical action calls `api.moveTask`.

`treeRepo.getDirectChildren` is the canonical mixed-role sibling query for
creation, successor insertion, reindexing and project moves. Task moves normalize
both direct-parent groups; every sibling whose position changes gets a revision
increment, while the moved task keeps its single revision increment.

Do not add another direct transport caller for moves.

`POST /api/projects/:id/move` extends `structuralMoves.ts` for atomic project
reparenting to a project or top level. `story.move` routes through
`ProjectWorkflowHost` to `MoveProjectSheet`, reusing `DestinationPicker`. The
hierarchy snapshot covers the source subtree,
source ancestors and destination ancestors. The move only appends the moved
root in its destination; existing siblings need no writes.

### Dependency direction

Pure domain semantics live in React-free modules. A non-hook `.ts` helper under
`apps/web/src/lib` must not import from a `use*.ts` or `use*.tsx` module.
Move shared semantics out of the hook instead.

Presentation may import hooks, their providers, constants, and types. It must
import lower-case domain helpers from React-free modules rather than from hook
modules. Hooks may compose other hooks. Tests may import hooks to exercise
behavior.

### Focused workflows

One intent has one semantic command, and one semantic command has one focused
workflow. A rail, keyboard shortcut, Review repair, post-capture rail, and a
clicked value in a detail view are five ways to dispatch the same command, not
five places to decide what that command does.

Surfaces dispatch; they do not choose sheets. Only `TaskWorkflowHost` and
`ProjectWorkflowHost` import a focused workflow sheet, and only
`useWorkItemCommands()` may call `taskWorkflow.open`, `projectWorkflow.open`,
or `taskDetail.open`. State-sensitive resolution belongs there too: `task.waitingLifecycle` opens the
shared planning workflow with the waiting card targeted, and whether
`story.complete` must first show unmet acceptance criteria, is decided once.

`task.open` is the only command whose intent *is* opening task details. No
other command may open the detail sheet to focus a field; the narrow
`InboxPage` clarification queue is the documented exception. Accordingly
`TaskDetailFocusField` covers only what lives *in* the detail — `title`,
`notes`, `attachment`, `dependencies` — and never a scalar property that a
focused workflow owns.

Choosing and applying are separate commands where the choice itself is a
surface: `task.lifecycle` opens the status chooser, `task.setStatus` applies a
chosen status and resolves centrally which lifecycle mutation that requires
(complete, cancel, reopen, clarify, or a direct transition).

Rows keep only genuinely row-specific behavior: gesture mechanics, folding,
drag/outline manipulation and rail visibility. Lists regroup from fresh server
results immediately; open editors must not depend on retaining their source row.

`canonical-workflow-host` and `canonical-workflow-routing` in
`scripts/check-architecture.mjs` enforce this. Its exception map is empty:
no surface outside the two hosts renders a focused workflow. Never add to it.

## Canonical primitive registry

| Need | Canonical primitive or path |
|------|-----------------------------|
| Tree privacy | `treePrivacy.ts` owns the structural invariant. Use `assertTreePrivacy` inside the write transaction for structural and ownership changes, including inherited descendants. Never infer privacy from the stored task owner alone. `Graph.forMutation` applies viewer and credential visibility for lifecycle traversal; do not traverse through hidden nodes. |
| Child-policy prompt ownership | `useTaskActions` owns the decision and checks both its command eligibility and prompt owner. `ChildPolicyOwnerProvider` gives each task-detail and focused task-workflow opening one owner; closing or replacing it retires its decision and unresolved attempts. `InteractiveWorkItemView` composes one `ChildPolicyHost` across compiled outlines; it checks view eligibility, rendered membership, and the viewer-authorized command tree, retiring both held requests and prompts on the first observed mismatch. `TaskOutline` does not mount a competing prompt inside this host. |
| Filtered descendant lifecycle decisions | `useTaskActions` omits an unspecified descendants policy; only the matching server `descendants_policy_required` conflict opens the existing child-policy prompt. The continuation retains the captured task revision, immutable attempt identity, decision owner, and read capability; superseded conflicts cannot replace a newer decision, and retired attempts cannot publish after scope loss. Explicit policy selection performs one canonical write. Focused criteria completion retains its checked IDs through this continuation and closes only on a confirmed result. An explicitly selected `leave_open` remains explicit. |
| Mutation feedback and list placement | `useItemMutations` owns per-item pending/errors and duplicate-in-flight protection; optional pending messages end at write settlement and `onCommitted` runs before read settlement. Canonical actions await successful-write invalidation/read settlement (following superseding invalidations) before releasing their pending gate. A visible row checkbox may request a three-second delay for exactly one matching active source query; all other reads invalidate immediately, and any later refresh supersedes the delay. Refresh errors remain query errors, not failed writes. Query results supply values, membership and ordering. No optimistic DTOs, retained rows, placement snapshots or interaction leases. |
| View-scoped task-lifecycle feedback and command eligibility (#336/#337/#338/#367) | `useViewTaskCommandEligibility` owns the read/access-scoped capability; `ViewCompletionNotice` owns feedback registration, inline acknowledgement IDs, and notice lifetime. The view capability remains inactive until authoritative data is available, and `useTaskActions` checks it at canonical lifecycle mutation and child-policy resolution boundaries, including portalled prompts and keyboard dispatch. Failed reads retire pending decisions and disable that view's commands. Actions from guarded views capture the capability through task-detail/workflow handoffs; independent task-detail entry points may have no view capability, but their own task read must load before commands render and access denial closes the workflow. A null capability cannot resolve a decision captured under a non-null scope. Ambient action hooks capture feedback/eligibility once, so callers do not thread owner arguments. A rejected criteria completion keeps its local checks and reports why it did not commit. Ordinary refresh failure does not retire feedback while cached access remains valid. Matching access denial and identity/resource replacement retire the affected scope and late feedback; a successful reread establishes fresh tokens rather than reactivating retired ones. Overlapping views cannot steal one another's notice or retire one another's decisions. Today, Inbox, All, Discussion, Review, Waiting, and project outlines consume the primitive; nested split outlines inherit their initiating view. A row checkbox completion uses a temporary inline strike-through only when one source query can be identified; its completed row is inert during the best-effort hold, and it does not also show the floating success notice. Detail/workflow completion without an inline source and cancellation, reopening, and direct captured/actionable/someday transitions keep localized feedback. The floating accessible notice contains task ID/title, action, occurrence kind and expiry, not task data or placement. Clarification/deferral and ordinary edits do not use it. Query refresh controls row membership; failed reads expose retry and stale task rows stay inert. |
| Interactive compiled work-item view composition | `InteractiveWorkItemView` composes `ViewCompletionNotice`, one local `InteractionScopeProvider`, keyboard navigation registration, and one view-level child-policy prompt host. Read/access eligibility and completion feedback remain owned by `useViewTaskCommandEligibility` and `ViewCompletionNotice`; local row interaction remains scoped to the view. Callers supply the selected visible tasks and their viewer-authorized task projection. It is not authoritative evidence that hidden descendants do not exist: the canonical server command requires an explicit policy when needed. The host retires decisions when the target leaves the selection or its projected task revision/tree changes. Task-detail decisions keep their distinct per-opening owner. |
| AI intake plan contract and invariants | `packages/shared/src/intake.ts` (`IntakePlan`/`IntakeDraft`, `intakeCanonicalPlanning`, `intakePlanIssues`, `intakeDraftIssues`, `buildDraftFromPlan`) plus boundary normalization in `packages/shared/src/inputNormalization.ts` and Zod structural schemas in `apps/api/src/schemas.ts` |
| AI intake execution (jobs, prompt, apply) | `apps/api/src/intake/` (`jobs.ts`, `prompt.ts`, `apply.ts`, `storage.ts`, `cleanup.ts`), `apps/api/src/routes/intake.ts`, `apps/web/src/pages/IntakeReviewPage.tsx`, and `apps/web/src/lib/useStartIntake.ts`; Apply uses the domain create primitives |
| Ordinary intake existing-project destinations | `apps/api/src/intake/existingProjects.ts` filters the same-scope visible active/backlog index (complete serialized UTF-8 envelope ≤16 KiB, otherwise explicitly incomplete and empty), and validates review-bound revisions for all pending targets before effects and inside the work transaction. Only action roots carry `existingProjectId`; proposal descendants inherit it. Review reuses `DestinationPicker`; existing-destination creation uses canonical transactional task creation without activating backlog projects. Breakdown/refinement remain separate. |
| AI clarification and reviewed application | `task.refine`/`story.refine` open the shared `WorkClarificationSheet` through the canonical workflow hosts. It offers general improvement, next action and structure intents for tasks/projects, plus a task-only smaller-steps intent when `canBreakDownTask` allows it. Smaller steps reuse `/api/intake/task/:taskId`; typed existing-work changes use `/api/intake/refinement/:targetType/:targetId`. Both use the existing intake job, Home Assistant `intake_analyze` bridge, `/intake/:id` review route, and transactional canonical domain mutations. Typed planning uses shared date/reminder contracts and canonical task mutations. `update_wait` starts or updates the existing external wait; `resolve_wait` calls `resolveExternalWait` without completing the action. `cancel_task` calls `cancelTask` and requires an explicit reviewed descendants policy when open work is affected. Nested `create_child` steps use proposal-local keys, validate accepted parent references, and are created topologically inside the same transaction. A task→project conversion can include a reviewed `update_task` title/notes edit only; the API applies it to the converted project through `updateProject`, while shared selected-change validation rejects incompatible same-item operations and duplicate text-field writes before Apply. `WorkRefinementReview` summarizes proposed differences by default, retains local edits on failure, focuses visible errors, and keeps existing editors mounted behind per-change disclosures. Launch from task details hands off to the existing intake route while suspending the live detail context and queue for return; it does not create a second review/polling path. |
| Shared AI planning doctrine | `skills/DOCTRINE.md` is the versioned source; `scripts/generate-planning-guidance.mjs` generates `apps/api/src/aiWorkGuidance.ts` and each portable skill reference. Intake, breakdown, refinement, and cleanup compose it alongside `aiContext.ts`; HA-specific capability limits stay in those prompts. |
| Shared household AI context | `apps/api/src/aiContext.ts`, persisted in the singleton `household_ai_context` resource and rendered by both `apps/api/src/intake/prompt.ts` and `apps/api/src/cleanupRound/prompt.ts`; UI editing is `apps/web/src/pages/AiContextPage.tsx` |
| Curated activity digest | `apps/api/src/activity/digest.ts`, `apps/api/src/repo/activityRepo.ts`, `GET/POST /api/activity/digest`, and `apps/web/src/components/ActivityDigest.tsx`; deterministic net-change curation uses durable `member_activity_digest_state` cursors and never replaces the chronological Activity page |
| Historical reflection export | Existing `GET /api/reflection/briefing` and `ReflectionBriefing` are consumed by `apps/web/src/pages/ReflectionStartPage.tsx`; the pure `reflectionExport.ts` joins the separate localized coaching instruction and deterministic briefing, while `NativeShareButton` plus explicit clipboard and Markdown/text downloads provide user-triggered export. History wait classifications share `Graph.hasHealthyProjectProgressPath()` with Review and project health. Household scope is the default; private work requires explicit scope and consent. |
| AI Aufräumrunde contract (advisory semantic coaching) | `packages/shared/src/cleanupRound.ts` (closed proposal/surface vocabularies, `CleanupItemContext`, `CleanupRoundAiResponse`) plus `cleanupTriageResultSchema` in `apps/api/src/schemas.ts` |
| AI Aufräumrunde execution (sampling, prompt, validation, jobs) | `apps/api/src/cleanupRound/` (`sampler.ts`, `prompt.ts`, `validate.ts`, `jobs.ts`, and `actions.ts` for the narrow confirmed micro-flow actions that call the canonical domain functions and dismiss the card in one transaction), `apps/api/src/routes/cleanupRounds.ts`, `apps/web/src/pages/CleanupRoundPage.tsx`, the pure surface-to-action mapping in `apps/web/src/lib/cleanupRound.ts`, and `apps/web/src/components/CleanupRoundActionSheet.tsx` for explicit, user-confirmed micro-flows that call those action endpoints (never a generic mutation followed by a separate card dismissal); AI results never mutate work items by themselves, and only “Hinten anstellen” uses the review acknowledgement primitives |
| Home Assistant reverse request bridge | `apps/api/src/integrations/homeAssistantRequests.ts` and `custom_components/machbar/worker.py`; exactly `intake_analyze`, `cleanup_round_analyze`, `goal_suggest`, `goal_assess`, and `calendar_create`, not an RPC mechanism |
| Home Assistant AI Task and calendar adapters | `custom_components/machbar/intake.py`, `custom_components/machbar/cleanup_round.py`, `custom_components/machbar/goal_coach.py`, and `custom_components/machbar/calendar_bridge.py` |
| Work-item read/write visibility | `workItemVisibility.ts::workItemVisibleToViewer` is shared by viewer-aware `Graph.load` and `workItemShared.ts::assertWorkItemAccessible`; task/project route guards authorize existing source and destination IDs before any mutation. |
| Ordinary creation replay | `creationReceipt.ts::createWithReceipt` wraps the existing task/project creation in one SQLite transaction with an actor/route/key-scoped receipt. `api.ts::requestCreation` requires a caller-owned `CreationIntent`; retries reuse that intent, while independent forms/intents and successful subsequent creations get distinct keys. |
| Owner-only generated task privacy | `work_items.privacy_owner_member_id`, migration 0026 inheritance constraints, viewer-aware `Graph.load`, task/project HTTP pre-handler guards, activity snapshots and existing reflection/notification readers |
| Intervention observation plans and records | `interventionObservation.ts` shared contracts, `domain/interventionObservations.ts` canonical history, plan and report mutations; existing goals routes and MCP tools |
| Intervention review evidence and checkpoints | `domain/interventionEvidence.ts`, canonical `goals.ts::insertAssessment`, `InterventionEvidencePanel` (method-aware facts and citation selection), `ObservationPlanSummary` in `ObservationPlanEditor.tsx`, and `InterventionAssessSheet`; existing reflection evidence is reused |
| Goals journal and advisory goal coach | Manual and coach-authored writes share `apps/api/src/domain/goals.ts`, `apps/api/src/goals/coach.ts`, and `apps/web/src/lib/useGoalActions.ts`. `apps/web/src/lib/goalCoach.ts` owns bounded polling for the two proposal endpoints. `GoalsPage` and `InterventionAssessSheet` only review proposals; no intervention or assessment is written until the explicit accept action. |
| Calendar external references | `external_work_item_refs` and `apps/api/src/domain/externalWorkItemRefs.ts`; provenance only and distinct from `external_task_links` |
| Shared read ownership and invalidation | `refresh.tsx`, `queryClient.ts` and the `useAsync.ts` facade over TanStack Query; write invalidations cancel obsolete reads, external invalidations share trailing reads, access errors remove cached content, and side-effecting fetchers qualify callbacks with the native signal. |
| Server-confirmed item mutation | `apps/web/src/lib/useItemMutations.ts`; confirmed success invalidates the captured scope even after consumer unmount, while local callbacks/state remain lifetime-guarded |
| Responsibility handoffs | `apps/api/src/domain/responsibilityHandoffs.ts` and `/api/responsibility-handoffs` own participant-scoped offers, decisions, history, and stale-request reconciliation; task/project acceptance delegates to canonical mutations, and `responsibilityHandoffRepo.ts` retires offers transactionally when work ownership, revision, or lifecycle invalidates them. `useResponsibilityHandoffs` supplies the participant read to Today and the canonical task/project workflow hosts; withdrawal remains an explicit decision, while declined sender attention is acknowledged without deleting history. Overdue push uses the durable outbox batch and excludes stale or resolved requests. |
| Ordinary clarification and shared discussion nomination | Explicit `task.setClarification` (`requested: false`) acknowledgement delegates to `useTaskActions.clarify`, clearing the flag/revisit date and classifying captured work without demoting existing commitments; AI `task.refine` remains separate. Clarification uses `work_items.needs_clarification` independently from lifecycle status and a separate `work_items.clarification_revisit_date`; `POST /api/tasks/:id/clarification-revisit` defers only the clarification queue, while canonical agenda eligibility still uses execution commitments. Besprechen uses `work_items.discussion_requested`, canonical task/project updates, viewer-filtered `GET /api/discussion`, and `DiscussionPage` with the existing row components. Discussion nomination is edited in task/project details, not the intervention rail. Viewing or editing never acknowledges Review or clears either flag. |
| Pure task metadata semantics | `apps/web/src/lib/taskMutations.ts` |
| Task metadata and lifecycle actions | `apps/web/src/lib/useTaskActions.ts` |
| External-wait actions | `apps/web/src/lib/useTaskActions.ts` |
| Physical-context actions | `apps/web/src/lib/useTaskActions.ts` and `apps/web/src/lib/useProjectActions.ts` |
| Physical-context availability | `apps/api/src/integrations/homeAssistant.ts`, consumed through agenda/waiting projections |
| Home Assistant machine authentication | `apps/api/src/auth/routes.ts` route policy, including `/api/integrations/home-assistant/context`, `/tasks/sync`, `/requests/next`, `/requests/:id/complete`, and `/intake/:jobId/attachments/:attachmentId` |
| Home Assistant task reconciliation | `apps/api/src/domain/externalTaskSync.ts` and `POST /api/integrations/home-assistant/tasks/sync`; optional `occurrenceKey` uses durable `external_task_occurrences` receipts and `external_task_routine_members` membership and retains open work without reopening history. Canonical `roleConversion.ts` also attaches membership to the preserved action, so deleting its converted container with tasks retained cannot lose routine work. `GET` on the same route advertises capability to the paired HA client before any occurrence write. |
| MCP authentication and fixed scope | `apps/api/src/integrations/mcp.ts` owns named agent credentials and member-bound Pocket ID client mappings with permanent reservation ownership, and denies all Pocket ID client re-registration; `apps/api/src/integrations/mcpOAuth.ts` validates delegated and client-credentials access tokens, rejects historical replacement mappings carrying a persisted reset cutoff, intersects explicit operation scopes with the active local mapping, and the MCP hooks in `apps/api/src/auth/routes.ts` are the common boundary for pre-body authentication, trusted-proxy rate limiting, timeouts, and post-body credential revalidation |
| MCP tool authorization and audit | `apps/api/src/mcp/tools.ts` classifies each registered tool, filters discovery and enforces the same operation/scope policy on calls, and records mutation attribution without arguments; household AI context is household-read-only, and project discovery uses the viewer-filtered graph; note replacement uses canonical task/project updates, dependency edits use `taskCapabilities.ts`, and targeted project criteria use `acceptanceCriteria.ts` with transactional revision checks; tools must use existing domain/repository primitives and must not introduce parallel mutation semantics |
| Project next-action selection | `apps/api/src/repo/nextActionRepo.ts` and `Graph.selectedNextActionsFor()`; project progress uses `Graph.nextActionFor()`, while execution consumers use `Graph.nextActionCandidatesFor()`. The same projection exposes open-project facts through `Graph.taskContainsOpenProject` for Today and lifecycle guards, and unfinished action/project container facts through `Graph.taskContainsUnfinishedWork` plus their action descendants for shared project-progress checks, including standalone tasks. Terminal project subtrees are boundaries, not open work for the containing task. |
| Derived review diagnosis | `apps/api/src/domain/reviewItems.ts`; `Graph.hasHealthyProjectProgressPath()` applies the shared healthy-progress/container predicate to project diagnosis and transitive prerequisites, with one cycle-safe fixed point per Graph load snapshot reused across roots and Review. Time-dependent blocker and progress facts stay on the same `Graph.load` instant; load a new Graph to evaluate a later instant. |
| Review decisions | `apps/web/src/lib/useProjectActions.ts` and `apps/web/src/lib/useTaskActions.ts` |
| Agenda eligibility and available work selection | `apps/api/src/domain/agendaSelection.ts`; Today supplies `executionDate` and one refreshed instant for full execution eligibility. Its scheduled-date predicate is shared by execution suggestions, planned rows and ordinary reached revisits; a future plan suppresses reconsideration, not external-wait follow-ups or deadline attention. `agenda.ts` retains attention-root precedence. `compiledViewProjection.ts` filters embedded Today execution with that same predicate and promotes eligible deeper work through unavailable intermediates. Week/Waiting retain default projections. |
| Week planning projection | `apps/api/src/domain/weekAgenda.ts`, `/api/agenda/week`, and `apps/web/src/pages/WeekPage.tsx` |
| Week attention-date projection | `projectWeekAttention` in `packages/shared/src/index.ts`, used by backend `weekAgenda.ts`; the web view renders the confirmed Week response |
| Exhaustive inventory filtering | `apps/web/src/lib/allInventory.ts` |
| Refinement sizing semantics | `apps/web/src/lib/refinementHelpers.ts` |
| Refinement mutations | `apps/web/src/lib/useRefinementActions.ts`, using server-confirmed writes and immediate invalidation |
| Project metadata and lifecycle actions | `apps/web/src/lib/useProjectActions.ts` |
| Task hierarchy planning | `apps/web/src/lib/taskTreeMove.ts` |
| Task hierarchy execution | `useTaskActions.move` owns transport, revision input, pending/errors and invalidation; `useOutlineOrganize` and `MoveTaskSheet` calculate/select destinations |
| Shared task-step entry and atomic batches | `apps/web/src/components/StepComposer.tsx` for authored rows and identity-bearing per-member session drafts; confirmed success conditionally consumes only the submitted record, even after unmount. `POST /api/tasks/:id/children/batch` and `POST /api/projects/:id/tasks/batch` call the shared transactional task-step operation in `apps/api/src/domain/taskStepBatch.ts`. Inbox parent classification is part of that transaction; creation does not activate parked work. Inline successors still use the canonical successor mutation. |
| Task owner selection | `apps/web/src/components/TaskOwnerSheet.tsx` and `apps/web/src/components/TaskOwnerChoiceGroup.tsx` |
| Household member selection | `apps/web/src/components/MemberSelectionSheet.tsx` |
| Single-task composition | `apps/web/src/components/StepComposer.tsx` in single-step mode |
| Project/task acceptance criteria (read, edit, check, reorder, remove) | `apps/api/src/domain/acceptanceCriteria.ts`; role-specific project/task routes; `AcceptanceCriteriaChecklist` and `AcceptanceCriteriaEditor` share the same owner-aware web API |
| Project/task completion with unchecked criteria | `CompleteWithCriteriaSheet` via the project/task workflow hosts; `story.complete` and task completion stay the canonical lifecycle mutations |
| Completion-with-open-tasks continuation | `apps/web/src/components/CompleteWithOpenTasksSheet.tsx`, opened as the `completeWithOpenTasks` workflow |
| Project list classification/sort presentation | `apps/web/src/lib/projectListFilter.ts` (`ProjectListClassification`, including the non-stuck `active-review` bucket for `completion_review`) |
| Detail action projection | `DetailActionMenu` presents More actions and task-only Add details beside Planning in `BottomSheet` using `ActionTileGrid`; confirmed delete is a regular red tile. Current values and tag/place shortcuts dispatch to existing workflow hosts. Structure lives beside its content heading; no lower action catalog. Missing external waits have a direct planning-summary entry. Captured-task subtask entry dispatches `task.split` with the same pending/authored-draft guards as Structure. Project batch entry beside the summary dispatches `story.planWork` and retains terminal/pending guards; lifecycle choices live only under Change status, follow `availableActions`, and backlog revisit keeps its status/archive guard. |
| Destination selection | `apps/web/src/components/DestinationPicker.tsx` |
| Page navigation chrome | `PageHeader` renders headings and actions only. Today links to the existing `/more/all` inventory through `IconActionGlyph`; `SearchFilterBar` keeps text search first without automatic focus/mobile keyboard activation. |
| Task primary action | `task.primaryAction` in `useWorkItemCommands` clarifies captured tasks and otherwise uses the canonical guarded completion/reopen command. No swipe preferences or persistence; gesture thresholds and the separate lifecycle rail remain in `useHorizontalSwipe`/`TaskRow`. |
| Horizontal row/card swipe | `apps/web/src/lib/useHorizontalSwipe.ts`; guided capture opts out of interactive-control starts and reuses its existing area navigation |
| Paperless document access | `apps/api/src/integrations/paperless/` and `apps/api/src/routes/paperless.ts` |
| Modal sheet viewport and focus | `useVisualViewport` publishes resize/scroll bounds to `BottomSheet` and `SharePage`. `BottomSheet` owns a persistent header and independently scrolling content, modal isolation and focus; forms do not add keyboard offsets. `IntakeRoutes` suspends the source while its matching intake review is active. Suspended sheets retain drafts but do not participate in modal focus or page isolation. |
| Markdown note editing and input | `MarkdownEditor` (CodeMirror 6), `MarkdownEditorHandle`; existing toolbar/attachment flow and caller-owned explicit save/cancel |
| Detail notes reading preview | `DetailNotesPreview` measures rendered Markdown in task and project details, clips only overflowing notes with a fade, and expands into document scrolling. `MarkdownNotes`, the full `MarkdownEditor` and `NotesAppend` keep their existing ownership. |
| Quick note append / current-note tail | `NotesAppend`, `NotesTail`, `noteMarkdown.ts` / `noteEntries.ts`, and task/project `appendNotes` actions; existing atomic notes endpoints |
| Markdown attachment references and projections | `packages/shared/src/paperlessMarkdown.ts`, `apps/web/src/lib/paperlessAttachments.ts`, `apps/web/src/components/MarkdownAttachmentSheet.tsx`, and `apps/web/src/components/MarkdownEditor.tsx` |
| Memory-bounded photo cropping | `apps/web/src/components/ImageCropSheet.tsx` |
| Memory-bounded camera capture | `apps/web/src/components/CameraCaptureSheet.tsx` |
| Incoming file-share staging | `apps/web/public/sw.js` and `apps/web/src/lib/pendingShareTarget.ts` |
| Material destination selection | `MaterialDestination.tsx` renders the shared picker. `useMaterialFiling` owns reads, preselection, submission and retry identity; `useMaterialDestination` retains typed selection identity and its chosen project through refresh. `shareDestination.ts` owns breadcrumbs, search, reference creation and note append. `useCaptureNotes` shares deferred uploads across manual intents for the lifetime of the staged files. |
| Single-task capture, immediate Quick Add entry, destination presentation, and short syntax parsing/resolution | `QuickAdd.tsx` owns entry and dispatches `task.open`. `CaptureForm.tsx` owns task draft interaction and retry identity across Quick Add, Share and guided thoughts. `captureSyntax.ts` resolves short syntax; `taskCapture.ts` maps the resolved draft to the existing task-create API. |
| Guided life-area capture | `apps/web/src/lib/guidedCapture.ts` owns the localized prompt pools, balanced lazy selection, stable card history, and bounded, versioned per-member local rotation; `apps/web/src/pages/GuidedCapturePage.tsx` composes `CaptureForm` in literal, unassigned thought mode without metadata requests or syntax suggestions. Buttons, picker, and `useHorizontalSwipe` share endless navigation and directional paging; outgoing snapshots are inert presentation only, never another live form. Drafts belong to card identities and stay in memory; local storage contains only catalog IDs, coverage, and rotation, never thought text. There is no finish or visible cycle/batch limit. Areas/perspectives are prompting contexts, never task metadata; entries use ordinary captured tasks and Inbox clarification without AI. |
| Task/story storage and hierarchy | `apps/api/src/db/schema.ts` (`workItems`) plus `apps/api/src/repo/treeRepo.ts` recursive CTEs and mixed-role `getDirectChildren` sibling query |
| Task/story read projection (shared lifecycle vocabulary) | `apps/api/src/domain/workItem.ts` and `apps/api/src/domain/graph.ts` |
| Identity-preserving role conversion | `apps/api/src/domain/roleConversion.ts` (`convertTaskToStory` / `convertStoryToTask`) and the focused task/project conversion sheets. Task → project preserves explicit contexts, recurrence deadlines, and execution windows on the retained action step (clearing the window from the project row), and maps both incoming and outgoing dependency edges atomically; graph projections expose only viewer-visible incoming dependents. Nested conversion retains the direct parent and sibling position; effective tags/contexts become explicit project values, and the effective owner becomes its driver except when household backlog clears the driver. Retained actions and descendants preserve their ownership modes and inherit dynamically. Project → task retains task descendants and structured criteria, preserves work plans and history, and enforces editable/checkable criteria during task completion. Conversion does not activate ancestors or rewrite descendant statuses to simulate deferral. |
| Semantic user-intent commands (mouse/touch/keyboard dispatch a common vocabulary) | `apps/web/src/lib/commands.ts` and `apps/web/src/lib/useWorkItemCommands.ts` |
| Contextual row interventions (left swipe asks what should happen next; lifecycle remains right swipe) | Pure `taskRailActions`/`projectRailActions` and typed semantic descriptors in `apps/web/src/lib/workItemRail.ts`; presentational single-row `WorkItemActionRail.tsx`, dispatched by `TaskRow.tsx`/`ProjectStoryRow.tsx` through existing commands |
| Task execution time windows | Nullable `Task.availabilityRule` JSON on `work_items`; pure `apps/api/src/domain/taskAvailability.ts` wall-clock evaluation. Today composes the predicate in `agendaSelection.ts` for execution eligibility and project next-action selection; `agenda.ts` also filters planned/revisit execution rows and embedded suggestions while retaining deadline/external-wait attention. Structural blockers and Week remain independent. |
| Unified task planning (`availabilityRule` + `scheduledDate` + recurrence + reminders + external wait + `revisitAt` + `dueDate`) workflow | `apps/web/src/components/TaskPlanningSheet.tsx`, opened by `task.plan`, `task.availability`, `task.reminders`, `task.recurrence`, and targeted `task.waitingLifecycle` workflows; reminder presets/editing are draft-only in `TaskRemindersEditor`; compact disclosures retain mounted date/reminder editors. A real-task planner is the only active planning session: prerequisite `task.open` and task-role `workItem.open` inspection is read-only, keeps the planner mounted with its draft intact, and closes back to it without opening another workflow. Actual route/history navigation ends the planner; dirty drafts require an explicit save, discard, or stay outcome and are never resurrected from browser history. Planning fields commit together through `apps/web/src/lib/useTaskActions.tsx` and the canonical API update mutation; dependency edits and recorded wait follow-ups retain their separate explicit commit boundaries |
| Project revisit/defer workflow | `apps/web/src/components/ProjectDeferSheet.tsx`, opened by `story.defer` for backlog and active-waiting project planning |
| Project deadline (`dueDate`) workflow | `apps/web/src/components/ProjectDeadlineSheet.tsx`, opened by `story.deadline` |
| Task `Struktur` workflow (split/move/convert-to-project) | `apps/web/src/components/TaskStructureSheet.tsx`, opened as the `structure` task workflow |
| Guided Project → Task conversion | `apps/web/src/components/ProjectConvertToTaskSheet.tsx`, opened by `story.convertToTask` from the project detail action menu; reviews preserved children and criteria, then replaces the project route with the retained task detail after a live successful conversion. The canonical domain operation preserves a nested root's parent/position and rejects project descendants, archived-status, or incompatible recurrence/wait mappings atomically |
| Project hierarchy execution | `apps/api/src/domain/structuralMoves.ts` (`moveProject`) and `POST /api/projects/:id/move`; `MoveProjectSheet` is the focused `story.move` workflow. `assertHierarchySnapshot` is reused by moves and role conversion. |
| Consolidated task move (project and/or parent in one step) | `apps/web/src/components/MoveTaskSheet.tsx` via `task.changeProject` |
| View-mode scope selector (Mine / Household / Work), cycle order, and persistence | `apps/web/src/lib/todayScope.ts` (`nextAgendaScope`, `readTodayScope`/`writeTodayScope`) reused by `TodayPage`, `WeekPage`, `ProjectsPage`, `WaitingPage`, `InboxPage` |
| Task/project `scope` ("household" \| "work") read/derivation and owner-only visibility | `apps/api/src/domain/graph.ts` (`Graph.load`'s viewer-restriction parameter; see below) |
| Household/work agenda-scope filtering shared by Today/Week/Waiting | `apps/api/src/domain/agendaSelection.ts` (`matchesScope`) |
| Work-item exclusion from points/gamification | `apps/api/src/repo/contributionRepo.ts` (`entityScope` gate in `recordContribution`) |
| Contextual successor creation ("+" in organizable outlines only) | `apps/web/src/components/InlineSuccessorComposer.tsx` reuses `StepComposer` and calls the canonical successor mutation; the composer is also shared by `TaskSplitSheet` and project task entry |
| Logical active WorkItem, owner-scoped outline capability registrations, and collapse state per navigable surface | `apps/web/src/lib/interactionScope.tsx` |
| Command descriptors, keyboard help, and prefix hints | `apps/web/src/lib/commandRegistry.ts`, `apps/web/src/components/CommandHelpSheet.tsx`, and `apps/web/src/lib/useGlobalNavigationKeys.ts` |
| Keyboard navigation (`j/k/h/l`, `Alt+arrows`, `g`-prefix, `?`, `c`, focused task keys) | `apps/web/src/lib/useWorkItemKeyboardNav.ts` and `apps/web/src/lib/useGlobalNavigationKeys.ts` |
| WorkItem detail disclosure chrome | `apps/web/src/components/WorkItemDetailSection.tsx`; optional heading icon actions sit outside the native summary and remain available when collapsed. Activity/recurrence history are quiet collapsed disclosures. |
| Task-detail authored-edit revision session | `useTaskDetailEditingSession` in `TaskDetailSheet` scopes title and notes drafts to the member/task/detail opening. Checklist and attachment are one-shot writes, not registered drafts; their confirmed results share the same opening and revision checks without cached command receipts. Dirty text drafts retain their own captured revision and field baseline; a confirmed write advances a sibling only when its captured revision equals the write's expected revision and its baseline field is unchanged in the result. Same-field remote changes remain conflicted until explicit resolution, and neither stale retry nor sibling reload silently reauthorizes an owner. Replaced openings, access loss, and route/inspection replacement retire pending commits and sibling drafts; Save/Discard/Stay is coordinated by the existing detail exit owner. Unconfirmed and unchanged-normalized outcomes retain explicit receipt semantics, and no receipt is inferred from a clean editor or canceled save. SEPA material is read-only and has no edit-session commit. |
| Focused task workflows (one sheet per `task.*` command) | `apps/web/src/lib/taskWorkflowContext.tsx` owns a fresh `currentOpeningId` per open; `apps/web/src/components/TaskWorkflowHost.tsx` keys each sheet and child-policy owner by member and opening ID and retires stale callbacks. Its task-detail and route-history protocol remains task-specific |
| Task-inspection navigation and return protocol | Reducer-backed interaction owner in `apps/web/src/lib/taskWorkflowContext.tsx`, with `TaskDetailProvider` as a detail command/read facade and `TaskWorkflowHost` as the workflow renderer plus router-location observer. The owner permits one active planner and one read-only prerequisite inspection; navigation clears both rather than retaining or restoring history frames. `useTaskWorkflowNavigationGuard` registers one detail exit handler for both semantic commands and the task-specific router blocker; the independent planning handler runs before detail on router exits, without transferring draft ownership. Explicit Save/Discard/Stay applies to title and notes, including after a failed pending save. Same-task planning, availability and waiting workflows preserve text on ordinary open. Save requires confirmation for every dirty field; access loss or opening replacement retires the exit. Classification requires a clean, idle session and never participates in a later exit. |
| Optional structured hints extracted from existing task titles | `apps/web/src/lib/captionHints.ts`, rendered by `apps/web/src/components/CaptionHintSuggestions.tsx` inside existing focused workflows |
| Explicit task reminders (multiple absolute/deadline-relative reminders per task) | `apps/api/src/db/schema.ts` (`taskReminders`), `apps/api/src/domain/taskCrud.ts`, `apps/api/src/notifications/outbox.ts`, and the draft-only `apps/web/src/components/TaskRemindersEditor.tsx` composed by `TaskPlanningSheet` |
| Context opportunity validity and device withdrawal | `apps/api/src/integrations/homeAssistant.ts` owns recipient-specific eligibility and retirement; `apps/api/src/notifications/delivery.ts` and human-policy `/api/push/context-validity` reuse it with the current device binding and cutoff. `apps/web/public/sw.js` validates context pushes and serializes targeted notification closure; `RefreshProvider` requests best-effort reconciliation on refresh, identity changes, and reconnection. |
| Authenticated foreground presence | `apps/web/src/lib/refresh.tsx` owns visible foreground reporting and its identity-scoped lifetime; `api.recordForegroundPresence` in `apps/web/src/lib/api.ts` calls `POST /api/presence/foreground`, implemented by `apps/api/src/routes/presence.ts` and persisted in `memberForegroundPresence` in `apps/api/src/db/schema.ts`. The server binds presence to a valid browser session and member. |
| Durable critical-attention fallback | `apps/api/src/notifications/criticalAttention.ts` reuses viewer-aware `Graph.load`, Today agenda selection and responsibility handoffs to enqueue durable coverage and revalidate live facts. `apps/api/src/notifications/runner.ts` schedules it alongside the existing outbox; `apps/api/src/notifications/delivery.ts` coalesces and revalidates per-device delivery using the existing notification events and receipts. |
| Focused project workflows (one sheet per `story.*` command) | `apps/web/src/lib/projectWorkflowContext.tsx` owns the active workflow and a fresh opening ID per open; `apps/web/src/components/ProjectWorkflowHost.tsx` keys each sheet by member and opening ID and retires stale callbacks. Sheets keep local drafts; writes use `useProjectActions` |
| Derived deferral and explicit project activation | Effective deferral derives from the persisted backlog status of the work item or any task/project ancestor using the existing Graph/eligibility path. Operational views and execution-readiness diagnostics consume that authority; inventory, real deadlines and reconsideration remain available. Property edits and planning never activate work; explicit lifecycle commands affect only the selected item. Direct project activation retains its driver and progress readiness checks. Configured reminders remain effective and recurrence stays completion-relative. |
| Legal project transition to `story.*` command | `storyWorkflowCommand()` in `apps/web/src/lib/commands.ts` |
| Authored project title/notes editing | `apps/web/src/pages/ProjectDetailPage.tsx` |
| Compiled-view (Today) compact descendant presentation and terminal-descendant hiding | `apps/web/src/components/TaskOutline.tsx` (`compactDescendants` prop) and `apps/web/src/components/TaskRow.tsx`; compiled descendants preserve the current query's traversal order across promoted branches. No departing rows or ancestor shells are retained. |
| Task/Project scalar-property control | `DetailPropertyPill` in labelled Responsibility/Planning/Organization groups; task/project ownership labels and API-derived inheritance provenance, unchanged focused editors and canonical commands. Add details sits beside Planning; project lifecycle uses a read-only badge and separate Change status control, not More actions. |
| Task/Project inline work-item error presentation | `apps/web/src/components/WorkItemInlineError.tsx` |
| In-app single-choice delete confirmation | `apps/web/src/components/ConfirmDeleteSheet.tsx` (project deletion's task-cascade choice remains `apps/web/src/components/ProjectDeleteChoiceSheet.tsx`) |
| Task/story hierarchy ancestor chain (source of truth) | `Graph.taskAncestorsFor()` and `Graph`'s private `ancestorsFor()` in `apps/api/src/domain/graph.ts`, exposed on `GET /api/tasks/:id` (`TaskDetailRecord`) and `GET /api/projects/:id` (`ProjectRecord.ancestors`) |
| Detail-view hierarchy breadcrumbs | `apps/web/src/components/WorkItemBreadcrumbs.tsx`; real project router links preserve modified/middle-click browser navigation, while unmodified primary activations dispatch the generic `workItem.open` command for canonical navigation/sheet handoff |

Before introducing another primitive for one of these needs, update this table
and explain why the existing primitive is insufficient.

### Task/project `scope` and the `Graph.load` viewer contract

Every task and project has a `scope` of `"household"` (default) or `"work"`.
Work items are strictly owner-only: no endpoint may return a work item to
anyone other than its own effective owner, and household and work items are
never mixed in the same list/aggregate. `scope` inherits down the task tree
the same way owner/tags do (`inherit | explicit | none` is not needed here;
non-root tasks always inherit their parent's scope and a non-root `scope` in
a create/update input is ignored — only the root of a subtree can change it,
cascading to the whole subtree). Validate the resulting hierarchy before
commit. Shared owners may differ; work ownership must agree across every
edge, including inherited tasks, and even a singleton work root needs an
effective owner. Durable privacy must be homogeneous. Check both sides of
a move before SQLite propagates privacy. Authorize creation destinations
and conversion sources with the mutation context before comparing revisions
or classifying parents, including in step batches.

`Graph.load(db, ?, viewerMemberId?)` is the single choke point for this
filter. Its behavior depends on **how many arguments are passed**, not on
whether the 3rd argument is `undefined`:

- Called with 1 or 2 arguments: unrestricted internal calculations only.
  Use `Graph.forMutation(db, context)` for viewer-facing decisions and
  cascades. Its credential scope can further narrow, never expand, access.
- Called with at least 3 arguments (every public route that exposes a scope
  selector): viewer-restricted. A work item is included only if the passed
  `viewerMemberId` matches its effective owner (via `getEffectiveOwners`, not
  the row's own possibly-null `ownerMemberId` column). Passing the 3rd
  argument as `undefined` (no resolvable viewer) is a deliberate "hide every
  work-scope row" signal, used by `/api/review` and `/api/views/more-counts`
  — which have no scope selector at all and must stay purely household-only
  for everyone, including a work item's own owner. `/api/inbox` does expose
  the Mine/Household/Work selector (mirroring `/api/waiting`) so a captured
  work item stays reachable by its own owner instead of vanishing everywhere.

New routes that read tasks/projects must decide explicitly which of these two
behaviors they need and call `Graph.load` accordingly; do not add a viewer
parameter "just in case" to an internal call site.

Work items never contribute to points/gamification: `contributionRepo.ts`'s
`recordContribution` looks up the entity's scope and returns early (no
contribution row) for `scope === "work"`. This is the single enforcement
point; do not duplicate the check elsewhere.

`/api/refinement/owners` and `/api/refinement/tasks` are a deliberate, narrow
exception: they are internal-tooling read endpoints outside the ~8-endpoint
list above and remain unrestricted (a work item could theoretically surface
there to another member). Widen the viewer-threading to cover them before
relying on refinement views for anything user-facing.

## Deletion and deprecation

A feature or refactor is not complete once its new behavior works. Inspect
adjacent implementations and delete or consolidate paths, wrappers, exports,
tests, and documentation made redundant.

Prefer deleting obsolete internal APIs. The frontend and backend ship together,
so internal compatibility does not automatically outweigh simplification.

If an old API must temporarily remain, mark it `@deprecated`, name its canonical
replacement, and add a narrow architecture-check exception for existing callers.
Do not add new callers.

## Abstraction threshold

Do not introduce generic form engines, command buses, workflow engines,
repository layers, giant configurable sheet components, or a framework solely
for architecture enforcement.

A new abstraction should normally have at least two concrete consumers and make
both simpler. Prefer obvious names that future contributors will search for,
such as task actions, project actions, task move, external wait, member
selection, horizontal swipe, and task composer.

## Tests

Prefer tests of user-visible behavior, domain invariants, concurrency behavior,
and useful architecture contracts.

Do not freeze today's internal call graph when a behavioral assertion protects
the contract. For example, test that owner assignment has identical semantics
from normal task UI and Review planning tools, not that a component invokes one named hook.

The architecture checker itself uses structural tests for rules that are
intentionally about source boundaries.

## Documentation and review

`docs/architecture-rules.md` is normative. `docs/architecture.md` is the
descriptive deep reference. Any pull request that adds, replaces, renames, or
removes an architectural primitive must update both relevant documentation and
the registry in the same change.

Run `npm run architecture` before typecheck, tests, and build. The checker
protects selected mechanical boundaries; the pull request template makes
semantic reuse, deletion, endpoint need, and documentation decisions visible.

### Intervention-generated task privacy

`work_items.privacy_owner_member_id` is an internal durable owner-only boundary,
independent of household/work placement. `domain/goals.ts` sets it through
`createTaskInTransaction`; migration 0026 preserves it on children and moves.
`Graph.load` filters it on viewer-aware reads. Task/project HTTP boundaries
check visibility before direct-ID mutations. Activity snapshots retain privacy
for deleted work; activity, digest, reflection and notification projections
respect the same owner. Private work never earns shared contribution points.
The existing `assertGoalAccessible`/`assertInterventionAccessible` guards own
HTTP and MCP journal access; coach requests require a concrete matching owner.

### Intervention observation history

`domain/interventionObservations.ts` owns explicit immutable plan snapshots and
revision-aware daily records; HTTP and MCP share these mutations. Contracts
live in `packages/shared/src/interventionObservation.ts`; structural validation
is in `schemas.ts`. Plans are prospective, reports retain reference dates and
initial submission times, and absence is missing. This is separate from task
completion and extends the existing journal, not a reporting task subsystem.

### Manual intervention collection

`InterventionFormSheet` composes draft-only `ObservationPlanEditor`; canonical
`startIntervention`/`adjustIntervention` atomically snapshot plans alongside
journal edits. `recentInterventionReports` projects bounded answerable periods
for `agendaInterventions.ts` and the existing history endpoint.
`InterventionReportCard` is reused by Today focus and goal history, and writes
only through `useGoalActions.recordObservation`. Questions never become tasks.

### Ordinary intervention-created tasks

`domain/goals.ts::backIntervention` is the single backing mutation for all
intervention types, using canonical task creation and `intervention_tasks`
provenance with stable proposal-local keys. `InterventionTasksEditor` authors
only drafts; `InterventionTasksSheet` commits through `useGoalActions`.
The singular backing pointer is a presentation summary; provenance is durable
and retains deleted-work identity. Migration 0028 converts existing pointers.

### Intervention evidence and checkpoint decisions

`domain/interventionEvidence.ts::buildInterventionEvidence` combines versioned
reports with the canonical `buildReflectionBriefing`. Both manual and coach
reviews consume it. `goals.ts::insertAssessment` snapshots evidence and applies
explicit revision-aware continue/adjust/stop transitions transactionally; a
stable review key prevents duplicate acceptance. `InterventionEvidenceFacts`
renders method-appropriate facts and human-readable dated citations in manual, coach and historical review. Its optional selection callbacks edit assessment references only; report records and deterministic totals remain independent.

Read-only `ObservationPlanSummary` in `ObservationPlanEditor.tsx` presents the same plan wording in proposal summaries and historical evidence. Detailed proposal editors and review-window corrections use disclosure; manual review requires an explicit outcome and rationale.

### Bounded coach clarification

`goals/coach.ts` retains one question/answer on the existing reverse request,
validates complete version-2 proposals, and transactionally accepts through the
canonical journal, observation and backing commands. The web reuses
`ObservationPlanEditor` and `InterventionTasksEditor` for proposal review;
`useGoalActions` still owns polling and acceptance and supplies the UI locale. Coach instructions include household timezone, bounded owner-scoped running interventions and recent reviews for the current goal. Clarification state survives failed submissions for direct retry. HA `goal_coach.py` preserves
the same envelope; no generic conversation or automatic task creation exists.

### Evidence-based coach review and lighter continuation

Coach assessment requests snapshot `buildInterventionEvidence` and optional user
reflection. Typed task/observation references are validated against that snapshot;
accepted interpretation uses canonical `insertAssessment` checkpoint transitions.
Migration 0030 stores observation citations and independent standing-reminder
visibility. Daily collection can end prospectively while ordinary tasks continue.
The HA 0.7.4 adapter preserves these fields and requires installation plus restart.

Public task/project routes also check private destination and dependency references
before writes using `assertPrivateWorkItemAccessible`. Canonical hierarchy moves
keep private subtrees within the same owner's private hierarchy or at top level,
so shared-container lifecycle commands cannot mutate another owner's private work.

### Notes append and latest-context previews (#227)

`useTaskActions.appendNotes` and `useProjectActions.appendNotes` own web append
execution through the existing POST notes endpoints. `NotesAppend` is a shared
draft-only Markdown composer. It is disabled during full-document editing so
an unsaved correction cannot be overwritten by an append/refetch. Errors retain
the append draft; ordinary completion and lifecycle state are unaffected.

UI quick-appends use the existing external-wait `[ISO instant · author]` header.
The shared `noteMarkdown.ts` remark transform recognizes only that exact timezone-qualified convention and
`noteEntries.ts` avoids double stamping; free-form prose and code fences remain portable Markdown.
Existing API/MCP append callers retain plain-content behavior (no migration or
server contract change). `MarkdownNotes` renders recognized metadata using the
household display timezone. Full notes and tails parse the entire document with
the same GFM, hard-break and actionable-link plugins. Timestamp presentation is
a small remark transform, leaving reference definitions document-wide.
`NotesTail` derives a responsive suffix from the resolved remark-rehype tree,
retaining safe inline links and removing Paperless/image references.
Metadata is outside the two/three-line content budget. Normal action rows and
project card/agenda rows show tails; compact task descendants and compact/quiet
project inventory rows deliberately do not expand. Reference rows retain their
existing link/material presentation.

Post-completion “Add note” remains pending with #198, which is still open; it
must reuse this composer through the shared completion affordance, not a second
completion prompt. Full-document editing remains available.

### Visible ownership entry on cards (#228)

TaskRow keeps the existing `task.assignOwner` entry visible on every action row,
using effective ownership for personal/inherited avatars. MemberAvatar also
renders neutral shared/unassigned placeholders; unresolved non-null member IDs
retain an unknown-person label and question mark. Reference/material rows have
no assignment control. ProjectStoryRow offers `story.assignDriver` for driverless
backlog cards in every variant, without changing activation or inheritance.
Both controls use the existing workflow hosts/pickers/actions and stop pointer
down/click propagation so assignment cannot start row swipe/long-press actions.
Compact rows keep a reserved inline 44px target; normal cards reserve space for
the existing lower-right assignment position.

### Shared Markdown editor (CodeMirror)

`MarkdownEditor` is the single short-note editor for capture, full task/project
notes, intake editing and quick append. CodeMirror 6 owns input, composition,
selection and history; `@codemirror/lang-markdown` uses CommonMark plus GFM.
The supported Markdown commands continue lists/quotes, reset new task items to
unchecked and handle markup-aware Backspace. `nonTightLists: false` makes an
empty list item exit its level immediately. Shift+Enter inserts a plain line
break, and Tab remains available for ordinary focus navigation.

The existing toolbar and attachment flow dispatch editor transactions into the
same history. `MarkdownEditorHandle` exposes only focus, scrolling, value,
selection and transaction-backed Markdown insertion for the two detail callers; no caller imports CodeMirror. External
controlled values update the document without echoing `onChange`, preserving
bounded selection and establishing a fresh undo baseline. Hardware Shift+Enter
is forwarded through the configured CodeMirror keymap before Chrome Android
defers the event and discards its modifier; software input and IME remain
CodeMirror-owned. Save/cancel and persistence remain owned by callers. The
previous textarea keydown/beforeinput/execCommand continuation path is removed.

Callers must pass asynchronous save/mutation state explicitly through
`MarkdownEditor.disabled`; contenteditable does not inherit a disabled fieldset.
Task/project notes and Capture lock input during submission; quick append
combines its own pending state with the caller lock. Intake content edits are
synchronous draft edits inside a modal, with no asynchronous field save.

### Project entry and proposed activation (#248)

Creation and conversion finish by opening the project; no automatic task-entry
continuation remains. `ProjectTaskEntrySheet` is explicit project batch entry,
using StepComposer's count-aware labels and per-member session drafts. Split
and successor callers keep their own terminology.
Planning and creation do not activate projects. Explicit project activation
uses the canonical lifecycle command and its selected-project readiness checks.
Server revision and validation remain authoritative, and stale recovery
retains drafts.

### Creation response loss and authorization

Source and destination visibility must be checked before executing writes. A 404
returned while serializing an already committed write does not enforce privacy.
Read graphs and HTTP write guards use the same pure visibility predicate, with
the existing effective-owner projection for work tasks. Internal domain callers
remain unrestricted; public task/project boundaries supply the viewer.

Ordinary POST /tasks and POST /projects support an optional Idempotency-Key.
Receipt insertion, canonical creation and authorization of the created item are
atomic. Replays authorize the current result, reject changed payloads and never
resurrect deleted work; successful replays do not publish mutation notifications.
No separate creation command or domain readiness logic is introduced. The web
transport requires an explicit `CreationIntent`, owned by the capture/project/share
form for its operation lifetime. Unknown outcomes (network/5xx) keep that intent
through retry; success/definitive client errors clear it. No payload-keyed global
cache or FIFO guessing is allowed: another form or a new intent must never consume
a failed caller's key. HTTP task/project mutations carry viewer identity into
canonical mutations and authorize actual writes before changing data or
returning hidden metadata. Reload-persistent capture intents and batch
creation replay are separate contracts and are not implied by this mechanism.

A project read may return a viewer-owned child beneath a hidden ancestor but
must not expose that ancestor's state through deferral or readiness projections.
