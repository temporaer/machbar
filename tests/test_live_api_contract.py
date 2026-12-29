"""Packaged Python client against the actual built Node server over loopback.

No Home Assistant account, AI provider or production service is contacted.
"""
from datetime import UTC, datetime, timedelta
import asyncio
import os
from pathlib import Path
import sqlite3
import shutil
from unittest.mock import patch

import aiohttp
import pytest

from custom_components.machbar.client import (
    ApplicationError,
    InvalidAuth,
    MachbarClient,
)
from custom_components.machbar import SnapshotPublisher
from custom_components.machbar.const import CONF_BOOLEAN_CONTEXTS, DOMAIN, PROTOCOL_VERSION
from custom_components.machbar.snapshot import build_snapshot
from pytest_homeassistant_custom_component.common import MockConfigEntry

pytestmark = pytest.mark.skipif(
    os.environ.get("CODEX_SANDBOX_NETWORK_DISABLED") == "1",
    reason="Loopback integration is exercised by CI outside the offline sandbox",
)


@pytest.fixture
async def live_api(tmp_path, socket_enabled, unused_tcp_port):
    root = Path(__file__).resolve().parents[1]
    entry = root / "apps/api/dist/index.js"
    assert entry.exists(), "Run npm run build before the cross-runtime contract tests"
    node = shutil.which("node")
    assert node is not None
    origin = f"http://127.0.0.1:{unused_tcp_port}"
    process = await asyncio.create_subprocess_exec(
        node, str(entry), cwd=root,
        env={"PATH": os.environ["PATH"], "NODE_ENV": "test", "PORT": str(unused_tcp_port),
             "HOST": "127.0.0.1", "DATA_DIR": str(tmp_path), "SEED_DATABASE": "false",
             "WEB_DIST_DIR": str(root / "apps/web/dist"), "ALLOW_UNAUTHENTICATED": "true"},
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
    )
    try:
        async with aiohttp.ClientSession() as session:
            for _ in range(100):
                if process.returncode is not None:
                    raise AssertionError((await process.stderr.read()).decode())
                try:
                    async with session.get(origin + "/api/health") as response:
                        if response.status == 200:
                            break
                except aiohttp.ClientError:
                    pass
                await asyncio.sleep(0.05)
            else:
                raise AssertionError("Isolated Node API did not start")
            yield session, origin
    finally:
        if process.returncode is None:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), 5)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()


async def test_python_client_pairs_polls_and_completes_real_api_request(live_api):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        assert response.status == 201
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    client = MachbarClient(session, origin, pairing["token"])
    await client.push_snapshot({
        "protocolVersion": PROTOCOL_VERSION, "observedAt": datetime.now(UTC).isoformat(),
        "allowTransitionNotifications": False, "contexts": [], "people": [], "booleanContexts": [],
        "intake": {"aiTask": {"entityId": "ai_task.test", "state": "ok", "supportsAttachments": True},
                   "calendar": {"entityId": "calendar.test", "state": "ok"}},
    })
    assert await client.next_request(0) is None
    form = aiohttp.FormData()
    form.add_field("text", "A real protocol round trip", content_type="text/plain")
    async with session.post(origin + "/api/intake", data=form) as response:
        assert response.status == 201, await response.text()
        job = await response.json()
    request = await client.next_request(0)
    assert request["kind"] == "intake_analyze"
    result = {"summary": "Protocol test", "calendarEvents": [], "workItems": [], "warnings": []}
    await client.complete_request(request["id"], {"leaseToken": request["leaseToken"], "outcome": "succeeded", "result": result})
    async with session.get(origin + f"/api/intake/{job['id']}") as response:
        assert response.status == 200
        assert (await response.json())["status"] == "ready"
    assert await client.next_request(0) is None


async def test_python_client_rejects_real_api_invalid_auth(live_api):
    session, origin = live_api
    client = MachbarClient(session, origin, "invalid_test_token")
    with pytest.raises(InvalidAuth):
        await client.next_request(0)


async def test_publisher_recovers_from_clock_skew_against_live_api(
    live_api, hass, entity_registry
):
    session, origin = live_api
    async with session.post(
        origin + "/api/integrations/home-assistant/pairing-code", json={}
    ) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set(source.entity_id, "off")
    registration_id = "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92"
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={
            "origin": origin,
            "token": pairing["token"],
            "instanceId": "clock-test",
            "protocolVersion": PROTOCOL_VERSION,
        },
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": registration_id,
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    errors = []
    with patch(
        "custom_components.machbar.async_get_clientsession",
        return_value=session,
    ), patch("custom_components.machbar.PUSH_DELAY_SECONDS", 0.01):
        publisher = SnapshotPublisher(hass, entry)
        await publisher.async_start()
        original_push = publisher._client.push_snapshot

        async def record_rejection(snapshot):
            try:
                await original_push(snapshot)
            except ApplicationError as error:
                errors.append(error.error_code)
                raise

        publisher._client.push_snapshot = record_rejection
        publisher._snapshot_clock[publisher._clock_key] = int(
            datetime.now(UTC).timestamp() * 1000
        ) + 24 * 60 * 60 * 1000
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()

        assert errors == ["snapshot_observation_out_of_window"]
        assert publisher._cancel_retry is None
        assert not publisher._queued_snapshots
        assert publisher._snapshot_clock[publisher._clock_key] < int(
            datetime.now(UTC).timestamp() * 1000
        ) + 60_000
        async with session.get(
            origin + "/api/integrations/home-assistant/status"
        ) as response:
            status = await response.json()
        assert next(
            context
            for context in status["contexts"]
            if context["externalId"] == f"ha-boolean:{registration_id}"
        )["state"] == "on"

        class SkewedClock(datetime):
            offset = timedelta(minutes=4)

            @classmethod
            def now(cls, tz=None):
                return datetime.now(tz) + cls.offset

        with patch("custom_components.machbar.datetime", SkewedClock):
            hass.states.async_set(source.entity_id, "off")
            await asyncio.sleep(0.08)
            await hass.async_block_till_done()
            async with session.get(origin + "/api/integrations/home-assistant/status") as response:
                status = await response.json()
            assert next(
                context for context in status["contexts"]
                if context["externalId"] == f"ha-boolean:{registration_id}"
            )["state"] == "off"
            SkewedClock.offset = timedelta(days=1)
            hass.states.async_set(source.entity_id, "on")
            await asyncio.sleep(0.08)
            await hass.async_block_till_done()
            assert errors == ["snapshot_observation_out_of_window"] * 3
            assert publisher._cancel_retry is not None
            SkewedClock.offset = timedelta()
            publisher._cancel_retry()
            publisher._cancel_retry = None
            publisher._scheduled_retry(None)
            await hass.async_block_till_done()
            assert publisher._cancel_retry is None
            assert not publisher._queued_snapshots
            async with session.get(origin + "/api/integrations/home-assistant/status") as response:
                status = await response.json()
            assert next(
                context for context in status["contexts"]
                if context["externalId"] == f"ha-boolean:{registration_id}"
            )["state"] == "on"
        await publisher.async_stop()


async def test_invalid_legacy_names_do_not_block_real_snapshot_ingestion(live_api, hass):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    registration = {
        "id": "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92",
        "entity_id": "binary_sensor.pv", "name": "😀" * 128,
        "applicability": "household", "person_entity_id": None, "notify_on_available": True,
    }
    entry = MockConfigEntry(domain="machbar", data={}, options={
        "boolean_contexts": [registration],
        "retired_boolean_contexts": [{**registration, "id": "f1f48dad-e98a-47eb-a464-c18303164596", "entity_id": "binary_sensor.old"}],
    })
    hass.states.async_set("zone.home", "0", {"friendly_name": "Home"})
    snapshot = build_snapshot(hass, entry)
    assert len(snapshot["booleanContexts"]) == 2
    assert all(not context["active"] and context["state"] == "unknown" for context in snapshot["booleanContexts"])
    await MachbarClient(session, origin, pairing["token"]).push_snapshot(snapshot)
    assert entry.options["boolean_contexts"][0]["name"] == "😀" * 128


async def test_publisher_transition_order_controls_real_notification_outbox(
    live_api, hass, entity_registry, tmp_path
):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    source = entity_registry.async_get_or_create(
        "input_boolean", "example", "pv", suggested_object_id="pv_surplus"
    )
    hass.states.async_set("zone.home", "0", {"friendly_name": "Home"})
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Alex"})
    hass.states.async_set(source.entity_id, "off")
    registration_id = "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92"
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={
            "origin": origin,
            "token": pairing["token"],
            "instanceId": "live-test",
            "protocolVersion": PROTOCOL_VERSION,
        },
        options={
            CONF_BOOLEAN_CONTEXTS: [{
                "id": registration_id,
                "entity_id": source.entity_id,
                "source_registry_id": source.id,
                "name": "PV surplus",
                "applicability": "household",
                "person_entity_id": None,
                "notify_on_available": True,
            }]
        },
    )
    with patch("custom_components.machbar.async_get_clientsession", return_value=session), patch(
        "custom_components.machbar.PUSH_DELAY_SECONDS", 0.02
    ):
        publisher = SnapshotPublisher(hass, entry)
        await publisher.async_start()
        async with session.post(origin + "/api/members", json={"name": "Alex"}) as response:
            member = await response.json()
        async with session.put(
            origin + "/api/integrations/home-assistant/people/person.alex/mapping",
            json={"memberId": member["id"]},
            headers={"Authorization": "Bearer " + pairing["token"]},
        ) as response:
            assert response.status == 204, await response.text()
        async with session.get(origin + "/api/integrations/home-assistant/status") as response:
            status = await response.json()
        home_id = next(
            context["id"] for context in status["contexts"] if context["externalId"] == "zone.home"
        )
        signal_id = next(
            context["id"]
            for context in status["contexts"]
            if context["externalId"] == f"ha-boolean:{registration_id}"
        )
        async with session.post(origin + "/api/tasks", json={
            "title": "Use surplus",
            "status": "actionable",
            "ownerMemberId": member["id"],
            "ownerInheritanceMode": "explicit",
            "contextInheritanceMode": "explicit",
            "contextIds": [home_id, signal_id],
        }) as response:
            task = await response.json()

        first_push_started = asyncio.Event()
        release_first_push = asyncio.Event()
        original_push = publisher._client.push_snapshot
        delayed_first = False

        async def delay_first_boolean_transition(snapshot):
            nonlocal delayed_first
            if (
                not delayed_first
                and snapshot["booleanContexts"][0]["state"] == "on"
                and snapshot["people"][0]["contexts"] == []
            ):
                delayed_first = True
                first_push_started.set()
                await release_first_push.wait()
            await original_push(snapshot)

        publisher._client.push_snapshot = delay_first_boolean_transition
        hass.states.async_set(source.entity_id, "on")
        await asyncio.wait_for(first_push_started.wait(), timeout=2)
        hass.states.async_set(
            "person.alex",
            "home",
            {"friendly_name": "Alex", "in_zones": ["zone.home"]},
        )
        release_first_push.set()
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()

        def notification_count() -> int:
            with sqlite3.connect(tmp_path / "machbar.db") as db:
                return db.execute(
                    "SELECT COUNT(*) FROM notification_events WHERE entity_id = ?",
                    (task["id"],),
                ).fetchone()[0]

        assert notification_count() == 0

        hass.states.async_set(
            "person.alex", "not_home", {"friendly_name": "Alex", "in_zones": []}
        )
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()
        hass.states.async_set(source.entity_id, "off")
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()
        hass.states.async_set(
            "person.alex",
            "home",
            {"friendly_name": "Alex", "in_zones": ["zone.home"]},
        )
        await asyncio.sleep(0.005)
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()
        assert notification_count() == 1

        hass.states.async_set(source.entity_id, "off")
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()
        hass.states.async_set(source.entity_id, "unavailable")
        await asyncio.sleep(0.005)
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()
        assert notification_count() == 1
        entity_registry.async_remove(source.entity_id)
        await hass.async_block_till_done()
        entity_registry.async_get_or_create(
            "input_boolean",
            "replacement",
            "pv_surplus",
            suggested_object_id="pv_surplus",
        )
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.08)
        await hass.async_block_till_done()
        async with session.get(origin + "/api/integrations/home-assistant/status") as response:
            status = await response.json()
        assert next(
            context for context in status["contexts"]
            if context["externalId"] == f"ha-boolean:{registration_id}"
        )["state"] == "unknown"
        assert notification_count() == 1
        await publisher.async_stop()


async def test_zone_catalog_recovery_restores_real_availability_quietly(live_api, hass, tmp_path):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Alex", "in_zones": []})
    entry = MockConfigEntry(domain=DOMAIN, data={"origin": origin, "token": pairing["token"]})
    with patch("custom_components.machbar.async_get_clientsession", return_value=session), patch(
        "custom_components.machbar.PUSH_DELAY_SECONDS", 0.01
    ):
        publisher = SnapshotPublisher(hass, entry)
        try:
            await publisher.async_start()
            async with session.post(origin + "/api/members", json={"name": "Alex"}) as response:
                member = await response.json()
            async with session.put(
                origin + "/api/integrations/home-assistant/people/person.alex/mapping",
                json={"memberId": member["id"]},
                headers={"Authorization": "Bearer " + pairing["token"]},
            ) as response:
                assert response.status == 204, await response.text()
            async with session.get(origin + "/api/integrations/home-assistant/status") as response:
                status = await response.json()
            office_id = next(c["id"] for c in status["contexts"] if c["externalId"] == "zone.office")
            async with session.post(origin + "/api/tasks", json={
                "title": "Work at office", "status": "actionable",
                "ownerMemberId": member["id"], "ownerInheritanceMode": "explicit",
                "contextInheritanceMode": "explicit", "contextIds": [office_id],
            }) as response:
                assert response.status == 201, await response.text()
                task = await response.json()
            agenda_url = (
                f"{origin}/api/agenda/today?memberId={member['id']}"
                f"&date={datetime.now(UTC).date().isoformat()}"
            )

            async def check(restored):
                async with session.get(origin + "/api/integrations/home-assistant/status") as response:
                    status = await response.json()
                assert [
                    context["externalId"] for context in status["people"][0]["contexts"]
                ] == (["zone.office"] if restored else [])
                if restored:
                    async with session.get(agenda_url) as response:
                        assert response.status == 200
                        agenda = await response.json()
                    assert task["id"] in [
                        item["id"] for item in [*agenda["shared"], *agenda["unscheduled"]]
                    ]
                with sqlite3.connect(tmp_path / "machbar.db") as db:
                    assert db.execute(
                        "SELECT COUNT(*) FROM notification_events WHERE entity_id = ?", (task["id"],)
                    ).fetchone()[0] == 0

            hass.states.async_remove("zone.office")
            await asyncio.sleep(0.05)
            await hass.async_block_till_done()
            hass.states.async_set("person.alex", "office", {
                "friendly_name": "Alex", "in_zones": ["zone.office"],
            })
            await asyncio.sleep(0.05)
            await hass.async_block_till_done()
            await check(False)
            for _ in range(2):
                hass.states.async_set("zone.office", "1", {"friendly_name": "Office"})
                await asyncio.sleep(0.05)
                await hass.async_block_till_done()
                await check(True)
                publisher._scheduled_refresh(None)
                await hass.async_block_till_done()
                await check(True)
                hass.states.async_remove("zone.office")
                await asyncio.sleep(0.05)
                await hass.async_block_till_done()
                await check(False)
        finally:
            await publisher.async_stop()


async def test_restart_retries_ignored_baseline_before_zone_entry_can_notify(
    live_api, hass, entity_registry, tmp_path
):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    source = entity_registry.async_get_or_create("input_boolean", "example", "pv")
    hass.states.async_set(source.entity_id, "off")
    hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
    hass.states.async_set("person.alex", "not_home", {
        "friendly_name": "Alex", "in_zones": [],
    })
    registration_id = "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92"
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": origin, "token": pairing["token"]},
        options={CONF_BOOLEAN_CONTEXTS: [{
            "id": registration_id, "entity_id": source.entity_id,
            "source_registry_id": source.id, "name": "PV",
            "applicability": "household", "person_entity_id": None,
            "notify_on_available": True,
        }]},
    )
    publisher = SnapshotPublisher(hass, entry)
    with patch("custom_components.machbar.async_get_clientsession", return_value=session), patch(
        "custom_components.machbar.PUSH_DELAY_SECONDS", 0.01
    ), patch("custom_components.machbar.SNAPSHOT_RETRY_INITIAL_SECONDS", 60):
        try:
            await publisher.async_start()
            async with session.post(origin + "/api/members", json={"name": "Alex"}) as response:
                member = await response.json()
            async with session.put(
                origin + "/api/integrations/home-assistant/people/person.alex/mapping",
                json={"memberId": member["id"]},
                headers={"Authorization": "Bearer " + pairing["token"]},
            ) as response:
                assert response.status == 204, await response.text()
            async with session.get(origin + "/api/integrations/home-assistant/status") as response:
                status = await response.json()
            office_id = next(
                context["id"] for context in status["contexts"]
                if context["externalId"] == "zone.office"
            )
            signal_id = next(
                context["id"] for context in status["contexts"]
                if context["externalId"] == f"ha-boolean:{registration_id}"
            )
            async with session.post(origin + "/api/tasks", json={
                "title": "Use PV at the office", "status": "actionable",
                "ownerMemberId": member["id"], "ownerInheritanceMode": "explicit",
                "contextInheritanceMode": "explicit",
                "contextIds": [office_id, signal_id],
            }) as response:
                task = await response.json()
            agenda_url = (
                f"{origin}/api/agenda/today?memberId={member['id']}"
                f"&date={datetime.now(UTC).date().isoformat()}"
            )
            async with session.get(agenda_url) as response:
                agenda = await response.json()
            assert task["id"] not in [
                item["id"] for item in [*agenda["shared"], *agenda["unscheduled"]]
            ]

            future = datetime.now(UTC) + timedelta(minutes=4)
            future_snapshot = build_snapshot(hass, entry)
            future_snapshot["observedAt"] = future.isoformat()
            for context in future_snapshot["booleanContexts"]:
                context["observedAt"] = future.isoformat()
            await publisher._client.push_snapshot(future_snapshot)
            await publisher.async_stop()

            hass.states.async_set(source.entity_id, "on")
            hass.data.setdefault(f"{DOMAIN}_snapshot_clock", {}).pop(entry.entry_id, None)
            hass.data.setdefault(f"{DOMAIN}_snapshot_ack_clock", {}).pop(entry.entry_id, None)
            restarted = SnapshotPublisher(hass, entry)
            try:
                await restarted.async_start()
                server_future_ms = int(future.timestamp() * 1000)
                restarted._snapshot_clock[restarted._clock_key] = server_future_ms + 1000
                hass.states.async_set("person.alex", "office", {
                    "friendly_name": "Alex", "in_zones": ["zone.office"],
                })
                await asyncio.sleep(0.05)
                await hass.async_block_till_done()

                with sqlite3.connect(tmp_path / "machbar.db") as db:
                    count = db.execute(
                        "SELECT COUNT(*) FROM notification_events WHERE entity_id = ?",
                        (task["id"],),
                    ).fetchone()[0]
                assert count == 0
                assert restarted._cancel_retry is not None

                retry = restarted._cancel_retry
                retry()
                restarted._cancel_retry = None
                restarted._scheduled_retry(None)
                await asyncio.sleep(0.05)
                await hass.async_block_till_done()
                with sqlite3.connect(tmp_path / "machbar.db") as db:
                    assert db.execute(
                        "SELECT COUNT(*) FROM notification_events WHERE entity_id = ?",
                        (task["id"],),
                    ).fetchone()[0] == 0
                async with session.get(origin + "/api/integrations/home-assistant/status") as response:
                    status = await response.json()
                assert [
                    context["externalId"] for context in status["people"][0]["contexts"]
                ] == ["zone.office"]
                assert next(
                    context for context in status["contexts"]
                    if context["externalId"] == f"ha-boolean:{registration_id}"
                )["state"] == "on"
                async with session.get(agenda_url) as response:
                    agenda = await response.json()
                assert task["id"] in [
                    item["id"] for item in [*agenda["shared"], *agenda["unscheduled"]]
                ]
            finally:
                await restarted.async_stop()
        finally:
            await publisher.async_stop()


async def test_rejected_recovery_cannot_manufacture_boolean_notification(
    live_api, hass, entity_registry, tmp_path
):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    source = entity_registry.async_get_or_create("input_boolean", "example", "pv")
    hass.states.async_set(source.entity_id, "off")
    hass.states.async_set("zone.office", "0", {"friendly_name": "Office"})
    hass.states.async_set("person.alex", "not_home", {"friendly_name": "Alex", "in_zones": []})
    registration_id = "9e251f3d-bbb4-492c-87d1-fdd7d77f9c92"
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={"origin": origin, "token": pairing["token"]},
        options={CONF_BOOLEAN_CONTEXTS: [{
            "id": registration_id, "entity_id": source.entity_id,
            "source_registry_id": source.id, "name": "PV", "applicability": "household",
            "person_entity_id": None, "notify_on_available": True,
        }]},
    )
    with patch("custom_components.machbar.async_get_clientsession", return_value=session), patch(
        "custom_components.machbar.PUSH_DELAY_SECONDS", 0.01
    ):
        publisher = SnapshotPublisher(hass, entry)
        await publisher.async_start()
        async with session.post(origin + "/api/members", json={"name": "Alex"}) as response:
            member = await response.json()
        async with session.put(
            origin + "/api/integrations/home-assistant/people/person.alex/mapping",
            json={"memberId": member["id"]},
            headers={"Authorization": "Bearer " + pairing["token"]},
        ) as response:
            assert response.status == 204
        async with session.get(origin + "/api/integrations/home-assistant/status") as response:
            status = await response.json()
        signal_id = next(item["id"] for item in status["contexts"] if item["externalId"] == f"ha-boolean:{registration_id}")
        async with session.post(origin + "/api/tasks", json={
            "title": "Use PV", "status": "actionable", "ownerMemberId": member["id"],
            "ownerInheritanceMode": "explicit", "contextInheritanceMode": "explicit",
            "contextIds": [signal_id],
        }) as response:
            task = await response.json()
        started = asyncio.Event()
        release = asyncio.Event()
        original_push = publisher._async_push

        async def reject_recovery(snapshot):
            state = snapshot["booleanContexts"][0]["state"]
            if state == "unknown":
                raise ApplicationError("invalid_snapshot")
            if state == "on" and not snapshot["allowTransitionNotifications"] and not started.is_set():
                started.set()
                await release.wait()
                raise ApplicationError("invalid_snapshot")
            await original_push(snapshot)

        publisher._async_push = reject_recovery
        hass.states.async_set(source.entity_id, "unavailable")
        await asyncio.sleep(0.05)
        await hass.async_block_till_done()
        hass.states.async_set(source.entity_id, "on")
        await asyncio.sleep(0.01)
        if publisher._cancel_retry is not None:
            publisher._cancel_retry()
            publisher._cancel_retry = None
            publisher._scheduled_retry(None)
        await asyncio.wait_for(started.wait(), 2)
        hass.states.async_set("person.alex", "office", {
            "friendly_name": "Alex", "in_zones": ["zone.office"],
        })
        await asyncio.sleep(0.01)
        release.set()
        await asyncio.sleep(0.05)
        await hass.async_block_till_done()
        if publisher._cancel_retry is not None:
            publisher._cancel_retry()
            publisher._cancel_retry = None
            publisher._scheduled_retry(None)
            await hass.async_block_till_done()
        with sqlite3.connect(tmp_path / "machbar.db") as db:
            assert db.execute(
                "SELECT COUNT(*) FROM notification_events WHERE entity_id = ?", (task["id"],)
            ).fetchone()[0] == 0
        await publisher.async_stop()


async def test_python_occurrence_client_preserves_completed_history_and_week_identity(live_api):
    session, origin = live_api
    async with session.post(origin + "/api/integrations/home-assistant/pairing-code", json={}) as response:
        code = (await response.json())["code"]
    pairing = await MachbarClient(session, origin).pair(code)
    client = MachbarClient(session, origin, pairing["token"])
    payload = {"sourceKey": "example:weekly-check", "occurrenceKey": "2026-W46", "relevant": True, "title": "Weekly check", "scheduledDate": "2026-11-10"}
    first = await client.sync_task(payload)
    assert (await client.sync_task({**payload, "scheduledDate": "2026-11-11"}))["taskId"] == first["taskId"]
    async with session.get(origin + f"/api/tasks/{first['taskId']}") as response:
        task = await response.json()
    async with session.post(origin + f"/api/tasks/{first['taskId']}/complete", json={"expectedRevision": task["revision"]}) as response:
        assert response.status == 200, await response.text()
    second = await client.sync_task({**payload, "occurrenceKey": "2026-W47", "scheduledDate": "2026-11-16"})
    assert second["taskId"] != first["taskId"]
    assert (await client.sync_task(payload))["taskId"] == first["taskId"]
    async with session.get(origin + f"/api/tasks/{first['taskId']}") as response:
        assert (await response.json())["status"] == "done"
