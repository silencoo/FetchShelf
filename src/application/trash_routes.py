"""Authenticated, reversible media trash. A purge only accepts existing entry IDs."""
from __future__ import annotations

from contextlib import contextmanager
from json import dumps, loads
import sqlite3
from time import time_ns
from uuid import uuid4

from fastapi import Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from ..webui.feed_index import _scan_media_names
from ..webui.trash_files import check_files, snapshot, space
from .account_monitoring import profile_status


_MAX_WORKS = 10_000  # A single move must fit in one undo request.


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid")
    account: str = Field(min_length=1, max_length=4096)
    entire: StrictBool = False
    posts: list[str] = Field(default_factory=list, max_length=_MAX_WORKS)
    paths: list[str] = Field(default_factory=list, max_length=100)


class Selection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[str] = Field(min_length=1, max_length=_MAX_WORKS)


class Purge(Selection):
    confirm: StrictBool


_VISIBLE = """
    status!='deleted' AND (post_key='' OR NOT EXISTS (
        SELECT 1 FROM media_trash parent
        WHERE parent.account_key=t.account_key AND parent.post_key=''
    ))
"""


def _public(row):
    detail = loads(row["detail"])
    detail.pop("folder", None)
    return {"id": row["id"], "created": row["created"], "pending": row["status"] == "deleting",
            "account": row["account_key"], "post": row["post_key"], **detail}


def _listing(trash):
    with trash.state._connect() as db:
        db.row_factory = sqlite3.Row
        return [_public(row) for row in db.execute(
            "SELECT id,created,account_key,post_key,status,detail FROM media_trash t WHERE "
            + _VISIBLE + " ORDER BY created DESC, rowid DESC"
        )]


def _selected(db, ids):
    db.row_factory = sqlite3.Row
    rows = list(db.execute("SELECT * FROM media_trash t WHERE " + _VISIBLE +
                           " AND id IN (SELECT value FROM json_each(?))", (dumps(ids),)))
    if len(rows) != len(ids):
        raise HTTPException(409, "回收站内容已变化，请刷新后重试")
    return rows


@contextmanager
def _locked(feed):
    with feed.state.trash.lock:
        try:
            yield feed.state.trash
        except sqlite3.IntegrityError:
            raise HTTPException(409, "项目已在回收站中，请刷新后重试") from None
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except OSError:
            raise HTTPException(409, "媒体不可用或已变化，请检查文件与权限后重试") from None


def _owned(feed, keys):
    sources = {s.key: s for s in feed.account_sources() if s.key in keys}
    if sources.keys() != keys:
        raise HTTPException(409, "账号来源已变化，请刷新媒体库")
    return sources


def _refresh(feed, sources):
    feed.state.trash.reload()
    feed.worker.reconcile_trash(sources.values())
    feed._tags.clear()
    feed._covers_signature = None
    feed.server._board_folder_cache = None


def _prepare(feed, target):
    if sum(map(bool, (target.entire, target.posts, target.paths))) != 1:
        raise HTTPException(422, "请选择作品或整个账号")
    key = target.account
    if feed.state.trash.current.account(key):
        raise HTTPException(409, "该账号已移入回收站")
    sources = _owned(feed, {key})
    source = sources[key]
    feed.worker.reconcile_trash([source])
    account = feed.index.account(key)
    if not account:
        raise HTTPException(404, "未找到账号")
    folder = account["folder"]
    root = feed.media_root()
    if folder and (folder == "." or (root / folder).resolve() != root / folder
                   or not (root / folder).is_relative_to(root)):
        raise HTTPException(409, "请检查账号目录")
    posts = feed.index.trash_candidates(key)
    by_key = {r["post_key"]: r for r in posts}
    groups = {}
    for post in posts:
        names = loads(post["files"])
        if post["poster"]:
            names.append(post["poster"])
        groups[post["post_key"]] = {folder + "/" + name for name in names}
    if target.entire:
        paths = {folder + "/" + rel for rel in _scan_media_names(root / folder)} if folder else set()
        with feed.state._connect() as db:
            children = list(db.execute(
                "SELECT status,files FROM media_trash WHERE account_key=? AND status!='deleted'", (key,),
            ))
        for status, files in children:
            if status == "deleting":
                raise HTTPException(409, "请先完成该账号下未完成的永久删除")
            paths.update(loads(files))
        groups = {"": paths}
    else:
        selected = set(target.posts)
        if target.paths:
            lookup = {path: k for k, paths in groups.items() for path in paths}
            if not set(target.paths).issubset(lookup):
                raise HTTPException(409, "所选文件不在该账号的作品索引中，请刷新后重试")
            selected = {lookup[p] for p in target.paths}
        if not selected.issubset(by_key):
            raise HTTPException(409, "作品不存在或已移入回收站")
        groups = {k: groups[k] for k in sorted(selected)}
    prepared = []
    for post_key, paths in groups.items():
        row = by_key.get(post_key, {})
        files = snapshot(root, paths)
        detail = {
            "folder": folder, "name": account["name"] or account["mark"] or "未命名账号",
            "platform": account["platform"], "kind": row.get("kind", "account"),
            "caption": row.get("full_caption") or row.get("caption", ""),
            "cover": (folder + "/" + (row["poster"] or loads(row["files"])[0])
                      if row else account["cover_path"] or next(iter(files), "")),
            "count": 1 if row else len(posts) + len(children),
            "size": sum(info[2] for info in files.values()), "reclaim": space(files),
            "monitor": profile_status(feed.server, account, {})["monitor_status"] if not row else "",
        }
        wid = row.get("work_id") or row.get("work_hint") or ""
        prepared.append((uuid4().hex, key, post_key, str(wid), time_ns() // 1_000_000,
                         dumps(detail, ensure_ascii=False), dumps(files, ensure_ascii=False)))
    return sources, prepared


def _finish_purge(db, row):
    key, post = row["account_key"], row["post_key"]
    if post:
        db.execute("DELETE FROM marks WHERE target=? AND kind IN ('like','save')", (post,))
        db.execute("DELETE FROM arrivals WHERE post_key=?", (post,))
    else:
        db.execute("DELETE FROM marks WHERE account_key=? OR target=?", (key, key))
        db.execute("DELETE FROM arrivals WHERE account_key=?", (key,))
        db.execute("DELETE FROM media_trash WHERE account_key=? AND post_key<>''", (key,))
    # Keep minimal exclusion keys so scheduled refills cannot recreate the media.
    db.execute("UPDATE media_trash SET status='deleted',detail='{}',files='{}' WHERE id=?", (row["id"],))


def register_trash_routes(app, service, token_dependency):
    auth = [Depends(token_dependency)]

    @app.get("/ui/api/trash", dependencies=auth)
    def trash_items():
        return {"items": _listing(service().state.trash)}

    @app.post("/ui/api/trash/preview", dependencies=auth)
    def preview(body: Target):
        feed = service()
        with _locked(feed):
            _, rows = _prepare(feed, body)
            details = [loads(row[-2]) for row in rows]
            return {"size": sum(d["size"] for d in details), "count": sum(d["count"] for d in details),
                    "name": details[0]["name"], "monitor": details[0]["monitor"]}

    @app.post("/ui/api/trash/move", dependencies=auth)
    def move(body: Target):
        feed = service()
        with _locked(feed) as trash:
            sources, rows = _prepare(feed, body)
            with trash.state._connect() as db, db:
                db.execute("BEGIN IMMEDIATE")
                db.executemany("""
                    INSERT INTO media_trash(id,account_key,post_key,work_id,created,detail,files)
                    VALUES(?,?,?,?,?,?,?)
                """, rows)
            _refresh(feed, sources)
            return {"ids": [row[0] for row in rows]}

    @app.post("/ui/api/trash/restore", dependencies=auth)
    def restore(body: Selection):
        feed = service()
        with _locked(feed) as trash:
            with trash.state._connect() as db, db:
                rows = _selected(db, body.ids)
                if any(row["status"] != "trash" for row in rows):
                    raise HTTPException(409, "部分文件已永久删除，请重试删除操作")
                sources = _owned(feed, {r["account_key"] for r in rows})
                db.execute("DELETE FROM media_trash WHERE id IN (SELECT value FROM json_each(?))",
                           (dumps(body.ids),))
            _refresh(feed, sources)
            return {"restored": len(rows)}

    @app.post("/ui/api/trash/purge", dependencies=auth)
    def purge(body: Purge):
        if not body.confirm:
            raise HTTPException(400, "永久删除需要确认")
        feed = service()
        with _locked(feed) as trash:
            root = feed.media_root()
            with trash.state._connect() as db:
                rows = _selected(db, body.ids)
                sources = _owned(feed, {r["account_key"] for r in rows})
                files = {}
                for row in rows:
                    folder = loads(row["detail"])["folder"]
                    if folder and sources[row["account_key"]].folder != root / folder:
                        raise HTTPException(409, "账号目录已变化，请先恢复并重新检查")
                    original = loads(row["files"])
                    if not row["post_key"] and folder:
                        current = {folder + "/" + rel for rel in _scan_media_names(root / folder)}
                        if current.difference(original):
                            raise HTTPException(409, "账号出现新文件，请恢复后重新移入回收站")
                    files.update(original)
                check_files(root, files)
                # Persist intent before unlink. A partial failure is retryable, never restorable.
                db.execute("UPDATE media_trash SET status='deleting' WHERE id IN (SELECT value FROM json_each(?))",
                           (dumps(body.ids),))
                check_files(root, files, remove=True)
                db.execute("BEGIN IMMEDIATE")
                with db:
                    for row in rows:
                        _finish_purge(db, row)
            _refresh(feed, sources)
            return {"deleted": len(rows)}
