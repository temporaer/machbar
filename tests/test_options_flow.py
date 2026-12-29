"""Tests for Machbar intake entity options."""

from types import SimpleNamespace
from homeassistant.data_entry_flow import FlowResultType
from pytest_homeassistant_custom_component.common import MockConfigEntry
from homeassistant.components.ai_task.const import AITaskEntityFeature
from homeassistant.components.calendar import CalendarEntityFeature
from homeassistant.components import ai_task, calendar

from custom_components.machbar.config_flow import MachbarOptionsFlow
from custom_components.machbar.const import (
    CONF_BOOLEAN_CONTEXTS,
    CONF_CALENDAR_ENTITY,
    CONF_RETIRED_BOOLEAN_CONTEXTS,
    DOMAIN,
)


async def test_options_flow_saves_entities(hass):
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [{"id": "keep"}]},
    )
    entry.add_to_hass(hass)
    hass.data[ai_task.DATA_COMPONENT] = SimpleNamespace(
        get_entity=lambda entity_id: SimpleNamespace(
            supported_features=AITaskEntityFeature.GENERATE_DATA
        )
    )
    hass.data[calendar.DATA_COMPONENT] = SimpleNamespace(
        get_entity=lambda entity_id: SimpleNamespace(
            supported_features=CalendarEntityFeature.CREATE_EVENT
        )
    )
    flow = MachbarOptionsFlow(entry)
    flow.hass = hass
    menu = await flow.async_step_init()
    assert menu["type"] is FlowResultType.MENU
    result = await flow.async_step_settings(
        {"ai_task_entity_id": "ai_task.test", "calendar_entity_id": "calendar.test"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"]["calendar_entity_id"] == "calendar.test"
    assert result["data"][CONF_BOOLEAN_CONTEXTS] == [{"id": "keep"}]


async def test_context_add_edit_remove_and_restore_preserve_registration_id(hass):
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": "binary_sensor.solar",
        "name": "PV surplus",
        "applicability": "household",
        "person_entity_id": None,
        "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={
            CONF_CALENDAR_ENTITY: "calendar.family",
            CONF_BOOLEAN_CONTEXTS: [registration],
            CONF_RETIRED_BOOLEAN_CONTEXTS: [],
        },
    )
    hass.states.async_set("binary_sensor.solar", "off")
    hass.states.async_set("binary_sensor.pv_surplus", "on")
    hass.states.async_set("person.alex", "home")
    flow = MachbarOptionsFlow(entry)
    flow.hass = hass

    await flow.async_step_edit_context({"registration_id": registration["id"]})
    edited = await flow.async_step_edit_context(
        {
            "entity_id": "binary_sensor.pv_surplus",
            "name": "Solar surplus",
            "applicability": "person",
            "person_entity_id": "person.alex",
            "notify_on_available": True,
        }
    )
    assert edited["type"] is FlowResultType.CREATE_ENTRY
    updated = edited["data"][CONF_BOOLEAN_CONTEXTS][0]
    assert updated["id"] == registration["id"]
    assert updated["entity_id"] == "binary_sensor.pv_surplus"
    assert updated["name"] == "Solar surplus"
    assert edited["data"][CONF_CALENDAR_ENTITY] == "calendar.family"

    remove_flow = MachbarOptionsFlow(
        MockConfigEntry(
            domain=DOMAIN,
            data={"origin": "http://x", "token": "t"},
            options=edited["data"],
        )
    )
    remove_flow.hass = hass
    removed = await remove_flow.async_step_remove_context(
        {"registration_id": registration["id"]}
    )
    assert removed["data"][CONF_BOOLEAN_CONTEXTS] == []
    assert removed["data"][CONF_RETIRED_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]

    restore_flow = MachbarOptionsFlow(
        MockConfigEntry(
            domain=DOMAIN,
            data={"origin": "http://x", "token": "t"},
            options=removed["data"],
        )
    )
    restore_flow.hass = hass
    restored = await restore_flow.async_step_restore_context(
        {"registration_id": registration["id"]}
    )
    assert restored["data"][CONF_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]
    assert restored["data"][CONF_RETIRED_BOOLEAN_CONTEXTS] == []


async def test_context_options_reject_duplicate_sources_and_show_missing_sources(hass):
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": "binary_sensor.gone",
        "name": "Old sensor",
        "applicability": "household",
        "person_entity_id": None,
        "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [registration]},
    )
    flow = MachbarOptionsFlow(entry)
    flow.hass = hass

    result = await flow.async_step_add_context(
        {
            "entity_id": "binary_sensor.gone",
            "name": "Duplicate",
            "applicability": "household",
            "notify_on_available": False,
        }
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"]["entity_id"] == "duplicate_entity"
    summary = await flow.async_step_contexts()
    assert "Source missing" in summary["description_placeholders"]["registered_contexts"]
