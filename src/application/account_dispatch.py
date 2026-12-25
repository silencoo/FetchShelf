"""Collector selection for account batches and authenticated Douyin refills."""
from dataclasses import dataclass
from typing import Callable

from ..collector import (
    AssignmentSource, CollectorPlatform, IdentityNotFoundError,
    RouteUnavailable, candidate_available,
)
from ..translation import _
from . import login_checks


def unfinished_probe(server, account, item):
    """Rebuild a failed first pass without re-running the original login."""
    result = account["result"]
    if (account["status"] != "failed" or not account["identity_id"]
            or "attempted_identities" in result):
        return None
    code = result.get("outcome_code", "")
    # Older checkpoints predating the explicit flag only describe the outcome.
    legacy_probe = code in {
        "private_not_visible", "private_followed_empty", "works_not_visible",
        "profile_unavailable", "account_items_empty", "identity_forbidden",
        "rate_limited", "upstream_unavailable", "request_timeout", "network_error",
        "risk_control", "api_rejected", "legacy_empty_result",
    }
    if not result.get("cross_identity", legacy_probe):
        return None
    return {
        "index": account["position"], "item": item, "identity_id": account["identity_id"],
        "target_key": server._normalize_account_url(item["url"]) or item["url"],
        "route_reason": "resumed_probe", "terminal_status": "failed",
        "_progress_status": "failed", "ok": False, "cross_identity": True,
        "reason": account["reason"], "outcome_code": code,
        "failure_category": result.get("failure_category", "other"),
        "retryable": bool(result.get("retryable")), "context": result.get("context") or {},
    }


@dataclass
class RefillDispatcher:
    server: object
    forced_identity_id: str
    wait_for_resume: Callable
    control: dict
    journal: object
    task_id: str

    async def plan(self, items):
        """Respect explicit bindings and never fall through to anonymous settings."""
        while True:
            await self.wait_for_resume()
            sessions = await login_checks.refill_sessions(self.server, only=self.forced_identity_id)
            if sessions:
                try:
                    routes = self.server._plan_collector_account_routes(
                        CollectorPlatform.DOUYIN, items, forced_identity_id=self.forced_identity_id,
                        persist_assignments=False, allowed_ids=set(sessions),
                    )
                    if routes:
                        return routes
                except RouteUnavailable:
                    pass
            failure = self.control.get("identity_failure")
            message = _("没有可用且已核验登录的抖音身份，请重新登录并核验后继续补全")
            if not callable(failure) or not await failure(
                self.forced_identity_id, "refill_login_required", message,
            ):
                raise RouteUnavailable(message, identity_id=self.forced_identity_id)

    async def _attempt(self, key, generation, entry, run_entries, track_progress):
        async def operation(worker, credentials, selected):
            # Credentials may have changed while waiting for a lease.
            paused = self.control.get("pause_requested")
            if (login_checks.verified_generation(self.server, selected) != generation
                    or self.server._collector_identity_login_locked(selected)
                    or (paused and paused())):
                return [], 0, 0
            batch = await run_entries(
                worker, [entry], identity_id=selected, identity_cookie=credentials.cookie,
                identity_proxy=credentials.proxy or None, track_progress=track_progress,
            )
            result = batch[0]
            success = result["ok"] and result["terminal_status"] == "success"
            return batch, int(success), int(bool(result.get("affects_identity_health")))

        batch = await self.server._execute_collector_identity_operation(
            CollectorPlatform.DOUYIN, key, operation, failure_error_code="account_collection_failed",
        )
        if not batch:
            return None
        result = batch[0]
        code = result.get("outcome_code")
        if code in login_checks.CHECK_ERRORS:
            await login_checks.record(self.server, key, generation, login_checks.CHECK_ERRORS[code])
        elif (code == "identity_forbidden" or key in getattr(self.server, "_login_jobs", {})
              or login_checks.verified_generation(self.server, key) is None):
            # A 403 alone does not prove logout. Finish probes that became
            # due during a long download only after releasing its lease.
            await login_checks.refill_sessions(
                self.server, only=key, recheck=key if code == "identity_forbidden" else "",
            )
        if login_checks.verified_generation(self.server, key) != generation:
            # A public page may still succeed after sign-out. Keep this
            # target pending without disturbing other workers' checkpoints.
            if track_progress and self.journal is not None:
                self.journal.reset_running_accounts(self.task_id, position=entry[0])
            return None
        return result

    async def run_group(self, preferred, entries, run_entries, record_execution, track_progress):
        # Releasing the lease per target lets scheduled probes run even in
        # very large groups. The initial plan can outlive a session.
        results = []
        for index, item, reason, target in entries:
            key = preferred
            while True:
                await self.wait_for_resume()
                sessions = await login_checks.refill_sessions(self.server, only=key)
                if key in sessions:
                    try:
                        result = await self._attempt(
                            key, sessions[key], (index, item, reason, target), run_entries, track_progress,
                        )
                    except (IdentityNotFoundError, RouteUnavailable):
                        # An interactive login opened or credentials disappeared.
                        result = None
                    if result is not None:
                        if result["ok"] and result["terminal_status"] == "success":
                            self.server.collector_store.confirm_pending_target(key)
                        if track_progress:
                            record_execution(result)
                        results.append(result)
                        break
                if not track_progress:  # Optional visibility retry.
                    break
                route, = await self.plan([item])
                key = route["identity_id"]
                reason = "login_failover" if key != preferred else route["reason"]
        return results


def alternate_identity_ids(server, platform, execution: dict) -> list[str]:
    target_key = server._normalize_string(execution.get("target_key"))
    assignment = server.collector_store.get_assignment(
        platform,
        "account",
        target_key,
    )
    if assignment and assignment.source == AssignmentSource.EXPLICIT:
        return []
    public = {
        item.identity_id: item
        for item in server.collector_store.list_public(platform)
        if item.route_configured
        and not server._collector_identity_login_locked(item.identity_id)
    }
    candidates = [
        item
        for item in server.collector_store.route_candidates(platform)
        if item.identity_id in public
        and candidate_available(item, platform=platform)
    ]
    policy = server.collector_store.get_policy(platform)
    preferred = [
        *policy.fallback_identity_ids,
        policy.default_identity_id,
    ]
    ordered = []
    for identity_id in [
        *preferred,
        *(
            item.identity_id
            for item in sorted(
                candidates,
                key=lambda item: (item.active_leases, item.identity_id),
            )
        ),
    ]:
        if (
            identity_id
            and identity_id != execution.get("identity_id")
            and identity_id in public
            and identity_id not in ordered
        ):
            ordered.append(identity_id)
    return ordered


def outcome_priority(execution: dict) -> int:
    if execution.get("ok"):
        return 100
    if execution.get("terminal_status") == "skipped":
        return 90
    if execution.get("outcome_code") == "private_followed_empty":
        return 75
    category = execution.get("failure_category")
    return {
        "visibility": 70,
        "account_unavailable": 60,
        "identity": 50,
        "network": 40,
        "parse": 30,
        "download": 30,
        "other": 10,
    }.get(category, 0)
