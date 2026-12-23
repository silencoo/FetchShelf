import asyncio
from datetime import date, timedelta
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from src.application import account_coverage as coverage
from src.webui.task_journal import TaskJournal
from test_saved_works import post, setup


ROW = dict(url="https://www.douyin.com/user/sec_54321", mark="Archive", tab="post",
           auto_update_earliest=True, earliest="2025/01/01", latest="2035/01/01")


@pytest.fixture
def archive(setup):
    server, _ = setup
    server.parameter.accounts_urls = [NS(**ROW)]
    server.parameter.download = True
    server.parameter.folder_mode = False
    server.downloader.root = server.parameter.root
    server.downloader.music = server.downloader.dynamic_cover = server.downloader.static_cover = False
    server.cache = NS(database=None, update_cache=AsyncMock())
    return server


async def check(server, posts, row=ROW, *, ended=True, reported=None, force=True):
    server.get_user_info_data = AsyncMock(return_value={
        **post()["author"], "aweme_count": len(posts) if reported is None else reported,
    })

    async def pages(earliest, coverage, **kwargs):
        assert earliest == (coverage.lower if coverage.full else row["earliest"])
        coverage.page_result(NS(last_response_payload={"status_code": 0,
            "aweme_list": posts, "has_more": int(not ended)}))
        return posts, date.fromisoformat(earliest.replace("/", "-")) if earliest else date.min, date.max

    server._get_account_data = pages
    return await coverage.collect(
        server, server, 1, row, monitor=True, force=force, sec_user_id="sec_54321",
        mark=row["mark"], earliest=row["earliest"], return_context=True, return_outcome=True,
        tiktok=False,
    )


def summary(server):
    return coverage.public_summary(ROW, coverage.summaries(server, "douyin"))


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["trash", "deleted"])
async def test_refill_does_not_recreate_excluded_works(archive, status):
    with archive.feed_state._connect() as db:
        db.execute("INSERT INTO media_trash VALUES(?,?,?,?,?,?,?,?)",
                   ("excluded", "douyin::" + ROW["url"], "54321:20240809110000:i",
                    "101", 1, status, "{}", "{}"))
    archive.feed_state.trash.reload()
    assert archive.feed_state.trash.current.collection(post())
    result = await check(archive, [post(), post("102")])
    assert result["ok"] and summary(archive)["status"] == "complete"
    assert summary(archive)["saved"] == summary(archive)["total"] == 1
    assert archive.downloader.downloader_chart.await_count == 1
    assert not archive.feed_state.trash.current.collection(post("102"))


@pytest.mark.asyncio
async def test_old_missing_slides_despite_recorder_and_renamed_caption(archive):
    dl = archive.downloader
    dl.recorder.has_id.return_value = True
    result = await check(archive, [post()])
    assert result["ok"] and summary(archive)["status"] == "complete"
    assert summary(archive)["saved"] == 1
    first, second = [task[2] for task in dl.downloader_chart.await_args.args[0]]
    first.write_bytes(b"retained")
    second.unlink()
    dl.downloader_chart.reset_mock()
    await check(archive, [dict(post(), desc="changed")])
    assert len(dl.downloader_chart.await_args.args[0]) == 1
    assert first.read_bytes() == b"retained" and second.stat().st_size
    dl.downloader_chart.reset_mock()
    await check(archive, [post()], force=False)
    dl.downloader_chart.assert_not_awaited()
    assert summary(archive)["status"] == "complete"


@pytest.mark.asyncio
async def test_failed_download_and_incomplete_pagination(archive):
    dl = archive.downloader
    original = dl.downloader_chart.side_effect
    dl.downloader_chart.side_effect = None
    dl.downloader_chart.return_value = [True, True]
    assert not (await check(archive, [post()]))["ok"]
    assert summary(archive)["missing"] == 1 and summary(archive)["status"] == "failed"
    dl.downloader_chart.side_effect = original
    interrupted = await check(archive, [post()], ended=False)
    assert interrupted["outcome_code"] == "incomplete_listing"
    assert not summary(archive)["verified_at"]
    await check(archive, [post()], reported=10)
    assert summary(archive)["status"] == "visibility"
    await check(archive, [post(), post("102")])
    assert summary(archive)["saved"] == 2
    await check(archive, [post()])
    assert summary(archive)["status"] == "visibility" and summary(archive)["total"] == 2


@pytest.mark.asyncio
async def test_incremental_detects_missing_old_file_and_forces_history(archive):
    await check(archive, [post(), post("102")])
    archive.downloader.downloader_chart.await_args.args[0][0][2].write_bytes(b"")
    await check(archive, [post()], ended=False, force=False)
    assert summary(archive)["status"] == "missing"
    assert coverage.Coverage(coverage.path_for(archive), ROW).load().full
    page = archive._build_account_activity_page("all", "", "coverage_missing", 0, "checked_desc", 1, 10)
    assert page["items"][0]["coverage"]["missing"] == 1
    await check(archive, [post(), post("102")], force=False)
    assert summary(archive)["status"] == "complete"


@pytest.mark.asyncio
async def test_video_and_live_album_reuse_legacy_files(archive):
    media = {"play_addr": {"url_list": ["https://example.test/video"]}}
    video = dict(post(), images=None, video=media)
    live = post("102")
    live["images"][1]["video"] = media
    result = await check(archive, [video, live])
    assert result["ok"] and summary(archive)["saved"] == 2
    dl = archive.downloader
    files = [t[2] for call in dl.downloader_chart.await_args_list for t in call.args[0]]
    assert [f.suffix for f in files] == [".mp4", ".jpeg", ".mp4"]
    dl.downloader_chart.reset_mock()
    # Simulate upgrading an existing library before the first archive manifest.
    coverage.path_for(archive).unlink()
    await check(archive, [video, live])
    dl.downloader_chart.assert_not_awaited()
    assert summary(archive)["saved"] == 2
    files[2].unlink()
    files[2].with_suffix(".jpg").write_bytes(b"still")
    await check(archive, [video, live])
    assert len(dl.downloader_chart.await_args.args[0]) == 1
    assert files[2].is_file()


@pytest.mark.asyncio
async def test_explicit_date_is_a_constraint(archive):
    row = dict(ROW, auto_update_earliest=False)
    result = await check(archive, [post()], row)
    assert result["ok"] and not result["context"]["item_count"]
    archive.downloader.downloader_chart.assert_not_awaited()
    assert summary(archive)["status"] == "unchecked"


def test_weekly_check_and_repeated_cursor(archive):
    today = date.today()
    assert not coverage.wants_full("abc", {"verified_at": today.isoformat()}, today)
    assert coverage.wants_full("abc", {"verified_at": today.isoformat()}, today + timedelta(days=7))
    check = coverage.Coverage(coverage.path_for(archive), ROW)
    check.page_result(NS(last_response_payload={"aweme_list": [post()], "has_more": 1},
                         pagination_stalled=True))
    assert not check.complete_page


@pytest.mark.asyncio
async def test_queue_follows_existing_batch_across_restart(archive, tmp_path):
    archive.parameter.accounts_urls.extend([
        NS(url="https://www.douyin.com/user/disabled", enable=False),
        NS(url="https://www.douyin.com/user/liked", tab="favorite"),
    ])
    archive.ui_tasks = {}
    archive.ui_task_queue = asyncio.Queue()
    archive.task_journal = TaskJournal.in_settings_dir(tmp_path)
    await archive._restore_ui_tasks()
    current = archive._enqueue_ui_task(coverage.REFILL_ENDPOINT, {"use_settings": True})
    current["status"] = "running"
    archive._persist_ui_task(current)
    with pytest.raises(HTTPException):
        coverage.queue_refill(archive, {"url": "https://www.douyin.com/user/disabled"})
    queued = coverage.queue_refill(archive, {"all_enabled": True})
    assert queued["progress"]["total"] == 1
    assert not coverage.refill_rows(archive, subset=[{"url": "https://www.douyin.com/user/disabled"}])
    assert queued["payload"]["after_tasks"] == [current["task_id"]]
    assert coverage.queue_refill(archive, {"all_enabled": True}) is queued
    assert coverage.defer_batch(archive, queued)
    archive.ui_tasks.clear()
    archive.ui_tasks_restored = False
    await archive._restore_ui_tasks()
    queued = archive.ui_tasks[queued["task_id"]]
    assert coverage.defer_batch(archive, queued)
    archive.ui_tasks[current["task_id"]]["status"] = "paused"
    assert coverage.defer_batch(archive, queued)
    archive.ui_tasks[current["task_id"]]["status"] = "partial_success"
    assert not coverage.defer_batch(archive, queued)
    archive.task_journal.close()
