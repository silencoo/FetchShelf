"""Check Douyin post archives independently of the last job's success flag."""
from __future__ import annotations

import asyncio
import json
import sqlite3
from collections import Counter
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from zlib import crc32

from ..webui.feed_index import media_kind, parse_media_name, scan_folder
from ..webui.folder_identity import profile_id
from .saved_works import prepare_media
from ..webui.media_trash import batch, exclusions

INTERVAL_DAYS = 7
REFILL_ENDPOINT = "/workflow/douyin/account_batch"
ATTENTION = {"missing", "failed", "visibility"}


def eligible(row):
    return (row.get("enable", True) and row.get("tab", "post") == "post"
            and row.get("source") != "collection" and bool(profile_id(row.get("url", ""))))


def scope(row):
    # A rolling cursor limits discovery only. Manual bounds define the archive.
    return ("" if row.get("auto_update_earliest") else row.get("earliest") or "",
            row.get("latest") or "")


def path_for(server):
    params = getattr(server, "parameter", None)
    settings = getattr(getattr(params, "settings", None), "path", None)
    return Path(settings).with_name("account_coverage.sqlite3") if settings else None


def summaries(server, platform):
    path = path_for(server) if platform in ("douyin", "all") else None
    if not path or not path.is_file():
        return {}
    with closing(sqlite3.connect(path)) as db:
        db.row_factory = sqlite3.Row
        return {r["profile"]: dict(r) for r in db.execute(
            "SELECT profile, lower_bound, upper_bound, status, saved, total, verified_at, checked_at "
            "FROM coverage"
        )}


def public_summary(row, records):
    if not eligible(row):
        return None
    rec = records.get(profile_id(row["url"]))
    if not rec or (rec["lower_bound"], rec["upper_bound"]) != scope(row):
        return {"status": "unchecked", "saved": 0, "total": 0, "missing": 0, "verified_at": ""}
    return {**{key: rec[key] for key in ("status", "saved", "total", "verified_at", "checked_at")},
            "missing": rec["total"] - rec["saved"]}


def wants_full(profile, previous, today):
    if previous.get("status") in ("missing", "failed"):
        return True
    # Spread the next check after a bulk refill across the week. A missed
    # scheduled day is caught on the next run.
    slot = crc32(profile.encode()) % INTERVAL_DAYS
    if previous.get("verified_at"):
        last = date.fromisoformat(previous["verified_at"][:10])
        wait = (slot - last.toordinal()) % INTERVAL_DAYS or INTERVAL_DAYS
        return (today - last).days >= wait
    return slot == today.toordinal() % INTERVAL_DAYS


def valid_files(folder, names, types):
    if len(names) != len(types) or not types or len(set(names)) != len(names):
        return False
    try:
        for name, kind in zip(names, types):
            path = folder / name
            if (media_kind(name) != kind or path.is_symlink() or not path.is_file()
                    or not path.stat().st_size or not path.resolve().is_relative_to(folder.resolve())):
                return False
        return True
    except OSError:
        return False


def local_matches(folder, uid, entries, previous):
    """Match the stable work ID first, then unambiguous legacy timestamp groups."""
    by_time = {}
    for post in scan_folder(folder, uid):
        by_time.setdefault(post.time_key, []).append(post.files)
    times = Counter(value[0] for value in entries.values())
    verified, bases = {}, {}
    for wid, (stamp, types) in entries.items():
        known = previous.get(wid, [])
        if known and valid_files(folder, known, types):
            verified[wid] = known
            continue
        candidates = by_time.get(stamp, [])
        if times[stamp] != 1 or len(candidates) != 1:
            continue
        files = candidates[0]
        slots = [parse_media_name(Path(p).name) for p in files]
        if (len(types) > 1 or any(s.index for s in slots)) and (
            [s.index for s in slots] != list(range(1, len(types) + 1))
        ):
            if slots and slots[0].index:
                bases[wid] = slots[0].base
            continue
        if valid_files(folder, files, types):
            verified[wid] = files
    return verified, bases


class Coverage:
    def __init__(self, path, row, force=False):
        self.path = path
        self.profile = profile_id(row["url"])
        self.account_key = "douyin::" + row["url"]
        self.server = None
        self.lower, self.upper = scope(row)
        self.today = date.today()
        self.previous = {}
        self.files = {}
        self.repaired = set()
        self.verified_at = ""
        self.full = False
        self.ended = False
        self.reported = None
        self.complete_page = False
        self.force = force
        self.automatic = row.get("auto_update_earliest", False)
        self.cursor = row.get("earliest", "")

    def load(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            db.execute("""CREATE TABLE IF NOT EXISTS coverage (
                profile TEXT PRIMARY KEY, lower_bound TEXT, upper_bound TEXT,
                status TEXT, saved INTEGER, total INTEGER, verified_at TEXT,
                checked_at TEXT, manifest TEXT
            )""")
            rec = db.execute("SELECT * FROM coverage WHERE profile=?", (self.profile,)).fetchone()
        prior = {}
        if rec and (rec["lower_bound"], rec["upper_bound"]) == (self.lower, self.upper):
            prior = dict(rec)
            self.verified_at = prior["verified_at"]
            self.previous, self.files = json.loads(prior["manifest"])
        self.full = (self.force or not self.automatic or not self.cursor
                     or wants_full(self.profile, prior, self.today))
        return self

    def page_result(self, collector):
        payload = getattr(collector, "last_response_payload", None) or {}
        self.complete_page = (payload.get("status_code", 0) == 0
                              and isinstance(payload.get("aweme_list"), list)
                              and payload.get("has_more") in (0, 1)
                              and (not payload["has_more"] or bool(payload["aweme_list"]))
                              and not getattr(collector, "pagination_stalled", False))
        self.ended = self.complete_page and not payload.get("has_more")

    def persist(self, status, entries, verified):
        now = datetime.now().astimezone().isoformat(timespec="seconds")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT OR REPLACE INTO coverage VALUES(?,?,?,?,?,?,?,?,?)", (
                self.profile, self.lower, self.upper, status, len(verified), len(entries),
                self.verified_at, now, json.dumps([entries, verified], ensure_ascii=False),
            ))
        return {"status": status, "total": len(entries), "saved": len(verified),
                "missing": len(entries) - len(verified), "verified_at": self.verified_at}

    def unavailable(self, code):
        self.verified_at = ""
        if code == "no_works" and self.ended and not self.previous:
            self.verified_at = self.today.isoformat()
            status = "complete"
        elif code in ("no_works", "private_not_visible", "private_followed_empty",
                      "works_not_visible", "account_unavailable", "account_deleted", "account_banned"):
            status = "visibility"
        else:
            status = "failed"
        return self.persist(status, self.previous, self.files)

    async def reconcile(self, worker, raw, data, uid, mark):
        downloader = worker.downloader
        folder = downloader.storage_folder("post", uid, mark)
        if folder.is_symlink() or folder.parent != downloader.root:
            raise ValueError("Invalid post folder")
        posts = {str(r.get("aweme_id")): r for r in raw if r.get("aweme_id")}
        items = {str(item["id"]): item for item in data}
        entries = dict(self.previous)
        for wid, item in items.items():
            post = posts[wid]
            slides = post.get("images") or [post]
            stamp = datetime.fromtimestamp(item["create_timestamp"]).strftime("%Y%m%d%H%M%S")
            entries[wid] = [stamp, ["video" if s.get("video") else "image" for s in slides]]
        hidden = exclusions(self.server)
        ignored = {wid for wid, (stamp, _) in entries.items() if hidden.excluded(self.account_key, wid, stamp)}
        for wid in ignored:
            entries.pop(wid)
        verified, bases = await asyncio.to_thread(local_matches, folder, uid, entries, self.files)
        failures = 0
        for wid, item in items.items():
            if (wid in verified or wid in ignored
                    or exclusions(self.server).excluded(self.account_key, wid, entries[wid][0])):
                continue
            try:
                prepare_media(item, posts[wid])
                paths = await downloader.save_collection_work(
                    item, folder, existing_name=bases.get(wid, ""),
                )
                names = [str(p.relative_to(folder)) for p in paths]
                if not valid_files(folder, names, entries[wid][1]):
                    raise ValueError("Incomplete media")
                verified[wid] = names
                self.repaired.add(wid)
            except Exception as exc:
                worker.logger.warning(f"作品补全失败 {wid} · {type(exc).__name__}")
                failures += 1

        # Only a terminal list response can certify history. A smaller response
        # must never silently erase an earlier gap (different identities, etc).
        try:
            unbounded = not self.upper or datetime.strptime(self.upper, "%Y/%m/%d").date() >= self.today
        except (ValueError, TypeError):
            unbounded = False
        limited = self.ended and (
            (not self.lower and unbounded and self.reported is not None
             and self.reported > len(posts)) or bool(self.previous.keys() - posts.keys())
        )
        interrupted = (not self.complete_page or (self.full and not self.ended and not self.lower)
                       or any(not r.get("aweme_id") for r in raw)
                       or (not self.lower and unbounded and posts.keys() != items.keys()))
        if interrupted or (not self.ended and not self.lower and unbounded
                           and self.reported is not None and self.reported > len(entries) + len(ignored)):
            self.verified_at = ""
        elif (self.ended or self.lower) and not limited:
            self.verified_at = self.today.isoformat()
        status = ("failed" if failures else "missing" if len(entries) != len(verified)
                  else "visibility" if limited else "failed" if interrupted
                  else "complete" if self.verified_at else "unchecked")
        if limited:
            self.verified_at = ""
        self.files = verified
        summary = await asyncio.to_thread(self.persist, status, entries, verified)
        if data and (downloader.music or downloader.dynamic_cover or downloader.static_cover):
            await downloader.batch_processing([d for d in data if str(d["id"]) not in ignored], folder, extras_only=True)
        return {"ok": not failures and not interrupted, "enabled": True,
                "failed_item_count": failures, "downloaded_item_count": len(self.repaired),
                "skipped_item_count": len(items) - len(self.repaired) - failures,
                "coverage": summary, "incomplete_listing": interrupted}


async def collect(server, worker, index, item, *, monitor, force, **kwargs):
    """Keep the existing account/identity pipeline, including its retry rules."""
    if (not monitor or kwargs["tiktok"] or not eligible(item)
            or not getattr(getattr(worker, "parameter", None), "download", False) or not path_for(server)):
        key = ("tiktok" if kwargs["tiktok"] else "douyin") + "::" + item["url"]
        token = batch.set((server, key))
        try:
            return await worker.deal_account_detail(index, **kwargs)
        finally:
            batch.reset(token)
    profile = profile_id(item["url"])
    locks = vars(server).setdefault("_coverage_locks", {})
    async with locks.setdefault(profile, asyncio.Lock()):
        check = await asyncio.to_thread(Coverage(path_for(server), item, force).load)
        check.server = server
        if not force and check.automatic and check.cursor and any(
            t.get("status") == "pending" and t.get("payload", {}).get("refill") == "all"
            for t in getattr(server, "ui_tasks", {}).values()
        ):
            # The scheduled batch ahead of a bulk refill can stay incremental.
            check.full = False
        try:
            result = await worker.deal_account_detail(index, coverage=check, **kwargs)
        except Exception:
            await asyncio.to_thread(check.unavailable, "failed")
            raise
        if isinstance(result, dict) and not result.get("ok"):
            context = result.get("context") or {}
            if not (context.get("download") or {}).get("coverage"):
                await asyncio.to_thread(check.unavailable, result.get("outcome_code"))
        return result


def refill_rows(server, target="", subset=None):
    # Failed-only retries must stay restricted to the selected accounts.
    urls = None if subset is None else {r.get("url") for r in subset}
    hidden = exclusions(server)
    return [row for row in server._active_account_rows("douyin")
            if eligible(row) and not hidden.account("douyin::" + row["url"])
            and (not target or row["url"] == target)
            and (urls is None or row["url"] in urls)]


def queue_refill(server, body):
    from fastapi import HTTPException
    from ..webui.task_journal import ACTIVE_TASK_STATUSES

    target = server._normalize_string(body.get("url"))
    all_enabled = body.get("all_enabled") is True
    if bool(target) == all_enabled:
        raise HTTPException(400, "请选择一个账号或全部启用的抖音发布账号")
    rows = refill_rows(server, target)
    if not rows:
        raise HTTPException(404, "未找到启用的抖音发布账号")
    if not server.parameter.download:
        raise HTTPException(409, "请先启用媒体下载")
    identity = server._normalize_string(body.get("identity_id"))
    if identity:
        server._validate_schedule_identity_reference({"platform": "douyin", "identity_id": identity})
    active = [t for t in server.ui_tasks.values() if t.get("endpoint") == REFILL_ENDPOINT
              and t.get("status") in ACTIVE_TASK_STATUSES]
    for t in active:
        refill = t.get("payload", {}).get("refill")
        if refill and (refill == "all" or refill == target):
            return t
    payload = {"use_settings": False, "refill": target or "all", "identity_id": identity}
    if all_enabled:
        payload["after_tasks"] = [t["task_id"] for t in active]
    task = server._enqueue_ui_task(REFILL_ENDPOINT, payload)
    task["progress"].update(total=len(rows), label="等待当前采集完成" if payload.get("after_tasks") else "等待核验")
    server._persist_ui_task(task)
    return task


def defer_batch(server, task):
    """Yield the worker slot while a persisted dependency is active, even after restart."""
    from ..webui.task_journal import ACTIVE_TASK_STATUSES

    if task["endpoint"] != REFILL_ENDPOINT:
        return False
    deps = set(task.get("payload", {}).get("after_tasks") or [])
    for other in server.ui_tasks.values():
        if other.get("status") not in ACTIVE_TASK_STATUSES or other is task:
            continue
        earlier_refill = (other["task_id"] < task["task_id"]
                          and other.get("payload", {}).get("refill") == "all")
        if other["task_id"] in deps or earlier_refill:
            asyncio.get_running_loop().call_later(10, server.ui_task_queue.put_nowait, task["task_id"])
            return True
    return False
