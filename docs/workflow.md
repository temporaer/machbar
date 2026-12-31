# Household workflow

## Historical reflection briefing (API)

`GET /api/reflection/briefing?memberId=<id>&days=90&scope=household` returns a
read-only structured summary and a Markdown rendering. The lookback can be 30,
90, or 180 local calendar days; the household timezone setting defines the
window. The explicit subject member anchors owner-aware views and private-work
visibility. `scope=work` includes only that member's private work, while
`scope=all` combines it with household work and is restricted to that member.

The briefing separates finite outcomes from recurring occurrences, reports
explicit postponements independently from deadlines and revisit dates, and
measures inactive work using recorded meaningful activity events. When
activity is unavailable, the response labels the evidence limitation instead
of treating `updatedAt` as proof of progress. The endpoint does not mutate work
or infer why work changed.

## Clarify work with AI

Choose **Struktur → Mit KI klären…** on a task or project. The default is
**Allgemein verbessern**; you can also find the next action or improve the
structure. Eligible tasks can be split into smaller steps through the same
sheet. Instructions are optional, for example: “Focus on preparation and keep
each step under 20 minutes.”

The paired Home Assistant AI Task prepares an editable proposal, following the
same actionability, sizing, and project-outcome guidance as other AI workflows,
including your household preferences. It cannot research the web; it can add
research as work for you to do.

Review the proposed differences, edit or exclude individual changes, and
choose **Geprüfte Änderungen übernehmen**. For smaller-step proposals, the
original task remains the root and existing steps are preserved. Any proposed
project conversion is explicit and uses the usual restrictions; captured Inbox
tasks are converted only when accepted new steps require it.
Multi-step proposals can show nested steps; a child is created only when its
proposed parent is also accepted. External waits can be started or updated
through structured fields, then resolved separately without completing the
action. Cancelling an obsolete action uses the normal cancellation command and
asks for an explicit policy when open descendants are affected.

Nothing changes during generation or when discarding a proposal. Apply is
atomic. If the original task or its steps changed meanwhile, use **Änderungen
anfragen** to regenerate and review again. No additional AI credentials are
needed; the paired Home Assistant integration must support version 0.5.7 or
newer for AI work refinement.

Refinement proposals start with a compact change summary. Proposed dates and
reminders are shown with household-local times; title, notes, parent and
planning editors open only when requested. From task details, successful
generation hands the existing review route to the foreground and temporarily
suspends the detail sheet, preserving its text draft and clarification queue.
Returning restores that task context; applying a task-to-project conversion
opens the resulting project instead.

An accepted task-to-project conversion may include one reviewed title and/or
notes edit for the same item. Those text changes are applied to the resulting
project through canonical project mutations after conversion; task-only
planning, waiting, move, cancellation, and dependency changes remain separate
and are rejected when selected with that conversion. Conflicting selected
changes are identified in review before saving or applying. Failed saves and
applies retain the proposal and local edits, show a localized error in the
foreground review, and focus it for correction.

Machbar is built around a simple problem: household work is shared, but
responsibility and next steps are often not.

A message such as “we need to sort out the insurance” may describe a project,
a reminder, a delegated task, or something waiting on an external response.
Machbar lets the household capture that thought immediately and add structure
later.

## The basic loop

### Saving and changing work

Changes wait for the server rather than predicting their outcome. While a
command is pending, conflicting actions for that item are disabled. After
success, views reload and rows may move to another group or disappear from the
current view immediately; there is no timed keep-in-place window.

Task-completion views show **Wird erledigt …** on the live row while the write
is pending. When a visible row's checkbox commits, that row is struck through
in place for about three seconds while only its source list read is held back;
the write is immediate and other reads still refresh. The row stays disabled
until the hold ends. An external refresh or navigation can shorten the
acknowledgement. If no unique source list read can be identified, or completion
starts from detail/workflow, the view uses the short accessible confirmation
instead. Other lifecycle changes keep that confirmation. A rejected write
never shows success. If refreshing fails, the separate read error offers Retry
and stale task rows cannot be operated on until the read recovers. The
initiating view owns feedback through row, detail, criteria, and nested-outline
completion, so a replacement view cannot receive a late confirmation. Changing
identity, filters, member/scope, route, or access clears that view's feedback.
Recurring tasks say that an occurrence was completed.

Ordinary refreshes and network failures preserve authored editor drafts.
Losing access ends the focused editor and discards its choices; reopening
starts fresh. If a compound decision is stale, review the refreshed
requirements and confirm again. No mutation is retried automatically.

### 1. Capture

Record an idea, request, link, or commitment without completing a form first.
The `+` button opens **Direkt** with the title field and **Erstellen** in the
sheet header. **Text / KI** opens assisted intake; **Foto / Datei** offers
attachment capture and a choice between manual filing and **Verarbeiten**.
**Zusätzliche Angaben** reveals person, context, planning, effort, priority and
deadline. Priority stays unset unless chosen. Switching modes retains drafts
and selected files. Remove a staged attachment to exclude it from submission.
**Zurück zur Quelle** returns from review to the live draft without creating
suggested tasks. An unsaved draft can be kept open or explicitly discarded;
this does not store a draft across app restarts. Every task capture uses the existing
canonical task-creation operation. Standalone manual captures offer **Inbox**
or **Aktiv**. Inbox starts selected; a deliberately set deadline, execution
date or responsible person, or at least two distinct planning properties
(context, effort or priority), suggests Aktiv until the person explicitly
chooses either option. Source text,
attachments, prefilled values and organizational tags alone do not change the
suggestion. An explicit choice stays with the draft. Inbox creates an
unclassified item; Aktiv creates an actionable task without requesting
clarification. Captures made inside a project inherit that destination,
which can be changed in the composer. After capture, the form resets and shows
the created task with an **Öffnen** action. If a captured task needs steps, add
them directly. The default keeps it as a task and classifies the Inbox item in
the same transaction as its first child; **Als Projekt behandeln** is an
optional branch through the existing guarded conversion. Unsupported
conversions leave the original task and the whole step batch intact.

In Quick Add, **Material ablegen** opens a separate title and notes draft.
Choose a recent destination or search for a project or nested material by
breadcrumb. A project opened from its own page is preselected if available.
**Als Material speichern** files the literal text and any staged attachment;
it does not interpret task shortcuts. Return to **Direkt** to resume the
unchanged task draft. An Inbox task can still be captured without a project.
Existing standalone material remains accessible and editable.

An ordinary task may also carry structured SEPA transfer details: recipient,
IBAN, optional BIC, exact EUR amount, and an unstructured remittance reference.
Machbar validates these fields and can show or download an EPC GiroCode PNG
locally for a banking app's photo-import flow. Showing or saving a code never
initiates a transfer or changes task status. On Android, a manual smoke test can
save the PNG, import it through a banking app's photo-transfer feature, and
confirm the populated values without submitting a payment. This device/banking
app check has not been performed as part of this implementation.
SEPA scheme IBAN prefixes follow EPC409-09 v8.0; some territories share
another country's prefix, so an IBAN alone cannot identify every territory.
IBAN country layouts follow the SWIFT ISO 13616 registry Release 103, with
canonical check digits and checksum validation. BIC country codes use the
assigned ISO 3166-1 alpha-2 set; this does not verify a bank or account.
Invalid saved payment details cannot be copied or exported and can be edited
or cleared. An empty remittance and an omitted remittance are treated as the
same value when detecting payment changes.
When a task becomes a project, its payment moves to one retained action.
If the task changes during payment editing, the draft remains visible and must
be explicitly discarded and reloaded before another save.
Before leaving or replacing the detail, classifying the task, or opening another
focused workflow, choose Save, Discard, or Stay for changed payment details.
Failed saves keep the draft available for correction.

Ordinary **Verarbeiten** can suggest new actions and action subtrees in an
existing visible project. Review shows its title and active/backlog status.
**Bearbeiten → Bestehendes Projekt** changes or removes the association;
the existing type and proposed-parent controls still support new projects
and standalone tasks. Nothing reconciles or completes existing tasks.
Adding a step to a backlog project does not activate it or put it in Today.
If the complete project index exceeds the AI context limit, review warns and
offers manual destination selection instead. Changed or unavailable targets
must be explicitly chosen again before Apply; stale reviews are not auto-refreshed.

**Kopf freimachen**, available from Eingang and Mehr, is an open-ended deck of
optional reflection questions over sixteen life areas in five thematic worlds.
Each area offers different perspectives, including unfinished matters, future
needs, personal wishes, and the invisible work of remembering and coordinating.
These are curated prompts, not validated survey questions. Capture as many rough
thoughts or wishes as you like, browse without writing, or jump to any area.
Every saved thought immediately enters
Eingang for ordinary clarification; leaving the journey does not remove it.
Life areas are prompts, not tags or task attributes. Text stays literal (including
date words), and remembering something does not automatically assign its execution
to you. Ownership, planning, and structure can be decided later. Navigation keeps
unsaved text with its original card, never moving it to another area. Drafts stay
only in memory; Exit asks before discarding them. Only saved entries survive exit.
Each reflection card foregrounds one question, with locally retained thought notes
appearing after each save and a fresh focused input below. **Weiterstöbern**
continues naturally with or without a capture, without a finish, session limit,
progress indicator, or daily obligation. Areas are shuffled with balanced coverage
and thematic mixing; repeated areas usually offer another question. Back/Next
keeps previously visited questions stable. The grouped browser reuses visited
cards or appends unseen areas at the deck frontier; Back follows deck order.
The member's recent cards, current position, and question rotation are remembered
on this device, but no thought text is stored locally. Reload restores the recent
deck, not unsaved drafts or local saved-thought notes.
There are no completion requirements, streaks, points, or rewards. Transitions
respect reduced-motion preferences. Browsing and Exit remain available during
an in-flight save; the submitted input is locked until it resolves. Failed saves
retain the original card's draft for retry. Other app or browser navigation also
remains available; leaving loses local feedback, not a thought
already saved in Eingang. A route change does not cancel the submitted save.

Converting a task into a project keeps its direct parent (project or task),
sibling position, numeric identity,
content, material, owner, deadline, descendants and history. Task-level work
plans, reminders, waits, recurrence (including recorded occurrences) and
dependencies move to a preserved action step. Each dependency may instead be
assigned to an existing open action in the retained outline. A previously
actionable task remains an active commitment; the same operation asks for a
driver or an authored next action when project readiness needs one. A failed,
cancelled or stale conversion leaves the task and its relations unchanged.

Creating or planning work does not activate its containing project or
ancestors. Starting a project is a separate lifecycle decision.

The title field accepts optional short syntax for faster capture, for example
`~morgen` for a planned date, `!15.9` for a deadline, `@Hanna` for an owner,
`#Haushalt` for an existing tag, `%Zuhause` for an existing physical context,
`>Urlaub` for an existing project/story destination, and `:S`/`:M`/`:L`/`:XL`
for effort. Typing an entity prefix such as `@` or `%` immediately offers the
available matching entities, while adding a modifier from the compact Capture
controls writes the same metadata. Entity tokens only become metadata after
choosing a concrete suggestion; unknown tags, members, contexts, or projects
stay literal title text and are not created by capture syntax.

Installed Android PWAs can receive text, URLs, and files from the operating
system share sheet. Review and edit the title, source, and optional annotation
before choosing what happens: **Als Material speichern** creates a reference
in a selected project or nested material within a project, **An Notiz anhängen**
updates the selected task or project's notes, and **Verarbeiten** sends the
content to intake.
**Als Aufgabe erfassen** keeps the ordinary capture path and any parsed
Calendar deadline. Successful material capture offers **Ansehen**; failed
creates keep the draft and staged files available for a safe retry.
New camera photos can be cropped before capture or attached unchanged. The
in-app camera requests a bounded stream instead of handing a full-resolution
photo back from Android's external camera intent. The crop editor opens only on
request so the selected photo is not decoded unnecessarily on
memory-constrained phones.

### 2. Clarify

Decide what the capture means:

- Is there one concrete physical or digital action?
- Is an outcome made of several steps?
- Who is responsible for keeping it moving?
- Is it blocked or waiting on someone?
- Does it need a date, follow-up, context, or supporting notes?

Clarification is separate from capture so that fast collection does not force
premature planning.

The clarification need is independent of lifecycle: an active, scheduled, or
waiting task can be marked **Erneut klären** without losing its commitment.
Resolving the flag is explicit; opening a task or editing its notes does not
resolve it. **Später klären** sets a separate clarification revisit date and
suppresses the task from Eingang until then. It leaves the execution schedule,
reminders, lifecycle, and external-wait follow-up unchanged. A clarification
flag by itself does not suppress work with an existing execution commitment
from the agenda.

When an existing task title already contains a likely date, person, tag, place,
or simple waiting phrase, the relevant focused editor can offer up to three
optional **Aus Titel** suggestions. Capture remains free-form and ignoring a
suggestion changes nothing. Accepting a planning, owner, tag, or place
suggestion applies the known value and removes only that phrase from the title;
relative dates are interpreted from when the task was originally captured, not
when it is later clarified. Waiting suggestions can fill both who or what the
task is waiting for and an explicit follow-up date, but deliberately leave the
original title intact.

An inbox item leaves clarification through one explicit classification:

- **Machbar** keeps it as a task and makes it actionable.
- **Irgendwann** keeps it as a task outside the current action lists.
- **Backlog** converts it to a backlog project/story and opens a handoff sheet
  showing the project's steps as a persistent, always-visible list. Added steps
  are submitted as one revision-checked batch, so either every row is committed
  or none is. Starting the project ("Aktivieren")
  remains a strictly later, explicit decision made once it has a driver and a
  viable progress or future-waiting path: a raw Inbox capture can never
  satisfy that precondition immediately (no driver is inherited by default,
  and it has no children yet), so no instant "activate" option is offered at
  classification time. From the handoff, or later from the project itself,
  the driver and progress path can be set up and the project started
  explicitly.

### Besprechen

Task and project rows can be marked **Für Besprechung vormerken** from their
accessible action rail. The shared mark is independent of lifecycle, planning,
ownership, review acknowledgement, and clarification. The **Besprechen** page
under **Mehr** lists visible nominated tasks and projects, including backlog
projects. Clearing the mark removes the item from that list; viewing, editing,
or completing an item does not clear it. The mark is only a nomination for a
shared conversation, not a meeting, agenda, or note.

Conversion preserves the item's identity, title, notes, dates, tags, physical
contexts, and sensible ownership, so activity history and links stay attached.
Existing child tasks become story-root steps while deeper task nesting stays
intact. Once a project is in `backlog` status, every task under it --
including ones added afterward from the handoff -- is automatically excluded
from Today/executable views regardless of the task's own status, so parking a
capture as a backlog project never leaks unplanned work onto Today.

A project converted this way, and its whole **Später / noch nicht aktiv**
section on the Projekte tab, does not silently disappear: leaving the handoff
(rather than opening the project directly) navigates to Projekte with that
section auto-expanded and the new project briefly highlighted.

Task details show a current-status button with a chevron. Project details show
a read-only status badge and a separate Change status button instead of
duplicating lifecycle actions in More actions. Both reveal legal transitions
directly below; tasks also have a labeled completion or reopen shortcut.
Responsibility, Planning and Organization label the immediate-save properties,
with distinct task/project ownership labels and inherited-owner provenance.
Outcome and structure editing sit beside their collapsible headings, remaining
available when collapsed; activity and recurrence history are quiet disclosures.
Saving feedback stays visible until the refreshed details arrive.
Notes sit in a lightly tinted section; long notes expand with Show more
without opening a separate scrolling area. Visible Markdown checklist items
can be toggled directly; expand the preview to interact with obscured items.
Other note text remains editable through Edit, Save and Cancel. A failed or
stale checklist update leaves the current notes intact and requires another
explicit attempt.

### 3. Execute

**Heute** is derived rather than manually curated. It combines the selected
person’s planned work, deadlines, due-soon tasks, reached follow-ups, standalone
available work, and the next useful action from each active project.

When a selected member drives the nearest containing project, Today and Week
also show that member’s authorized, open task deadlines assigned to someone
else. The compact “Delegiert” / “Delegated” metadata label distinguishes this
deadline awareness from execution ownership; it does not add planned, revisit,
or available work, change task actions, or alter notification or MCP/HA
selection.
Shared and self-assigned tasks remain unlabeled, and household views list each
task once.

Urgent overdue and due-today deadlines precede **Verpasste Planung**: an open,
actionable one-off task whose planned day has passed remains there until it is
completed, cancelled, rescheduled, or its plan is cleared. Its original planned
date remains visible; this is attention, not a deadline or an automatic plan for
today. Missed plans precede planned work, which precedes due Wiedervorlagen and
upcoming deadlines. A task in a hard-deadline section retains both dates. Each task appears
in only one section, while its row retains secondary deadline, revisit, and
external-wait context. A due revisit exposes the next decision directly:
start work today (clearing the revisit and scheduling today atomically), open
the existing planning or revisit workflow, follow up on an external wait, or
end that wait. Merely viewing details, editing notes, or changing a title does
not acknowledge or clear a revisit.

Backlog is a lifecycle status, not a second store of work. A task or project is
effectively deferred when it or any task or project ancestor is in backlog.
Changing a plan, deadline, reminder, or other property does not activate it or
its ancestors. Explicit activation changes only the selected item; a parked
ancestor still gates execution, and independently parked descendants remain
parked. Deadlines and reconsideration remain attention signals while work is
deferred. Explicitly configured reminders remain effective, and recurring
tasks retain their completion-relative schedule.

Starting a project requires a driver and a viable progress path or intentional
healthy future waiting point. A reached ordinary revisit can count as project
progress without being cleared by a read. A task scheduled for a future date
remains out of execution suggestions until its normal agenda eligibility is
reached.

The compact **Meine | Alle** toggle can broaden this to the whole household
without changing who is signed in or who is recorded as making changes.

Optional physical-context requirements come from Home Assistant. Fresh known
presence can hide otherwise executable work from Today; unavailable work appears
under **Kontext** in Waiting and returns automatically. Missing, stale, unknown,
or unmapped presence fails open.
Like today's explicit plans, missed plans remain visible as attention when their
physical context is unavailable or dependencies block them, without becoming
executable. An unavailable execution window, effective deferral, or direct
external wait excludes them from missed-plan attention.

The goal is not to display every open task. Ordinary unscheduled project work
is pulled in canonical outline order: **Meine** selects the first action owned
by the selected person or shared with the household, while **Alle** can preserve
one independent owner/shared lane per project. A real task date still surfaces
that task even when it is not the structural next action. An actionable task
with open (not done/cancelled) subtasks is treated as a **container** for this
selection, not a candidate itself — the first eligible leaf beneath it wins
instead.

**Wochenplanung** shows a rolling seven-day attention horizon, `today..today+6`,
as a single compact planning list with chips, not an ISO/calendar week and not
a separate page per date or an hourly calendar. The same compact list holds
the scheduled, due, and direct external-wait revisit chips for tasks. It uses
the same agenda eligibility rules as Heute;
unlike Heute's "today" framing, Week's window can be paged forward/back, but
like Heute it carries overdue deadlines and reached reconsideration dates forward
instead of losing those attention signals. A past one-off planned date does not
become an execution backlog or a Week placement; Today shows it separately as
missed planning attention. Recurring occurrences retain their normal
completion-relative behavior. The stored source date is never mutated by this
projection and stays visible on the card as metadata. Effective deferral excludes
scheduled execution and unplanned work, while real deadlines and reconsideration
remain visible.

Each task has distinct temporal semantics: `scheduledDate` ("Geplant für …")
records when the household intends to work on it, `revisitAt` records a
follow-up or decision instant, and `dueDate` records the real deadline or
constraint. An external wait is the blocker reason; its follow-up is stored in
the same work-item `revisitAt` field. Week task placement uses the attention
dates `scheduledDate`/`dueDate`/`revisitAt`; revisit is not a separate
availability gate. From these, Week derives one explicit projected
`attentionDate` (and matching `placement`) per item: the earliest applicable
date, clamped forward to today when it has passed. This means a due date that
is chronologically earlier than a scheduled/revisit date wins the placement
even though `scheduled`/`revisit` normally take priority on ties - an
approaching deadline is never silently deprioritized behind a later planned
or follow-up date. For a deadline shown only for project accountability, Week
uses the task’s due date and ignores its scheduled and revisit dates. A direct
external wait considers its revisit date and due date, not its scheduled date,
which is not a meaningful planning signal for blocked work; non-waiting tasks
consider their scheduled and due dates.
Waiting tasks do not enter the **Ohne Planung** pool merely because they are
blocked. Dependency blocker attention (`nextBlockerAttentionDate`) is derived
metadata only and is not treated as a Week revisit placement.

**Ohne Planung** means executable planning work that has no planned date yet:
standalone tasks and the selected next action(s) from active projects. Unlike
Heute, Week does not hide tasks just because their physical context is somewhere
else right now. It does not show unscheduled projects/stories, non-selected
project descendants, unscheduled backlog-project tasks, waiting or
dependency-blocked tasks, captures, someday/backlog tasks, or already scheduled
tasks.

Dragging a card edits whichever date field is responsible for its current
placement, not simply its task-vs-project role: a `scheduled` task card changes
`scheduledDate`, and a `revisit` card changes `revisitAt`. Backlog-project
`revisitAt` is exclusively a Wiedervorlage: it is edited
through `story.defer`, surfaces in Review when reached, and is never Week
placement or active-project attention. A `due`-placement card's deadline is a
hard constraint and is never moved by generic drag; the
day columns reject the drop for it. Dropping a `scheduled` or `revisit` card
onto **Ohne Planung** clears that date field; if the item still has an
in-week due date (or, for a waiting task, still needs its due date), the
recomputed placement falls back to `due` rather than actually landing in
**Ohne Planung**. Project dates never cascade to child tasks.

### 4. Wait and follow up

Waiting is explicit blocker data, not a lifecycle status or hidden note. An
actionable task can wait on an external person, organization, event, or
delivery, identified by a required reason. Without a reason, the task is not
waiting. The wait has its own optional **Wiedervorlage**: once reached, the
directly waiting task returns to Today for attention. Its planned work date
stays independent and remains stored while the task is blocked. Follow-up
notes preserve an attributed history. A reached Wiedervorlage does not make
its project structurally stuck unless a separate project defect also exists.

Dependencies can also block a task until prerequisite work is complete. A
task may have both blocker types and becomes executable only after all of them
are resolved. The **Wartet** view shows tasks with a direct external wait once
with their actual blocker context. Tasks blocked only by another task stay in
their project, avoiding duplicate entries for the same external wait.

### 5. Review

**Review** is one derived maintenance queue. It identifies organized work whose
structure or continued state needs an intentional decision, for example:

- an active project has no driver or useful progress path;
- an external wait has no future revisit;
- a dependency chain has no useful path forward;
- all tasks are finished and the project is ready for the driver to accept or
  complete it (this is a healthy completion decision, not a stuck project);
- active, backlog, or standalone Someday work has reached its review age.

Ordinary shared tasks, missing acceptance criteria, Inbox captures, reached
follow-ups, and past planning dates are not review debt. Keeping an item active,
parked, or for later explicitly acknowledges it; merely opening it does not.
Review age never adds work to Today. Healthy future waiting follows its own
revisit date rather than generic inactivity.

Optional owner/effort planning tools remain available inside Review without
becoming another required workflow.

The optional **Aufräumrunde** (More, when the Home Assistant AI Task is
configured) is a planning-clarity pass over semantic work-item quality. Machbar
Review/Stuck Detection handles mechanical workflow hygiene such as owner, dates,
waiting/blocking state, stale age, status, and graph next-action gaps. The AI
must not echo those facts as findings; it asks one focused question about the
thinking artifact instead: is the title an actual action, is a decision hidden
inside it, what does done mean, what is the first uncertainty-reducing slice,
does an incident need aftermath, or is this really information? If the only
problem is mechanical, the AI should leave the item alone. Suggestions are
never applied automatically. The AI receives only compact `planningContext`
when useful: relevant open/waiting/done children, the current next action, and
existing acceptance criteria. Empty/default fields are omitted so this context
helps prevent duplicate suggestions without dumping the graph. Each card
that returns `leave_alone` is shown as a quiet **Passt so** confirmation after
cards that need thought or action; it remains available for **Hinten anstellen**
or **Öffnen**.
offers **Hinten anstellen** (acknowledge like Review), **Öffnen**,
**Einschätzung ausblenden** (hides the card, leaves the item unchanged), or one
button that answers the question. For text answers (new title, done-when,
decision/first step/follow-up, admin step) the card shows the suggestion as
an editable answer; the button opens a small confirmation that shows exactly
what will change (old and new title, the task to create and where, the
criterion, or the notes entry). Only its confirm button (for example
**Umbenennen** or **Teilaufgabe anlegen**) changes the item. The change and
hiding the card happen together: either the item is improved and the card
disappears, or nothing changes and the sheet keeps the draft and shows the
error. The sheet says so; the item is not marked reviewed, which stays the
separate **Hinten anstellen** action. Buttons say
what they really do: where Machbar has no direct conversion (for example to
information) the button reads **Öffnen und als Information prüfen**. Items Machbar could not
assess stay visible as cards; **Erneut versuchen** (on the card, or once in the
banner when several failed) only re-asks for those items and keeps the
existing cards.

### 6. Inventory

**Alles** is exhaustive access to every non-deleted ordinary project and task.
Projects/stories and standalone task trees appear as first-class inventory.
Project details own their complete outlines, including nested child stories, so
descendants are not dumped twice by default; search can still return a matching
nested task directly.

Alles answers where an item is even when Today, Review, Inbox, and Waiting do
not currently surface it.

The main **Projekte** tab shows active projects first and backlog projects in a
visible **Später / noch nicht aktiv** section that starts collapsed. Completed
and archived projects stay folded unless search reveals them.

## People and responsibility

Machbar distinguishes project accountability from task assignment.

An active project has one **driver**: the person responsible for keeping the
outcome moving and noticing when it is stuck. Individual tasks can belong to
other people, inherit responsibility from the project or parent task, or
remain shared.

This is deliberately lightweight. The driver is not a manager or exclusive
executor; it is the household member who currently holds the thread.

## Projects describe outcomes

A project represents a result that requires more than one action. It contains:

- a title describing the outcome;
- free-form Markdown notes for context and decisions;
- ordered, checkable acceptance criteria under “Erledigt, wenn …”;
- a driver, dates, tags, and a nested story/task outline.

Projects move through backlog, active, completed, and archived states. Machbar
does not automatically complete a project when its tasks are done; a person
reviews the outcome against its acceptance criteria. Criteria are optional, but
once present they are binding: every remaining criterion must be checked before
completion. If project criteria remain after Project → Task conversion, the
same criteria remain editable and are enforced when completing the task.
If open tasks remain when completion is requested, Machbar asks the
driver to explicitly cancel or move each one first rather than silently leaving
inconsistent work attached to a finished project. These choices and any
unchecked criteria remain a local draft until the person confirms completion;
the server applies the selected task moves/cancellations, criterion checks,
and project completion in one transaction. Closing the sheet or a stale
revision leaves all work untouched. Completion stays outcome-based, so not
every task must be Done, but no open task branch is left attached without an
explicit disposition. Starting a project requires a driver plus an executable
progress path or intentional healthy future waiting.

Planning keeps two kinds of blockers distinct. “Wartet auf” records an
external response; “Voraussetzungen” links another Machbar task that must be
completed first. Both can apply to the same task. A waiting follow-up records
the outcome together with the choice to continue waiting (and its next
revisit) or end the external wait. Ending that wait does not remove task
prerequisites. Prerequisite changes use revision-checked dependency commands;
a conflict keeps the planning sheet open so the person can retry against the
refreshed task.

**Backlog** is the one reversible "later / not active" state; normal
activation rules apply whenever a backlog project is picked back up.
Returning an active project to backlog preserves dates, recurrence, reminders,
waits, history, and descendant statuses. Household projects still release their
driver when parked. Later activation affects only the selected project, not
its ancestors or independently parked descendants.
**Archived** means retired: abandoned or historical work that is not expected
to return to activity. A completed project may still be archived. Restoring an
archived project always returns it to backlog first — there is no direct
archived-to-active shortcut — so the same driver/progress-path checks apply
before it can be active again. Because completed and archived projects have no
further forward step, they show no primary swipe action; reopening or
restoring is a deliberate action from the status controls rather than the
one-tap default.

Deleting a project always asks explicitly what should happen to its tasks:
keep them as standalone tasks detached from the deleted project, or delete
the whole task tree along with it. Neither choice is a silent default.

![Machbar's mobile Projects view with active and stuck household projects](images/projects-mobile.png)

## Tasks, outlines, and dependencies

Tasks and stories can be nested to arbitrary depth. A project outline can be
reorganized with drag, touch, keyboard controls, or a searchable move sheet.
Project **Struktur → Verschieben …** uses the same destination picker to move
a whole project subtree under another project or to the top level. Destination
selection, driver decisions and an authored progress path stay local until one
revision-checked transaction commits. Cycles, scope changes and stale source,
descendant or ancestor revisions reject the whole operation.

Task → Project conversion works inside a project and below a task without
detaching first. Effective tags and physical contexts become explicit project
values. An active project's driver uses the task's effective owner; a household
backlog project has no driver. Retained actions and descendants keep their
ownership modes: tasks inheriting from the project may temporarily be unassigned
in backlog, then follow the selected driver and later driver changes. Nested
tasks inherit through their task parent, respecting explicit and unassigned
overrides. Explicit assignments remain unchanged. Task-only obligations,
including execution windows, use the existing retained-action mapping.
A child project below a task is reachable from that task's detail steps and has
mixed-role hierarchy breadcrumbs. Project → Task preserves the direct parent
and position when all descendants are tasks; task descendants and structured
criteria stay attached. A project with a project anywhere in its subtree is
still unsupported because task lifecycle/outline commands do not yet represent
project descendants. Move those child projects out first. A task containing open
child projects likewise requires moving them out before its task
completion/cancellation cascade. Completed or archived project subtrees stay
untouched when their containing task completes or is cancelled. Archived projects
and the existing incompatible recurrence/wait mappings remain guarded. Nested
conversion and project moves do not activate ancestors. No merge or compound undo is
included in this slice (issue #167 phase 6a, original cases 59–61 and 63).

For legacy mixed-visibility trees, direct task completion and cancellation
and refinement cancellation consider only descendants authorized for the
caller. MCP task commands also respect the credential's scope. An accessible
open child project still blocks the containing task's transition.

Mixed task/project sibling groups share one direct-parent order. Creation,
successor insertion and moves count both roles. Reindexing touches only changed
positions and increments those siblings' revisions, so pending edits or
conversions cannot overwrite a later reorder. A task containing an open project
is a container for next-action and ordinary Today selection, including standalone
tasks; the child project's own next action remains available through that project.
Terminal project subtrees do not block that task or participate in its cascade.

Responsibility and tags can flow down from a project or parent task. A child
can override or explicitly exclude inherited values when the general context
does not apply.

Dependencies express execution order across tasks.

## Tags and effort

Reusable tags can represent areas, people or organizations, or general labels.
Project tags flow into their task tree unless excluded, and
lists can group work by selected tag kinds.

Optional S/M/L/XL effort is a household planning aid. It helps reveal work
that may be too large or unevenly distributed; it does not calculate velocity
or introduce sprint commitments.

## Method influences

Machbar borrows tools, not doctrine:

| Influence | Adaptation in Machbar |
|-----------|-----------------------|
| **GTD** | Fast capture, clarification, next actions, Waiting, Someday, and review-oriented views |
| **org-mode** | Nested outlines, lightweight metadata, notes close to tasks, and structure that remains editable |
| **Scrum** | Outcome-oriented projects, completion criteria, a visible driver, backlog clarification, and effort refinement |

There are no required sprints, stand-ups, story points, or formal review
ceremonies. The household decides how much structure is useful.

## Mobile interaction

The primary controls are sized for touch. Common workflow transitions are
available through a configurable right swipe, while a left swipe or overflow
button reveals focused actions. Status remains a read-only badge; named
buttons perform only transitions that are legal for the current item.

Gestures are shortcuts rather than requirements. The same work remains
available through visible buttons, sheets, and keyboard-accessible controls.
Keyboard users can press `?` for contextual help derived from the same command
registry as the shortcuts. `g` opens a short route-prefix hint, `c` opens the
contextual capture sheet, and `s`/`a`/`n` jump from the active task to its
existing planning, assignment, or notes flow. Structural commands are shown only
inside outlines where structural editing is valid.

## AI-assisted clarification

Tasks and projects offer one **Mit KI klären…** action from their structure
workflow. The default looks for the single most useful improvement; the same
sheet can instead find a next action or improve structure. Eligible tasks also
offer a smaller-steps proposal. Instructions are optional. Machbar sends only
the selected task/project outline and relevant status, dependency, waiting,
owner, date, next-action and completion context to the configured Home Assistant
AI Task. It does not send unrelated household work.

AI results are typed proposals attached to the existing intake job. They can
ask a focused clarification question, recommend no change, propose edits and
new actions, or surface advisory changes that require manual resolution.
Nothing changes until the person reviews and accepts specific executable
changes. Apply checks that the captured outline is still current and uses the
canonical task/project domain operations in one database transaction. AI may
propose explicit task planning dates and reminders, but nothing is scheduled or
activated until accepted changes and any required project decisions are applied.
Smaller-step and typed-refinement proposals retain their separate data contracts and focused
review editors, while sharing the same launch flow, intake job lifecycle and
canonical domain rules. The original task identity and existing children are
preserved.

For task refinements, the typed proposal can carry an intended work date,
deadline, revisit point, and absolute or deadline-relative reminders on an
existing task or a new child. Omitted values preserve existing planning;
explicit clears are shown in the review before Apply. The review uses the
household timezone and applies planning, reminders, content, and accepted
children atomically through canonical task mutations. Commitment decisions
remain explicit and are collected from server-provided requirements.

## Sharing

Machbar participates in both directions:

- **Share into Machbar:** receive a title, text, URL, images, and files; create
  a task or project, or append the material to existing notes. File shares use
  the same destination choices as text shares and survive sign-in.
- **Share from Machbar:** send readable task/project text and a deep link
  through Web Share, with a clipboard fallback.
- From a project, **KI-Prompt erstellen / Create AI prompt** composes a prompt
  from authored instructions and explicitly selected project material. Copy and
  Web Share use the same Markdown. Material notes retain their Markdown content;
  reference-style links are inlined so their targets stay distinct. This
  packages text only and does not invoke an AI service.

Deep-link recipients still need network and authentication access to the same
Machbar deployment.

**Rückblick & Coaching** (under Mehr) assembles the existing deterministic
historical briefing for 30, 90, or 180 days. Household work is the default;
including the selected member's private work requires an explicit scope choice
and a separate confirmation. The page previews the complete package before
sharing. Its coaching instruction is clearly separated from the factual
briefing and encourages discussion of values, responsibilities, trade-offs,
and optional behavior changes without inferring motives or treating activity
counts as priorities. Nothing is sent until the person taps Share, Copy, or a
download action. Share uses the browser/Android share sheet when available;
ChatGPT is only one possible target. The coaching wrap-up remains a human
handover draft until a later phase defines Machbar's import format.

When the optional Paperless-ngx integration is configured, the Markdown editor
can capture a phone photo, choose an image or file, or reference an existing
Paperless document. Paperless stores the bytes; Machbar notes contain only
stable `paperless:<id>` references.

The global `+` action also accepts a photo or file before a task/project exists.
The material remains on the device until the user commits the Capture form.
Existing tasks and projects expose a paperclip action that appends material
without first opening notes editing. Detail views show all referenced material
compactly; task lists show at most the first thumbnail plus an overflow count.

### Mehr: tools and settings (#239)

Mehr separates **Gestalten & Planen** (Kopf freimachen, Woche planen,
Aufräumrunde when Home Assistant is ready, Ziele) from **Überblick & Rückblick**
(Review, Besprechen, Rückblick & Coaching, Aktivitäten). The existing Review
label stays consistent between menu and page. Preferences, household management
and system/admin controls follow in a visually separate settings group; momentum
remains available above the tools. Inventory remains at Today’s search entry.

**Kopf freimachen** / **Clear your mind** discovers thoughts through changing
questions; the playful deck and ordinary Inbox capture workflow are unchanged.
**Rückblick & Coaching** / **Review & coaching** looks back at activities and
development using a local factual briefing, explicit preview and optional handoff
to an external app/coach. Neither rename changes privacy consent or sends data
automatically. Existing `/capture/guided` and `/more/reflection` links remain valid.
