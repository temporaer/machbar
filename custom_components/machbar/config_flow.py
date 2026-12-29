"""Config flow for Machbar."""

from __future__ import annotations

import re
from uuid import uuid4
from typing import Any

import voluptuous as vol
from homeassistant import config_entries
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers import entity_registry as er, selector
from yarl import URL

from .client import (
    CannotConnect,
    InvalidAuth,
    InvalidPairing,
    InvalidResponse,
    MachbarClient,
    UnsupportedVersion,
)
from .const import (
    CONF_INSTANCE_ID,
    CONF_ORIGIN,
    CONF_PAIRING_CODE,
    CONF_PROTOCOL_VERSION,
    CONF_TOKEN,
    DOMAIN,
    CONF_AI_TASK_ENTITY,
    CONF_CALENDAR_ENTITY,
    CONF_BOOLEAN_CONTEXTS,
    CONF_RETIRED_BOOLEAN_CONTEXTS,
)
from .snapshot import source_entity_id, valid_context_name


def normalize_origin(value: str) -> str:
    """Validate and normalize an HTTP origin."""
    try:
        url = URL(value.strip())
    except ValueError as err:
        raise vol.Invalid("invalid URL") from err
    if (
        url.scheme not in ("http", "https")
        or not url.host
        or url.user is not None
        or url.query_string
        or url.fragment
        or url.path not in ("", "/")
    ):
        raise vol.Invalid("URL must be an HTTP origin")
    return str(url.with_path("")).rstrip("/")


class MachbarConfigFlow(config_entries.ConfigFlow, domain=DOMAIN):
    """Configure Machbar through the UI."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> config_entries.ConfigFlowResult:
        """Pair a Home Assistant instance with Machbar."""
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                origin = normalize_origin(user_input[CONF_ORIGIN])
                result = await MachbarClient(
                    async_get_clientsession(self.hass), origin
                ).pair(user_input[CONF_PAIRING_CODE])
            except vol.Invalid:
                errors["base"] = "invalid_url"
            except CannotConnect:
                errors["base"] = "cannot_connect"
            except (InvalidAuth, InvalidPairing):
                errors["base"] = "invalid_pairing"
            except UnsupportedVersion:
                errors["base"] = "unsupported_version"
            except InvalidResponse:
                errors["base"] = "cannot_connect"
            else:
                await self.async_set_unique_id(result[CONF_INSTANCE_ID])
                self._abort_if_unique_id_configured()
                return self.async_create_entry(
                    title="Machbar",
                    data={
                        CONF_ORIGIN: origin,
                        CONF_TOKEN: result[CONF_TOKEN],
                        CONF_INSTANCE_ID: result[CONF_INSTANCE_ID],
                        CONF_PROTOCOL_VERSION: result[CONF_PROTOCOL_VERSION],
                    },
                )

        schema = vol.Schema(
            {
                vol.Required(CONF_ORIGIN): str,
                vol.Required(CONF_PAIRING_CODE): str,
            }
        )
        return self.async_show_form(step_id="user", data_schema=schema, errors=errors)

    @staticmethod
    def async_get_options_flow(entry: config_entries.ConfigEntry):
        return MachbarOptionsFlow(entry)


class MachbarOptionsFlow(config_entries.OptionsFlow):
    """Configure entities and managed task contexts."""

    def __init__(self, entry: config_entries.ConfigEntry) -> None:
        self._entry = entry
        self._selected_context_id: str | None = None
        self._selected_source_entity_id: str | None = None
        self._selected_source_registry_id: str | None = None
        self._confirmation_source: tuple[str, str | None] | None = None

    async def async_step_init(self, user_input: dict[str, Any] | None = None):
        return self.async_show_menu(
            step_id="init",
            menu_options=["settings", "contexts"],
        )

    async def async_step_settings(self, user_input: dict[str, Any] | None = None):
        errors: dict[str, str] = {}
        if user_input is not None:
            from homeassistant.components import ai_task, calendar
            from homeassistant.components.ai_task.const import AITaskEntityFeature
            from homeassistant.components.calendar import CalendarEntityFeature

            ai_id = user_input.get(CONF_AI_TASK_ENTITY)
            cal_id = user_input.get(CONF_CALENDAR_ENTITY)
            if ai_id:
                entity = self.hass.data.get(ai_task.DATA_COMPONENT, {}).get_entity(ai_id)
                if entity is None or not entity.supported_features & AITaskEntityFeature.GENERATE_DATA:
                    errors["base"] = "ai_task_no_generate_data"
            if not errors and cal_id:
                entity = self.hass.data.get(calendar.DATA_COMPONENT, {}).get_entity(cal_id)
                if entity is None or not entity.supported_features & CalendarEntityFeature.CREATE_EVENT:
                    errors["base"] = "calendar_not_writable"
            if not errors:
                return self.async_create_entry(
                    title="",
                    data={
                        **self._entry.options,
                        CONF_AI_TASK_ENTITY: ai_id,
                        CONF_CALENDAR_ENTITY: cal_id,
                    },
                )
        ai_entities = self.hass.states.async_entity_ids("ai_task")
        schema = vol.Schema(
            {
                vol.Optional(CONF_AI_TASK_ENTITY, description={"suggested_value": self._entry.options.get(CONF_AI_TASK_ENTITY)}): selector.EntitySelector(
                    selector.EntitySelectorConfig(domain="ai_task")
                ),
                vol.Optional(CONF_CALENDAR_ENTITY, description={"suggested_value": self._entry.options.get(CONF_CALENDAR_ENTITY)}): selector.EntitySelector(
                    selector.EntitySelectorConfig(domain="calendar")
                ),
            }
        )
        return self.async_show_form(
            step_id="settings",
            data_schema=schema,
            errors=errors,
            description_placeholders={"ai_task_hint": "Add an AI Task entity in your AI provider integration." if not ai_entities else ""},
        )

    def _context_lists(
        self,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        return (
            [dict(context) for context in self._entry.options.get(CONF_BOOLEAN_CONTEXTS, [])],
            [dict(context) for context in self._entry.options.get(CONF_RETIRED_BOOLEAN_CONTEXTS, [])],
        )

    def _household_labels(self) -> dict[str, str]:
        german = self.hass.config.language.lower().startswith("de")
        return {
            "household": "Gesamter Haushalt" if german else "Entire household",
            "person": "Eine Person" if german else "One person",
            "notify": "Ja" if german else "Yes",
            "quiet": "Nein" if german else "No",
            "missing": "Quelle fehlt" if german else "Source missing",
            "unbound": "Quelle nicht gebunden" if german else "Source unbound",
            "invalid_name": "Name ungültig" if german else "Invalid name",
            "unknown": "Unbekannt" if german else "Unknown",
            "off": "Aus" if german else "Off",
            "on": "An" if german else "On",
        }

    def _context_summary(self, contexts: list[dict[str, Any]]) -> str:
        labels = self._household_labels()
        lines: list[str] = []
        for context in contexts:
            entity_id = source_entity_id(self.hass, context)
            state = self.hass.states.get(entity_id) if entity_id else None
            source_state = (
                labels["unbound"] if not context.get("source_registry_id")
                else labels["missing"]
                if state is None
                else labels.get(state.state, state.state)
            )
            if not valid_context_name(str(context.get("name", "")).strip()):
                source_state += f' · {labels["invalid_name"]}'
            person_id = context.get("person_entity_id")
            applies = labels["household"]
            if context["applicability"] == "person":
                person = self.hass.states.get(person_id) if person_id else None
                applies = (
                    person.name if person is not None else person_id or labels["missing"]
                )
            lines.append(
                f'{entity_id or context["entity_id"]} · {context["name"]} · {applies} · '
                f'{labels["notify"] if context["notify_on_available"] else labels["quiet"]} · '
                f"{source_state}"
            )
        return "\n".join(lines)

    def _save_contexts(
        self,
        contexts: list[dict[str, Any]],
        retired: list[dict[str, Any]],
    ):
        return self.async_create_entry(
            title="",
            data={
                **self._entry.options,
                CONF_BOOLEAN_CONTEXTS: contexts,
                CONF_RETIRED_BOOLEAN_CONTEXTS: retired,
            },
        )

    async def async_step_contexts(self, user_input: dict[str, Any] | None = None):
        contexts, retired = self._context_lists()
        return self.async_show_menu(
            step_id="contexts",
            menu_options=[
                "add_context",
                "edit_context",
                "remove_context",
                "restore_context",
                "settings",
                "init",
            ],
            description_placeholders={
                "registered_contexts": self._context_summary(contexts)
                or "—",
                "retired_contexts": self._context_summary(retired) or "—",
            },
        )

    def _applicability_selector(self):
        labels = self._household_labels()
        return selector.SelectSelector(
            selector.SelectSelectorConfig(
                options=[
                    {"value": "household", "label": labels["household"]},
                    {"value": "person", "label": labels["person"]},
                ]
            )
        )

    def _context_form(
        self,
        context: dict[str, Any] | None = None,
        *,
        confirm_source_required: bool = False,
    ) -> vol.Schema:
        defaults = context or {}
        fields = {
                vol.Required(
                    "entity_id",
                    default=source_entity_id(self.hass, defaults) or defaults.get("entity_id"),
                ): selector.EntitySelector(
                    selector.EntitySelectorConfig(
                        domain=["binary_sensor", "input_boolean"]
                    )
                ),
                vol.Required(
                    "name",
                    default=defaults.get("name", ""),
                ): selector.TextSelector(),
                vol.Required(
                    "applicability",
                    default=defaults.get("applicability", "household"),
                ): self._applicability_selector(),
                vol.Optional(
                    "person_entity_id",
                    description={"suggested_value": defaults.get("person_entity_id")},
                ): selector.EntitySelector(
                    selector.EntitySelectorConfig(domain="person")
                ),
                vol.Required(
                    "notify_on_available",
                    default=defaults.get("notify_on_available", False),
                ): selector.BooleanSelector(),
            }
        if context is not None and (
            confirm_source_required
            or source_entity_id(self.hass, context) is None
        ):
            fields[vol.Optional("confirm_source", default=False)] = selector.BooleanSelector()
        return vol.Schema(fields)

    def _valid_context_input(
        self,
        user_input: dict[str, Any],
        *,
        previous: dict[str, Any] | None = None,
        contexts: list[dict[str, Any]],
        retired: list[dict[str, Any]],
    ) -> dict[str, str]:
        errors: dict[str, str] = {}
        entity_id = user_input.get("entity_id", "").strip()
        name = user_input.get("name", "").strip()
        applicability = user_input.get("applicability")
        person_id = user_input.get("person_entity_id") or None
        if not name:
            errors["name"] = "name_required"
        elif not valid_context_name(name):
            errors["name"] = "name_too_long"
        previous_source = source_entity_id(self.hass, previous) if previous else None
        unchanged = previous is not None and entity_id == (previous_source or previous.get("entity_id"))
        selecting_source = not unchanged or user_input.get("confirm_source", False)
        if not entity_id.startswith(("binary_sensor.", "input_boolean.")):
            errors["entity_id"] = "invalid_entity"
        elif self.hass.states.get(entity_id) is None and selecting_source:
            errors["entity_id"] = "entity_missing"
        elif selecting_source and er.async_get(self.hass).async_get(entity_id) is None:
            errors["entity_id"] = "entity_unregistered"
        selected_source = er.async_get(self.hass).async_get(entity_id)
        if any(
            existing.get("id") != (previous or {}).get("id")
            and (
                (
                    existing.get("source_registry_id")
                    and selected_source is not None
                    and existing["source_registry_id"] == selected_source.id
                )
                or (
                    not existing.get("source_registry_id")
                    and existing.get("entity_id") == entity_id
                )
            )
            for existing in contexts + retired
        ):
            errors["entity_id"] = "duplicate_entity"
        if applicability == "household" and person_id is not None:
            errors["person_entity_id"] = "person_not_applicable"
        elif applicability == "person":
            if not isinstance(person_id, str) or len(person_id) > 255 or not re.fullmatch(r"person\.[a-z0-9_]+", person_id):
                errors["person_entity_id"] = "person_required"
            elif self.hass.states.get(person_id) is None and (
                previous is None or person_id != previous.get("person_entity_id")
            ):
                errors["person_entity_id"] = "person_missing"
        return errors

    async def async_step_add_context(
        self, user_input: dict[str, Any] | None = None
    ):
        contexts, retired = self._context_lists()
        errors: dict[str, str] = {}
        if user_input is not None:
            errors = self._valid_context_input(
                user_input,
                contexts=contexts,
                retired=retired,
            )
            if not errors:
                contexts.append(
                    {
                        "id": str(uuid4()),
                        "entity_id": user_input["entity_id"],
                        "source_registry_id": (
                            source.id if (source := er.async_get(self.hass).async_get(user_input["entity_id"])) else None
                        ),
                        "name": user_input["name"].strip(),
                        "applicability": user_input["applicability"],
                        "person_entity_id": user_input.get("person_entity_id")
                        if user_input["applicability"] == "person"
                        else None,
                        "notify_on_available": user_input["notify_on_available"],
                    }
                )
                return self._save_contexts(contexts, retired)
        return self.async_show_form(
            step_id="add_context",
            data_schema=self._context_form(),
            errors=errors,
        )

    async def async_step_edit_context(
        self, user_input: dict[str, Any] | None = None
    ):
        contexts, retired = self._context_lists()
        if self._selected_context_id is None:
            if user_input is not None:
                self._selected_context_id = user_input["registration_id"]
                selected = next(
                    (
                        context
                        for context in contexts
                        if context["id"] == self._selected_context_id
                    ),
                    None,
                )
                if selected is not None:
                    self._selected_source_entity_id = (
                        source_entity_id(self.hass, selected)
                        or selected.get("entity_id")
                    )
                    self._selected_source_registry_id = selected.get(
                        "source_registry_id"
                    )
                    shown_source = er.async_get(self.hass).async_get(
                        self._selected_source_entity_id
                    )
                    self._confirmation_source = (
                        self._selected_source_entity_id,
                        shown_source.id if shown_source else None,
                    )
            else:
                return self.async_show_form(
                    step_id="edit_context",
                    data_schema=vol.Schema(
                        {
                            vol.Required("registration_id"): selector.SelectSelector(
                                selector.SelectSelectorConfig(
                                    options=[
                                        {
                                            "value": context["id"],
                                            "label": (
                                                f'{context["name"]} · '
                                                f'{source_entity_id(self.hass, context) or context["entity_id"]}'
                                            ),
                                        }
                                        for context in contexts
                                    ]
                                )
                            )
                        }
                    ),
                    errors={"base": "no_contexts"} if not contexts else {},
                )
        current = next(
            (
                context
                for context in contexts
                if context["id"] == self._selected_context_id
            ),
            None,
        )
        if current is None:
            self._selected_context_id = None
            self._selected_source_entity_id = None
            self._selected_source_registry_id = None
            self._confirmation_source = None
            return self.async_abort(reason="context_not_found")
        if user_input is not None and "entity_id" in user_input:
            errors = self._valid_context_input(
                user_input,
                previous=current,
                contexts=contexts,
                retired=retired,
            )
            selected_source = er.async_get(self.hass).async_get(
                user_input["entity_id"]
            )
            selected_registry_id = selected_source.id if selected_source else None
            confirmation = (user_input["entity_id"], selected_registry_id)
            if (
                user_input["entity_id"] == self._selected_source_entity_id
                and (
                    (
                        self._selected_source_registry_id is not None
                        and selected_registry_id != self._selected_source_registry_id
                        and not user_input.get("confirm_source", False)
                    )
                    or (
                        user_input.get("confirm_source", False)
                        and self._confirmation_source != confirmation
                    )
                )
            ):
                errors["entity_id"] = "source_changed"
                self._confirmation_source = confirmation
            if not errors:
                old_source = source_entity_id(self.hass, current)
                selected_entity_id = user_input["entity_id"]
                if selected_entity_id != (old_source or current["entity_id"]) or user_input.get("confirm_source", False):
                    current["source_registry_id"] = selected_registry_id
                current.update(
                    entity_id=selected_entity_id,
                    name=user_input["name"].strip(),
                    applicability=user_input["applicability"],
                    person_entity_id=(
                        user_input.get("person_entity_id")
                        if user_input["applicability"] == "person"
                        else None
                    ),
                    notify_on_available=user_input["notify_on_available"],
                )
                self._selected_context_id = None
                self._selected_source_entity_id = None
                self._selected_source_registry_id = None
                self._confirmation_source = None
                return self._save_contexts(contexts, retired)
        else:
            errors = {}
        return self.async_show_form(
            step_id="edit_context",
            data_schema=self._context_form(
                current,
                confirm_source_required=errors.get("entity_id") == "source_changed",
            ),
            errors=errors,
        )

    async def async_step_remove_context(
        self, user_input: dict[str, Any] | None = None
    ):
        contexts, retired = self._context_lists()
        if user_input is None:
            return self.async_show_form(
                step_id="remove_context",
                data_schema=vol.Schema(
                    {
                        vol.Required("registration_id"): selector.SelectSelector(
                            selector.SelectSelectorConfig(
                                options=[
                                    {
                                        "value": context["id"],
                                        "label": (
                                            f'{context["name"]} · '
                                            f'{source_entity_id(self.hass, context) or context["entity_id"]}'
                                        ),
                                    }
                                    for context in contexts
                                ]
                            )
                        )
                    }
                ),
                errors={"base": "no_contexts"} if not contexts else {},
            )
        selected = next(
            (
                context
                for context in contexts
                if context["id"] == user_input["registration_id"]
            ),
            None,
        )
        if selected is None:
            return self.async_abort(reason="context_not_found")
        contexts.remove(selected)
        retired.append(selected)
        return self._save_contexts(contexts, retired)

    async def async_step_restore_context(
        self, user_input: dict[str, Any] | None = None
    ):
        contexts, retired = self._context_lists()
        if user_input is None:
            return self.async_show_form(
                step_id="restore_context",
                data_schema=vol.Schema(
                    {
                        vol.Required("registration_id"): selector.SelectSelector(
                            selector.SelectSelectorConfig(
                                options=[
                                    {
                                        "value": context["id"],
                                        "label": (
                                            f'{context["name"]} · '
                                            f'{source_entity_id(self.hass, context) or context["entity_id"]}'
                                        ),
                                    }
                                    for context in retired
                                ]
                            )
                        )
                    }
                ),
                errors={"base": "no_retired_contexts"} if not retired else {},
            )
        selected = next(
            (
                context
                for context in retired
                if context["id"] == user_input["registration_id"]
            ),
            None,
        )
        if selected is None:
            return self.async_abort(reason="context_not_found")
        retired.remove(selected)
        contexts.append(selected)
        return self._save_contexts(contexts, retired)
