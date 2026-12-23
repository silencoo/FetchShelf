"""A trash entry owns exactly the media files recorded at move time."""
from contextlib import contextmanager
import os
from pathlib import Path
import stat

from .feed_index import media_kind


@contextmanager
def _parent(root, relative):
    path = Path(relative)
    if (path.is_absolute() or len(path.parts) < 2 or ".." in path.parts
            or path.as_posix() != relative or not media_kind(path.name)):
        raise ValueError("无效的媒体路径")
    # Do not follow a substituted directory symlink between checks. Fail closed
    # where descriptor-relative unlink is unavailable.
    if os.open not in os.supports_dir_fd or not hasattr(os, "O_NOFOLLOW"):
        raise ValueError("此系统不支持安全删除")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for part in path.parts[:-1]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd, path.name
    finally:
        os.close(fd)


def _signature(fd, name):
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("媒体路径已变化，请重新检查")
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_nlink]


def snapshot(root, paths):
    result = {}
    for path in sorted(paths):
        with _parent(root, path) as (fd, name):
            result[path] = _signature(fd, name)
    return result


def check_files(root, files, *, remove=False):
    for relative, expected in files.items():
        try:
            with _parent(root, relative) as (fd, name):
                current = _signature(fd, name)
                if current[:4] != expected[:4]:
                    raise ValueError("媒体文件已被替换，已停止删除。请恢复并重新检查。")
                if remove:
                    os.unlink(name, dir_fd=fd)
        except FileNotFoundError:
            # Retrying an interrupted purge must be idempotent.
            continue


def space(files):
    # Count a shared inode only if this entry owns every link to it.
    links = {}
    for dev, inode, size, _, nlink in files.values():
        links[(dev, inode, size, nlink)] = links.get((dev, inode, size, nlink), 0) + 1
    return sum(size for (_, _, size, nlink), count in links.items() if count == nlink)
