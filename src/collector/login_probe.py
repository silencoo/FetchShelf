"""Read-only, isolated browser check of the saved collection credentials."""
import asyncio
from contextlib import suppress
from urllib.parse import urlsplit

from cloakbrowser import launch_async
from playwright.async_api import Error as BrowserError, TimeoutError as BrowserTimeout

from .douyin_browser import (
    _douyin_login_prompt_visible, _open_context, _playwright_proxy, challenge_visible,
)
from .login_browser import CollectorLoginBrowserManager
from .models import CollectorPlatform


def private_evidence(path, payload):
    """Only accept account-bound responses from the first-party page."""
    if not isinstance(payload, dict):
        return False
    if path.endswith("/account/info/"):
        data = payload.get("data")
        return (payload.get("message") == "success" and isinstance(data, dict)
                and str(data.get("user_id") or data.get("user_id_str") or "") not in {"", "0"})
    if payload.get("status_code") != 0:
        return False
    if path.endswith("/user/profile/self/"):
        user = payload.get("user")
        return isinstance(user, dict) and str(user.get("uid") or "") not in {"", "0"}
    for suffix, field in (("/collects/list/", "collects_list"), ("/aweme/listcollection/", "aweme_list")):
        if path.endswith(suffix):
            return isinstance(payload.get(field), list) and bool(payload[field])
    return False


async def inspect_page(page, platform):
    douyin = platform == CollectorPlatform.DOUYIN
    domain = CollectorLoginBrowserManager.PLATFORM_DOMAINS[platform]
    target = ("https://www.douyin.com/user/self?showTab=favorite_collection" if douyin
              else "https://www.tiktok.com/setting")
    private = asyncio.Event()
    network_failure = asyncio.Event()
    pending = set()

    async def capture(response, path):
        if response.status >= 500:
            network_failure.set()
        elif response.status == 200:
            with suppress(Exception):
                if private_evidence(path, await response.json()):
                    private.set()

    def observe(response):
        url = urlsplit(response.url)
        if url.scheme != "https" or not (url.hostname == domain or (url.hostname or "").endswith("." + domain)):
            return
        if url.path.endswith(("/user/profile/self/", "/collects/list/", "/aweme/listcollection/", "/account/info/")):
            task = asyncio.create_task(capture(response, url.path))
            pending.add(task)
            task.add_done_callback(pending.discard)

    page.on("response", observe)
    try:
        response = await page.goto(target, wait_until="commit", timeout=20000)
        if response and response.status >= 500:
            return "network"
        clicked = False
        login_seen = 0
        for _ in range(24):
            await page.wait_for_timeout(1000)
            if await challenge_visible(page):
                return "challenge"
            here = urlsplit(page.url)
            if here.scheme != "https" or not (here.hostname == domain or (here.hostname or "").endswith("." + domain)):
                return "unknown"
            login = here.path.rstrip("/") == "/login" or here.path.startswith("/login/")
            if douyin:
                login = login or await _douyin_login_prompt_visible(page)
                if not clicked and not login and not private.is_set():
                    tab = page.get_by_text("收藏夹", exact=True).first
                    if await tab.is_visible():
                        with suppress(BrowserError):
                            await tab.click(timeout=1500)
                            clicked = True
            else:
                # Read just the signed-in flag and ID presence, never export page data.
                signed_in = await page.evaluate("""() => {
                  const node = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
                  if (!node?.textContent) return false;
                  const app = JSON.parse(node.textContent)?.__DEFAULT_SCOPE__?.["webapp.app-context"];
                  return app?.isLogin === true && !!app.user?.id && String(app.user.id) !== "0";
                }""")
                if signed_in:
                    private.set()
                login = login or await page.locator(
                    '[data-e2e="login-button"]:visible, [data-e2e="login-modal"]:visible'
                ).count() > 0
            if private.is_set() and not login:
                return "authenticated"
            login_seen = login_seen + 1 if login else 0
            if login_seen >= 4:
                return "expired"
        return "network" if network_failure.is_set() else "unknown"
    finally:
        page.remove_listener("response", observe)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)


async def probe(platform, credentials):
    cookies = CollectorLoginBrowserManager._cookie_header_to_playwright(credentials.cookie, platform)
    if not cookies:
        return "unknown"
    options = {"headless": True, "args": ["--no-sandbox", "--disable-dev-shm-usage"]}
    if proxy := _playwright_proxy(credentials.proxy):
        options["proxy"] = proxy
    browser = None
    try:
        async with asyncio.timeout(55):
            browser = await launch_async(**options)
            context = await _open_context(browser, user_agent=credentials.user_agent)
            await context.add_cookies(cookies)
            return await inspect_page(await context.new_page(), platform)
    except (BrowserTimeout, TimeoutError, ConnectionError):
        return "network"
    except BrowserError as error:
        return "network" if "net::ERR_" in str(error) else "unknown"
    finally:
        if browser:
            with suppress(Exception):
                await browser.close()
