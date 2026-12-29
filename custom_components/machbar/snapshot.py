"""Build privacy-preserving Home Assistant physical-context snapshots."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import HomeAssistant, State
from homeassistant.config_entries import ConfigEntry
from homeassistant.helpers import entity_registry as er

from .const import PROTOCOL_VERSION
from . import calendar_bridge, intake
from .const import (
    CONF_AI_TASK_ENTITY,
    CONF_BOOLEAN_CONTEXTS,
    CONF_CALENDAR_ENTITY,
    CONF_RETIRED_BOOLEAN_CONTEXTS,
)

_ATTR_IN_ZONES = "in_zones"


def valid_context_name(name: str) -> bool:
    """Match the API's UTF-16 string-length limit."""
    name = name.strip("\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
                      "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
                      "\u2028\u2029\u202f\u205f\u3000\ufeff")
    return bool(name) and len(name.encode("utf-16-le", errors="surrogatepass")) // 2 <= 255


def _name(state: State) -> str:
    return str(state.attributes.get("friendly_name") or state.name)


def source_entity_id(hass: HomeAssistant, context: dict[str, Any]) -> str | None:
    """Resolve the registered source without trusting a reusable entity ID."""
    registry_id = context.get("source_registry_id")
    if not registry_id:
        return None
    registry = er.async_get(hass)
    return next(
        (entity.entity_id for entity in registry.entities.values() if entity.id == registry_id),
        None,
    )


def build_snapshot(
    hass: HomeAssistant,
    entry: ConfigEntry | None = None,
    *,
    allow_transition_notifications: bool = False,
) -> dict[str, Any]:
    """Build a complete snapshot without transmitting coordinates."""
    snapshot_observed_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    zone_states = sorted(
        hass.states.async_all("zone"), key=lambda state: state.entity_id
    )
    context_ids = {state.entity_id for state in zone_states}
    contexts = [
        {
            "externalId": state.entity_id,
            "name": _name(state),
            "notifyOnAvailable": state.entity_id != "zone.home",
        }
        for state in zone_states
    ]

    people = []
    for person in sorted(
        hass.states.async_all("person"), key=lambda state: state.entity_id
    ):
        known = person.state not in (STATE_UNKNOWN, STATE_UNAVAILABLE)
        zone_ids = person.attributes.get(_ATTR_IN_ZONES, [])
        people.append(
            {
                "externalId": person.entity_id,
                "name": _name(person),
                "state": "known" if known else "unknown",
                "contexts": [
                    zone_id for zone_id in zone_ids if zone_id in context_ids
                ]
                if known
                else [],
            }
        )

    options = entry.options if entry else {}
    boolean_contexts: list[dict[str, Any]] = []
    seen_registration_ids: set[str] = set()
    seen_sources: set[tuple[str, str]] = set()
    registrations = [
        *((context, True) for context in options.get(CONF_BOOLEAN_CONTEXTS, [])),
        *((context, False) for context in options.get(CONF_RETIRED_BOOLEAN_CONTEXTS, [])),
    ]
    for context, active in registrations:
        try:
            registration_id = str(UUID(context["id"]))
            name = str(context["name"]).strip()
            entity_id = context["entity_id"]
            registry_id = context.get("source_registry_id")
            applicability = context["applicability"]
            person_entity_id = context.get("person_entity_id")
            notify = context["notify_on_available"]
        except (AttributeError, KeyError, TypeError, ValueError) as err:
            raise ValueError("Invalid boolean context registration") from err
        source_key = ("registry", registry_id) if registry_id else ("unbound", entity_id)
        if (
            not isinstance(entity_id, str)
            or (registry_id is not None and (not isinstance(registry_id, str) or not registry_id))
            or not entity_id.startswith(("binary_sensor.", "input_boolean."))
            or applicability not in ("household", "person")
            or (applicability == "person") != (person_entity_id is not None)
            or (
                applicability == "person"
                and (
                    not isinstance(person_entity_id, str)
                    or not person_entity_id.startswith("person.")
                )
            )
            or not isinstance(notify, bool)
            or registration_id in seen_registration_ids
            or source_key in seen_sources
        ):
            raise ValueError("Invalid boolean context registration")
        seen_registration_ids.add(registration_id)
        seen_sources.add(source_key)
        if not valid_context_name(name):
            name = f"Invalid context ({registration_id})"
            active = False
        current_entity_id = source_entity_id(hass, context) if active else None
        state = hass.states.get(current_entity_id) if current_entity_id else None
        state_value = (
            state.state
            if state is not None and state.state in ("on", "off")
            else "unknown"
        )
        boolean_contexts.append(
            {
                "registrationId": registration_id,
                "name": name,
                "applicability": applicability,
                "personExternalId": person_entity_id,
                "notifyOnAvailable": notify,
                "active": active,
                "state": state_value if active else "unknown",
                "observedAt": snapshot_observed_at,
            }
        )

    return {
        "protocolVersion": PROTOCOL_VERSION,
        "observedAt": snapshot_observed_at,
        "allowTransitionNotifications": allow_transition_notifications,
        "contexts": contexts,
        "people": people,
        "booleanContexts": boolean_contexts,
        "intake": {
            "aiTask": intake.ai_task_capabilities(
                hass, options.get(CONF_AI_TASK_ENTITY)
            ),
            "calendar": calendar_bridge.calendar_capabilities(
                hass, options.get(CONF_CALENDAR_ENTITY)
            ),
        },
    }
