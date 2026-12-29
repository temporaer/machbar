"""Machbar Home Assistant integration."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from typing import Any

from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import EVENT_STATE_CHANGED, STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import (
    ConfigEntryAuthFailed,
    ConfigEntryNotReady,
    ServiceValidationError,
)
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.event import async_call_later, async_track_time_interval
from homeassistant.helpers import config_validation as cv, entity_registry as er, selector
import voluptuous as vol
from dataclasses import dataclass

from .client import (
    ApplicationError,
    CannotConnect,
    InvalidAuth,
    MachbarClient,
    UnsupportedVersion,
)
from .const import (
    CONF_ORIGIN,
    CONF_TOKEN,
    CONF_BOOLEAN_CONTEXTS,
    DOMAIN,
    PUSH_DELAY_SECONDS,
    SNAPSHOT_REFRESH_SECONDS,
    SNAPSHOT_RETRY_INITIAL_SECONDS,
    SNAPSHOT_RETRY_MAX_SECONDS,
)
from .snapshot import build_snapshot, source_entity_id
from .worker import RequestWorker

_LOGGER = logging.getLogger(__name__)
SERVICE_SYNC_TASK = "sync_task"
MAX_QUEUED_SNAPSHOTS = 64
MAX_QUEUED_AGE = timedelta(minutes=25)


@dataclass
class MachbarRuntime:
    publisher: "SnapshotPublisher"
    worker: RequestWorker


def _sync_task_schema() -> vol.Schema:
    deadline_reminder_schema = vol.Schema(
        {
            vol.Required("days_before"): vol.All(int, vol.Range(min=0)),
            vol.Required("time"): vol.All(
                str, cv.matches_regex(r"^([01]\d|2[0-3]):[0-5]\d$")
            ),
            vol.Required("timezone"): str,
        }
    )
    deadline_reminder_item_schema = vol.Schema({
        vol.Required("key"): vol.All(str, vol.Length(min=1)),
        vol.Required("days_before"): vol.All(int, vol.Range(min=0)),
        vol.Required("time"): vol.All(
            str, cv.matches_regex(r"^([01]\d|2[0-3]):[0-5]\d$")
        ),
        vol.Required("timezone"): str,
    })

    def validate_deadline_reminders(value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list):
            raise vol.Invalid("Deadline reminders must be a list.")
        validated = [deadline_reminder_item_schema(item) for item in value]
        keys = [item["key"] for item in validated]
        if len(keys) != len(set(keys)):
            raise vol.Invalid("Deadline reminder keys must be unique.")
        return validated

    deadline_reminders_schema = validate_deadline_reminders

    def validate_sync_task_availability(value: dict[str, Any]) -> dict[str, Any]:
        if "revisit_at" in value:
            return value
        has_at = "not_before_at" in value
        has_date = "not_before_date" in value
        if has_at != has_date:
            raise vol.Invalid(
                "not_before_at and not_before_date must be supplied together."
            )
        if (
            has_at
            and (value["not_before_at"] is None) != (value["not_before_date"] is None)
        ):
            raise vol.Invalid(
                "not_before_at and not_before_date must both be set or both be null."
            )
        return value

    def validate_occurrence(value: dict[str, Any]) -> dict[str, Any]:
        if "occurrence_key" in value and (
            not value["occurrence_key"].strip()
            or not value["relevant"]
            or not value.get("title", "").strip()
            or not value.get("scheduled_date")
            or value.get("reactivate_completed") is True
        ):
            raise vol.Invalid(
                "Routine occurrences require relevant=true, a title, scheduled_date "
                "and a nonempty occurrence_key, without reactivate_completed."
            )
        return value

    return vol.Schema(
        vol.All(
            {
                vol.Required("config_entry_id"): str,
                vol.Required("source_key"): selector.TemplateSelector(),
                vol.Required("relevant"): bool,
                vol.Optional("occurrence_key"): vol.All(str, vol.Length(min=1, max=128)),
                vol.Optional("title"): str,
                vol.Optional("person"): vol.Any(
                    selector.EntitySelector(
                        selector.EntitySelectorConfig(domain="person")
                    ),
                    None,
                ),
                vol.Optional("scheduled_date"): vol.Any(str, None),
                vol.Optional("due_date"): vol.Any(str, None),
                vol.Optional("revisit_at"): vol.Any(str, None),
                vol.Optional("not_before_at"): vol.Any(str, None),
                vol.Optional("not_before_date"): vol.Any(str, None),
                vol.Optional("notes"): vol.Any(str, None),
                vol.Optional("reactivate_completed", default=False): bool,
                vol.Optional("overwrite_notes", default=False): bool,
                vol.Optional("deadline_reminder"): vol.Any(None, deadline_reminder_schema),
                vol.Optional("deadline_reminders"): vol.Any(
                    None, deadline_reminders_schema
                ),
                vol.Optional("priority"): vol.Any(int, None),
                vol.Optional("size"): vol.Any(vol.In(["S", "M", "L", "XL"]), None),
            },
            validate_sync_task_availability,
            validate_occurrence,
        )
    )


CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, _config: dict[str, Any]) -> bool:
    """Register the action independently of config-entry availability."""
    if hass.services.has_service(DOMAIN, SERVICE_SYNC_TASK):
        return True

    async def handle_sync_task(call: Any) -> None:
        requested_entry = call.data["config_entry_id"]
        target = hass.config_entries.async_get_entry(requested_entry)
        if target is None or target.domain != DOMAIN:
            raise ServiceValidationError(
                "The selected config entry is not a Machbar integration."
            )
        if target.state is not ConfigEntryState.LOADED:
            raise ServiceValidationError(
                "The selected Machbar config entry is not loaded."
            )
        if CONF_ORIGIN not in target.data or CONF_TOKEN not in target.data:
            raise ServiceValidationError(
                "The selected Machbar config entry is not usable."
            )
        client = MachbarClient(
            async_get_clientsession(hass),
            target.data[CONF_ORIGIN],
            target.data[CONF_TOKEN],
        )
        payload = {
            "sourceKey": call.data["source_key"],
            "relevant": call.data["relevant"],
        }
        for source, target_name in (
            ("occurrence_key", "occurrenceKey"),
            ("title", "title"),
            ("person", "person"),
            ("scheduled_date", "scheduledDate"),
            ("due_date", "dueDate"),
            ("revisit_at", "revisitAt"),
            ("not_before_at", "notBeforeAt"),
            ("not_before_date", "notBeforeDate"),
            ("notes", "notes"),
            ("reactivate_completed", "reactivateCompleted"),
            ("overwrite_notes", "overwriteNotes"),
            ("deadline_reminder", "deadlineReminder"),
            ("deadline_reminders", "deadlineReminders"),
            ("priority", "priority"),
            ("size", "size"),
        ):
            if source in call.data:
                value = call.data[source]
                if source == "deadline_reminder" and value is not None:
                    value = {
                        "daysBefore": value["days_before"],
                        "time": value["time"],
                        "timezone": value["timezone"],
                    }
                if source == "deadline_reminders" and value is not None:
                    value = [
                        {
                            "key": reminder["key"],
                            "daysBefore": reminder["days_before"],
                            "time": reminder["time"],
                            "timezone": reminder["timezone"],
                        }
                        for reminder in value
                    ]
                payload[target_name] = value
        await client.sync_task(payload)

    hass.services.async_register(
        DOMAIN,
        SERVICE_SYNC_TASK,
        handle_sync_task,
        schema=_sync_task_schema(),
    )
    return True


class SnapshotPublisher:
    """Publish complete snapshots and coalesce bursts of state events."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self._hass = hass
        self._entry = entry
        self._client = MachbarClient(
            async_get_clientsession(hass),
            entry.data[CONF_ORIGIN],
            entry.data[CONF_TOKEN],
        )
        self._cancel_listener: Any = None
        self._cancel_registry_listener: Any = None
        self._source_ids: set[str] = set()
        self._cancel_scheduled: Any = None
        self._cancel_refresh: Any = None
        self._cancel_retry: Any = None
        self._push_task: asyncio.Task[None] | None = None
        self._queued_snapshots: list[dict[str, Any]] = []
        self._people_shadow: dict[str, dict[str, Any]] = {}
        self._boolean_shadow: dict[str, str] = {}
        self._source_registrations: dict[str, list[dict[str, Any]]] = {}
        self._snapshot_clock = hass.data.setdefault(f"{DOMAIN}_snapshot_clock", {})
        self._acknowledged_clock = hass.data.setdefault(
            f"{DOMAIN}_snapshot_ack_clock", {}
        )
        self._clock_key = entry.entry_id
        self._zone_ids: set[str] = set()
        self._zone_shadow: dict[str, dict[str, Any]] = {}
        self._overflow_recovery = False
        self._overflow_baseline: dict[str, Any] | None = None
        self._overflow_dirty = False
        self._clock_recovery = False
        self._clock_reset_attempted = False
        self._retry_delay_seconds = SNAPSHOT_RETRY_INITIAL_SECONDS
        self._stopped = False
        self._starting = False

    async def async_start(self) -> None:
        """Push initial state and subscribe for relevant changes."""
        self._starting = True
        self._source_registrations = self._registered_sources()
        self._source_ids = set(self._source_registrations)
        initial = self._reset_projection()
        self._cancel_listener = self._hass.bus.async_listen(
            EVENT_STATE_CHANGED, self._state_changed
        )
        self._cancel_registry_listener = self._hass.bus.async_listen(
            er.EVENT_ENTITY_REGISTRY_UPDATED, self._registry_changed
        )
        try:
            try:
                await self._async_push(initial)
            except ApplicationError as err:
                if err.error_code != "snapshot_observation_out_of_window":
                    if err.error_code != "snapshot_not_applied":
                        raise
                    self._begin_quiet_recovery()
                else:
                    self._snapshot_clock[self._clock_key] = self._acknowledged_clock.get(
                        self._clock_key, 0
                    )
                    initial = self._reset_projection()
                    try:
                        await self._async_push(initial)
                    except ApplicationError as retry_err:
                        if retry_err.error_code == "snapshot_observation_out_of_window":
                            raise ConfigEntryNotReady(
                                "Home Assistant clock is outside Machbar's accepted window"
                            ) from retry_err
                        if retry_err.error_code != "snapshot_not_applied":
                            raise
                        self._begin_quiet_recovery()
            if self._queued_snapshots and self._queued_snapshots[0] is initial:
                self._queued_snapshots.pop(0)
        except BaseException:
            await self.async_stop()
            raise
        finally:
            self._starting = False
        self._cancel_refresh = async_track_time_interval(
            self._hass,
            self._scheduled_refresh,
            timedelta(seconds=SNAPSHOT_REFRESH_SECONDS),
        )
        if (
            self._queued_snapshots
            and self._push_task is None
            and self._cancel_retry is None
        ):
            self._push_task = self._hass.async_create_task(
                self._async_push_safely(), f"{DOMAIN} snapshot push", eager_start=False
            )

    @callback
    def _state_changed(self, event: Event) -> None:
        if self._stopped:
            return
        entity_id = event.data.get("entity_id", "")
        configured = {
            self._entry.options.get("ai_task_entity_id"),
            self._entry.options.get("calendar_entity_id"),
        }
        configured.update(self._source_ids)
        if not entity_id.startswith(("person.", "zone.")) and entity_id not in configured:
            return
        old_state = event.data.get("old_state")
        new_state = event.data.get("new_state")
        if old_state is None or new_state is None:
            changed = self._project_membership_change(entity_id, new_state)
        else:
            changed = self._project_event(entity_id, old_state, new_state)
        if not changed or self._cancel_retry is not None:
            return
        if self._cancel_scheduled is not None:
            self._cancel_scheduled()
        self._cancel_scheduled = async_call_later(
            self._hass, PUSH_DELAY_SECONDS, self._scheduled_push
        )

    def _registered_sources(self) -> dict[str, list[dict[str, Any]]]:
        sources: dict[str, list[dict[str, Any]]] = {}
        for context in self._entry.options.get("boolean_contexts", []):
            if not isinstance(context, dict):
                continue
            entity_id = source_entity_id(self._hass, context)
            if entity_id is not None:
                sources.setdefault(entity_id, []).append(context)
        return sources

    def _seed_projection(self, snapshot: dict[str, Any]) -> None:
        self._zone_shadow = {
            context["externalId"]: dict(context) for context in snapshot["contexts"]
        }
        self._zone_ids = set(self._zone_shadow)
        self._people_shadow = {}
        for person in snapshot["people"]:
            state = self._hass.states.get(person["externalId"])
            self._people_shadow[person["externalId"]] = (
                self._person_projection(state)
                if state is not None
                else {
                    "name": person["name"],
                    "state": person["state"],
                    "contexts": list(person["contexts"]),
                }
            )
        self._boolean_shadow = {
            context["registrationId"]: context["state"]
            for context in snapshot["booleanContexts"]
        }

    def _next_observed_at(self) -> str:
        current_ms = int(datetime.now(UTC).timestamp() * 1000)
        last_observed_ms = self._snapshot_clock.get(self._clock_key, 0)
        last_observed_ms = max(current_ms, last_observed_ms + 1)
        self._snapshot_clock[self._clock_key] = last_observed_ms
        return (
            datetime.fromtimestamp(last_observed_ms / 1000, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    def _capture_snapshot(self, allow_transition_notifications: bool) -> dict[str, Any]:
        snapshot = build_snapshot(
            self._hass,
            self._entry,
            allow_transition_notifications=allow_transition_notifications,
        )
        snapshot["observedAt"] = self._next_observed_at()
        snapshot["contexts"] = [
            dict(self._zone_shadow[zone_id]) for zone_id in sorted(self._zone_shadow)
        ]
        snapshot["people"] = [
            {
                "externalId": person_id,
                **{
                    **self._people_shadow[person_id],
                    "contexts": [
                        zone_id
                        for zone_id in self._people_shadow[person_id]["contexts"]
                        if zone_id in self._zone_ids
                    ],
                },
            }
            for person_id in sorted(self._people_shadow)
        ]
        for context in snapshot["booleanContexts"]:
            if context["active"]:
                context["state"] = self._boolean_shadow.get(
                    context["registrationId"], "unknown"
                )
            context["observedAt"] = snapshot["observedAt"]
        return snapshot

    def _reset_projection(self) -> dict[str, Any]:
        self._queued_snapshots.clear()
        live_snapshot = build_snapshot(self._hass, self._entry)
        self._seed_projection(live_snapshot)
        baseline = self._capture_snapshot(False)
        self._queued_snapshots.append(baseline)
        if self._overflow_recovery:
            self._overflow_baseline = baseline
            self._overflow_dirty = False
        return baseline

    def _begin_quiet_recovery(self) -> None:
        self._overflow_recovery = True
        self._reset_projection()
        self._overflow_dirty = True
        self._schedule_retry()

    def _person_projection(self, state: Any) -> dict[str, Any]:
        known = state.state not in (STATE_UNKNOWN, STATE_UNAVAILABLE)
        zone_ids = state.attributes.get("in_zones", [])
        return {
            "name": str(state.attributes.get("friendly_name") or state.name),
            "state": "known" if known else "unknown",
            "contexts": [
                zone_id
                for zone_id in zone_ids
                if isinstance(zone_id, str)
            ]
            if known and isinstance(zone_ids, (list, tuple))
            else [],
        }

    @staticmethod
    def _boolean_value(state: Any) -> str:
        return state.state if state.state in ("on", "off") else "unknown"

    def _project_membership_change(self, entity_id: str, new_state: Any) -> bool:
        if self._overflow_recovery:
            self._overflow_dirty = True
            return False
        if entity_id.startswith("person."):
            if new_state is None:
                self._people_shadow.pop(entity_id, None)
            else:
                self._people_shadow[entity_id] = self._person_projection(new_state)
        elif entity_id.startswith("zone."):
            if new_state is None:
                self._zone_shadow.pop(entity_id, None)
                self._zone_ids.discard(entity_id)
            else:
                self._zone_shadow[entity_id] = self._zone_projection(new_state)
                self._zone_ids.add(entity_id)
        elif entity_id in self._source_registrations:
            for context in self._source_registrations[entity_id]:
                self._boolean_shadow[context["id"]] = (
                    self._boolean_value(new_state) if new_state else "unknown"
                )
        return self._append_snapshot(False)

    @staticmethod
    def _zone_projection(state: Any) -> dict[str, Any]:
        return {
            "externalId": state.entity_id,
            "name": str(state.attributes.get("friendly_name") or state.name),
            "notifyOnAvailable": state.entity_id != "zone.home",
        }

    def _project_event(
        self, entity_id: str, old_state: Any, new_state: Any
    ) -> bool:
        if self._overflow_recovery:
            self._overflow_dirty = True
            return False
        allow_transition = False
        changed = False
        if entity_id.startswith("person."):
            previous = self._person_projection(old_state)
            current = self._person_projection(new_state)
            if self._people_shadow.get(entity_id) != previous:
                return self._enqueue_live_baseline()
            changed = previous != current
            if previous["state"] == current["state"] == "known":
                allow_transition = bool(
                    set(current["contexts"]) - set(previous["contexts"])
                )
            self._people_shadow[entity_id] = current
        elif entity_id in self._source_registrations:
            previous = self._boolean_value(old_state)
            current = self._boolean_value(new_state)
            for context in self._source_registrations[entity_id]:
                registration_id = context.get("id")
                if not isinstance(registration_id, str):
                    return self._enqueue_live_baseline()
                if self._boolean_shadow.get(registration_id) != previous:
                    return self._enqueue_live_baseline()
                self._boolean_shadow[registration_id] = current
                changed = changed or previous != current
                allow_transition = allow_transition or (
                    previous == "off" and current == "on"
                )
        else:
            if entity_id.startswith("zone."):
                old_zone = self._zone_projection(old_state)
                new_zone = self._zone_projection(new_state)
                if old_zone == new_zone:
                    return False
                self._zone_shadow[entity_id] = new_zone
                return self._append_snapshot(False)
            return self._append_snapshot(False)
        if changed:
            return self._append_snapshot(allow_transition)
        return False

    def _append_snapshot(self, allow_transition: bool, *, force: bool = False) -> bool:
        snapshot = self._capture_snapshot(allow_transition)
        if not force and self._queued_snapshots and self._same_projection(
            self._queued_snapshots[-1], snapshot
        ):
            return False
        if len(self._queued_snapshots) >= MAX_QUEUED_SNAPSHOTS:
            self._overflow_baseline = self._reset_projection()
            self._overflow_recovery = True
            self._overflow_dirty = False
            return True
        self._queued_snapshots.append(snapshot)
        return True

    @staticmethod
    def _same_projection(left: dict[str, Any], right: dict[str, Any]) -> bool:
        def normalized(snapshot: dict[str, Any]) -> dict[str, Any]:
            value = dict(snapshot)
            value.pop("observedAt", None)
            value.pop("allowTransitionNotifications", None)
            value["booleanContexts"] = [
                {key: item for key, item in context.items() if key != "observedAt"}
                for context in snapshot["booleanContexts"]
            ]
            return value

        return normalized(left) == normalized(right)

    def _enqueue_live_baseline(self, *, force: bool = False) -> bool:
        live_snapshot = build_snapshot(self._hass, self._entry)
        self._seed_projection(live_snapshot)
        return self._append_snapshot(False, force=force)

    def _reset_projection_if_stale(self) -> None:
        if not self._queued_snapshots:
            return
        oldest = datetime.fromisoformat(
            self._queued_snapshots[0]["observedAt"].replace("Z", "+00:00")
        )
        if datetime.now(UTC) - oldest > MAX_QUEUED_AGE:
            self._reset_projection()

    @callback
    def _registry_changed(self, _event: Event) -> None:
        if self._stopped:
            return
        current = self._registered_sources()
        if current == self._source_registrations:
            return
        previous = self._source_registrations
        self._source_registrations = current
        self._source_ids = set(current)
        if self._overflow_recovery:
            self._overflow_dirty = True
            return
        previous_sources = {
            context["id"]: entity_id
            for entity_id, contexts in previous.items() for context in contexts
        }
        current_sources = {
            context["id"]: entity_id
            for entity_id, contexts in current.items() for context in contexts
        }
        for registration_id in previous_sources.keys() | current_sources.keys():
            if previous_sources.get(registration_id) != current_sources.get(registration_id):
                state = self._hass.states.get(current_sources.get(registration_id, ""))
                self._boolean_shadow[registration_id] = self._boolean_value(state) if state else "unknown"
        if not self._append_snapshot(False) or self._cancel_retry is not None:
            return
        if self._cancel_scheduled is not None:
            self._cancel_scheduled()
        self._cancel_scheduled = async_call_later(
            self._hass, PUSH_DELAY_SECONDS, self._scheduled_push
        )

    @callback
    def _scheduled_push(self, _now: Any) -> None:
        self._cancel_scheduled = None
        if self._stopped:
            return
        if self._cancel_retry is not None:
            return
        if not self._queued_snapshots:
            self._append_snapshot(False)
        if not self._starting and self._push_task is None:
            self._push_task = self._hass.async_create_task(
                self._async_push_safely(), f"{DOMAIN} snapshot push", eager_start=False
            )

    @callback
    def _scheduled_refresh(self, _now: Any) -> None:
        if self._cancel_scheduled is not None:
            self._cancel_scheduled()
            self._cancel_scheduled = None
        self._reset_projection_if_stale()
        if self._overflow_recovery:
            self._overflow_dirty = True
        else:
            self._append_snapshot(
                False, force=self._cancel_retry is not None or self._push_task is not None
            )
        self._scheduled_push(None)

    @callback
    def _scheduled_retry(self, _now: Any) -> None:
        self._cancel_retry = None
        if self._overflow_recovery and (self._overflow_dirty or self._clock_recovery):
            if self._clock_recovery:
                self._snapshot_clock[self._clock_key] = self._acknowledged_clock.get(
                    self._clock_key, 0
                )
            self._reset_projection()
        self._reset_projection_if_stale()
        self._scheduled_push(None)

    def _schedule_retry(self) -> None:
        if self._stopped or self._cancel_retry is not None:
            return
        delay = self._retry_delay_seconds
        self._retry_delay_seconds = min(
            SNAPSHOT_RETRY_MAX_SECONDS,
            self._retry_delay_seconds * 2,
        )
        self._cancel_retry = async_call_later(
            self._hass,
            delay,
            self._scheduled_retry,
        )

    async def _async_push(self, snapshot: dict[str, Any]) -> None:
        await self._client.push_snapshot(snapshot)
        observed_at = datetime.fromisoformat(snapshot["observedAt"].replace("Z", "+00:00"))
        self._acknowledged_clock[self._clock_key] = max(
            self._acknowledged_clock.get(self._clock_key, 0),
            round(observed_at.timestamp() * 1000),
        )

    async def _async_push_safely(self) -> None:
        try:
            while self._queued_snapshots:
                snapshot = self._queued_snapshots[0]
                try:
                    await self._async_push(snapshot)
                except CannotConnect:
                    _LOGGER.warning(
                        "Unable to publish Machbar physical context", exc_info=True
                    )
                    self._schedule_retry()
                    return
                except ApplicationError as err:
                    if err.error_code == "snapshot_not_applied":
                        _LOGGER.warning(
                            "Machbar ignored a physical-context snapshot; retrying a quiet baseline"
                        )
                        self._begin_quiet_recovery()
                        return
                    _LOGGER.error(
                        "Machbar rejected a physical-context snapshot: %s",
                        err.error_code,
                    )
                    if err.error_code == "snapshot_observation_out_of_window":
                        self._snapshot_clock[self._clock_key] = self._acknowledged_clock.get(
                            self._clock_key, 0
                        )
                        self._clock_recovery = True
                    self._overflow_recovery = True
                    self._reset_projection()
                    if self._clock_recovery and not self._clock_reset_attempted:
                        self._clock_reset_attempted = True
                        continue
                    self._schedule_retry()
                    return
                except (InvalidAuth, UnsupportedVersion) as err:
                    _LOGGER.error("Machbar stopped context publishing: %s", err)
                    self._stopped = True
                    self._cancel_callbacks()
                    if isinstance(err, InvalidAuth):
                        self._entry.async_start_reauth(self._hass)
                    return
                except Exception:
                    _LOGGER.exception("Unable to publish Machbar physical context")
                    self._overflow_recovery = True
                    self._reset_projection()
                    self._schedule_retry()
                    return
                else:
                    if self._queued_snapshots and self._queued_snapshots[0] is snapshot:
                        self._queued_snapshots.pop(0)
                    if self._overflow_recovery and snapshot is self._overflow_baseline:
                        if self._overflow_dirty:
                            self._overflow_dirty = False
                            self._overflow_baseline = self._reset_projection()
                        else:
                            self._overflow_recovery = False
                            self._overflow_baseline = None
                    self._retry_delay_seconds = SNAPSHOT_RETRY_INITIAL_SECONDS
                    self._clock_recovery = False
                    self._clock_reset_attempted = False
                    if self._cancel_retry is not None:
                        self._cancel_retry()
                        self._cancel_retry = None
                if self._stopped:
                    return
        finally:
            self._push_task = None

    def _cancel_callbacks(self) -> None:
        if self._cancel_listener is not None:
            self._cancel_listener()
            self._cancel_listener = None
        if self._cancel_registry_listener is not None:
            self._cancel_registry_listener()
            self._cancel_registry_listener = None
        if self._cancel_scheduled is not None:
            self._cancel_scheduled()
            self._cancel_scheduled = None
        if self._cancel_refresh is not None:
            self._cancel_refresh()
            self._cancel_refresh = None
        if self._cancel_retry is not None:
            self._cancel_retry()
            self._cancel_retry = None

    async def async_stop(self) -> None:
        """Remove listeners and cancel pending work."""
        self._stopped = True
        self._cancel_callbacks()
        if self._push_task is not None:
            task = self._push_task
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            self._push_task = None
        self._queued_snapshots.clear()
        self._overflow_recovery = False
        self._overflow_baseline = None
        self._overflow_dirty = False


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Machbar from a config entry."""
    publisher = SnapshotPublisher(hass, entry)
    try:
        await publisher.async_start()
    except InvalidAuth as err:
        raise ConfigEntryAuthFailed("Machbar credentials were rejected") from err
    except CannotConnect as err:
        raise ConfigEntryNotReady("Unable to connect to Machbar") from err

    worker = RequestWorker(hass, entry)
    await worker.async_start()
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = MachbarRuntime(publisher, worker)
    entry.async_on_unload(entry.add_update_listener(_async_reload_entry))
    return True


async def _async_reload_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a Machbar config entry."""
    runtime: MachbarRuntime | None = hass.data.get(DOMAIN, {}).pop(
        entry.entry_id, None
    )
    if runtime is not None:
        await runtime.publisher.async_stop()
        await runtime.worker.async_stop()
    if not hass.data.get(DOMAIN):
        hass.data.pop(DOMAIN, None)
    return True
