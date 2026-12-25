"""Resolve Douyin media without changing the identity or the work being saved."""
from urllib.parse import urlsplit

from ..interface.detail import Detail


class MediaFailure(ValueError):
    """A short, safe reason for the task journal. Never include request URLs."""


def kinds(post):
    return ["video" if s.get("video") else "image" for s in post.get("images") or [post]]


def _quality(rate):
    address = rate.get("play_addr") or {}
    return (max(address.get("height") or 0, address.get("width") or 0),
            rate.get("FPS") or 0, rate.get("bit_rate") or 0)


def candidates(slide, selected):
    """Keep full-size renditions first. Never use a live slide's still as its video."""
    video = slide.get("video")
    if video:
        rates = sorted(video.get("bit_rate") or [], key=_quality, reverse=True)
        addresses = [r.get("play_addr") for r in rates]
        addresses.insert(1, video.get("play_addr"))
        addresses += [video.get("play_addr_h264"), video.get("play_addr_265")]
    else:
        addresses = [slide]
    direct, alternate = [], []
    urls = [selected]
    for address in addresses:
        if isinstance(address, dict):
            urls.extend(address.get("url_list") or [])
    for url in urls:
        if not isinstance(url, str) or not url.startswith("https://"):
            continue
        parsed = urlsplit(url)
        if not parsed.hostname or parsed.username or parsed.password:
            continue
        # Prefer the CDN when Douyin also supplies a redirector for this rendition.
        group = alternate if parsed.path.startswith("/aweme/v1/play/") else direct
        if url not in group:
            group.append(url)
    return direct + alternate


def prepare_media(item, post, previous=None):
    slides = post.get("images") or [post]
    selected = item["downloads"] if post.get("images") else [item["downloads"]]
    if not isinstance(selected, list) or len(selected) != len(slides):
        # A compacted array may point at another slide. Rebuild in source order.
        selected = [""] * len(slides)
    choices = []
    for index, slide in enumerate(slides):
        old = previous[index] if previous else ()
        choices.append([url for url in candidates(slide, "" if previous else selected[index])
                        if url not in old][:5])
    item["media_candidates"] = choices
    item["collection_videos"] = [bool(slide.get("video")) for slide in slides]
    urls = [links[0] if links else "" for links in choices]
    item["downloads"] = urls if post.get("images") else urls[0]
    return len(slides)


async def fresh_detail(worker, wid, profile, expected):
    request = Detail(worker.parameter, detail_id=wid)
    post = await request.run()
    if not post or not isinstance(post, dict):
        status = getattr(getattr(request.last_request_error, "response", None), "status_code", None)
        code = (request.last_response_payload or {}).get("status_code")
        if isinstance(status, int):
            raise MediaFailure(f"detail_http_{status}")
        if isinstance(code, int) and code:
            raise MediaFailure(f"detail_status_{code}")
        raise MediaFailure("detail_unavailable")
    author = post.get("author") or {}
    if (str(post.get("aweme_id")) != wid or not profile or author.get("sec_uid") != profile
            or not str(author.get("uid") or "").isdecimal()):
        raise MediaFailure("detail_identity_mismatch")
    # The timeline can contain a blank image placeholder for a live slide.
    # Only accept a more complete layout, never fewer slides or a lost clip.
    actual = kinds(post)
    if len(actual) != len(expected) or any(
        old != new and not (post.get("images") and old == "image" and new == "video")
        for old, new in zip(expected, actual)
    ):
        raise MediaFailure("detail_slots_changed")
    return post


async def download_work(worker, item, post, folder, *, existing_name="", fresh=False):
    """Try each URL once per resolution pass and refresh the work at most once."""
    prepare_media(item, post)
    wid = str(item["id"])
    save = worker.downloader.save_collection_work
    files = await save(item, folder, existing_name=existing_name)
    if files:
        return files
    failures = item.get("media_failures", {})
    reason = ",".join(f"{i}={code}" for i, code in failures.items()) or "file_validation_failed"
    refreshable = {"missing_url", "http_404", "http_410", "empty_content"}
    if fresh or not any(code in refreshable or code.startswith("unexpected_") for code in failures.values()):
        raise MediaFailure(reason)
    profile = (post.get("author") or {}).get("sec_uid")
    try:
        detail = await fresh_detail(worker, wid, profile, kinds(post))
    except MediaFailure as error:
        raise MediaFailure(f"{reason} · {error}") from None
    prepare_media(item, detail, item["media_candidates"])
    if not any(item["media_candidates"][i - 1] for i in failures):
        raise MediaFailure(f"{reason} · no_new_url")
    files = await save(item, folder, existing_name=existing_name)
    if not files:
        retry = ",".join(f"{i}={code}" for i, code in item.get("media_failures", {}).items())
        raise MediaFailure(f"{reason} · refresh={retry or 'file_validation_failed'}")
    return files
