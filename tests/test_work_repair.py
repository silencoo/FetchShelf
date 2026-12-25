"""Regressions for repairing known works without another account crawl."""
import asyncio
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException

from src.application import account_coverage as coverage, work_media
from src.webui.task_journal import TaskJournal
from test_account_coverage import ROW, archive, check, summary
from test_saved_works import post, setup


def video(*urls, wid="101"):
    return dict(post(wid), images=None, video={"play_addr": {"url_list": list(urls)}})


def transport(server, handler):
    dl = server.downloader
    del dl.downloader_chart
    dl.max_retry, dl.max_size, dl.chunk, dl.truncate = 5, 0, 1024, 80
    dl.headers = {}
    dl.log = server.logger
    dl.console = server.console
    dl.general_progress_object = dl.init_general_progress(True)
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def detail(monkeypatch, data):
    get = AsyncMock(return_value=data)
    monkeypatch.setattr(work_media, "Detail", lambda *a, **kw: NS(
        run=get, last_request_error=None, last_response_payload={},
    ))
    return get


@pytest.mark.asyncio
async def test_dead_url_and_bad_mime_are_not_repeated_or_mixed(archive, monkeypatch):
    calls = []
    def respond(req):
        calls.append((req.url.path, req.headers.get("Range")))
        if req.url.path == "/dead":
            return httpx.Response(404)
        if req.url.path == "/html":
            return httpx.Response(200, headers={"content-type": "text/html"}, content=b"blocked")
        return httpx.Response(200, headers={"content-type": "video/mp4"}, content=b"video")
    dead = "https://example.test/dead"
    fallback = "https://example.test/low"
    data = video("https://example.test/html", dead)
    data["video"]["bit_rate"] = [
        {"bit_rate": 10, "FPS": 30, "play_addr": {"height": 720, "width": 480, "data_size": 10,
                                                    "url_list": [fallback]}},
        {"bit_rate": 20, "FPS": 30, "play_addr": {"height": 1080, "width": 720, "data_size": 20,
                                                    "url_list": [dead, dead]}},
    ]
    (archive.downloader.cache / "collection-101-1.mp4").write_bytes(b"old")
    refresh = detail(monkeypatch, None)
    async with transport(archive, respond) as archive.downloader.client:
        assert (await check(archive, [data]))["ok"]
    assert calls == [("/dead", "bytes=3-"), ("/html", "bytes=0-"), ("/low", "bytes=0-")]
    refresh.assert_not_called()
    assert summary(archive)["saved"] == 1


@pytest.mark.asyncio
async def test_refresh_after_404_deduplicates_and_uses_new_links(archive, monkeypatch):
    calls = []
    def respond(req):
        calls.append(req.url.path)
        return httpx.Response(404) if req.url.path == "/bad" else httpx.Response(
            200, headers={"content-type": "video/mp4"}, content=b"video",
        )
    bad = "https://example.test/bad?token=private"
    refresh = detail(monkeypatch, video(bad, "https://example.test/new"))
    async with transport(archive, respond) as archive.downloader.client:
        assert (await check(archive, [video(bad)]))["ok"]
    assert calls == ["/bad", "/new"]
    refresh.assert_awaited_once()
    assert "private" not in str(archive.logger.warning.call_args_list)


@pytest.mark.asyncio
async def test_mixed_album_repairs_only_missing_live_clip(archive, monkeypatch):
    data = post()
    data["images"][1]["video"] = {"play_addr": {}}
    new = post()
    new["images"][1]["video"] = video("https://example.test/clip")["video"]
    refresh = detail(monkeypatch, new)
    assert (await check(archive, [data]))["ok"]
    assert [t[2].suffix for c in archive.downloader.downloader_chart.await_args_list
            for t in c.args[0]] == [".jpeg", ".mp4"]
    refresh.assert_awaited_once()
    archive.downloader.recorder.update_id.assert_awaited_once_with("101")


@pytest.mark.asyncio
async def test_wrong_detail_does_not_fill_gap_or_disclose_url(archive, monkeypatch):
    refresh = detail(monkeypatch, video("https://example.test/x", wid="102"))
    result = await check(archive, [video()])
    assert not result["ok"]
    assert result["context"]["download"]["work_errors"] == {"101": "1=missing_url · detail_identity_mismatch"}
    refresh.assert_awaited_once()
    archive.downloader.downloader_chart.assert_not_called()
    assert summary(archive)["missing"] == 1


@pytest.mark.asyncio
async def test_retry_subset_preserves_other_work_and_avoids_listing(archive, monkeypatch, tmp_path):
    detail(monkeypatch, None)
    await check(archive, [video(), video(wid="102"), post("103")])
    assert summary(archive)["missing"] == 2
    refresh = detail(monkeypatch, video("https://example.test/repaired"))
    archive.ui_tasks = {}
    archive.ui_task_queue = asyncio.Queue()
    archive.task_journal = TaskJournal.in_settings_dir(tmp_path)
    await archive._restore_ui_tasks()
    parent = archive._enqueue_ui_task(coverage.REFILL_ENDPOINT, {"use_settings": True})
    parent["status"] = "partial_success"
    rows = [{"item": ROW, "result": {"outcome_code": "download_failed"}}]
    retry = coverage.queue_work_retry(archive, parent, rows, ["101", "101", "103", "999"])
    assert retry["payload"]["work_targets"] == {ROW["url"]: ["101"]}
    server = archive
    server.deal_account_detail = AsyncMock(side_effect=AssertionError("unexpected crawl"))
    result = await coverage.collect(server, server, 1, ROW, monitor=True, force=True,
                                    tiktok=False, work_ids=["101"])
    assert result["ok"]
    refresh.assert_awaited_once()
    server.deal_account_detail.assert_not_called()
    assert summary(archive)["saved"] == 2 and summary(archive)["missing"] == 1
    assert summary(archive)["status"] == "missing"
    with pytest.raises(HTTPException, match="None of the selected"):
        coverage.queue_work_retry(archive, parent, rows, ["101", "999"])


def article():
    return dict(video("https://example.test/sound.mp3"), aweme_type=163, media_type=43,
                article_info={"article_id": "42"}, duration=0)


@pytest.mark.asyncio
async def test_articles_separate_but_actual_video_and_photo_count(archive):
    movie = video("https://example.test/movie")
    movie["aweme_id"] = "104"
    movie["video"]["duration"] = 2500
    await check(archive, [article(), movie, post("102")])
    metrics = summary(archive)
    assert (metrics["saved"], metrics["total"], metrics["articles"]) == (2, 2, 1)
    assert metrics["status"] == "complete" and metrics["missing"] == 0
    assert archive.downloader.downloader_chart.await_count == 2
    await check(archive, [article(), movie, post("102")])
    assert archive.downloader.downloader_chart.await_count == 2
    assert summary(archive)["articles"] == 1


@pytest.mark.asyncio
async def test_retry_marks_article_without_saving_audio(archive, monkeypatch):
    detail(monkeypatch, None)
    await check(archive, [video()])
    detail(monkeypatch, article())
    result = await coverage.collect(archive, archive, 1, ROW, monitor=True, force=True,
                                    tiktok=False, work_ids=["101"])
    assert result["ok"] and result["context"]["download"]["skipped_articles"] == ["101"]
    assert summary(archive)["saved"] == summary(archive)["total"] == 0
    assert summary(archive)["articles"] == 1
    archive.downloader.downloader_chart.assert_not_called()
    archive.downloader.recorder.update_id.assert_not_called()


@pytest.mark.asyncio
async def test_collection_never_announces_article_as_saved(setup):
    server, schedule = setup
    server.fetch.return_value = [article()]
    result = await server._run_collect_monitor_once(schedule)
    assert result["ok"] and result["skipped_articles"] == 1
    assert result["failed_works"] == result["saved_works"] == 0
    server.downloader.downloader_chart.assert_not_called()
    server._send_bark_notification.assert_not_called()


@pytest.mark.asyncio
async def test_retry_upgrades_blank_slide_but_never_downgrades_clip(archive, monkeypatch):
    brief = post()
    brief["images"][-1] = {}
    detail(monkeypatch, None)
    result = await check(archive, [brief])
    assert not result["ok"] and summary(archive)["missing"] == 1
    full = post()
    full["images"][-1] = {"video": video("https://example.test/clip")["video"]}
    detail(monkeypatch, full)
    result = await coverage.collect(archive, archive, 1, ROW, monitor=True, force=True,
                                    tiktok=False, work_ids=["101"])
    assert result["ok"]
    assert summary(archive)["saved"] == 1
    tasks = archive.downloader.downloader_chart.await_args.args[0]
    assert len(tasks) == 1 and tasks[0][2].name.endswith("_2.mp4")
    archive.downloader.downloader_chart.reset_mock()
    assert (await check(archive, [brief]))["ok"]
    archive.downloader.downloader_chart.assert_not_called()
    detail(monkeypatch, brief)
    with pytest.raises(work_media.MediaFailure, match="detail_slots_changed"):
        await work_media.fresh_detail(archive, "101", "sec_54321", ["image", "video"])
