"""Exercise profile selection against the built WebUI with an in-memory library."""
import argparse
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

from check_ultra_loading import ORIGIN, POSTER, STATIC, fixture_posts


def check(engine, executable, touch):
    browser = engine.launch(**({"executable_path": executable} if executable else {}))
    try:
        page = browser.new_page(
            viewport={"width": 390 if touch else 1280, "height": 844},
            has_touch=touch, is_mobile=touch,
        )
        page.set_default_timeout(5000)
        errors, moves, restores, loaded = [], [], [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        author = dict(fixture_posts(0, 1)[0]["author"], cover="poster.svg",
                      stats={"posts": 120, "likes": 0, "videos": 120, "images": 0})
        removed = set()

        def serve(route):
            url = urlsplit(route.request.url)
            path = url.path
            if path == "/ui/feed":
                return route.fulfill(path=STATIC / "index.html")
            if path.startswith("/ui/static/"):
                return route.fulfill(path=STATIC / path.removeprefix("/ui/static/"))
            if path == "/ui/api/feed/account":
                return route.fulfill(json=author)
            if path == "/ui/api/feed/accounts":
                return route.fulfill(json={"items": [author], "next_offset": None, "total": 1})
            if path == "/ui/api/feed/posts":
                query = parse_qs(url.query)
                start = int(query.get("cursor", ["0"])[0])
                end = start + int(query["limit"][0])
                posts = [p for p in fixture_posts(0, 120) if p["key"] not in removed]
                if query["source"] == ["account"]:
                    loaded.append(min(end, len(posts)))
                return route.fulfill(json={"items": posts[start:end],
                                           "next_cursor": str(end) if end < len(posts) else None})
            if path == "/ui/api/feed/thumb":
                return route.fulfill(content_type="image/svg+xml", body=POSTER)
            if path == "/ui/api/feed/status":
                return route.fulfill(json={"phase": "idle", "posts": 120})
            if path.startswith("/ui/api/trash/"):
                body = route.request.post_data_json
                if path.endswith("/preview"):
                    return route.fulfill(json={"name": "Fixture", "count": len(body["posts"]), "size": 12345})
                if path.endswith("/move"):
                    moves.append(body)
                    removed.update(body["posts"])
                    return route.fulfill(json={"ids": ["id-" + key for key in body["posts"]]})
                if path.endswith("/restore"):
                    restores.append(body["ids"])
                    removed.clear()
                    return route.fulfill(json={"restored": len(body["ids"])})
                raise AssertionError(path)
            return route.fulfill(json={"items": []})

        page.route("**/*", serve)
        page.goto(ORIGIN + "/ui/feed", wait_until="domcontentloaded")
        nav = page.locator(".fa-tabbar" if touch else ".fa-nav")
        nav.get_by_role("button", name="发现", exact=True).click()
        page.get_by_role("button", name="打开 Fixture 的主页").click()
        profile = page.locator('.fa-layer-profile[aria-hidden="false"]')
        expect(profile.get_by_role("tab", name="作品 120", exact=True)).to_be_visible()
        grid = profile.locator(".fa-profile")
        status = profile.locator(".fa-selection-head strong")

        def tile(i):
            return profile.get_by_role("button", name=f"Post {i}", exact=True)

        if touch:
            profile.get_by_role("button", name="多选", exact=True).tap()
            profile.get_by_role("button", name="全选已加载").tap()
            expect(status).to_have_text(f"已选 {loaded[-1]} 件")
            profile.get_by_role("button", name="清空选择").tap()
            expect(status).to_have_text("已选 0 件")
            tile(1).tap()
            tile(2).tap()
            expected = ["post-1", "post-2"]
        else:
            tile(1).click(modifiers=["Control"])
            expect(status).to_have_text("已选 1 件")
            tile(5).click(modifiers=["Shift"])
            expect(status).to_have_text("已选 5 件")
            tile(3).click(modifiers=["Shift"])
            expect(status).to_have_text("已选 3 件")
            tile(2).click()
            expect(status).to_have_text("已选 2 件")
            expect(tile(2)).to_have_attribute("aria-pressed", "false")
            page.keyboard.press("Control+a")
            expect(status).to_have_text(f"已选 {loaded[-1]} 件")
            page.keyboard.press("Escape")
            expect(status).to_have_count(0)
            tile(1).click(modifiers=["Meta"])
            expect(tile(1)).to_have_attribute("aria-pressed", "true")
            profile.get_by_role("tab", name="喜欢").click()
            expect(status).to_have_count(0)
            profile.get_by_role("tab", name="作品").click()
            tile(1).click(modifiers=["Meta"])
            for _ in range(30):
                grid.evaluate("el => el.scrollTop = el.scrollHeight")
                if tile(119).count():
                    break
                page.wait_for_timeout(75)
            expect(tile(1)).to_have_count(0)
            tile(119).click(modifiers=["Shift"])
            expected = [f"post-{i}" for i in range(1, 120)]

        expect(status).to_have_text(f"已选 {len(expected)} 件")
        assert profile.locator(".fa-selection-head").evaluate("el => el.scrollWidth <= el.clientWidth")
        discard = profile.get_by_role("button", name="移入回收站", exact=True)
        discard.click()
        dialog = page.get_by_role("dialog")
        expect(dialog).to_contain_text(f"{len(expected)} 件作品")
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(status).to_be_visible()
        assert not moves
        discard.click()
        dialog.get_by_role("button", name="移入回收站", exact=True).click()
        page.get_by_role("button", name="撤销", exact=True).click()
        expect(page.locator(".fa-toast")).to_contain_text("已恢复")
        assert moves == [{"account": "fixture", "posts": expected}]
        assert restores == [["id-" + key for key in expected]]
        grid.evaluate("el => el.scrollTop = 0")
        tile(1).click()
        expect(page.locator(".fa-layer-player")).to_be_visible()
        assert not errors, errors
        print(engine.name, "profile selection, confirmation, undo and regular open passed")
    finally:
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--chromium")
    parser.add_argument("--webkit")
    args = parser.parse_args()
    with sync_playwright() as pw:
        check(pw.chromium, args.chromium, False)
        check(pw.webkit, args.webkit, True)
