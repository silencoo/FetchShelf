from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from src.application.feed_routes import FeedService
from src.application.main_server import APIServer
from src.application.saved_works import SavedWorks, library_rows
from src.downloader.download import Downloader
from src.extract import Extractor
from src.storage.manager import RecordManager
from src.tools.cleaner import Cleaner


def post(work_id="101", uid="54321", name="Test author"):
    return {
        "aweme_id": work_id, "create_time": 1723222400 + int(work_id),
        "desc": "A collection caption", "statistics": {},
        "author": {"nickname": name, "uid": uid, "sec_uid": "sec_" + uid,
                   "signature": "test biography", "unique_id": "testhandle"},
        "images": [{"url_list": ["https://example.test/image"] * 5} for _ in range(2)],
    }


@pytest.fixture
def setup(tmp_path, monkeypatch):
    server = APIServer.__new__(APIServer)
    root = tmp_path / "media"
    root.mkdir()
    server.logger = Mock()
    server.console = Mock()
    server.parameter = NS(
        settings=NS(path=tmp_path / "settings.json", encode="utf-8"), root=root,
        CLEANER=Cleaner(), accounts_urls=[], accounts_urls_tiktok=[],
        deleted_accounts=[], deleted_accounts_tiktok=[], date_format="%Y-%m-%d %H.%M.%S",
        storage_format="sql", logger=server.logger, profile_avatar_folder="avatars",
    )
    server.extractor = Extractor(server.parameter)
    server.record = RecordManager()
    server.downloader = Downloader.__new__(Downloader)
    dl = server.downloader
    dl.download = True
    dl.cleaner = server.parameter.CLEANER
    dl.name_format = ["create_time", "type", "nickname", "desc"]
    dl.name_length = dl.desc_length = 128
    dl.split = "-"
    dl.folder_mode = False
    dl.cache = tmp_path
    dl.general_progress_object = Mock()
    dl.recorder = AsyncMock()

    async def download(tasks, *_):
        for task in tasks:
            task[2].write_bytes(b"photo")
        return [True] * len(tasks)

    dl.downloader_chart = AsyncMock(side_effect=download)
    server._send_bark_notification = AsyncMock(return_value=(True, ""))
    server._run_ui_account_batch = AsyncMock(side_effect=AssertionError("unexpected crawl"))

    async def execute(**kwargs):
        result, _, _ = await kwargs["operation"](
            server, NS(cookie="fake", user_agent="fixture", proxy=""), kwargs["identity_id"]
        )
        return result, kwargs["identity_id"], "explicit"

    server._execute_collector_operation = execute
    server.fetch = AsyncMock(return_value=[post()])
    monkeypatch.setattr("src.application.main_server.fetch_douyin_collection_via_browser", server.fetch)
    schedule = server._normalize_collect_monitor_payload({
        "name": "example", "schedule_id": "S01", "monitor_mode": "works",
        "identity_id": "test", "collect_id": "123", "immediate_crawl": True,
        "bark_url": "https://example.test/bark",
    })
    return server, schedule


def test_default_is_accounts_and_work_mode_requires_owner(setup):
    server, schedule = setup
    assert not schedule["account_enable"] and not schedule["immediate_crawl"]
    assert server._normalize_collect_monitor_payload({"collect_id": "321"})["monitor_mode"] == "accounts"
    for mode in ["works", "invalid"]:
        with pytest.raises(ValueError):
            server._validate_collect_monitor_payload({"collect_id": "321", "monitor_mode": mode})


@pytest.mark.asyncio
async def test_saved_author_visible_with_metadata_and_never_scheduled(setup):
    server, schedule = setup
    result = await server._run_collect_monitor_once(schedule)
    assert result["ok"] and result["saved_works"] == 1, (result, server.logger.warning.call_args_list)
    assert server.fetch.await_args.kwargs["limit"] is None
    assert server.parameter.accounts_urls == []
    server._run_ui_account_batch.assert_not_awaited()
    body = server._send_bark_notification.await_args.kwargs["body"]
    assert "Test author" in body and "A collection caption" in body and "2 个文件" in body
    page = server._build_account_board_page("douyin", 1, 10, status="collection")
    assert page["total"] == 1
    row = page["items"][0]
    assert not row["enable"] and row["source"] == "collection"
    assert row["monitor_status"] == "collection"
    assert server._build_account_board_gallery("douyin", row["url"], 1, 24)["total"] == 2
    assert server._build_account_board_page("douyin", 1, 10, status="attention")["total"] == 0
    assert list(server._overview_library_folders(server.parameter.root)[0].values()) == ["douyin"]
    service = FeedService(server)
    service.worker.throttle = False
    service.worker.run_once()
    account = service.index.account("douyin::" + row["url"])
    assert account["post_count"] == 1 and account["bio"] == "test biography"
    store = SavedWorks(server.parameter.settings.path.parent)
    folder = next(server.parameter.root.glob("UID54321_*"))
    assert len(store.indexed_files(folder, "54321", "101", 2)) == 2
    assert not store.indexed_files(folder, "54321", "101", 3)
    service.close()
    result = await server._run_collect_monitor_once(schedule)
    assert result["duplicate_works"] == 1 and result["saved_works"] == 0
    server.fetch.return_value = []
    await server._run_collect_monitor_once(schedule)
    assert len(library_rows(server, "douyin")) == 1
    server._send_bark_notification.assert_awaited_once()
    server.downloader.downloader_chart.assert_awaited_once()
    server.parameter.accounts_urls.append(NS(mark="Renamed", url=row["url"]))
    assert len(library_rows(server, "douyin")) == 1
    assert "source" not in library_rows(server, "douyin")[0]


@pytest.mark.asyncio
async def test_partial_album_retries_only_missing_slide_and_bark_retries_separately(setup):
    server, schedule = setup
    dl = server.downloader
    original = dl.downloader_chart.side_effect

    async def incomplete(tasks, *_):
        tasks[0][2].write_bytes(b"first")
        return [True, True]  # a size-limited skip can report success

    dl.downloader_chart.side_effect = incomplete
    result = await server._run_collect_monitor_once(schedule)
    assert not result["ok"] and result["failed_works"] == 1
    server._send_bark_notification.assert_not_awaited()
    dl.recorder.update_id.assert_not_awaited()
    dl.downloader_chart.side_effect = original
    server._send_bark_notification.return_value = (False, "offline")
    result = await server._run_collect_monitor_once(schedule)
    assert result["saved_works"] == result["pending_notifications"] == 1
    assert len(dl.downloader_chart.await_args.args[0]) == 1
    server.fetch.return_value = []
    server._send_bark_notification.return_value = (True, "")
    result = await server._run_collect_monitor_once(schedule)
    assert result["pending_notifications"] == 0
    assert server._send_bark_notification.await_count == 2
    dl.recorder.update_id.assert_awaited_once_with("101")


@pytest.mark.asyncio
async def test_work_push_uses_json_and_waits_for_bark_confirmation(setup, monkeypatch):
    server, schedule = setup
    server.parameter.proxy = None
    del server._send_bark_notification
    requests = []
    replies = iter([(403, {}), (200, {"code": 400}), (200, {"code": 200})])

    def receive(request):
        requests.append(request)
        status, payload = next(replies)
        return httpx.Response(status, json=payload)

    monkeypatch.setattr(
        "src.application.main_server.create_client",
        lambda **_: httpx.AsyncClient(transport=httpx.MockTransport(receive)),
    )
    result = await server._run_collect_monitor_once(schedule)
    assert result["pending_notifications"] == 1
    schedule["last_result"] = result
    server.fetch.return_value = []
    for expected in (1, 0):
        retry = await server._run_collect_monitor_once(schedule)
        assert retry["pending_notifications"] == expected
        assert server._collect_monitor_public(schedule)["last_result"]["pending_notifications"] == expected
    assert len(requests) == 3
    for req in requests:
        assert req.method == "POST" and str(req.url) == schedule["bark_url"]
        assert req.headers["content-type"] == "application/json"
        assert b"A collection caption" in req.content
    server.downloader.downloader_chart.assert_awaited_once()


@pytest.mark.asyncio
async def test_same_names_and_duplicate_ids(setup):
    server, schedule = setup
    server.fetch.return_value = [post(), post(), post("102", "12345"), post("103", name="New name")]
    result = await server._run_collect_monitor_once(schedule)
    assert result["saved_works"] == 3 and result["duplicate_works"] == 1
    store = SavedWorks(server.parameter.settings.path.parent)
    assert store.completed() == {"101", "102", "103"}
    assert len(store.authors()) == 2
    assert len(list(server.parameter.root.glob("UID*"))) == 2
    assert not server.parameter.accounts_urls


@pytest.mark.asyncio
async def test_video_and_live_with_direct_play_addresses(setup, tmp_path):
    server, schedule = setup
    dl = server.downloader
    del dl.downloader_chart
    dl.max_retry = dl.max_size = 0
    dl.headers = {}
    dl.log = server.logger
    dl.truncate = 80
    dl.chunk = 1024
    dl.general_progress_object = dl.init_general_progress(True)
    video = post("201")
    video.pop("images")
    video["video"] = {"play_addr": {"url_list": ["https://example.test/video"]}}
    live = post("202")
    live["images"][1]["video"] = video["video"]
    server.fetch.return_value = [video, live]
    (tmp_path / "collection-201-1.mp4").write_bytes(b"partial video")

    def media(request):
        if request.url.path == "/image":
            return httpx.Response(200, headers={"content-type": "image/jpeg"}, content=b"photo")
        return httpx.Response(200, headers={"content-type": "video/mp4"}, content=b"video")

    async with httpx.AsyncClient(transport=httpx.MockTransport(media)) as dl.client:
        result = await server._run_collect_monitor_once(schedule)
    assert result["saved_works"] == 2, (result, server.logger.method_calls)
    assert sorted(p.read_bytes() for p in server.parameter.root.glob("UID*/*")) == [
        b"photo", b"video", b"video",
    ]
    assert server._send_bark_notification.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("total", [0, 1, 61])
async def test_work_monitor_reads_past_sixty_and_accepts_single_final_slide(monkeypatch, total):
    import asyncio
    from src.collector import douyin_browser as browser

    page = Mock(goto=AsyncMock(return_value=None), wait_for_timeout=AsyncMock())
    context = NS(add_cookies=AsyncMock(), new_page=AsyncMock(return_value=page))
    monkeypatch.setattr(browser, "launch_async", AsyncMock(return_value=NS(close=AsyncMock())))
    monkeypatch.setattr(browser, "_open_context", AsyncMock(return_value=context))
    monkeypatch.setattr(browser, "_douyin_login_prompt_visible", AsyncMock(return_value=False))
    monkeypatch.setattr(browser, "_scroll_collection_surfaces", AsyncMock(return_value=[]))
    sleep = asyncio.sleep
    monkeypatch.setattr(browser, "asyncio", NS(
        create_task=asyncio.create_task, gather=asyncio.gather,
        get_running_loop=asyncio.get_running_loop, sleep=lambda _: sleep(0),
    ))

    def respond(path, payload):
        callback = page.on.call_args.args[1]
        callback(NS(url="https://example.test/collects/" + path, status=200,
                    json=AsyncMock(return_value=payload)))

    cursor = 0

    async def next_page(*_):
        nonlocal cursor
        if cursor >= total:
            return
        end = min(cursor + 30, total)
        respond(f"video/list/?collects_id=234&cursor={cursor}", {
            "aweme_list": [{"aweme_id": str(i)} for i in range(cursor, end)],
            "has_more": int(end < total),
        })
        cursor = end

    async def click(locator, _):
        if locator is page.get_by_text.return_value:
            respond("list/", {"collects_list": [
                {"collects_id_str": "234", "collects_name": "test", "total_number": total},
            ]})
        else:
            await next_page()
        return True

    page.mouse.wheel = next_page
    monkeypatch.setattr(browser, "_click_first_visible", click)
    items = await browser.fetch_douyin_collection_via_browser(
        collect_id="234", cookie="sessionid=test", proxy=None, limit=None,
    )
    assert [item["aweme_id"] for item in items] == list(map(str, range(total)))
