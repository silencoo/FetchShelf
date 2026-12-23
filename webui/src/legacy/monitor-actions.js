import { canUntrack, monitorLabels, platformLabel, untrack } from "../monitoring";

export function monitorActions(item, refresh, report) {
  const group = document.createElement("span");
  group.className = "monitor-actions";
  const status = platformLabel(item);
  if (status) {
    const badge = document.createElement("span");
    badge.className = "dashboard-status";
    badge.dataset.tone = "warning";
    badge.textContent = status;
    badge.title = item.archive?.reason || item.last_error || status;
    group.append(badge);
  }
  const label = monitorLabels[item.monitor_status];
  if (canUntrack(item)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "monitor-remove";
    button.title = "移出采集名单，保留已下载的作品";
    button.setAttribute("aria-label", `将${item.mark || item.url}移出采集名单`);
    button.textContent = label;
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        if (await untrack(item, item.mark)) await refresh();
      } catch (error) {
        report(`移出失败：${error.message}`);
      } finally {
        button.disabled = false;
      }
    });
    group.append(button);
  } else if (label) {
    const badge = document.createElement("span");
    badge.className = "dashboard-status";
    badge.textContent = label;
    badge.title = item.archive?.reason || label;
    group.append(badge);
  }
  return group;
}
