import { fetchJson, headerOptions } from "./runtime.js";

const states = {
  complete: ["完整", "success"],
  missing: ["待补全", "warning"],
  visibility: ["访问受限", "warning"],
  failed: ["补全失败", "danger"],
  unchecked: ["待核验", "neutral"],
};

export function coverageLabel(coverage) {
  const [title, tone] = states[coverage.status] || states.unchecked;
  const label = document.createElement("span");
  label.className = "dashboard-status";
  label.dataset.tone = tone;
  const ratio = coverage.total ? ` · ${coverage.saved}/${coverage.total}` : "";
  const gap = coverage.missing ? ` · 缺 ${coverage.missing}` : "";
  const articles = coverage.articles ? ` · 文章 ${coverage.articles}` : "";
  label.textContent = title + ratio + gap + articles;
  label.title = "已保存媒体作品 / 已发现媒体作品（文章单独统计）" +
    (coverage.verified_at ? ` · 完整列表核验于 ${coverage.verified_at}` : " · 尚未核验完整列表");
  return label;
}

export async function refill(trigger, feedback, item) {
  if (!item && !window.confirm("将核验所有启用的抖音发布账号，忽略当前筛选。仅补下载缺失的作品，可能需要较长时间和较多磁盘空间。继续吗？")) return;
  trigger.disabled = true;
  try {
    const { task } = await fetchJson("/ui/api/accounts/refill", {
      method: "POST", headers: headerOptions(true),
      body: JSON.stringify(item ? { url: item.url } : { all_enabled: true }),
    });
    feedback.textContent = `补全任务 ${task.task_id} · ${task.progress?.label || "已提交"} · 可在任务中心查看进度`;
  } catch (error) {
    feedback.textContent = `提交失败 · ${error.message}`;
  } finally {
    trigger.disabled = false;
  }
}
