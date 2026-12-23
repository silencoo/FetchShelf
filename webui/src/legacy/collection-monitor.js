export function syncMonitorMode(refs) {
  const works = refs.monitorMode.value === "works";
  for (const field of [
    refs.monitorLimit, refs.monitorDefaultTab, refs.monitorDefaultEarliest,
    refs.monitorDefaultLatest, refs.monitorCookie, refs.monitorProxy, refs.monitorAccountEnable,
    refs.monitorImmediateCrawl, refs.monitorAutoUpdateEarliest,
  ]) {
    field.closest("label").classList.toggle("hidden-panel", works);
  }
  if (works) {
    refs.monitorIdentityHelp.textContent = "请选择收藏夹所属的登录身份。首次检查会保存已有作品，之后只下载未完成的作品。作者会出现在账户看板和沉浸浏览中，不加入定期采集。";
  }
  refs.monitorBarkHelp.textContent = works
    ? "每件作品完整保存后推送作者、文案和文件大小。取消收藏需手动操作，本地文件会保留。"
    : "采集异常或发现新增账号时通知。";
}

export function collectMonitorPayloadFromForm(refs) {
  const identityId = refs.monitorIdentity.value || "";
  return {
    monitor_mode: refs.monitorMode.value,
    name: refs.monitorName.value.trim(),
    collect_id: refs.monitorCollectId.value.trim(),
    interval_minutes: Number(refs.monitorInterval.value || 30),
    limit: Number(refs.monitorLimit.value || 10),
    default_tab: refs.monitorDefaultTab.value || "post",
    default_earliest: refs.monitorDefaultEarliest.value.trim(),
    default_latest: refs.monitorDefaultLatest.value.trim(),
    bark_url: refs.monitorBarkUrl.value.trim(),
    identity_id: identityId,
    cookie: identityId ? "" : refs.monitorCookie.value.trim(),
    proxy: identityId ? "" : refs.monitorProxy.value.trim(),
    enabled: refs.monitorEnabled.checked,
    account_enable: refs.monitorAccountEnable.checked,
    immediate_crawl: refs.monitorImmediateCrawl.checked,
    default_auto_update_earliest: refs.monitorAutoUpdateEarliest.checked,
  };
}

export function worksSummary(result) {
  const pending = result.pending_notifications ? ` · 通知待重试 ${result.pending_notifications}` : "";
  return `已保存 ${result.saved_works || 0} · 已有 ${result.duplicate_works || 0} · 失败 ${result.failed_works || 0}${pending}`;
}
