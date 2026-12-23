import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock

import pytest

from src.application import login_checks as checks
from src.collector import CollectorCredentials, CollectorPlatform
from src.collector.douyin_browser import DouyinBrowserCollectionError
from src.collector import login_probe
from test_collector_entrypoint_dispatch import _server, _save_identity
from test_collector_api import _collector_test_client


@pytest.fixture
def server(tmp_path):
    s = _server(tmp_path)
    s.ui_schedules = {
        "first": dict(enabled=True, bark_url="https://example.test/alerts"),
        "second": dict(enabled=True, identity_id="example", bark_url="https://example.test/alerts"),
        "other": dict(enabled=True, identity_id="another", bark_url="https://example.test/other"),
        "off": dict(enabled=False, bark_url="https://example.test/off"),
    }
    s.collector_vault_error = ""
    s._send_bark_notification = AsyncMock(return_value=(True, ""))
    _save_identity(s, "example", CollectorPlatform.DOUYIN)
    yield s
    s.collector_store.close()


def identity(s):
    return s.collector_store.list_public()[0]


def state(s):
    return s._collector_identity_public_data(identity(s))["login"]


def generation(s):
    return s.collector_store.login_check("example")["generation"]


@pytest.mark.asyncio
async def test_expiry_survives_public_success_and_sends_one_alert_until_private_success(server):
    fetch = AsyncMock(side_effect=DouyinBrowserCollectionError("login", error_code="douyin_auth_required"))
    args = {"cookie": "sessionid=example"}
    assert state(server)["status"] == "unknown"
    for _ in range(2):
        with pytest.raises(DouyinBrowserCollectionError):
            await checks.collection(server, "example", fetch, **args)
        server._update_collector_runtime_after_group("example", active_leases=0, successes=5)
        assert identity(server).status == "healthy"
        assert state(server)["status"] == "expired"
    server._send_bark_notification.assert_awaited_once()
    assert server._send_bark_notification.await_args.kwargs["bark_url"].endswith("/alerts")
    assert "sessionid" not in str(server._send_bark_notification.await_args)
    await checks.record(server, "example", generation(server), "network")
    assert state(server)["status"] == "expired"
    assert state(server)["last_result"] == "network"
    assert server._overview_collector_summary()["attention"] == 1
    await checks.collection(server, "example", AsyncMock(return_value=[]), **args)
    assert state(server)["status"] == "authenticated"
    assert state(server)["verified_at"]
    assert server._overview_collector_summary()["attention"] == 0
    await checks.record(server, "example", generation(server), "expired")
    assert server._send_bark_notification.await_count == 2


@pytest.mark.asyncio
async def test_concurrent_expiry_and_failed_bark_retry(server):
    gen = generation(server)
    server._send_bark_notification.return_value = (False, "unreachable")
    await checks.record(server, "example", gen, "expired")
    assert not server.collector_store.login_check("example")["notified"]

    async def slow_send(**kwargs):
        await asyncio.sleep(0)
        return True, ""

    server._send_bark_notification.side_effect = slow_send
    await asyncio.gather(*(checks.record(server, "example", gen, "expired") for _ in range(2)))
    assert server._send_bark_notification.await_count == 2


@pytest.mark.asyncio
async def test_old_check_cannot_certify_new_cookie_or_clear_warning(server):
    gen = generation(server)
    await checks.record(server, "example", gen, "expired")
    server.collector_store.write_credentials("example", CollectorCredentials(cookie="sessionid=replaced"))
    await checks.record(server, "example", gen, "authenticated")
    assert state(server)["status"] == "expired"
    assert not state(server)["verified_at"]
    assert checks._due(server, identity(server))
    await checks.record(server, "example", generation(server), "authenticated")
    assert not checks._due(server, identity(server))
    assert state(server)["status"] == "authenticated"
    with server.collector_store.connection as db:
        db.execute("UPDATE collector_login_checks SET checked_at=?",
                   ((datetime.now(timezone.utc) - timedelta(hours=2)).isoformat(),))
    assert state(server)["status"] == "stale"
    assert checks._due(server, identity(server))


@pytest.mark.asyncio
async def test_periodic_and_manual_check_share_leases_and_deduplicate(server, monkeypatch):
    await server._configure_collector_leases()
    probe = AsyncMock(return_value="challenge")
    monkeypatch.setattr(checks, "probe", probe)
    async with server.collector_leases.lease("example"):
        timer = asyncio.create_task(checks.run_periodic(server))
        await asyncio.sleep(0)
        task = server._login_jobs["example"]
        checks.enqueue(server, identity(server), manual=True)
        await asyncio.sleep(0)
        assert server._login_jobs["example"] is task and state(server)["checking"]
        probe.assert_not_awaited()
    await task
    assert state(server)["status"] == "challenge"
    assert not state(server)["checking"] and not checks._due(server, identity(server))
    assert identity(server).total_successes == identity(server).total_failures == 0
    server._send_bark_notification.assert_not_awaited()
    await checks.stop(server, timer)


def test_check_login_api_requires_auth_and_never_returns_credentials(tmp_path, monkeypatch):
    s, client = _collector_test_client(tmp_path, monkeypatch)
    _save_identity(s, "example", CollectorPlatform.DOUYIN)
    url = "/ui/api/collector-identities/example/check-login"
    headers = {"token": "collector-test-token"}
    monkeypatch.setattr(checks, "probe", AsyncMock(return_value="authenticated"))
    with client:
        client.portal.call(s._configure_collector_leases)
        assert client.post(url).status_code in (401, 403)
        assert client.post(url, headers=headers).status_code == 202
        response = client.get("/ui/api/collector-identities", headers=headers)
        assert response.json()["items"][0]["login"]["status"] == "authenticated"
        assert "generation" not in response.text and "sessionid" not in response.text
    s.collector_store.close()


@pytest.mark.parametrize("path,data,ok", [
    ("/aweme/v1/web/user/profile/self/", {"status_code": 0, "user": {"uid": "123"}}, True),
    ("/aweme/v1/web/user/profile/other/", {"status_code": 0, "user": {"uid": "123"}}, False),
    ("/collects/list/", {"status_code": 0, "collects_list": []}, False),
    ("/collects/list/", {"status_code": 0, "collects_list": [{"id": 1}]}, True),
    ("/passport/web/account/info/", {"message": "success", "data": {"user_id": "123"}}, True),
    ("/passport/web/account/info/", {"message": "success", "data": {"user_id": "0"}}, False),
])
def test_only_private_evidence_counts(path, data, ok):
    assert login_probe.private_evidence(path, data) is ok


@pytest.mark.asyncio
@pytest.mark.parametrize("prompt,captcha,expected", [
    (False, False, "unknown"), (True, False, "expired"), (True, True, "challenge"),
])
async def test_login_panel_is_not_captcha(monkeypatch, prompt, captcha, expected):
    monkeypatch.setattr(login_probe, "_douyin_login_prompt_visible", AsyncMock(return_value=prompt))
    monkeypatch.setattr(login_probe, "challenge_visible", AsyncMock(return_value=captcha))
    page = Mock(url="https://www.douyin.com/user/self",
                goto=AsyncMock(return_value=NS(status=200)), wait_for_timeout=AsyncMock())
    page.get_by_text.return_value.first.is_visible = AsyncMock(return_value=False)
    assert await login_probe.inspect_page(page, CollectorPlatform.DOUYIN) == expected
