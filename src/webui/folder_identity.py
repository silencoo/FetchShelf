"""Join Douyin profile URLs to local post folders without using display names."""

from collections import defaultdict
from contextlib import closing
from functools import lru_cache
from pathlib import Path
from time import monotonic
import re
import sqlite3
from urllib.parse import urlsplit

_UID = re.compile(r"^UID([0-9]+)_")
_OTHER = re.compile(r"(喜欢作品|收藏作品|Likes?|Collections?)$", re.I)


def profile_id(url: str) -> str:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return ""
    if parsed.hostname not in {"douyin.com", "www.douyin.com", "m.douyin.com"}:
        return ""
    parts = parsed.path.strip("/").split("/")
    return parts[1] if len(parts) == 2 and parts[0] == "user" else ""


def profile_folders(root: Path, folders: list[Path]) -> dict[str, list[Path]]:
    """An ambiguous identity must not fall through to a fuzzy name match."""
    database = root / "Data" / "DetailData.db"
    if not database.is_file():
        return {}
    candidates = defaultdict(list)
    for folder in folders:
        match = _UID.match(folder.name)
        if match and not _OTHER.search(folder.name) and not folder.is_symlink():
            candidates[match[1]].append(folder)

    try:
        # Reuse the identity join across folder-cache rebuilds. New tables
        # invalidate it on the next folder lookup. Revisit existing tables periodically.
        uri = database.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=0.25)) as db:
            schema = db.execute("PRAGMA schema_version").fetchone()[0]
        identities = _identities(database, database.stat().st_ino, schema, int(monotonic() // 600))
    except (OSError, sqlite3.Error):
        return {}

    result = {}
    for key, uids in identities.items():
        paths = candidates.get(next(iter(uids)), []) if len(uids) == 1 else []
        result[key] = paths
    return result


@lru_cache(maxsize=4)
def _identities(database: Path, inode: int, schema: int, interval: int) -> dict[str, set[str]]:
    identities = defaultdict(set)
    uri = database.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=0.25)) as db:
        tables = db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        for (name,) in tables:
            match = _UID.match(name)
            if not match or _OTHER.search(name):
                continue
            uid = match[1]
            # Mixed-author tables may contain reposts. Only the table owner
            # can establish a binding. A bound value cannot quote a table.
            table = name.replace('"', '""')
            try:
                rows = db.execute(
                    f'SELECT DISTINCT SEC_UID FROM "{table}" WHERE UID=? AND SEC_UID IS NOT NULL',
                    (uid,),
                ).fetchall()
            except sqlite3.OperationalError as error:
                if "no such column" in str(error):
                    continue  # Older detail schemas have no owner identity.
                raise
            for (sec_uid,) in rows:
                if isinstance(sec_uid, str) and sec_uid.strip():
                    identities[sec_uid.strip()].add(uid)
    return identities
