"""Independent verification of the saved browser login, never of public scrape health."""
import asyncio
from datetime import datetime, timezone

from fastapi import HTTPException

from ..collector.douyin_browser import DouyinBrowserCollectionError
from ..collector.login_probe import probe
from ..collector.models import CollectorAuthMode, CollectorPlatform
from ..collector.routing import candidate_available

CHECK_INTERVAL = 30 * 60
STALE_AFTER = 3 * CHECK_INTERVAL
ATTENTION = {"expired", "challenge", "network", "unknown", "stale"}
CHECK_ERRORS = {"douyin_auth_required": "expired", "douyin_challenge": "challenge",
                "douyin_navigation_failed": "network"}


def _age(record):
    if not (stamp := record.get("checked_at")):
        return float("inf")
    return (datetime.now(timezone.utc) - datetime.fromisoformat(stamp)).total_seconds()


def public(server, item):
    if item.auth_mode == CollectorAuthMode.ANONYMOUS:
        return {"status": "anonymous"}
    if not item.cookie_configured:
        return {"status": "unconfigured"}
    saved = server.collector_store.login_check(item.identity_id)
    result = saved.get("result", "unknown")
    status = "expired" if saved.get("expired") else result
    if status == "authenticated" and _age(saved) >= STALE_AFTER:
        status = "stale"
    return {
        "status": status, "last_result": result,
        "checked_at": saved.get("checked_at", ""), "verified_at": saved.get("verified_at", ""),
        "checking": item.identity_id in getattr(server, "_login_jobs", {}),
    }


async def record(server, identity_id, generation, result):
    # A browser collection and a manual probe can finish together if the
    # identity allows multiple simultaneous requests.
    locks = vars(server).setdefault("_login_alert_locks", {})
    async with locks.setdefault(identity_id, asyncio.Lock()):
        await _record_locked(server, identity_id, generation, result)


async def _record_locked(server, identity_id, generation, result):
    store = server.collector_store
    if not store.record_login_check(identity_id, generation, result):
        return
    identity = store.get_identity(identity_id)
    # Prefer applicable monitors. A single shared destination also handles
    # alerts for platforms without their own scheduled tasks.
    enabled = [s for s in getattr(server, "ui_schedules", {}).values()
               if s.get("enabled") and s.get("bark_url")]
    targets = {
        s["bark_url"] for s in enabled
        if (s.get("platform") or "douyin") == identity.platform.value
        and (not s.get("identity_id") or s["identity_id"] == identity_id)
    }
    shared = {s["bark_url"] for s in enabled if not s.get("identity_id")}
    if not targets and len(shared) == 1:
        targets = shared
    sent = False
    for target in targets:
        try:
            ok, _ = await server._send_bark_notification(
                bark_url=target, title="FetchShelf 登录失效",
                body=f"{identity.name} · {identity.platform.value} · 请在采集身份中重新登录。",
                post_json=True,
            )
            sent = sent or ok
        except Exception:
            server.logger.warning("登录失效提醒发送失败")
    if sent:
        store.mark_login_notified(identity_id, generation)


async def collection(server, identity_id, fetch, **kwargs):
    """The signed browser collection flow requires the owner's private folder."""
    store = getattr(server, "collector_store", None)
    if not identity_id or store is None:
        return await fetch(**kwargs)
    generation = store.login_check(identity_id).get("generation", "")
    if store.load_credentials(identity_id).cookie != kwargs["cookie"]:
        return await fetch(**kwargs)
    try:
        items = await fetch(**kwargs)
    except DouyinBrowserCollectionError as error:
        if result := CHECK_ERRORS.get(error.error_code):
            await record(server, identity_id, generation, result)
        raise
    await record(server, identity_id, generation, "authenticated")
    return items


def _due(server, item):
    if not item.enabled or not item.cookie_configured or item.auth_mode == CollectorAuthMode.ANONYMOUS:
        return False
    if server._collector_identity_login_locked(item.identity_id):
        return False
    if item.cooldown_until and datetime.fromisoformat(item.cooldown_until).timestamp() > datetime.now().timestamp():
        return False
    saved = server.collector_store.login_check(item.identity_id)
    # Give interactive challenges and expired sessions time for human action.
    interval = 6 * 3600 if saved.get("result") in {"expired", "challenge"} else CHECK_INTERVAL
    return _age(saved) >= interval


async def _run(server, item, manual):
    key = item.identity_id
    try:
        leases = server.collector_leases
        # Share the regular concurrency limits, without adding these requests
        # to collection success counters or holding up unrelated identities.
        async with leases.lease(key), leases.lease(f"platform:{item.platform.value}"):
            current = next((i for i in server.collector_store.list_public(item.platform)
                            if i.identity_id == key), None)
            if (not current or not current.enabled or not current.cookie_configured
                    or current.auth_mode == CollectorAuthMode.ANONYMOUS
                    or server._collector_identity_login_locked(key)
                    or (not manual and not _due(server, current))):
                return
            generation = server.collector_store.login_check(key).get("generation", "")
            credentials = server.collector_store.load_credentials(key)
            try:
                result = await probe(current.platform, credentials)
            except Exception as error:
                server.logger.warning(f"浏览器登录核验未完成 · {type(error).__name__}")
                result = "unknown"
            await record(server, key, generation, result)
    except Exception as error:
        server.logger.warning(f"无法完成登录核验 · {type(error).__name__}")
    finally:
        server._login_jobs.pop(key, None)


def enqueue(server, item, *, manual=False):
    key = item.identity_id
    if not item.enabled or not item.cookie_configured or item.auth_mode == CollectorAuthMode.ANONYMOUS:
        raise HTTPException(409, "请先启用登录身份并保存登录凭据")
    if server._collector_identity_login_locked(key):
        raise HTTPException(409, "请先关闭交互登录窗口")
    if getattr(server, "collector_vault_error", ""):
        raise HTTPException(423, "身份凭据未解锁")
    jobs = vars(server).setdefault("_login_jobs", {})
    if key not in jobs:
        jobs[key] = asyncio.create_task(_run(server, item, manual))
    return {"ok": True, "message": "已提交登录核验，身份空闲后自动执行"}


def verified_generation(server, key) -> str | None:
    """Only a recent private-page check of the current credentials qualifies."""
    saved = server.collector_store.login_check(key)
    if (saved.get("result") == "authenticated" and not saved.get("expired")
            and saved.get("verified_at") and _age(saved) < CHECK_INTERVAL):
        # Identities created before login probes have an empty generation
        # until the first credential rotation. Only None means unverified.
        return saved["generation"]
    return None


async def refill_sessions(server, *, only="", recheck=""):
    """Take a fresh snapshot outside collector leases, sharing scheduled probes."""
    if getattr(server, "collector_vault_error", ""):
        return {}
    platform = CollectorPlatform.DOUYIN

    def candidates():
        for item in server.collector_store.list_public(platform):
            if (not only or item.identity_id == only) and (
                item.auth_mode != CollectorAuthMode.ANONYMOUS and item.cookie_configured
                and item.route_configured and candidate_available(item, platform=platform)
                and not server._collector_identity_login_locked(item.identity_id)
            ):
                yield item

    jobs = set()
    for item in candidates():
        key = item.identity_id
        manual = key == recheck and verified_generation(server, key) is not None
        if manual or _due(server, item):
            enqueue(server, item, manual=manual)
        job = getattr(server, "_login_jobs", {}).get(key)
        if job:
            jobs.add(job)
    if jobs:
        # Cancellation of a refill must not cancel the shared login check.
        await asyncio.wait(jobs)
    return {item.identity_id: generation for item in candidates()
            if (generation := verified_generation(server, item.identity_id)) is not None}


async def run_periodic(server):
    while True:
        try:
            if not server.collector_vault_error:
                for item in server.collector_store.list_public():
                    if _due(server, item):
                        enqueue(server, item)
        except Exception as error:
            server.logger.warning(f"登录核验调度异常 · {type(error).__name__}")
        await asyncio.sleep(60)


async def stop(server, timer):
    tasks = [timer, *getattr(server, "_login_jobs", {}).values()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
