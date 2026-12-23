"""Local monitoring membership and the last known platform outcome are independent."""

from datetime import datetime

from ..webui.folder_identity import profile_id
from .saved_works import library_rows
from ..webui.media_trash import exclusions

RESTRICTIONS = frozenset({
    "account_banned", "account_deleted", "account_muted", "account_follow_restricted",
})


def removed_authors(server):
    # The collection API supplies sec_uid regardless of the saved URL's host.
    return exclusions(server).profiles | {profile_id(row.get("url", "")) for row in server._account_rows(False, deleted=True)}


def removed_checker(server, tiktok, enabled):
    # Settings replace the lists on each edit. Avoid scanning the entire
    # configuration for every account in long-running and resumed batches.
    previous = None
    removed = set()

    def check(url):
        nonlocal previous, removed
        if exclusions(server).account(("tiktok" if tiktok else "douyin") + "::" + url):
            return True
        if not enabled:
            return False
        params = server.parameter
        suffix = "_tiktok" if tiktok else ""
        deleted = getattr(params, "deleted_accounts" + suffix, None)
        if not deleted:
            return False
        active = getattr(params, "accounts_urls" + suffix)
        if previous is None or deleted is not previous[0] or active is not previous[1]:
            previous = deleted, active
            removed = {server._normalize_account_url(row.get("url", "")) for row in deleted}
            removed.difference_update(server._normalize_account_url(row.url) for row in active)
        return server._normalize_account_url(url) in removed

    return check


def board_rows(server, platform, status):
    hidden = exclusions(server)
    rows = [r for r in library_rows(server, platform) if not hidden.account(platform + "::" + r["url"])]
    if status not in {"archived", "restricted"}:
        return rows
    known = {server._normalize_account_url(row["url"]) for row in rows}
    result = [] if status == "archived" else list(rows)
    for row in server._account_rows(platform == "tiktok", deleted=True):
        url = server._normalize_account_url(row.get("url", ""))
        if url and url not in known and not hidden.account(platform + "::" + row["url"]):
            result.append({**row, "source": "archived", "enable": False})
            known.add(url)
    return result


def platform_outcome(row, activity):
    code = activity.get("last_outcome_code") or ""
    if code or row.get("source") != "archived":
        return code
    # Older automatic archives may predate the journal's structured outcome.
    reason = row.get("reason") or ""
    if reason.startswith("自动归档："):
        for text, outcome in (
            ("已注销", "account_deleted"), ("已经注销", "account_deleted"),
            ("被禁言", "account_muted"), ("被禁止关注", "account_follow_restricted"),
            ("被封禁", "account_banned"), ("已封禁", "account_banned"),
        ):
            if text in reason:
                return outcome
    return ""


def status_fields(row, activity):
    source = row.get("source")
    if row.get("url", "").startswith("local://"):
        source = "local"
    if source not in {"archived", "collection", "local"}:
        source = "enabled" if row.get("enable", True) else "disabled"
    archive = None
    if source == "archived":
        try:
            removed = datetime.fromisoformat(row.get("deleted_at") or "").astimezone().isoformat()
        except (TypeError, ValueError):
            removed = ""
        archive = {"removed_at": removed, "reason": row.get("reason") or ""}
    return {
        "monitor_status": source,
        "outcome_code": platform_outcome(row, activity),
        "archive": archive,
    }


def profile_status(server, account, activity):
    platform, url = account["platform"], account["url"]
    if platform in {"douyin", "tiktok"} and not url.startswith("local://"):
        row = server._find_active_account_row(platform, url)
        if row:
            return status_fields(row, activity)
        for row in server._account_rows(platform == "tiktok", deleted=True):
            if server._account_pin_key(platform, row.get("url", "")) == account["account_key"]:
                return status_fields({**row, "source": "archived"}, activity)
    return status_fields({"source": "local"}, activity)
