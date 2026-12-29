"""Tests for Machbar intake entity options."""

from types import SimpleNamespace
from unittest.mock import patch, AsyncMock
import pytest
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


async def test_options_manager_saves_and_clears_settings_without_losing_contexts(hass):
    registration = {"id": "keep"}
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [registration]},
    )
    entry.add_to_hass(hass)
    hass.data[ai_task.DATA_COMPONENT] = SimpleNamespace(
        get_entity=lambda _: SimpleNamespace(supported_features=AITaskEntityFeature.GENERATE_DATA)
    )
    hass.data[calendar.DATA_COMPONENT] = SimpleNamespace(
        get_entity=lambda _: SimpleNamespace(supported_features=CalendarEntityFeature.CREATE_EVENT)
    )
    with patch("custom_components.machbar.async_setup_entry", AsyncMock(return_value=True)):
        menu = await hass.config_entries.options.async_init(entry.entry_id)
        settings = await hass.config_entries.options.async_configure(
            menu["flow_id"], {"next_step_id": "settings"}
        )
        assert settings["step_id"] == "settings"
        result = await hass.config_entries.options.async_configure(
            menu["flow_id"],
            {"ai_task_entity_id": "ai_task.test", "calendar_entity_id": "calendar.test"},
        )
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert entry.options[CONF_BOOLEAN_CONTEXTS] == [registration]
        menu = await hass.config_entries.options.async_init(entry.entry_id)
        await hass.config_entries.options.async_configure(
            menu["flow_id"], {"next_step_id": "settings"}
        )
        result = await hass.config_entries.options.async_configure(menu["flow_id"], {})
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert not entry.options.get("ai_task_entity_id")
        assert not entry.options.get("calendar_entity_id")
        assert entry.options[CONF_BOOLEAN_CONTEXTS] == [registration]


async def test_options_manager_adds_edits_removes_and_restores_context(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "binary_sensor", "example", "solar", suggested_object_id="solar"
    )
    hass.states.async_set(source.entity_id, "on")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_CALENDAR_ENTITY: "calendar.family"},
    )
    entry.add_to_hass(hass)
    with patch("custom_components.machbar.async_setup_entry", AsyncMock(return_value=True)):
        async def open_context_step(step):
            menu = await hass.config_entries.options.async_init(entry.entry_id)
            contexts = await hass.config_entries.options.async_configure(
                menu["flow_id"], {"next_step_id": "contexts"}
            )
            assert contexts["step_id"] == "contexts"
            form = await hass.config_entries.options.async_configure(
                menu["flow_id"], {"next_step_id": step}
            )
            assert form["step_id"] == step
            return menu["flow_id"]

        flow_id = await open_context_step("add_context")
        await hass.config_entries.options.async_configure(flow_id, {
            "entity_id": source.entity_id, "name": "PV", "applicability": "household",
            "notify_on_available": False,
        })
        registration = entry.options[CONF_BOOLEAN_CONTEXTS][0]
        original = dict(registration)
        assert registration["source_registry_id"] == source.id
        flow_id = await open_context_step("edit_context")
        await hass.config_entries.options.async_configure(flow_id, {"registration_id": registration["id"]})
        await hass.config_entries.options.async_configure(flow_id, {
            "entity_id": source.entity_id, "name": "PV edited", "applicability": "household",
            "notify_on_available": True,
        })
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]
        assert registration == original
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["name"] == "PV edited"
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["notify_on_available"] is True
        flow_id = await open_context_step("remove_context")
        await hass.config_entries.options.async_configure(flow_id, {"registration_id": registration["id"]})
        assert not entry.options[CONF_BOOLEAN_CONTEXTS]
        flow_id = await open_context_step("restore_context")
        await hass.config_entries.options.async_configure(flow_id, {"registration_id": registration["id"]})
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]
        assert entry.options[CONF_CALENDAR_ENTITY] == "calendar.family"
        assert entry.data["token"] == "t"


async def test_context_add_edit_remove_and_restore_preserve_registration_id(hass, entity_registry):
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
    entity_registry.async_get_or_create("binary_sensor", "example", "pv", suggested_object_id="pv_surplus")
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
    assert "Source unbound" in summary["description_placeholders"]["registered_contexts"]


async def test_manager_rejects_unregistered_and_overlong_sources_without_saving(hass, entity_registry):
    source = entity_registry.async_get_or_create("binary_sensor", "example", "pv", suggested_object_id="pv")
    hass.states.async_set(source.entity_id, "on")
    hass.states.async_set("binary_sensor.unregistered", "on")
    entry = MockConfigEntry(domain=DOMAIN, data={"origin": "http://x", "token": "t"})
    entry.add_to_hass(hass)
    with patch("custom_components.machbar.async_setup_entry", AsyncMock(return_value=True)):
        menu = await hass.config_entries.options.async_init(entry.entry_id)
        await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "contexts"})
        await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "add_context"})
        payload = {"entity_id": "binary_sensor.unregistered", "name": "PV", "applicability": "household", "notify_on_available": False}
        result = await hass.config_entries.options.async_configure(menu["flow_id"], payload)
        assert result["errors"]["entity_id"] == "entity_unregistered"
        assert not entry.options.get(CONF_BOOLEAN_CONTEXTS)
        payload["entity_id"] = "binary_sensor.missing"
        result = await hass.config_entries.options.async_configure(menu["flow_id"], payload)
        assert result["errors"]["entity_id"] == "entity_missing"
        assert not entry.options.get(CONF_BOOLEAN_CONTEXTS)
        payload.update(entity_id=source.entity_id, applicability="person", person_entity_id="person.missing")
        result = await hass.config_entries.options.async_configure(menu["flow_id"], payload)
        assert result["errors"]["person_entity_id"] == "person_missing"
        assert not entry.options.get(CONF_BOOLEAN_CONTEXTS)
        payload.pop("person_entity_id")
        payload["applicability"] = "household"
        payload.update(entity_id=source.entity_id, name="😀" * 128)
        result = await hass.config_entries.options.async_configure(menu["flow_id"], payload)
        assert result["errors"]["name"] == "name_too_long"
        assert not entry.options.get(CONF_BOOLEAN_CONTEXTS)
        payload["name"] = "😀" * 127 + "x"
        result = await hass.config_entries.options.async_configure(menu["flow_id"], payload)
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["name"] == payload["name"]
        before = dict(entry.options[CONF_BOOLEAN_CONTEXTS][0])
        menu = await hass.config_entries.options.async_init(entry.entry_id)
        await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "contexts"})
        await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "edit_context"})
        await hass.config_entries.options.async_configure(menu["flow_id"], {"registration_id": before["id"]})
        payload["name"] = "x" * 256
        result = await hass.config_entries.options.async_configure(menu["flow_id"], payload)
        assert result["errors"]["name"] == "name_too_long"
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0] == before


async def test_manager_unbound_same_id_requires_explicit_repair(hass, entity_registry):
    source = entity_registry.async_get_or_create("binary_sensor", "example", "new", suggested_object_id="solar")
    hass.states.async_set(source.entity_id, "on")
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92", "entity_id": source.entity_id,
        "name": "Old", "applicability": "household", "person_entity_id": None,
        "notify_on_available": False,
    }
    entry = MockConfigEntry(domain=DOMAIN, data={"origin": "http://x", "token": "t"}, options={CONF_BOOLEAN_CONTEXTS: [registration]})
    entry.add_to_hass(hass)
    with patch("custom_components.machbar.async_setup_entry", AsyncMock(return_value=True)):
        async def edit(confirm):
            menu = await hass.config_entries.options.async_init(entry.entry_id)
            await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "contexts"})
            await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "edit_context"})
            await hass.config_entries.options.async_configure(menu["flow_id"], {"registration_id": registration["id"]})
            return await hass.config_entries.options.async_configure(menu["flow_id"], {
                "entity_id": source.entity_id, "name": "Renamed", "applicability": "household",
                "notify_on_available": False, "confirm_source": confirm,
            })
        result = await edit(False)
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert not entry.options[CONF_BOOLEAN_CONTEXTS][0].get("source_registry_id")
        result = await edit(True)
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["source_registry_id"] == source.id
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]

        entity_registry.async_remove(source.entity_id)
        hass.states.async_remove(source.entity_id)
        replacement = entity_registry.async_get_or_create("binary_sensor", "example", "replacement", suggested_object_id="other")
        entity_registry.async_update_entity(replacement.entity_id, new_entity_id=source.entity_id)
        hass.states.async_set(source.entity_id, "on")
        result = await edit(False)
        assert result["type"] is FlowResultType.FORM
        assert result["errors"]["entity_id"] == "source_changed"
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["source_registry_id"] == source.id
        result = await edit(True)
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["source_registry_id"] == replacement.id


@pytest.mark.parametrize("initially_present", [True, False])
async def test_manager_unbound_repair_reconfirms_each_changed_identity(hass, entity_registry, initially_present):
    source = entity_registry.async_get_or_create(
        "binary_sensor", "example", "first", suggested_object_id="solar"
    )
    entity_id = source.entity_id
    hass.states.async_set(entity_id, "on")
    if not initially_present:
        entity_registry.async_remove(entity_id)
        hass.states.async_remove(entity_id)
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": entity_id, "name": "Solar", "applicability": "household",
        "person_entity_id": None, "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN, data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [registration], CONF_CALENDAR_ENTITY: "calendar.family"},
    )
    entry.add_to_hass(hass)
    with patch("custom_components.machbar.async_setup_entry", AsyncMock(return_value=True)):
        menu = await hass.config_entries.options.async_init(entry.entry_id)
        await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "contexts"})
        await hass.config_entries.options.async_configure(menu["flow_id"], {"next_step_id": "edit_context"})
        await hass.config_entries.options.async_configure(menu["flow_id"], {"registration_id": registration["id"]})
        fields = {
            "entity_id": entity_id, "name": "Updated", "applicability": "household",
            "notify_on_available": False, "confirm_source": True,
        }
        for unique_id in ("second", "third"):
            if entity_registry.async_get(entity_id):
                entity_registry.async_remove(entity_id)
            hass.states.async_remove(entity_id)
            replacement = entity_registry.async_get_or_create(
                "binary_sensor", "example", unique_id, suggested_object_id="solar"
            )
            assert replacement.entity_id == entity_id
            hass.states.async_set(entity_id, "on")
            result = await hass.config_entries.options.async_configure(menu["flow_id"], fields)
            assert result["type"] is FlowResultType.FORM
            assert result["errors"]["entity_id"] == "source_changed"
            assert entry.options[CONF_BOOLEAN_CONTEXTS] == [registration]
            assert entry.options[CONF_CALENDAR_ENTITY] == "calendar.family"
        result = await hass.config_entries.options.async_configure(menu["flow_id"], fields)
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["source_registry_id"] == replacement.id
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]


async def test_manager_reconfirms_reused_source_identity_before_rebinding(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "binary_sensor", "example", "solar", suggested_object_id="solar"
    )
    hass.states.async_set(source.entity_id, "off")
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": source.entity_id,
        "source_registry_id": source.id,
        "name": "Solar",
        "applicability": "household",
        "person_entity_id": None,
        "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [registration]},
    )
    entry.add_to_hass(hass)
    with patch("custom_components.machbar.async_setup_entry", AsyncMock(return_value=True)):
        menu = await hass.config_entries.options.async_init(entry.entry_id)
        await hass.config_entries.options.async_configure(
            menu["flow_id"], {"next_step_id": "contexts"}
        )
        await hass.config_entries.options.async_configure(
            menu["flow_id"], {"next_step_id": "edit_context"}
        )
        await hass.config_entries.options.async_configure(
            menu["flow_id"], {"registration_id": registration["id"]}
        )

        original_entity_id = source.entity_id
        entity_registry.async_update_entity(
            original_entity_id, new_entity_id="binary_sensor.renamed"
        )
        hass.states.async_remove(original_entity_id)
        hass.states.async_set("binary_sensor.renamed", "off")
        replacement = entity_registry.async_get_or_create(
            "binary_sensor", "replacement", "solar", suggested_object_id="other"
        )
        entity_registry.async_update_entity(
            replacement.entity_id, new_entity_id=original_entity_id
        )
        hass.states.async_set(original_entity_id, "on")

        fields = {
            "entity_id": original_entity_id,
            "name": "Solar updated",
            "applicability": "household",
            "notify_on_available": False,
        }
        result = await hass.config_entries.options.async_configure(
            menu["flow_id"], fields
        )
        assert result["type"] is FlowResultType.FORM
        assert result["errors"]["entity_id"] == "source_changed"
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0] == registration

        entity_registry.async_remove(original_entity_id)
        hass.states.async_remove(original_entity_id)
        second_replacement = entity_registry.async_get_or_create(
            "binary_sensor", "second_replacement", "solar", suggested_object_id="solar"
        )
        assert second_replacement.entity_id == original_entity_id
        hass.states.async_set(original_entity_id, "on")
        result = await hass.config_entries.options.async_configure(
            menu["flow_id"], {**fields, "confirm_source": True}
        )
        assert result["type"] is FlowResultType.FORM
        assert result["errors"]["entity_id"] == "source_changed"
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0] == registration
        result = await hass.config_entries.options.async_configure(
            menu["flow_id"], {**fields, "confirm_source": True}
        )
        assert result["type"] is FlowResultType.CREATE_ENTRY
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["source_registry_id"] == second_replacement.id
        assert entry.options[CONF_BOOLEAN_CONTEXTS][0]["id"] == registration["id"]


async def test_stale_remove_and_restore_selections_abort_without_changing_options(hass):
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": "binary_sensor.solar",
        "name": "Solar",
        "applicability": "household",
        "person_entity_id": None,
        "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={
            CONF_BOOLEAN_CONTEXTS: [registration],
            CONF_RETIRED_BOOLEAN_CONTEXTS: [dict(registration)],
        },
    )
    entry.add_to_hass(hass)
    remove_flow = MachbarOptionsFlow(entry)
    remove_flow.hass = hass
    await remove_flow.async_step_remove_context()
    hass.config_entries.async_update_entry(
        entry,
        options={**entry.options, CONF_BOOLEAN_CONTEXTS: []},
    )
    remove_result = await remove_flow.async_step_remove_context(
        {"registration_id": registration["id"]}
    )
    assert remove_result["type"] is FlowResultType.ABORT
    assert entry.options[CONF_RETIRED_BOOLEAN_CONTEXTS] == [registration]

    restore_flow = MachbarOptionsFlow(entry)
    restore_flow.hass = hass
    await restore_flow.async_step_restore_context()
    hass.config_entries.async_update_entry(
        entry,
        options={**entry.options, CONF_RETIRED_BOOLEAN_CONTEXTS: []},
    )
    restore_result = await restore_flow.async_step_restore_context(
        {"registration_id": registration["id"]}
    )
    assert restore_result["type"] is FlowResultType.ABORT
    assert entry.options[CONF_BOOLEAN_CONTEXTS] == []


async def test_reused_entity_id_is_not_a_duplicate_of_a_deleted_bound_source(
    hass, entity_registry
):
    source = entity_registry.async_get_or_create(
        "binary_sensor", "replacement", "solar", suggested_object_id="reused"
    )
    hass.states.async_set(source.entity_id, "on")
    retired = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": source.entity_id,
        "source_registry_id": "deleted-registry-identity",
        "name": "Old solar",
        "applicability": "household",
        "person_entity_id": None,
        "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_RETIRED_BOOLEAN_CONTEXTS: [retired]},
    )
    flow = MachbarOptionsFlow(entry)
    flow.hass = hass

    result = await flow.async_step_add_context(
        {
            "entity_id": source.entity_id,
            "name": "Replacement solar",
            "applicability": "household",
            "notify_on_available": False,
        }
    )

    assert result["type"] is FlowResultType.CREATE_ENTRY
    active = result["data"][CONF_BOOLEAN_CONTEXTS][0]
    assert active["entity_id"] == source.entity_id
    assert active["source_registry_id"] == source.id
    assert result["data"][CONF_RETIRED_BOOLEAN_CONTEXTS] == [retired]
