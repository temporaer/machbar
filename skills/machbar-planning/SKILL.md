---
name: machbar-planning
description: Prepare a daily or weekly plan using Machbar work and available calendar constraints.
---

# Machbar planning

Read [the shared doctrine](references/doctrine.md) first.

This daily/weekly planning workflow is new; it is not a migration of an existing HA prompt.

1. Establish the requested horizon, household timezone and relevant member/scope. Read available work, including blockers, dates, relevant ancestors and completed work; use the shared doctrine's terminal project lookup when relevant. Disclose partial results rather than assuming a complete inventory.
2. Consult an available calendar for appointments, explicit dates, conflicts and duplicates. If calendar access is unavailable, say the plan cannot account for those constraints; do not infer free time. Research other connected sources only if useful and authorized.
3. Separate real `dueDate` deadlines, intended task `scheduledDate` work and `revisitAt` follow-ups; preserve explicit reminders. A revisit-only project belongs in the plan as a follow-up, not a work commitment: ignore the compact project `scheduledDate` alias, use `revisitAt` in the household timezone and actual child action schedules. An external wait is not finished work. Do not invent durations, priorities, owners, or appointments, and do not require sizing every task.
4. Offer a realistic, explicitly provisional ordering, including uncertainty and decisions where necessary. Keep alternatives as alternatives. Do not silently schedule tasks, book events or activate projects. Make only user-authorized supported changes; a failed or stale write is not applied.
