"""Local library entries from Douyin collections, independent of scrape targets."""
from __future__ import annotations

import json
import re
import sqlite3
from contextlib import closing
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

from src.webui.folder_identity import profile_id


class SavedWorks:
    def __init__(self, settings: Path):
        self.path = settings / "collection_works.sqlite3"

    def initialize(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS authors (
                    uid TEXT PRIMARY KEY, sec_uid TEXT NOT NULL UNIQUE,
                    nickname TEXT NOT NULL, folder TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS works (
                    work_id TEXT PRIMARY KEY, uid TEXT NOT NULL,
                    paths TEXT NOT NULL, kind TEXT NOT NULL, caption TEXT NOT NULL,
                    pending_monitor TEXT NOT NULL,
                    saved_at TEXT DEFAULT CURRENT_TIMESTAMP
                );
            """)

    def authors(self):
        if not self.path.is_file():
            return []
        with closing(sqlite3.connect(self.path)) as db:
            return [
                {"url": f"https://www.douyin.com/user/{sec}", "mark": name,
                 "collection_uid": uid, "collection_folder": folder,
                 "source": "collection", "enable": False, "tab": "post"}
                for uid, sec, name, folder in db.execute(
                    "SELECT uid, sec_uid, nickname, folder FROM authors ORDER BY rowid DESC"
                )
            ]

    def completed(self):
        with closing(sqlite3.connect(self.path)) as db:
            return {row[0] for row in db.execute("SELECT work_id FROM works")}

    def indexed_files(self, folder, uid, work_id, expected):
        """Reuse earlier account downloads even after the caption or nickname changed."""
        index = self.path.with_name("ui_feed_index.sqlite3")
        if not index.is_file():
            return []
        try:
            with closing(sqlite3.connect(index.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                rows = db.execute("""
                    SELECT p.files FROM posts p JOIN meta m USING(uid,time_key)
                    JOIN accounts a ON a.account_key=p.account_key
                    WHERE p.uid=? AND m.work_id=? AND a.platform='douyin' AND a.folder=?
                """, (uid, work_id, folder.name))
                for (paths,) in rows:
                    files = [folder / entry for entry in json.loads(paths)]
                    if len(set(files)) == len(files) == expected and all(
                        p.resolve().is_relative_to(folder.resolve()) and p.is_file()
                        and p.stat().st_size > 0 for p in files
                    ):
                        return files
        except (OSError, sqlite3.Error, ValueError, TypeError):
            pass  # The feed index is optional and can be rebuilt while monitoring.
        return []

    def save(self, *, work_id, uid, sec, name, folder, files, kind, caption, monitor):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""
                INSERT INTO authors VALUES (?,?,?,?)
                ON CONFLICT(uid) DO UPDATE SET nickname=excluded.nickname, folder=excluded.folder
            """, (uid, sec, name, folder.name))
            db.execute("""
                INSERT INTO works(work_id, uid, paths, kind, caption, pending_monitor)
                VALUES (?,?,?,?,?,?)
            """, (work_id, uid, json.dumps([str(p.relative_to(folder)) for p in files]),
                  kind, caption[:300] if monitor else "", monitor))

    def notifications(self, monitor):
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            return db.execute("""
                SELECT work_id, nickname, folder, paths, kind, caption
                FROM works JOIN authors USING(uid)
                WHERE pending_monitor=? ORDER BY works.rowid
            """, (monitor,)).fetchall()

    def notified(self, work_id):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE works SET pending_monitor='', caption='' WHERE work_id=?", (work_id,))


def library_rows(server, platform: str) -> list[dict]:
    rows = server._active_account_rows(platform)
    params = getattr(server, "parameter", None)
    settings = getattr(getattr(params, "settings", None), "path", None)
    if platform != "douyin" or not settings:
        return rows
    saved = SavedWorks(Path(settings).parent).authors()
    if not saved:
        return rows
    # A later promotion or archival must never produce a duplicate profile.
    known = {profile_id(row["url"]) for row in rows}
    known.update(profile_id(row.get("url", "")) for row in server._account_rows(False, deleted=True))
    return rows + [row for row in saved if profile_id(row["url"]) not in known]


def author_folder(root: Path, uid: str, mark: str, suffix: str) -> Path:
    prefix = f"UID{uid}_"
    expected = root / f"{prefix}{mark}_{suffix}"
    matches = [p for p in root.glob(f"{prefix}*_{suffix}") if p.is_dir()]
    if expected in matches or not matches:
        folder = expected
    elif len(matches) == 1:
        folder = matches[0]
    else:
        raise ValueError("Ambiguous author folder")
    if folder.is_symlink() or folder.parent != root:
        raise ValueError("Invalid author folder")
    return folder


def prepare_media(item, post):
    """Resolve each media slot without silently replacing a live clip with a still."""
    slides = post.get("images") or [post]
    downloads = item["downloads"] if post.get("images") else [item["downloads"]]
    if len(downloads) != len(slides):
        raise ValueError("Missing media in collection response")
    for index, slide in enumerate(slides):
        # Some payloads omit bit_rate and supply only play_addr.
        if not downloads[index]:
            video = slide.get("video")
            media = (video.get("play_addr") or {}) if video else slide
            downloads[index] = (media.get("url_list") or [""])[-1]
    item["downloads"] = downloads if post.get("images") else downloads[0]
    item["collection_videos"] = [bool(slide.get("video")) for slide in slides]
    return len(slides)


async def save_work(worker, post, store, monitor, marks):
    author = post.get("author") or {}
    uid, sec = str(author.get("uid") or ""), str(author.get("sec_uid") or "")
    work_id = str(post.get("aweme_id") or "")
    if not (uid.isdecimal() and work_id.isdecimal() and re.fullmatch(r"[A-Za-z0-9_-]+", sec)):
        raise ValueError("Missing author or work ID")
    params = worker.parameter
    name = params.CLEANER.filter_name(str(author.get("nickname") or ""), uid)
    mark = params.CLEANER.filter_name(marks.get(sec) or "", name)
    suffix = worker._generate_suffix("post")
    folder = author_folder(params.root, uid, mark, suffix)
    mark = folder.name[len(f"UID{uid}_"):-len(suffix)-1]
    # Use the normal author's SQL table and extractor without fetching their timeline.
    root, options, logger = worker.record.run(params)
    async with logger(root, name=folder.name, console=worker.console, **options) as recorder:
        data = await worker.extractor.run(
            [post], recorder, type_="batch", tiktok=False, name=name, mark=mark,
            earliest=date.min, latest=date.max, same=True,
        )
    if len(data) != 1 or str(data[0]["id"]) != work_id:
        raise ValueError("Incomplete work metadata")
    item = data[0]
    required = prepare_media(item, post)
    files = store.indexed_files(folder, uid, work_id, required)
    if not files:
        files = await worker.downloader.save_collection_work(item, folder)
    if len(files) != required or any(not f.is_file() or not f.stat().st_size for f in files):
        raise ValueError("Incomplete work media")
    store.save(work_id=work_id, uid=uid, sec=sec, name=name, folder=folder,
               files=files, kind=item["type"], caption=post.get("desc") or "", monitor=monitor)
    return sec, name


async def avatar_bytes(author):
    """Fetch only a bounded CDN image, without sending account credentials."""
    from io import BytesIO
    import httpx
    from PIL import Image

    for field in ("avatar_medium", "avatar_larger", "avatar_thumb"):
        for url in (author.get(field) or {}).get("url_list") or []:
            parsed = urlsplit(url)
            if parsed.scheme != "https" or not (parsed.hostname or "").endswith(
                (".douyinpic.com", ".douyincdn.com", ".douyin.com", ".byteimg.com")
            ):
                continue
            async with httpx.AsyncClient(timeout=8) as client:
                async with client.stream("GET", url) as response:
                    if response.status_code != 200:
                        continue
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        data.extend(chunk)
                        if len(data) > 4 * 1024 * 1024:
                            return None
            with Image.open(BytesIO(data)) as image:
                if image.width * image.height > 16_000_000:
                    return None
                image.thumbnail((512, 512))
                buf = BytesIO()
                image.convert("RGB").save(buf, "JPEG", quality=90)
                return buf.getvalue()


async def notify_works(server, schedule, store, root):
    """Retry failed deliveries independently of the download and of later unsaves."""
    target = schedule.get("bark_url")
    if not target:
        return 0
    failed = 0
    for row in store.notifications(schedule["schedule_id"]):
        paths = [root / row["folder"] / name for name in json.loads(row["paths"])]
        try:
            sizes = [p.stat().st_size for p in paths if p.is_file()]
        except OSError:
            sizes = []
        if not sizes or not all(sizes) or len(sizes) != len(paths):
            failed += 1
            continue
        body = (f"@{row['nickname']} · {row['kind']} · {len(paths)} 个文件 · "
                f"{server._human_size(sum(sizes))}\n{row['caption'] or '无文案'}\n"
                f"作品 {row['work_id']} 已保存，可手动取消收藏。")
        sent, _ = await server._send_bark_notification(
            bark_url=target, title=f"收藏作品已保存 · {schedule['name']}", body=body,
            post_json=True,
        )
        if sent:
            store.notified(row["work_id"])
        else:
            failed += 1
    return failed
