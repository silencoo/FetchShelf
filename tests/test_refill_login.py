"""Authenticated Douyin refills with real login state, leases and task checkpoints."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from src.application import login_checks as checks, main_server
from src.collector import (
    CollectorAssignment, CollectorCredentials, CollectorPlatform, CollectorPolicy,
    DouyinBrowserCollectionError, RouteUnavailable,
)
from src.webui.task_journal import TaskJournal
from test_collector_account_dispatch import _Runtime
from test_collector_entrypoint_dispatch import _save_identity, _server

PAYLOAD = {"use_settings": False, "refill": "all"}


def login(s, key, status):
    store = s.collector_store
    store.record_login_check(key, store.login_check(key)["generation"], status)


@pytest_asyncio.fixture
async def refill(tmp_path, monkeypatch):
    s = _server(tmp_path)
    s.ui_tasks = {}
    s.ui_schedules = {}
    s.ui_task_queue = asyncio.Queue()
    s.task_journal = TaskJournal.in_settings_dir(tmp_path)
    s.ui_task_counter = 0
    s._persist_account_runtime_updates = lambda **kwargs: None
    s._pin_scraped_account_covers = AsyncMock(return_value={})
    s._notify_ui_task_completion = AsyncMock()
    s._notify_ui_identity_failure = AsyncMock()
    s.parameter.accounts_urls = [
        SimpleNamespace(url=f"https://www.douyin.com/user/fixture-{n}", enable=True, mark=str(n))
        for n in range(3)
    ]
    s.parameter.accounts_urls_tiktok = []
    s.parameter.download = True
    s.collector_vault_error = ""
    for key in ("first", "second"):
        _save_identity(s, key, CollectorPlatform.DOUYIN)
        login(s, key, "authenticated")
    s.collector_store.upsert_policy(CollectorPolicy(platform="douyin", default_identity_id="first"))
    await s._configure_collector_leases()
    s.calls = []
    s.probe = AsyncMock(return_value="authenticated")
    monkeypatch.setattr(checks, "probe", s.probe)
    monkeypatch.setattr(main_server, "build_collector_runtime",
                        lambda base, identity, credentials, **kw: _Runtime(identity))

    class Worker:
        def __init__(self, parameter, *args, **kwargs):
            self.key = parameter.collector_identity_id

        async def check_sec_user_id(self, url, tiktok):
            return url.split("/")[-1]

        async def deal_account_detail(self, index, **kwargs):
            s.calls.append((self.key, index))
            await asyncio.sleep(0)
            return s.outcome(self.key, index)

    s.outcome = lambda key, index: {"ok": True, "outcome_code": "success"}
    monkeypatch.setattr(main_server, "TikTok", Worker)
    yield s
    s.collector_store.close()
    s.task_journal.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["expired", "challenge", "network", "unknown"])
async def test_only_verified_login_can_receive_refill_or_visibility_retries(refill, state):
    s = refill
    login(s, "first", state)
    s.outcome = lambda key, index: {"ok": False, "outcome_code": "private_not_visible", "cross_identity": True}
    result = await s._run_ui_account_batch({**PAYLOAD, "cookie": "unused"}, False)
    assert result.data["failed"] == 3
    assert s.calls == [("second", 1), ("second", 2), ("second", 3)]
    s.probe.assert_not_awaited()


@pytest.mark.asyncio
async def test_refill_switches_after_logout_even_if_public_posts_still_work(refill):
    s = refill

    def outcome(key, index):
        if key == "first" and index == 2:
            login(s, key, "expired")
        return {"ok": True, "outcome_code": "success"}

    s.outcome = outcome
    task = s._build_ui_task(main_server.coverage.REFILL_ENDPOINT, PAYLOAD)
    await asyncio.wait_for(s._execute_ui_task(task["task_id"], 1), 5)
    assert task["status"] == "success", task.get("error")
    assert s.calls == [("first", 1), ("first", 2), ("second", 2), ("second", 3)]
    rows = s.task_journal.list_accounts(task["task_id"])
    assert [(r["identity_id"], r["attempts"]) for r in rows] == [
        ("first", 1), ("second", 2), ("second", 1)]
    assert task["progress"]["current"] == 3 and task["progress"]["failed"] == 0
    assert s.collector_store.login_check("first")["expired"]


@pytest.mark.asyncio
async def test_403_rechecks_login_after_releasing_lease(refill):
    s = refill
    s.probe.return_value = "expired"
    s.outcome = lambda key, index: (
        {"ok": False, "outcome_code": "identity_forbidden", "affects_identity_health": True}
        if key == "first" else {"ok": True, "outcome_code": "success"}
    )
    result = await asyncio.wait_for(s._run_ui_account_batch(PAYLOAD, False), 5)
    assert result.data["success"] == 3
    assert s.calls == [("first", 1), ("second", 1), ("second", 2), ("second", 3)]
    s.probe.assert_awaited_once()


@pytest.mark.asyncio
async def test_refill_pauses_without_verified_login_and_resumes_from_checkpoint(refill):
    s = refill
    login(s, "second", "expired")

    def outcome(key, index):
        if key == "first" and index == 2:
            login(s, key, "expired")
        return {"ok": True, "outcome_code": "success"}

    s.outcome = outcome
    task = s._build_ui_task(main_server.coverage.REFILL_ENDPOINT, PAYLOAD)
    runner = asyncio.create_task(s._execute_ui_task(task["task_id"], 1))
    try:
        async with asyncio.timeout(5):
            while task["status"] not in {"paused", "failed", "success"}:
                await asyncio.sleep(0.01)
        assert task["status"] == "paused"
        assert [r["status"] for r in s.task_journal.list_accounts(task["task_id"])] == [
            "success", "pending", "pending"]
        assert task["identity_failure"]["error_code"] == "refill_login_required"
        s.collector_store.write_credentials("second", CollectorCredentials(cookie="sessionid=replaced"))
        task["_pause_requested"] = False
        task["status"] = "running"
        task["_pause_event"].set()
        await asyncio.wait_for(runner, 5)
        assert task["status"] == "success"
        assert s.calls == [("first", 1), ("first", 2), ("second", 2), ("second", 3)]
        s.probe.assert_awaited_once()
    finally:
        runner.cancel()
        await asyncio.gather(runner, return_exceptions=True)


@pytest.mark.asyncio
async def test_explicit_override_never_leaks_to_other_credential_or_legacy(refill):
    login(refill, "first", "expired")
    with pytest.raises(RouteUnavailable):
        await refill._run_ui_account_batch({**PAYLOAD, "identity_id": "first"}, False)
    assert not refill.calls


@pytest.mark.asyncio
async def test_legacy_generation_accepted_until_cookie_replaced(refill):
    s = refill
    with s.collector_store.connection as db:
        db.execute("UPDATE collector_login_checks SET generation=''")
    assert await checks.refill_sessions(s) == {"first": "", "second": ""}
    s.collector_store.write_credentials("first", CollectorCredentials(cookie="sessionid=new"))
    s.probe.return_value = "expired"
    assert await checks.refill_sessions(s) == {"second": ""}
    s.probe.assert_awaited_once()


@pytest.mark.asyncio
async def test_concurrent_refill_workers_share_remaining_login_and_preserve_bindings(refill):
    s = refill
    assigned = s.parameter.accounts_urls[0].url
    s.collector_store.upsert_assignments([
        CollectorAssignment(platform="douyin", target_key=assigned, identity_id="second", source="policy"),
    ])
    s.collector_store.upsert_policy(CollectorPolicy(
        platform="douyin", default_identity_id="first", global_max_parallel=2,
    ))
    await s._configure_collector_leases()
    started = asyncio.Event()
    lost_login = asyncio.Event()
    worker = main_server.TikTok
    original = worker.deal_account_detail
    active = 0
    peak = 0

    async def overlapping(self, index, **kwargs):
        nonlocal active, peak
        if self.key == "first":
            await started.wait()
            s.calls.append((self.key, index))
            lost_login.set()
            raise DouyinBrowserCollectionError("login required", error_code="douyin_auth_required")
        active += 1
        peak = max(peak, active)
        try:
            if index == 1:
                started.set()
                await lost_login.wait()
                await asyncio.sleep(0.02)
                assert s.task_journal.list_accounts("T000001")[0]["status"] == "running"
            return await original(self, index, **kwargs)
        finally:
            active -= 1

    worker.deal_account_detail = overlapping
    task = s._build_ui_task(main_server.coverage.REFILL_ENDPOINT, PAYLOAD)
    await asyncio.wait_for(s._execute_ui_task(task["task_id"], 1), 5)
    assert task["status"] == "success", task.get("error")
    assert peak == 1
    assert s.calls == [("first", 2), ("second", 1), ("second", 2), ("second", 3)]
    assert s.collector_store.login_check("first")["expired"]
    rows = s.task_journal.list_accounts(task["task_id"])
    assert [row["attempts"] for row in rows] == [1, 2, 1]
    assert all(row["identity_id"] == "second" for row in rows)
    assert not s.collector_store.get_assignment(CollectorPlatform.DOUYIN, "account", s.parameter.accounts_urls[1].url)


@pytest.mark.asyncio
async def test_due_probe_blocks_stale_session_before_first_account(refill):
    s = refill
    with s.collector_store.connection as db:
        db.execute("UPDATE collector_login_checks SET checked_at='2001-01-01T00:00:00+00:00' WHERE identity_id='first'")
    s.probe.return_value = "expired"
    result = await s._run_ui_account_batch(PAYLOAD, False)
    assert result.data["success"] == 3
    s.probe.assert_awaited_once()
    assert s.calls == [("second", 1), ("second", 2), ("second", 3)]
    s.collector_vault_error = "locked"
    assert await checks.refill_sessions(s) == {}


def start_refill(s):
    task = s._build_ui_task(main_server.coverage.REFILL_ENDPOINT, dict(PAYLOAD))
    task["status"] = "running"
    s.task_journal.prepare_accounts(task["task_id"], [vars(a) for a in s.parameter.accounts_urls])
    s._persist_ui_task(task)
    return task


def finish(s, position, code, status="failed", **result):
    s.task_journal.mark_account_finished(
        "T000001", position, status=status, identity_id="first",
        result={"outcome_code": code, "retryable": status == "failed", **result},
    )


async def restart(s):
    s.ui_tasks.clear()
    s.ui_task_queue = asyncio.Queue()
    s.ui_tasks_restored = False
    await s._restore_ui_tasks()


@pytest.mark.asyncio
async def test_refill_restores_only_outstanding_second_login_checks(refill):
    s = refill
    start_refill(s)
    finish(s, 1, "private_not_visible", failure_category="visibility")
    finish(s, 2, "works_not_visible", attempted_identities=[{"identity_id": "first"}, {"identity_id": "second"}])
    finish(s, 3, "download_failed")
    await restart(s)
    await s._execute_ui_task("T000001", 1)
    task = s.ui_tasks["T000001"]
    assert s.calls == [("second", 1)]
    assert task["progress"]["current"] == 3
    assert task["progress"]["failed"] == 2
    assert task["progress"]["success"] == 1
    result = task["result"]["data"]
    assert (result["success"], result["failed"]) == (1, 2)
    assert [x["index"] for x in result["failures"]] == [2, 3]
    first = s.task_journal.list_accounts("T000001")[0]
    assert first["result"]["recovered_by_identity"] == "second"
    assert [i["identity_id"] for i in first["result"]["attempted_identities"]] == ["first", "second"]


@pytest.mark.asyncio
async def test_interrupted_probe_keeps_completed_results_and_first_attempt(refill):
    s = refill
    task = s._build_ui_task(main_server.coverage.REFILL_ENDPOINT, dict(PAYLOAD))

    def interrupted(key, index):
        if key == "second" and index == 2:
            raise asyncio.CancelledError
        return {"ok": False, "outcome_code": "private_not_visible", "cross_identity": True}

    s.outcome = interrupted
    s.ui_task_shutdown = True
    await s._execute_ui_task(task["task_id"], 1)
    rows = s.task_journal.list_accounts(task["task_id"])
    assert len(rows[0]["result"]["attempted_identities"]) == 2
    assert rows[1]["identity_id"] == "first" and rows[1]["result"]["cross_identity"]
    assert rows[2]["status"] == "failed"
    s.ui_task_shutdown = False
    await restart(s)
    s.calls.clear()
    s.outcome = lambda *_: {"ok": True, "outcome_code": "success"}
    await s._execute_ui_task(task["task_id"], 1)
    assert s.calls == [("second", 2), ("second", 3)]
    assert s.ui_tasks[task["task_id"]]["result"]["data"]["failed"] == 1


@pytest.mark.asyncio
async def test_deferred_retry_after_restart_uses_final_failures_and_precedes_schedule(refill, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    s = refill
    parent = start_refill(s)
    finish(s, 1, "private_not_visible")
    finish(s, 2, "no_works", status="skipped")
    scheduled = s._enqueue_ui_task(parent["endpoint"], {"use_settings": True})
    monkeypatch.setenv("FETCHSHELF_API_TOKEN", "journal-test-token")
    s.server = FastAPI()
    s.setup_routes()
    client = TestClient(s.server, headers={"token": "journal-test-token"})
    uri = "/ui/api/tasks/T000001/retry-failed?after_completion=true"
    for _ in range(2):
        response = client.post(uri)
        assert response.status_code == 200, response.text
        assert response.json()["task"]["task_id"] == "T000003"
    assert len(s.ui_tasks) == 3
    assert s.ui_tasks["T000003"]["payload"]["items"] == []
    await restart(s)
    retry = s.ui_tasks["T000003"]
    source = s.ui_tasks["T000001"]
    for state in ("paused", "running", "pending"):
        source["status"] = state
        await s._execute_ui_task("T000003", 1)
        assert retry["status"] == "pending" and not s.calls
    s.outcome = lambda key, idx: ({"ok": False, "outcome_code": "incomplete_listing"}
                                  if idx == 3 else {"ok": True, "outcome_code": "success"})
    await s._execute_ui_task(source["task_id"], 1)
    assert source["status"] == "partial_success"
    assert s.calls == [("first", 3), ("second", 1)]
    assert main_server.coverage.defer_batch(s, s.ui_tasks[scheduled["task_id"]])
    await s._execute_ui_task("T000003", 1)
    assert retry["status"] == "success"
    assert [row["url"] for row in retry["payload"]["items"]] == [s.parameter.accounts_urls[2].url]
    assert retry["progress"]["total"] == 1
    assert not main_server.coverage.defer_batch(s, s.ui_tasks[scheduled["task_id"]])


@pytest.mark.asyncio
@pytest.mark.parametrize("parent_status,expected", [("canceled", "canceled"), ("success", "success")])
async def test_deferred_retry_never_expands_an_empty_subset(refill, parent_status, expected):
    s = refill
    parent = start_refill(s)
    retry = main_server.coverage.queue_failed_after_refill(s, parent)
    for i in range(1, 4):
        finish(s, i, "success", status="success")
    parent["status"] = parent_status
    await s._execute_ui_task(retry["task_id"], 1)
    assert retry["status"] == expected
    assert not s.calls and retry["payload"]["items"] == []


@pytest.mark.asyncio
async def test_retry_keeps_its_subset_on_its_own_restart_and_ignores_disabled_targets(refill):
    s = refill
    parent = start_refill(s)
    retry = main_server.coverage.queue_failed_after_refill(s, parent)
    finish(s, 1, "download_failed")
    finish(s, 2, "no_works", status="skipped")
    finish(s, 3, "incomplete_listing")
    parent["status"] = "partial_success"
    s._persist_ui_task(parent)
    s.parameter.accounts_urls[0].enable = False

    def interrupt(*_):
        raise asyncio.CancelledError

    s.ui_task_shutdown = True
    s.outcome = interrupt
    await s._execute_ui_task(retry["task_id"], 1)
    assert retry["retry_snapshot_ready"]
    assert retry["status"] == "pending"
    # Parent results cannot expand a retry that already started.
    finish(s, 2, "download_failed")
    s.ui_task_shutdown = False
    await restart(s)
    s.outcome = lambda *_: {"ok": True, "outcome_code": "success"}
    await s._execute_ui_task(retry["task_id"], 1)
    rows = s.task_journal.list_accounts(retry["task_id"])
    assert [(r["item"]["url"], r["attempts"]) for r in rows] == [(s.parameter.accounts_urls[2].url, 2)]
