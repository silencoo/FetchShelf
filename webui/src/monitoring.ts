import { fetchJson, headerOptions } from "./legacy/runtime";

export const monitorLabels = {
  enabled: "监控中",
  disabled: "已停用",
  archived: "已移出",
  collection: "仅收藏作品",
  local: "本地导入",
};

const outcomes: Record<string, string> = {
  account_banned: "已封禁",
  account_deleted: "已注销",
  account_muted: "已禁言",
  account_follow_restricted: "关注受限",
  private_not_visible: "私密 · 当前不可见",
  private_followed_empty: "私密 · 已关注但未返回作品",
  works_not_visible: "作品不可见",
  no_works: "暂无作品",
  profile_unavailable: "资料不可用",
  account_unavailable: "账号不可用",
};

interface Target {
  platform: string;
  url: string;
  monitor_status?: keyof typeof monitorLabels;
  outcome_code?: string;
}

export function platformLabel(item: Target) {
  if (item.platform === "tiktok" && item.outcome_code === "account_deleted") return "已注销或不可访问";
  return outcomes[item.outcome_code ?? ""] || "";
}

export function canUntrack(item: Target) {
  return (item.monitor_status === "enabled" || item.monitor_status === "disabled")
    && (item.platform === "douyin" || item.platform === "tiktok")
    && Boolean(item.url) && !item.url.startsWith("local://");
}

export const TARGET_REMOVED = "fetchshelf:target-removed";

export async function untrack(item: Target, name: string) {
  if (!canUntrack(item)) return false;
  const message = `将「${name || item.url}」移出采集名单？\n后续不再自动采集此账号，已下载的作品会保留。可在设置的删除区恢复。`;
  if (!window.confirm(message)) return false;
  const { platform, url } = item;
  const result = await fetchJson("/ui/api/accounts/archive", {
    method: "POST",
    headers: headerOptions(true),
    body: JSON.stringify({ platform, url, reason: "手动移出采集名单" }),
  });
  const detail = { platform, url, archived_account: result.archived_account };
  window.dispatchEvent(new CustomEvent(TARGET_REMOVED, { detail }));
  return true;
}
