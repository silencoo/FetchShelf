"""Durable exclusions live with personal state, never in the rebuildable feed index."""
from __future__ import annotations

from collections import defaultdict
from contextvars import ContextVar
from datetime import datetime
from json import loads
from threading import RLock

from .folder_identity import profile_id

SCHEMA = """
CREATE TABLE IF NOT EXISTS media_trash (
    id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    post_key TEXT NOT NULL DEFAULT '',
    work_id TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'trash',
    detail TEXT NOT NULL,
    files TEXT NOT NULL,
    UNIQUE(account_key, post_key)
);
CREATE VIEW IF NOT EXISTS visible_marks AS
    SELECT * FROM marks m WHERE NOT EXISTS (
        SELECT 1 FROM media_trash t WHERE t.account_key =
          CASE WHEN m.kind IN ('follow','hide','block') THEN m.target ELSE m.account_key END
        AND (t.post_key='' OR t.post_key=m.target)
    );
CREATE VIEW IF NOT EXISTS visible_arrivals AS
    SELECT * FROM arrivals a WHERE NOT EXISTS (
        SELECT 1 FROM media_trash t WHERE t.account_key=a.account_key
        AND (t.post_key='' OR t.post_key=a.post_key)
    );
"""


class Exclusions:
    """Immutable between mutations. Batch workers read the current snapshot per target."""

    def __init__(self, rows=()):
        self.accounts = set()
        self.profiles = set()
        self.posts = defaultdict(set)
        self.work_ids = set()
        self.times = defaultdict(set)
        self.paths = set()
        self.folders = set()
        for account, post, wid, files, detail in rows:
            if not post:
                self.accounts.add(account)
                if sec := profile_id(account.partition("::")[2]):
                    self.profiles.add(sec)
                if folder := loads(detail).get("folder"):
                    self.folders.add(folder)
            else:
                self.posts[account].add(post)
                if wid:
                    self.work_ids.add((account.partition("::")[0], wid))
                else:
                    parts = post.split(":")
                    if len(parts) == 3 and parts[1].isdigit():
                        self.times[account].add(parts[1])
                self.paths.update(loads(files))

    def account(self, key):
        return key in self.accounts or (
            bool(self.profiles) and profile_id(key.partition("::")[2]) in self.profiles
        )

    def excluded(self, account, wid, stamp=""):
        return (self.account(account) or (account.partition("::")[0], str(wid)) in self.work_ids
                or stamp in self.times.get(account, ()))

    def collection(self, item):
        sec = (item.get("author") or {}).get("sec_uid", "")
        key = f"douyin::https://www.douyin.com/user/{sec}"
        return self.download(key, item.get("aweme_id"), item.get("create_time"))

    def download(self, account, wid, timestamp):
        stamp = ""
        if timestamp and account in self.times:
            stamp = datetime.fromtimestamp(int(timestamp)).strftime("%Y%m%d%H%M%S")
        return self.excluded(account, wid, stamp)

    def hidden(self, path):
        if path in self.paths or path in self.folders:
            return True
        while self.folders and "/" in path:
            path = path.rpartition("/")[0]
            if path in self.folders:
                return True
        return False


EMPTY = Exclusions()
batch = ContextVar("trash_batch", default=None)


def filter_downloads(data):
    context = batch.get()
    if context is None:
        return data
    server, key = context
    hidden = exclusions(server)
    return [item for item in data if not hidden.download(key, item.get("id"), item.get("create_timestamp"))]


def exclusions(server):
    if not getattr(getattr(getattr(server, "parameter", None), "settings", None), "path", None):
        return EMPTY
    store = getattr(getattr(server, "feed_state", None), "trash", None)
    return store.current if isinstance(store, Trash) else EMPTY


class Trash:
    def __init__(self, state):
        self.state = state
        self.lock = RLock()
        self._current = None

    @property
    def current(self):
        if self._current is None:
            with self.lock:
                if self._current is None:
                    self.reload()
        return self._current

    def reload(self):
        with self.state._connect() as db:
            self._current = Exclusions(db.execute(
                "SELECT account_key,post_key,work_id,files,detail FROM media_trash"
            ))
