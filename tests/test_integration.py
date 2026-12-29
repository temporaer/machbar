"""Tests for Machbar snapshot publishing."""

import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch

import pytest
from homeassistant.core import Event, State
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.machbar import SnapshotPublisher, async_setup_entry
from custom_components.machbar.client import (
    ApplicationError,
    CannotConnect,
    InvalidAuth,
    UnsupportedVersion,
)
from custom_components.machbar.const import CONF_BOOLEAN_CONTEXTS, DOMAIN
from custom_components.machbar.snapshot import build_snapshot


@pytest.fixture(autouse=True)
def mock_managed_session():
    """Avoid aiohttp worker threads while HTTP calls are mocked."""
    with patch(
        "custom_components.machbar.async_get_clientsession", return_value=object()
    ):
        yield


def _entry() -> MockConfigEntry:
    return MockConfigEntry(
        domain=DOMAIN,
        data={
            "origin": "https://machbar.example",
            "token": "secret-token",
            "instanceId": "instance-1",
            "protocolVersion": 3,
        },
        unique_id="instance-1",
    )


async def test_setup_and_reload_push_initial_snapshot(hass):
    """Every setup, including setup after reload, publishes current state."""
    hass.states.async_set(
        "zone.home",
        "1",
        {"friendly_name": "Home", "latitude": 1.2, "longitude": 3.4},
    )
    hass.states.async_set(
        "person.alex",
        "home",
        {"friendly_name": "Alex", "in_zones": ["zone.home"]},
    )
    entry = _entry()
    entry.add_to_hass(hass)

    push = AsyncMock()
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot", push
    ):
        assert await hass.config_entries.async_setup(entry.entry_id)
        assert push.await_count == 1
        assert await hass.config_entries.async_reload(entry.entry_id)
        assert push.await_count == 2
        assert await hass.config_entries.async_unload(entry.entry_id)

    snapshot = push.await_args_list[0].args[0]
    assert snapshot["people"][0]["contexts"] == ["zone.home"]
    assert "latitude" not in str(snapshot)
    assert "longitude" not in str(snapshot)


def test_snapshot_contains_only_configured_boolean_entities_and_safe_states(hass, entity_registry):
    """Signal snapshots expose registration data, never raw entity attributes."""
    source = entity_registry.async_get_or_create("binary_sensor", "example", "pv", suggested_object_id="pv_surplus")
    hass.states.async_set(
        "binary_sensor.pv_surplus",
        "on",
        {"friendly_name": "Solar", "latitude": 51.0, "api_key": "do-not-send"},
    )
    hass.states.async_set("input_boolean.retired_signal", "on")
    hass.states.async_set("binary_sensor.unregistered", "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [
                {
                    "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                    "entity_id": "binary_sensor.pv_surplus",
                    "source_registry_id": source.id,
                    "name": "PV surplus",
                    "applicability": "household",
                    "person_entity_id": None,
                    "notify_on_available": False,
                }
            ],
            "retired_boolean_contexts": [
                {
                    "id": "f1f48dad-e98a-47eb-a464-c18303164596",
                    "entity_id": "input_boolean.retired_signal",
                    "name": "Retired",
                    "applicability": "household",
                    "person_entity_id": None,
                    "notify_on_available": False,
                }
            ],
        },
    )

    snapshot = build_snapshot(hass, entry)
    assert snapshot["booleanContexts"] == [
        {
            "registrationId": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
            "name": "PV surplus",
            "applicability": "household",
            "personExternalId": None,
            "notifyOnAvailable": False,
            "active": True,
            "state": "on",
            "observedAt": snapshot["observedAt"],
        },
        {
            "registrationId": "f1f48dad-e98a-47eb-a464-c18303164596",
            "name": "Retired",
            "applicability": "household",
            "personExternalId": None,
            "notifyOnAvailable": False,
            "active": False,
            "state": "unknown",
            "observedAt": snapshot["booleanContexts"][1]["observedAt"],
        },
    ]
    assert snapshot["contexts"] == []
    assert "binary_sensor.pv_surplus" not in str(snapshot)
    assert "api_key" not in str(snapshot)
    assert "latitude" not in str(snapshot)


def test_snapshot_refreshes_observation_time_without_a_state_change(hass):
    """Unchanged source state is re-observed on each bounded snapshot refresh."""
    hass.states.async_set("binary_sensor.pv_surplus", "on")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [
                {
                    "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                    "entity_id": "binary_sensor.pv_surplus",
                    "name": "PV surplus",
                    "applicability": "household",
                    "person_entity_id": None,
                    "notify_on_available": False,
                }
            ]
        },
    )
    source_updated_at = hass.states.get("binary_sensor.pv_surplus").last_updated

    snapshot = build_snapshot(hass, entry)

    assert snapshot["booleanContexts"][0]["observedAt"] == snapshot["observedAt"]
    assert snapshot["booleanContexts"][0]["observedAt"] != (
        source_updated_at.isoformat().replace("+00:00", "Z")
    )


def test_invalid_legacy_names_do_not_poison_snapshot_or_modify_options(hass):
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92", "entity_id": "binary_sensor.pv",
        "name": "😀" * 128, "applicability": "household", "person_entity_id": None,
        "notify_on_available": True,
    }
    retired = {**registration, "id": "f1f48dad-e98a-47eb-a464-c18303164596", "entity_id": "binary_sensor.old"}
    entry = MockConfigEntry(domain=DOMAIN, data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [registration], "retired_boolean_contexts": [retired]})
    hass.states.async_set("zone.home", "0", {"friendly_name": "Home"})
    snapshot = build_snapshot(hass, entry)
    assert snapshot["contexts"][0]["externalId"] == "zone.home"
    assert [item["registrationId"] for item in snapshot["booleanContexts"]] == [registration["id"], retired["id"]]
    assert all(not item["active"] and item["state"] == "unknown" and len(item["name"]) <= 255 for item in snapshot["booleanContexts"])
    assert registration["name"] == "😀" * 128 and retired["name"] == "😀" * 128


def test_snapshot_tracks_registry_identity_after_rename_and_id_reuse(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "binary_sensor", "example", "original", suggested_object_id="solar"
    )
    hass.states.async_set(source.entity_id, "on")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={CONF_BOOLEAN_CONTEXTS: [{
            "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
            "entity_id": source.entity_id,
            "source_registry_id": source.id,
            "name": "PV surplus",
            "applicability": "household",
            "person_entity_id": None,
            "notify_on_available": False,
        }]},
    )
    old_id = source.entity_id
    entity_registry.async_update_entity(old_id, new_entity_id="binary_sensor.renamed")
    hass.states.async_remove(old_id)
    replacement = entity_registry.async_get_or_create(
        "binary_sensor", "example", "replacement", suggested_object_id="solar"
    )
    assert replacement.entity_id == old_id
    hass.states.async_set(old_id, "off")
    hass.states.async_set("binary_sensor.renamed", "on")
    assert build_snapshot(hass, entry)["booleanContexts"][0]["state"] == "on"
    entry.options[CONF_BOOLEAN_CONTEXTS].append({
        **entry.options[CONF_BOOLEAN_CONTEXTS][0],
        "id": "f1f48dad-e98a-47eb-a464-c18303164596",
        "source_registry_id": replacement.id,
    })
    assert [context["state"] for context in build_snapshot(hass, entry)["booleanContexts"]] == ["on", "off"]
    entity_registry.async_remove("binary_sensor.renamed")
    assert build_snapshot(hass, entry)["booleanContexts"][0]["state"] == "unknown"


async def test_publisher_observes_changes_during_startup_and_registry_rename(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={CONF_BOOLEAN_CONTEXTS: [{
            "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
            "entity_id": source.entity_id, "source_registry_id": source.id,
            "name": "PV", "applicability": "household", "person_entity_id": None,
            "notify_on_available": True,
        }]},
    )
    started = asyncio.Event()
    release = asyncio.Event()
    snapshots = []

    async def push(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 1:
            started.set()
            await release.wait()

    publisher = SnapshotPublisher(hass, entry)
    with patch("custom_components.machbar.client.MachbarClient.push_snapshot", side_effect=push), patch(
        "custom_components.machbar.PUSH_DELAY_SECONDS", 0
    ):
        task = asyncio.create_task(publisher.async_start())
        await started.wait()
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.01)
        release.set()
        await task
        await hass.async_block_till_done()
        assert snapshots[-1]["booleanContexts"][0]["state"] == "on"
        assert snapshots[-1]["allowTransitionNotifications"] is True
        entity_registry.async_update_entity(source.entity_id, new_entity_id="input_boolean.renamed")
        hass.states.async_set("input_boolean.renamed", "off")
        await asyncio.sleep(0.01)
        await hass.async_block_till_done()
        assert snapshots[-1]["booleanContexts"][0]["state"] == "off"
        await publisher.async_stop()


async def test_publisher_tracks_registered_sources_and_refreshes_quietly(hass, entity_registry):
    """Only configured signal changes trigger event snapshots; heartbeat is quiet."""
    source = entity_registry.async_get_or_create("input_boolean", "example", "pv", suggested_object_id="pv_surplus")
    hass.states.async_set("input_boolean.pv_surplus", "off")
    hass.states.async_set("input_boolean.unregistered", "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={
            "origin": "https://machbar.example",
            "token": "secret-token",
            "instanceId": "instance-1",
            "protocolVersion": 4,
        },
        options={
            CONF_BOOLEAN_CONTEXTS: [
                {
                    "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                    "entity_id": "input_boolean.pv_surplus",
                    "source_registry_id": source.id,
                    "name": "PV surplus",
                    "applicability": "household",
                    "person_entity_id": None,
                    "notify_on_available": False,
                }
            ]
        },
    )
    push = AsyncMock()
    publisher = SnapshotPublisher(hass, entry)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot", push
        ),
        patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0),
    ):
        await publisher.async_start()
        push.reset_mock()
        with patch.object(publisher, "_registered_sources", wraps=publisher._registered_sources) as lookup:
            for index in range(50):
                hass.states.async_set(f"sensor.unrelated_{index}", "on")
            hass.states.async_set("input_boolean.unregistered", "on")
            await hass.async_block_till_done()
            lookup.assert_not_called()
        push.assert_not_awaited()

        hass.states.async_set("input_boolean.pv_surplus", "on")
        await asyncio.sleep(0.01)
        await hass.async_block_till_done()
        assert push.await_count == 1
        assert push.await_args.args[0]["booleanContexts"][0]["state"] == "on"
        assert push.await_args.args[0]["allowTransitionNotifications"] is True
        event_observed_at = push.await_args.args[0]["booleanContexts"][0]["observedAt"]

        publisher._scheduled_refresh(None)
        await hass.async_block_till_done()
        assert push.await_count == 2
        assert push.await_args.args[0]["allowTransitionNotifications"] is False
        assert (
            push.await_args.args[0]["booleanContexts"][0]["observedAt"]
            > event_observed_at
        )
        await publisher.async_stop()
    assert publisher._cancel_refresh is None


async def test_publisher_retries_failed_snapshot_with_bounded_delay(hass, entity_registry):
    """A later transport failure retries without a tight loop or lost state."""
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    push = AsyncMock()
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot", push
        ),
        patch("custom_components.machbar.SNAPSHOT_RETRY_INITIAL_SECONDS", 0.01),
        patch("custom_components.machbar.SNAPSHOT_RETRY_MAX_SECONDS", 0.02),
        patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.01),
    ):
        publisher = SnapshotPublisher(hass, entry)
        await publisher.async_start()
        push.reset_mock()
        push.side_effect = [CannotConnect, None]
        hass.states.async_set(source.entity_id, "on")
        await hass.async_block_till_done()
        await asyncio.sleep(0.05)
        await hass.async_block_till_done()
        assert push.await_count == 2
        assert push.await_args_list[0].args[0] == push.await_args_list[1].args[0]
        assert push.await_args_list[0].args[0]["allowTransitionNotifications"] is True
        assert publisher._cancel_retry is None
        await publisher.async_stop()


async def test_actual_clock_skew_is_backed_off_until_corrected(hass):
    class SkewedClock(datetime):
        offset = timedelta()

        @classmethod
        def now(cls, tz=None):
            return datetime.now(tz) + cls.offset

    publisher = SnapshotPublisher(hass, _entry())
    calls = []

    async def push(snapshot):
        calls.append(snapshot)
        observed = datetime.fromisoformat(snapshot["observedAt"].replace("Z", "+00:00"))
        if abs(datetime.now(UTC) - observed) > timedelta(minutes=5):
            if len(calls) > 8:
                raise CannotConnect()
            raise ApplicationError("snapshot_observation_out_of_window")

    with patch("custom_components.machbar.datetime", SkewedClock), patch(
        "custom_components.machbar.SNAPSHOT_RETRY_INITIAL_SECONDS", 60
    ):
        publisher._async_push = push
        await publisher.async_start()
        SkewedClock.offset = timedelta(days=1)
        publisher._scheduled_refresh(None)
        await hass.async_block_till_done()
        assert len(calls) == 3
        assert publisher._cancel_retry is not None
        publisher._cancel_retry()
        publisher._cancel_retry = None
        publisher._scheduled_retry(None)
        await hass.async_block_till_done()
        assert len(calls) == 4
        retry = publisher._cancel_retry
        assert retry is not None
        publisher._scheduled_refresh(None)
        assert publisher._cancel_retry is retry
        assert len(calls) == 4
        SkewedClock.offset = timedelta()
        retry()
        publisher._cancel_retry = None
        publisher._scheduled_retry(None)
        await hass.async_block_till_done()
        assert len(calls) == 5
        assert calls[-1]["allowTransitionNotifications"] is False
        await publisher.async_stop()


async def test_setup_defers_on_persistent_actual_clock_skew(hass):
    class SkewedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.now(tz) + timedelta(days=1)

    calls = []

    async def push(snapshot):
        calls.append(snapshot)
        observed = datetime.fromisoformat(snapshot["observedAt"].replace("Z", "+00:00"))
        if abs(datetime.now(UTC) - observed) > timedelta(minutes=5):
            raise ApplicationError("snapshot_observation_out_of_window")

    with patch("custom_components.machbar.datetime", SkewedClock), patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot", side_effect=push
    ):
        with pytest.raises(ConfigEntryNotReady):
            await async_setup_entry(hass, _entry())
    assert len(calls) == 2


@pytest.mark.parametrize("zone_first", [True, False])
async def test_zone_count_and_person_entry_keep_event_order(hass, zone_first):
    hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Alex", "in_zones": []})
    publisher = SnapshotPublisher(hass, _entry())
    snapshots = []
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(side_effect=lambda snapshot: snapshots.append(snapshot)),
    ), patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.01):
        await publisher.async_start()
        def zone():
            hass.states.async_set("zone.office", "1", {"friendly_name": "Office"})
        def person():
            hass.states.async_set("person.alex", "office", {
                "friendly_name": "Alex", "in_zones": ["zone.office"],
            })
        (zone if zone_first else person)()
        (person if zone_first else zone)()
        await asyncio.sleep(0.03)
        await hass.async_block_till_done()
        assert len(snapshots) == 2
        assert snapshots[-1]["people"][0]["contexts"] == ["zone.office"]
        assert snapshots[-1]["allowTransitionNotifications"] is True
        await publisher.async_stop()


@pytest.mark.parametrize(
    "order", ["zone_first", "person_first", "startup_membership"]
)
async def test_person_zone_membership_survives_zone_catalog_order_and_readd(
    hass, order
):
    hass.states.async_set("person.alex", "not_home", {
        "friendly_name": "Alex",
        "in_zones": ["zone.office"] if order == "startup_membership" else [],
    })
    if order == "zone_first":
        hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
    publisher = SnapshotPublisher(hass, _entry())
    snapshots = []
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(side_effect=lambda snapshot: snapshots.append(snapshot)),
    ), patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.001):
        try:
            await publisher.async_start()
            if order == "person_first":
                hass.states.async_set("person.alex", "office", {
                    "friendly_name": "Alex", "in_zones": ["zone.office"],
                })
                await asyncio.sleep(0.01)
                await hass.async_block_till_done()
                assert publisher._people_shadow["person.alex"]["contexts"] == [
                    "zone.office"
                ]
                hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
                await asyncio.sleep(0.01)
                await hass.async_block_till_done()
            elif order == "startup_membership":
                assert publisher._people_shadow["person.alex"]["contexts"] == [
                    "zone.office"
                ]
                hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
                await asyncio.sleep(0.01)
                await hass.async_block_till_done()
            else:
                hass.states.async_set("person.alex", "office", {
                    "friendly_name": "Alex", "in_zones": ["zone.office"],
                })
                await asyncio.sleep(0.01)
                await hass.async_block_till_done()

            assert snapshots[-1]["people"][0]["contexts"] == ["zone.office"]
            assert snapshots[-1]["allowTransitionNotifications"] is (
                order == "zone_first"
            )
            hass.states.async_remove("zone.office")
            await asyncio.sleep(0.01)
            await hass.async_block_till_done()
            assert snapshots[-1]["people"][0]["contexts"] == []
            assert snapshots[-1]["allowTransitionNotifications"] is False
            assert publisher._people_shadow["person.alex"]["contexts"] == [
                "zone.office"
            ]
            hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
            await asyncio.sleep(0.01)
            await hass.async_block_till_done()
            assert snapshots[-1]["people"][0]["contexts"] == ["zone.office"]
            assert snapshots[-1]["allowTransitionNotifications"] is False
        finally:
            await publisher.async_stop()


async def test_earlier_signal_snapshot_uses_event_time_person_metadata(hass, entity_registry):
    source = entity_registry.async_get_or_create("input_boolean", "example", "pv")
    hass.states.async_set(source.entity_id, "off")
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Before", "in_zones": []})
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "http://x", "token": "t"},
        options={CONF_BOOLEAN_CONTEXTS: [{
            "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
            "entity_id": source.entity_id, "source_registry_id": source.id,
            "name": "PV", "applicability": "household", "person_entity_id": None,
            "notify_on_available": True,
        }]},
    )
    snapshots = []
    publisher = SnapshotPublisher(hass, entry)
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(side_effect=lambda snapshot: snapshots.append(snapshot)),
    ), patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.01):
        await publisher.async_start()
        hass.states.async_set(source.entity_id, "on")
        hass.states.async_set("person.alex", "not_home", {"friendly_name": "After", "in_zones": []})
        await asyncio.sleep(0.03)
        await hass.async_block_till_done()
        assert [snapshot["people"][0]["name"] for snapshot in snapshots] == [
            "Before", "Before", "After"
        ]
        assert snapshots[1]["allowTransitionNotifications"] is True
        await publisher.async_stop()


async def test_events_and_heartbeat_preserve_retry_head_and_backoff(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    publisher = SnapshotPublisher(hass, entry)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(),
        ),
        patch("custom_components.machbar.SNAPSHOT_RETRY_INITIAL_SECONDS", 60),
        patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.01),
    ):
        await publisher.async_start()
        push = AsyncMock(side_effect=[CannotConnect(), None, None, None])
        publisher._async_push = push
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.03)
        await hass.async_block_till_done()
        original_head = publisher._queued_snapshots[0]
        retry_callback = publisher._cancel_retry
        assert retry_callback is not None

        hass.states.async_set("person.alex", "home")
        await hass.async_block_till_done()
        assert publisher._cancel_retry is retry_callback
        assert publisher._queued_snapshots[0] is original_head
        publisher._scheduled_refresh(None)
        assert publisher._cancel_retry is retry_callback
        assert publisher._queued_snapshots[0] is original_head
        assert publisher._queued_snapshots[-1]["observedAt"] > original_head["observedAt"]
        assert publisher._queued_snapshots[-1]["allowTransitionNotifications"] is False

        retry_callback()
        publisher._cancel_retry = None
        publisher._scheduled_retry(None)
        await hass.async_block_till_done()
        assert push.await_count == 4
        assert push.await_args_list[0].args[0] == push.await_args_list[1].args[0]
        assert push.await_args_list[3].args[0]["allowTransitionNotifications"] is False
        assert push.await_args_list[3].args[0]["observedAt"] > original_head["observedAt"]
        await publisher.async_stop()


async def test_permanent_snapshot_rejection_requires_quiet_baseline(
    hass, entity_registry
):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    publisher = SnapshotPublisher(hass, entry)
    first_started = asyncio.Event()
    release_first = asyncio.Event()
    snapshots = []

    async def push(snapshot):
        snapshots.append(snapshot)
        if len(snapshots) == 1:
            first_started.set()
            await release_first.wait()
            raise ApplicationError("invalid_snapshot")

    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(),
    ):
        await publisher.async_start()
        publisher._async_push = push
        publisher._scheduled_push(None)
        await first_started.wait()
        hass.states.async_set(source.entity_id, "on")
        release_first.set()
        await hass.async_block_till_done()
        assert len(snapshots) == 1
        assert publisher._cancel_retry is not None
        publisher._cancel_retry()
        publisher._cancel_retry = None
        publisher._scheduled_retry(None)
        await hass.async_block_till_done()
        assert len(snapshots) == 2
        assert snapshots[0] is not snapshots[1]
        assert snapshots[0]["allowTransitionNotifications"] is False
        assert snapshots[1]["booleanContexts"][0]["state"] == "on"
        assert snapshots[1]["allowTransitionNotifications"] is False
        assert publisher._cancel_retry is None
        assert not publisher._queued_snapshots
        await publisher.async_stop()


@pytest.mark.parametrize(
    ("failure", "reauth"),
    [(InvalidAuth(), True), (UnsupportedVersion(), False)],
)
async def test_terminal_snapshot_errors_stop_publisher(failure, reauth, hass):
    publisher = SnapshotPublisher(hass, _entry())
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(),
        ),
        patch.object(publisher._entry, "async_start_reauth") as start_reauth,
    ):
        await publisher.async_start()
        publisher._async_push = AsyncMock(side_effect=failure)
        publisher._scheduled_push(None)
        await hass.async_block_till_done()

        assert publisher._stopped is True
        assert publisher._cancel_listener is None
        assert publisher._cancel_refresh is None
        if reauth:
            start_reauth.assert_called_once_with(hass)
        else:
            start_reauth.assert_not_called()
        await publisher.async_stop()


async def test_refresh_flushes_pending_debounce(hass):
    """A stream of events cannot indefinitely postpone the freshness refresh."""
    hass.states.async_set("zone.home", "0", {"friendly_name": "Home"})
    hass.states.async_set(
        "person.alex", "home", {"friendly_name": "Alex", "in_zones": ["zone.home"]}
    )
    publisher = SnapshotPublisher(hass, _entry())
    push = AsyncMock()
    with patch("custom_components.machbar.client.MachbarClient.push_snapshot", push):
        await publisher.async_start()
        push.reset_mock()
        hass.states.async_set(
            "person.alex", "away", {"friendly_name": "Alex", "in_zones": []}
        )
        await hass.async_block_till_done()
        assert publisher._cancel_scheduled is not None
        publisher._scheduled_refresh(None)
        await hass.async_block_till_done()
        push.assert_awaited_once()
        assert publisher._cancel_scheduled is None
        await publisher.async_stop()


async def test_setup_reports_invalid_credentials(hass):
    """Revoked integration credentials trigger Home Assistant reauthentication."""
    entry = _entry()
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(side_effect=InvalidAuth),
    ):
        with pytest.raises(ConfigEntryAuthFailed):
            await async_setup_entry(hass, entry)


async def test_state_change_pushes_complete_snapshot(hass):
    """Relevant changes are coalesced into one fresh complete snapshot."""
    hass.states.async_set("zone.home", "0", {"friendly_name": "Home"})
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Alex"})
    entry = _entry()
    push = AsyncMock()
    publisher = SnapshotPublisher(hass, entry)

    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot", push
        ),
        patch(
            "custom_components.machbar.PUSH_DELAY_SECONDS", 0
        ),
    ):
        await publisher.async_start()
        hass.states.async_set(
            "person.alex",
            "home",
            {"friendly_name": "Alex", "in_zones": ["zone.home"]},
        )
        hass.states.async_set("zone.home", "1", {"friendly_name": "Home"})
        await asyncio.sleep(0.01)
        await hass.async_block_till_done()

    assert push.await_count == 2
    snapshot = push.await_args.args[0]
    assert snapshot["protocolVersion"] == 4
    assert snapshot["allowTransitionNotifications"] is True
    assert snapshot["booleanContexts"] == []
    assert "intake" in snapshot
    assert snapshot["contexts"] == [
        {
            "externalId": "zone.home",
            "name": "Home",
            "notifyOnAvailable": False,
        }
    ]
    assert snapshot["people"] == [
        {
            "externalId": "person.alex",
            "name": "Alex",
            "state": "known",
            "contexts": ["zone.home"],
        }
    ]
    await publisher.async_stop()


async def test_boolean_transition_while_away_precedes_quiet_home_entry(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set("zone.home", "0", {"friendly_name": "Home"})
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Alex"})
    hass.states.async_set("input_boolean.pv_surplus", "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={
            "origin": "https://machbar.example",
            "token": "secret-token",
            "instanceId": "instance-1",
            "protocolVersion": 4,
        },
        options={
            CONF_BOOLEAN_CONTEXTS: [
                {
                    "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                    "entity_id": source.entity_id,
                    "source_registry_id": source.id,
                    "name": "PV surplus",
                    "applicability": "household",
                    "person_entity_id": None,
                    "notify_on_available": True,
                }
            ]
        },
    )
    snapshots = []

    async def push(snapshot):
        snapshots.append(snapshot)

    publisher = SnapshotPublisher(hass, entry)
    with (
        patch("custom_components.machbar.client.MachbarClient.push_snapshot", side_effect=push),
        patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.05),
    ):
        await publisher.async_start()
        hass.states.async_set("input_boolean.pv_surplus", "on")
        await asyncio.sleep(0.01)
        hass.states.async_set(
            "person.alex",
            "home",
            {"friendly_name": "Alex", "in_zones": ["zone.home"]},
        )
        await asyncio.sleep(0.1)
        await hass.async_block_till_done()
        await publisher.async_stop()

    assert [
        (
            snapshot["booleanContexts"][0]["state"],
            snapshot["people"][0]["contexts"],
        )
        for snapshot in snapshots[1:]
    ] == [("on", []), ("on", ["zone.home"])]
    assert snapshots[1]["observedAt"] < snapshots[2]["observedAt"]


async def test_new_relevant_entity_preserves_queued_boolean_transition(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    snapshots = []
    publisher = SnapshotPublisher(hass, entry)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(side_effect=lambda snapshot: snapshots.append(snapshot)),
        ),
        patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.05),
    ):
        await publisher.async_start()
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.005)
        hass.states.async_set("person.alex", "home")
        await asyncio.sleep(0.1)
        await hass.async_block_till_done()
        await publisher.async_stop()

    assert [
        (
            snapshot["booleanContexts"][0]["state"],
            snapshot["allowTransitionNotifications"],
        )
        for snapshot in snapshots[1:]
    ] == [("on", True), ("on", False)]


async def test_registry_change_appends_quiet_baseline_after_queued_transition(
    hass, entity_registry
):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    added_source = entity_registry.async_get_or_create(
        "input_boolean", "example", "battery", suggested_object_id="battery_ready"
    )
    hass.states.async_set(source.entity_id, "off")
    hass.states.async_set(added_source.entity_id, "off")
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": source.entity_id,
        "source_registry_id": source.id,
        "name": "PV surplus",
        "applicability": "household",
        "person_entity_id": None,
        "notify_on_available": True,
    }
    added_registration = {
        **registration,
        "id": "bb2c28e0-ccbd-4cb0-bc9f-b2be6bd498d4",
        "entity_id": added_source.entity_id,
        "source_registry_id": added_source.id,
        "name": "Battery ready",
        "notify_on_available": False,
    }
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={CONF_BOOLEAN_CONTEXTS: [registration]},
    )
    entry.add_to_hass(hass)
    snapshots = []
    publisher = SnapshotPublisher(hass, entry)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(side_effect=lambda snapshot: snapshots.append(snapshot)),
        ),
        patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.05),
    ):
        await publisher.async_start()
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.005)
        hass.config_entries.async_update_entry(
            entry, options={CONF_BOOLEAN_CONTEXTS: [registration, added_registration]}
        )
        publisher._registry_changed(Event("entity_registry_updated", {}))
        await asyncio.sleep(0.1)
        await hass.async_block_till_done()
        await publisher.async_stop()

    assert snapshots[1]["booleanContexts"][0]["state"] == "on"
    assert snapshots[1]["allowTransitionNotifications"] is True
    assert len(snapshots[1]["booleanContexts"]) == 1
    assert snapshots[2]["allowTransitionNotifications"] is False
    assert [context["state"] for context in snapshots[2]["booleanContexts"]] == [
        "on",
        "off",
    ]


async def test_boolean_unknown_recovery_is_published_quietly(hass, entity_registry):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    snapshots = []
    publisher = SnapshotPublisher(hass, entry)
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(side_effect=lambda snapshot: snapshots.append(snapshot)),
    ), patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.05):
        await publisher.async_start()
        hass.states.async_set(source.entity_id, "unavailable")
        await asyncio.sleep(0.005)
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.1)
        await hass.async_block_till_done()
        await publisher.async_stop()

    assert [
        snapshot["booleanContexts"][0]["state"] for snapshot in snapshots[1:]
    ] == ["unknown", "on"]
    assert all(
        not snapshot["allowTransitionNotifications"] for snapshot in snapshots[1:]
    )


async def test_snapshot_queue_overflow_replaces_transitions_with_quiet_baseline(
    hass, entity_registry
):
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": "https://machbar.example", "token": "secret-token"},
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    publisher = SnapshotPublisher(hass, entry)
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot", AsyncMock()
    ):
        await publisher.async_start()
        previous = State(source.entity_id, "off", {})
        for index in range(65):
            current = State(
                source.entity_id, "on" if index % 2 == 0 else "off", {}
            )
            publisher._project_event(source.entity_id, previous, current)
            previous = current
        assert len(publisher._queued_snapshots) == 1
        assert publisher._queued_snapshots[0]["allowTransitionNotifications"] is False
        assert publisher._overflow_recovery is True
        await publisher.async_stop()


async def test_unload_cleans_up_listener_and_pending_push(hass):
    """Unloading prevents queued and future events from being published."""
    hass.states.async_set("zone.home", "0")
    entry = _entry()
    push = AsyncMock()
    publisher = SnapshotPublisher(hass, entry)

    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot", push
    ):
        await publisher.async_start()
        hass.states.async_set("person.alex", "home")
        await publisher.async_stop()
        hass.states.async_set("person.alex", "not_home")
        await hass.async_block_till_done()

    push.assert_awaited_once()


async def test_overlapping_snapshot_events_serialize_and_publish_trailing_state(hass):
    """A slow push keeps ownership and publishes one trailing snapshot."""
    hass.states.async_set("person.alex", "unknown", {"friendly_name": "Alex"})
    entry = _entry()
    publisher = SnapshotPublisher(hass, entry)
    first_started = asyncio.Event()
    release_first = asyncio.Event()
    second_started = asyncio.Event()
    release_second = asyncio.Event()
    active = 0
    max_active = 0
    calls = 0
    snapshots = []

    async def push(snapshot: dict) -> None:
        nonlocal active, max_active, calls
        calls += 1
        snapshots.append(snapshot)
        active += 1
        max_active = max(max_active, active)
        try:
            if calls == 1:
                first_started.set()
                await release_first.wait()
            else:
                second_started.set()
                await release_second.wait()
        finally:
            active -= 1

    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(),
    ):
        await publisher.async_start()
        publisher._async_push = push
        publisher._scheduled_push(None)
        await first_started.wait()
        owned_task = publisher._push_task
        hass.states.async_set("person.alex", "home")
        publisher._scheduled_push(None)
        release_first.set()
        await second_started.wait()

        assert publisher._push_task is owned_task
        assert max_active == 1
        release_second.set()
        await owned_task

    assert calls == 2
    assert snapshots[0]["people"][0]["state"] == "unknown"
    assert snapshots[1]["people"][0]["state"] == "known"
    assert publisher._push_task is None
    await publisher.async_stop()


async def test_unload_awaits_inflight_snapshot_cancellation_and_blocks_dispatch(hass):
    """Unload waits for cancellation cleanup and rejects later timer callbacks."""
    entry = _entry()
    publisher = SnapshotPublisher(hass, entry)
    push_started = asyncio.Event()
    cleanup_started = asyncio.Event()
    cleanup_finished = asyncio.Event()
    release_cleanup = asyncio.Event()

    async def push(_snapshot: dict) -> None:
        push_started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleanup_started.set()
            await release_cleanup.wait()
            cleanup_finished.set()

    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(),
    ):
        await publisher.async_start()
        publisher._async_push = push
        publisher._scheduled_push(None)
        await push_started.wait()
        stop_task = asyncio.create_task(publisher.async_stop())
        await cleanup_started.wait()

        assert not stop_task.done()
        release_cleanup.set()
        await stop_task
        assert cleanup_finished.is_set()
        assert publisher._push_task is None
        publisher._scheduled_push(None)
        await asyncio.sleep(0)
        assert publisher._push_task is None

        await publisher.async_stop()


async def test_immediate_snapshot_completion_releases_task_for_later_events(hass):
    """Eager Home Assistant scheduling cannot leave a completed owner behind."""
    entry = _entry()
    publisher = SnapshotPublisher(hass, entry)
    calls = 0

    async def push(_snapshot: dict) -> None:
        nonlocal calls
        calls += 1

    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(),
    ):
        await publisher.async_start()
        publisher._async_push = push
        publisher._scheduled_push(None)
        await hass.async_block_till_done()
        assert calls == 1
        assert publisher._push_task is None

        publisher._scheduled_push(None)
        await hass.async_block_till_done()

    assert calls == 2
    await publisher.async_stop()


async def test_immediate_stop_clears_queued_snapshot_owner(hass):
    """Stopping a queued task clears ownership even before its first step."""
    entry = _entry()
    publisher = SnapshotPublisher(hass, entry)
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(),
    ):
        await publisher.async_start()
        publisher._async_push = AsyncMock()
        publisher._scheduled_push(None)
        task = publisher._push_task
        await publisher.async_stop()

    assert task is not None
    assert task.cancelled()
    assert publisher._push_task is None
    publisher._async_push.assert_not_awaited()


async def test_stale_state_listener_callback_after_stop_does_not_schedule(hass):
    """A queued listener callback cannot create work after stop."""
    entry = _entry()
    publisher = SnapshotPublisher(hass, entry)
    with patch(
        "custom_components.machbar.client.MachbarClient.push_snapshot",
        AsyncMock(),
    ):
        await publisher.async_start()
        await publisher.async_stop()
        publisher._state_changed(
            Event("state_changed", {"entity_id": "person.alex"})
        )

    assert publisher._cancel_scheduled is None


async def test_sync_task_service_maps_reactivation_and_note_options(hass):
    """The HA service forwards optional reconciliation controls in API casing."""
    entry = _entry()
    entry.add_to_hass(hass)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(),
        ),
        patch(
            "custom_components.machbar.client.MachbarClient.sync_task",
            AsyncMock(),
        ) as sync_task,
        patch(
            "custom_components.machbar.worker.RequestWorker.async_start",
            AsyncMock(),
        ),
    ):
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {
                "config_entry_id": entry.entry_id,
                "source_key": "service:test",
                "relevant": True,
                "reactivate_completed": True,
                "overwrite_notes": True,
                "notes": None,
            },
            blocking=True,
        )
        sync_task.assert_awaited_once_with({
            "sourceKey": "service:test",
            "relevant": True,
            "reactivateCompleted": True,
            "overwriteNotes": True,
            "notes": None,
        })
        await hass.config_entries.async_unload(entry.entry_id)


async def test_sync_task_service_forwards_week_identity_without_due_date(hass):
    entry = _entry()
    entry.add_to_hass(hass)
    with patch("custom_components.machbar.client.MachbarClient.push_snapshot", AsyncMock()), patch("custom_components.machbar.client.MachbarClient.sync_task", AsyncMock()) as sync, patch("custom_components.machbar.worker.RequestWorker.async_start", AsyncMock()):
        assert await hass.config_entries.async_setup(entry.entry_id)
        await hass.services.async_call(DOMAIN, "sync_task", {
            "config_entry_id": entry.entry_id, "source_key": "example:weekly-check",
            "occurrence_key": "2026-W46", "relevant": True, "title": "Weekly check",
            "scheduled_date": "2026-11-10",
        }, blocking=True)
        payload = sync.await_args.args[0]
        assert payload["occurrenceKey"] == "2026-W46"
        assert payload["scheduledDate"] == "2026-11-10"
        assert "dueDate" not in payload
        assert payload["reactivateCompleted"] is False
        await hass.config_entries.async_unload(entry.entry_id)


async def test_sync_task_service_maps_deadline_reminders_and_omits_them_when_absent(hass):
    """Deadline reminder payloads use API casing and omitted values stay omitted."""
    entry = _entry()
    entry.add_to_hass(hass)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(),
        ),
        patch(
            "custom_components.machbar.client.MachbarClient.sync_task",
            AsyncMock(),
        ) as sync_task,
        patch(
            "custom_components.machbar.worker.RequestWorker.async_start",
            AsyncMock(),
        ),
    ):
        assert await hass.config_entries.async_setup(entry.entry_id)
        base = {
            "config_entry_id": entry.entry_id,
            "source_key": "service:deadline",
            "relevant": True,
        }
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {
                **base,
                "deadline_reminder": {
                    "days_before": 1,
                    "time": "19:00",
                    "timezone": "Europe/Berlin",
                },
            },
            blocking=True,
        )
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {
                **base,
                "source_key": "service:plural",
                "deadline_reminders": [
                    {
                        "key": "early",
                        "days_before": 5,
                        "time": "19:00",
                        "timezone": "Europe/Berlin",
                    },
                    {
                        "key": "eve",
                        "days_before": 1,
                        "time": "19:00",
                        "timezone": "Europe/Berlin",
                    },
                ],
            },
            blocking=True,
        )
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {**base, "source_key": "service:omitted"},
            blocking=True,
        )
        assert sync_task.await_args_list[0].args[0]["deadlineReminder"] == {
            "daysBefore": 1,
            "time": "19:00",
            "timezone": "Europe/Berlin",
        }
        assert sync_task.await_args_list[1].args[0]["deadlineReminders"] == [
            {
                "key": "early",
                "daysBefore": 5,
                "time": "19:00",
                "timezone": "Europe/Berlin",
            },
            {
                "key": "eve",
                "daysBefore": 1,
                "time": "19:00",
                "timezone": "Europe/Berlin",
            },
        ]
        assert "deadlineReminder" not in sync_task.await_args_list[2].args[0]
        assert "deadlineReminders" not in sync_task.await_args_list[2].args[0]
        await hass.config_entries.async_unload(entry.entry_id)


async def test_sync_task_service_maps_availability_and_explicit_null(hass):
    """Availability fields use API casing and preserve explicit null values."""
    entry = _entry()
    entry.add_to_hass(hass)
    with (
        patch(
            "custom_components.machbar.client.MachbarClient.push_snapshot",
            AsyncMock(),
        ),
        patch(
            "custom_components.machbar.client.MachbarClient.sync_task",
            AsyncMock(),
        ) as sync_task,
        patch(
            "custom_components.machbar.worker.RequestWorker.async_start",
            AsyncMock(),
        ),
    ):
        assert await hass.config_entries.async_setup(entry.entry_id)
        base = {
            "config_entry_id": entry.entry_id,
            "source_key": "service:availability",
            "relevant": True,
        }
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {
                **base,
                "not_before_at": "2026-10-13T22:00:00.000Z",
                "not_before_date": "2026-10-14",
            },
            blocking=True,
        )
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {
                **base,
                "not_before_at": None,
                "not_before_date": None,
            },
            blocking=True,
        )
        await hass.services.async_call(
            DOMAIN,
            "sync_task",
            {**base, "source_key": "service:availability-omitted"},
            blocking=True,
        )
        assert sync_task.await_args_list[0].args[0]["notBeforeAt"] == (
            "2026-10-13T22:00:00.000Z"
        )
        assert sync_task.await_args_list[0].args[0]["notBeforeDate"] == "2026-10-14"
        assert sync_task.await_args_list[1].args[0]["notBeforeAt"] is None
        assert sync_task.await_args_list[1].args[0]["notBeforeDate"] is None
        assert "notBeforeAt" not in sync_task.await_args_list[2].args[0]
        assert "notBeforeDate" not in sync_task.await_args_list[2].args[0]
        await hass.config_entries.async_unload(entry.entry_id)


@pytest.mark.parametrize(
    ("state", "in_zones", "expected_state", "expected_contexts"),
    [
        ("home", ["zone.home"], "known", ["zone.home"]),
        ("Büro", ["zone.microsoft"], "known", ["zone.microsoft"]),
        ("not_home", [], "known", []),
        ("unknown", ["zone.home"], "unknown", []),
        ("unavailable", ["zone.home"], "unknown", []),
        (
            "home",
            ["zone.home", "zone.garden"],
            "known",
            ["zone.home", "zone.garden"],
        ),
        ("home", ["zone.home", "zone.unsynchronized"], "known", ["zone.home"]),
    ],
)
def test_person_snapshot_uses_actual_zone_memberships(
    hass, state, in_zones, expected_state, expected_contexts
):
    """Snapshots preserve known empty states and filter zone memberships."""
    for zone_id in ("zone.home", "zone.microsoft", "zone.garden"):
        hass.states.async_set(zone_id, "0")
    hass.states.async_set(
        "person.alex",
        state,
        {
            "in_zones": in_zones,
            "latitude": 1.2,
            "longitude": 3.4,
            "gps_accuracy": 10,
        },
    )

    person = build_snapshot(hass)["people"][0]
    assert person["state"] == expected_state
    assert person["contexts"] == expected_contexts
    assert set(person) == {"externalId", "name", "state", "contexts"}
