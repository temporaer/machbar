# Home Assistant

Machbar ships a Home Assistant custom integration. Machbar remains a standalone
service; the integration sends zone and `person.*` state, plus explicitly
registered boolean entity states, to it and never exposes the Machbar UI through
Home Assistant. It also provides the narrow,
bidirectional bridge used by **Verarbeiten**: Machbar leases
`intake_analyze`, `cleanup_round_analyze`, and `calendar_create` requests,
and the Home Assistant worker
executes them using the entities configured locally in Home Assistant.

## Install with HACS

1. Open **HACS → Custom repositories**.
2. Add `https://github.com/temporaer/machbar` with category **Integration**.
3. Return to HACS and open **Machbar**.
4. Press **Download** / **Install**, then restart Home Assistant when prompted.
5. Open **Settings → Devices & services → Add integration → Machbar**.
6. Complete the pairing flow below.

The integration requires Home Assistant **2025.8.0 or newer**. Boolean contexts
require the protocol 4 server and component; the server applies the additive
database migration on startup. It continues to accept protocol 3 snapshots for
zone/person updates, but those snapshots cannot publish boolean registrations
or states. Protocol 3 continues to support the existing AI Task and calendar
bridge as well as zones and people while awaiting the component update. Update
Machbar, install the current HACS component, and restart Home Assistant to use
boolean contexts. Pairing, AI Task settings, and calendar settings are
preserved; no YAML migration or re-pair is required.

Protocol 4 snapshot responses remain HTTP 204 and include
`X-Machbar-Snapshot-Outcome: accepted` when applied or `ignored` when an older
or replayed observation is a no-op. The component retries an ignored snapshot
as a quiet baseline with bounded backoff before resuming transition
notifications. Protocol 3 responses retain their original 204 behavior without
this header.

Adding the custom repository only makes Machbar discoverable in HACS; it does
not install the integration. Until tagged releases are published, HACS installs
the development version from the default branch.

## Pair

1. In Machbar, open **More → Home Assistant** and start pairing.
2. In Home Assistant, add the **Machbar** integration.
3. Enter Machbar's HTTP(S) origin and the one-time pairing code.
4. Back in Machbar, map each synchronized Home Assistant person to a household
   member.

The code expires after about ten minutes and can be used once. Re-pairing
rotates the integration token; disconnecting revokes it immediately.

## Configure Verarbeiten

Open **Settings → Devices & services → Machbar → Configure → Settings** and
select:

- an `ai_task.*` entity with the **Generate data** feature; for photos and
  PDFs, the entity must also support AI Task attachments. `.txt` uploads are
  decoded as UTF-8 and appended to the source text rather than sent as
  attachments (invalid UTF-8 is rejected);
- a writable `calendar.*` entity with the **Create event** feature.

The AI Task entity is required; Verarbeiten does not use
`conversation.process`, select a model, or accept model-chosen entity IDs.
Home Assistant and the selected provider remain authoritative for AI execution
and calendar objects. Machbar stores no AI-provider credentials, OpenAI key,
Google credentials, or Home Assistant access token.

## Configure contexts

Open **Settings → Devices & services → Machbar → Configure → Contexts** and add
the boolean signals the household wants to use. Select a `binary_sensor.*` or
`input_boolean.*` entity; other conditions can be combined in Home Assistant
with a template binary sensor. Give the registration a human-readable Machbar
name, choose **Entire household** or one existing `person.*` mapping, and
choose whether newly available work should notify the applicable member.
Notifications default to off. This is an allowlist: only registered signal
states are sent, not signal entity IDs, raw attributes, coordinates, or HA
history.

Registrations keep their identity when their name or entity ID is edited. The
options list shows the source's current state, name, applicability, and
notification policy, including missing sources or unmapped people. Removing a
registration retires it instead of deleting task/project references. Attached
work continues to show that context as inactive/unknown; restoring the same
registration reuses its identity.

Sources are bound to their Home Assistant entity-registry identity, so renaming
an entity does not switch the context to a different entity that reuses its old
ID. Sources without a registry identity (including older registrations made
before identity binding) remain unknown until explicitly edited to select a
registered entity. New sources must have a registry identity. When repairing
an unbound or missing source at the same entity ID, explicitly confirm binding
in the edit form; editing a name alone never rebinds it. Deleted registry
entries also remain unknown. Context names are limited to 255 UTF-16 units.
An invalid legacy name remains in HA for repair; its snapshot uses a temporary
inactive/unknown placeholder, preserving the registration identity and other
snapshot data.

Assign contexts in the existing task and project context pickers. Multiple
required contexts use AND semantics and continue to inherit or override through
the existing project/task rules. A boolean may be selected while off. `on` is
known available; `off` is known unavailable; missing, unknown, unavailable,
unmapped, retired, or stale data is unknown and follows Machbar's existing
fail-open availability behavior. A personal signal applies only to its selected
person's currently mapped Machbar member; it does not identify any other
household member. Household signals are evaluated for each authorized member
independently, so requirements are never combined across different people.

Contexts affect availability only. They do not change task status, ownership,
deadlines, reminders, priority, blockers, project activation, or automatic task
creation. Geographic zones remain auto-registered: `zone.home` stays quiet and
other zone-entry notifications retain their existing behavior. A boolean sends
a context-entry notification only when its explicit policy is enabled and its
known off-to-on transition makes the whole required context set available.
Heartbeats, startup snapshots, duplicates, unknown-to-known recovery, and quiet
signals do not create transition notifications.

On an accepted snapshot, and again before each delivery attempt, Machbar retires
an existing recipient/task context opportunity when its effective requirements
are no longer known available, the task is no longer visible and executable for
that recipient, or the causal trigger is no longer opted in. Boolean-triggered
opportunities retain the existing executable-work selection check; ordinary
zone-entry opportunities do not gain that Today-selection gate. Delivery and
push-service retention are limited to the five-minute absolute lifetime from
event creation. The service worker checks validity before and after display.
While the app is reachable, refresh, reconnect, and a visible foreground check
every 60 seconds can close the matching stale notification. This is best effort:
offline devices or closed workers may not receive a wake, and browser
user-visible push policies prevent relying on a silent cancellation push.
No cancellation notification is shown, and removal from OS notification history
is not guaranteed.

The component retains normalized person `in_zones` observations even while a
zone is absent from the current catalog, but publishes only memberships whose
zones are currently registered. Catalog changes are quiet; adding or restoring
a zone can therefore repair the published membership without another person
state change or a spurious entry notification.

The same AI Task entity also powers the **Aufräumrunde** (More →
Aufräumrunde): Machbar sends a few sampled work items with coaching
instructions, and the worker returns structured, advisory results through the
`CLEANUP_ROUND_STRUCTURE` schema. That schema enforces only the response
envelope: vocabularies are described rather than closed enums, every result
field is optional and nullable, and unknown result keys are dropped. Machbar
validates every entry, rejects incomplete or unknown values per entry, and
keeps the valid ones, so one malformed item does not discard the others. Update the custom component together with
Machbar; an older component reports the new request kind as unsupported.

The worker long-polls Machbar, executes only the three fixed request kinds, and
posts the result with its lease token. Machbar can retry expired leases and
bounded transient failures; this is not an arbitrary Home Assistant RPC
channel. Home Assistant must be online while an intake is analyzed or while a
reviewed calendar event is being created.

## Data and behavior

Home Assistant sends complete snapshots of zone names and person-to-zone
presence, plus state and observation time for the configured boolean
registrations. Coordinates and arbitrary entity attributes are never sent.
Machbar exposes both kinds in the existing physical-context catalog; only
geographic zones are rendered as a person's location.

Context requirements do not change blockers, executability, dependencies,
project activation readiness, canonical next actions, or stuck diagnosis.
Disconnected, unknown, retired, unmapped, and data older than 30 minutes all
fail open. A known `off` boolean is unavailable, not unknown.

Verarbeiten is an intake/clarification adapter rather than a calendar system or
AI assistant. The review page remains the human decision point. Calendar
events are created with a `machbar-ref:<correlation-id>` marker so retries are
idempotent; Machbar records the recovered UID as provenance for related work
items, but does not perform calendar lifecycle synchronization.
