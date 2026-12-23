import { collectMonitorPayloadFromForm, syncMonitorMode, worksSummary } from "./collection-monitor.js";
import { boardPreferenceKeys, createBoardPreferences } from "./board-preferences.js";
import { bindAccountActivity } from "./account-activity.js";
import { TARGET_REMOVED } from "../monitoring";
import { monitorActions } from "./monitor-actions.js";
import { bindGalleryTrash, trashAccount } from "./gallery-trash.js";
import { showTrash } from "../trash";
import { coverageLabel } from "./coverage.js";
import { bindAccountMediaStats } from "./account-media-stats.js";
import { handlePageShortcut, renderPageNumbers } from "./pagination.js";
import { refs } from "./dom-refs.js";
import { createCollectorController } from "./collectors.js";
import { loginBadge } from "./login-health.js";
import { refreshIcons } from "./icons.js";
import { clearLogs, connectLogSocket, pollLogs, rerenderLogs } from "./logs.js";
import {
  applySidebarCollapsed,
  establishWebUiSession,
  fetchJson,
  headerOptions,
  readStoredBoolean,
  readStoredToken,
  setApiStatus,
  setBadge,
  syncTabOrientation,
  withBusyButton,
} from "./runtime.js";
import { state } from "./state.js";
import { bindTokenSettings } from "./token-settings.js";
import {
  ACCOUNTS_COLLAPSE_STORAGE_KEY,
  ACTIVE_TAB_STORAGE_KEY,
  BOARD_COLUMNS_STORAGE_KEY,
  BOARD_STATE_STORAGE_KEY,
  BOARD_VIEW_MODE_STORAGE_KEY,
  GALLERY_STATE_STORAGE_KEY,
  LOG_DEBUG_STORAGE_KEY,
  SIDEBAR_COLLAPSE_STORAGE_KEY,
  TASK_TEMPLATES,
} from "./task-templates.js";

const FEED_PATH = "/ui/feed";
let feedModule = null;
let feedLoading = null;
let openedTaskArrivals = false;
let boardActivity;

function exitFeed() {
  if (history.state?.arrivalRoute) {
    history.back();
    return;
  }
  if (window.location.pathname === FEED_PATH) {
    window.history.replaceState(null, "", "/ui");
  }
  switchTab(state.tabBeforeFeed || "workbench");
}

// The immersive feed is loaded on first use, so the console stays light.
async function openFeed() {
  feedLoading ??= import("../feed/feed-main.tsx");
  try {
    feedModule = await feedLoading;
  } catch (error) {
    feedLoading = null;
    setApiStatus("沉浸浏览加载失败，请刷新页面", "error");
    switchTab(state.tabBeforeFeed || "workbench", { load: false });
    throw error;
  }
  if (state.activeTab === "feed") {
    feedModule.activateFeed(document.getElementById("feed-root"), exitFeed);
  }
}

function switchTab(tab, { load = true } = {}) {
  const fallbackTab = "workbench";
  const nextTab = refs.tabButtons.some((button) => button.dataset.tabTarget === tab)
    ? tab
    : fallbackTab;
  if (state.activeTab === "profiles" && nextTab !== "profiles") {
    state.accountBoard.restoreScrollY = Math.max(0, window.scrollY || 0);
    persistAccountBoardState();
  }
  if (state.activeTab === "feed" && nextTab !== "feed") {
    feedModule?.deactivateFeed(exitFeed);
  }
  if (nextTab === "feed" && state.activeTab !== "feed") {
    state.tabBeforeFeed = state.activeTab;
  }
  document.documentElement.classList.toggle("feed-active", nextTab === "feed");
  state.activeTab = nextTab;
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    const isHidden = panel.dataset.tabPanel !== nextTab;
    panel.classList.toggle("hidden-panel", isHidden);
    panel.hidden = isHidden;
  });
  refs.tabButtons.forEach((button) => {
    const isActive = button.dataset.tabTarget === nextTab;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
    button.tabIndex = isActive ? 0 : -1;
  });
  const activeButton = refs.tabButtons.find(
    (button) => button.dataset.tabTarget === nextTab,
  );
  const activeLabel = activeButton?.querySelector(".nav-label")?.textContent?.trim();
  if (activeLabel && refs.commandTitle) {
    refs.commandTitle.textContent = activeLabel;
    document.title = `${activeLabel} · FetchShelf`;
  }
  try {
    localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, nextTab);
  } catch {}
  if (load) void loadTabData(nextTab);
}

async function loadTabData(tab, refresh = false) {
  switch (tab) {
    case "trash": return showTrash();
    case "control": {
      const requests = [ensureSettings(refresh), loadCollectorIdentities()];
      if (refs.settingsRawDisclosure.open) requests.push(ensureRawSettings(refresh));
      return Promise.allSettled(requests);
    }
    case "files":
      updateFilesAccountContext();
      return loadFiles();
    case "profiles":
      if (boardActivity?.active()) return boardActivity.load();
      await boardPreferences.load();
      if (refresh || state.accountBoardDirty || state.accountBoard.status === "blocked") return loadAccountBoard(false);
      break;
    case "monitor":
      return Promise.allSettled([loadCollectMonitors(), loadCollectorIdentities()]);
    case "collectors":
      return Promise.allSettled([
        loadCollectorIdentities(),
        loadCollectorPolicy(refs.collectorPolicyPlatform.value),
        loadCollectorAssignments(refs.collectorAssignmentPlatform.value),
      ]);
    case "workbench":
      return Promise.allSettled([loadOverview(), loadTaskList(), loadSchedules(), loadCollectorIdentities()]);
    case "feed":
      return openFeed();
  }
}

function defaultAccountRow() {
  return {
    mark: "",
    url: "",
    tab: "post",
    earliest: "",
    latest: "",
    enable: true,
    auto_update_earliest: false,
    selected: false,
  };
}

function normalizeAccountRows(rows) {
  if (!Array.isArray(rows)) {
    return [defaultAccountRow()];
  }
  const normalized = rows
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      mark: String(item.mark || "").trim(),
      url: String(item.url || "").trim(),
      tab: String(item.tab || "post").trim() || "post",
      earliest: String(item.earliest || "").trim(),
      latest: String(item.latest || "").trim(),
      enable: parseBooleanValue(item.enable, true),
      auto_update_earliest: parseBooleanValue(item.auto_update_earliest, false),
      selected: Boolean(item.selected ?? false),
    }));
  return normalized.length ? normalized : [defaultAccountRow()];
}

function defaultDeletedRow() {
  return {
    mark: "",
    url: "",
    tab: "post",
    earliest: "",
    latest: "",
    enable: false,
    auto_update_earliest: false,
    deleted_at: "",
    reason: "",
    selected: false,
  };
}

function normalizeDeletedRows(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      mark: String(item.mark || "").trim(),
      url: String(item.url || "").trim(),
      tab: String(item.tab || "post").trim() || "post",
      earliest: String(item.earliest || "").trim(),
      latest: String(item.latest || "").trim(),
      enable: parseBooleanValue(item.enable, false),
      auto_update_earliest: parseBooleanValue(item.auto_update_earliest, false),
      deleted_at: String(item.deleted_at || "").trim(),
      reason: String(item.reason || "").trim(),
      selected: Boolean(item.selected ?? false),
    }))
    .filter((item) => item.url);
}

function accountRowsKey(platform) {
  return platform === "tiktok" ? "tiktok" : "douyin";
}

function accountBodyRef(platform) {
  return platform === "tiktok" ? refs.accountsTiktokBody : refs.accountsDouyinBody;
}

function deletedBodyRef(platform) {
  return platform === "tiktok" ? refs.deletedTikTokBody : refs.deletedDouyinBody;
}

function escapeAttr(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeHtml(value) {
  return escapeAttr(value);
}

function parseBooleanValue(value, defaultValue = false) {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === null || typeof value === "undefined" || value === "") {
    return defaultValue;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  const normalized = String(value).trim().toLowerCase();
  const trueValues = new Set(["1", "true", "yes", "on", "enable", "enabled", "启用", "开启"]);
  const falseValues = new Set(["0", "false", "no", "off", "disable", "disabled", "禁用", "关闭"]);
  if (trueValues.has(normalized)) {
    return true;
  }
  if (falseValues.has(normalized)) {
    return false;
  }
  return defaultValue;
}

function duplicateUrlIndexes(platform) {
  const key = accountRowsKey(platform);
  const rows = state.accountRows[key] || [];
  const map = new Map();
  rows.forEach((item, index) => {
    const normalized = normalizeUrl(item.url || "");
    if (!normalized) {
      return;
    }
    const bucket = map.get(normalized) || [];
    bucket.push(index);
    map.set(normalized, bucket);
  });
  const duplicates = new Set();
  map.forEach((indexes) => {
    if (indexes.length > 1) {
      indexes.forEach((index) => duplicates.add(index));
    }
  });
  return {
    duplicates,
    duplicateUrls: Array.from(map.values()).filter((indexes) => indexes.length > 1).length,
  };
}

function setDuplicateStatus(platform, duplicateUrls = 0, duplicateRows = 0) {
  const ref =
    platform === "tiktok"
      ? refs.accountsTikTokDuplicateStatus
      : refs.accountsDouyinDuplicateStatus;
  if (!ref) {
    return;
  }
  if (!duplicateRows) {
    ref.textContent = "未检测到重复 URL";
    return;
  }
  ref.textContent = `检测到重复 URL: ${duplicateUrls} 组，共 ${duplicateRows} 行（建议先规则化 URL）`;
}

function accountSearchQuery(platform) {
  const input = platform === "tiktok" ? refs.accountsTikTokSearch : refs.accountsDouyinSearch;
  return String(input?.value || "").trim().toLowerCase();
}

function indexedAccountRows(platform, section = "active") {
  const key = accountRowsKey(platform);
  const rows = section === "deleted" ? state.deletedRows[key] : state.accountRows[key];
  const query = accountSearchQuery(platform);
  return rows
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => {
      if (!query) {
        return true;
      }
      const text = section === "deleted"
        ? `${item.mark} ${item.url} ${item.tab} ${item.deleted_at} ${item.reason}`
        : `${item.mark} ${item.url} ${item.tab} ${item.earliest} ${item.latest}`;
      return text.toLowerCase().includes(query);
    });
}

function accountPaginationState(platform, section = "active") {
  const key = accountRowsKey(platform);
  const sectionKey = sectionName(section);
  return state.accountPagination[sectionKey][key];
}

function accountPagerRef(platform, section = "active") {
  if (section === "deleted") {
    return platform === "tiktok" ? refs.deletedTikTokPager : refs.deletedDouyinPager;
  }
  return platform === "tiktok" ? refs.accountsTikTokPager : refs.accountsDouyinPager;
}

function pagedAccountRows(platform, section = "active") {
  const matches = indexedAccountRows(platform, section);
  const pagination = accountPaginationState(platform, section);
  const pages = Math.max(1, Math.ceil(matches.length / pagination.pageSize));
  pagination.page = Math.min(Math.max(1, pagination.page), pages);
  const start = (pagination.page - 1) * pagination.pageSize;
  return {
    items: matches.slice(start, start + pagination.pageSize),
    total: matches.length,
    pages,
    start,
  };
}

function renderAccountPager(platform, section = "active") {
  const pager = accountPagerRef(platform, section);
  if (!pager) {
    return;
  }
  const pagination = accountPaginationState(platform, section);
  const { total, pages, start } = pagedAccountRows(platform, section);
  const rows = section === "deleted"
    ? state.deletedRows[accountRowsKey(platform)]
    : state.accountRows[accountRowsKey(platform)];
  const selected = rows.filter((item) => item.selected).length;
  const end = Math.min(total, start + pagination.pageSize);
  pager.innerHTML = `
    <span class="table-pager-summary">
      ${total ? `${start + 1}–${end}` : "0"} / ${total} · 已选 ${selected}
    </span>
    <label class="table-page-size">
      <span>每页</span>
      <select aria-label="每页显示数量">
        ${[15, 25, 50, 100]
          .map(
            (size) =>
              `<option value="${size}" ${pagination.pageSize === size ? "selected" : ""}>${size}</option>`,
          )
          .join("")}
      </select>
    </label>
    <nav class="page-numbers" aria-label="账号页码"></nav>
  `;
  pager.querySelector("select")?.addEventListener("change", (event) => {
    pagination.pageSize = Number(event.target.value) || pagination.pageSize;
    pagination.page = 1;
    if (section === "deleted") {
      renderDeletedRows(platform);
    } else {
      renderAccountRows(platform);
    }
  });
  renderPageNumbers(pager.querySelector(".page-numbers"), pagination.page, pages, (page) => {
    pagination.page = page;
    if (section === "deleted") renderDeletedRows(platform);
    else renderAccountRows(platform);
    pager.querySelector('[aria-current="page"]')?.focus({ preventScroll: true });
  });
  refreshIcons(pager);
}

function renderAccountRows(platform) {
  const key = accountRowsKey(platform);
  const body = accountBodyRef(platform);
  if (!body) {
    return;
  }
  const { duplicates, duplicateUrls } = duplicateUrlIndexes(platform);
  setDuplicateStatus(platform, duplicateUrls, duplicates.size);
  body.innerHTML = "";
  const fragment = document.createDocumentFragment();
  const page = pagedAccountRows(platform, "active");
  page.items.forEach(({ item, index }) => {
    const tr = document.createElement("tr");
    const duplicate = duplicates.has(index);
    tr.classList.toggle("duplicate-row", duplicate);
    tr.dataset.platform = key;
    tr.dataset.index = String(index);
    tr.dataset.section = "active";
    tr.innerHTML = `
      <td>
        <input data-field="selected" type="checkbox" ${item.selected ? "checked" : ""} />
      </td>
      <td>
        <label class="switch">
          <input data-field="enable" type="checkbox" ${item.enable ? "checked" : ""} />
          <span class="switch-slider"></span>
        </label>
      </td>
      <td>
        <label class="switch">
          <input
            data-field="auto_update_earliest"
            type="checkbox"
            title="下载该账号成功后，自动回写 earliest=今天-回溯天数"
            ${
            item.auto_update_earliest ? "checked" : ""
          }
          />
          <span class="switch-slider"></span>
        </label>
      </td>
      <td>
        <input data-field="mark" type="text" value="${escapeAttr(item.mark)}" placeholder="可选标识" />
      </td>
      <td>
        <input
          data-field="url"
          type="text"
          value="${escapeAttr(item.url)}"
          title="${escapeAttr(item.url)}"
          placeholder="账号主页链接"
        />
      </td>
      <td>
        <select data-field="tab" aria-label="作品类型" title="post：发布作品；favorite：喜欢作品">
          ${!["post", "favorite"].includes(item.tab)
            ? `<option value="${escapeAttr(item.tab)}" selected disabled>${escapeHtml(item.tab)}（现有值）</option>`
            : ""}
          <option value="post" ${item.tab === "post" ? "selected" : ""}>post</option>
          <option value="favorite" ${item.tab === "favorite" ? "selected" : ""}>favorite</option>
        </select>
      </td>
      <td>
        <input data-field="earliest" type="text" value="${escapeAttr(item.earliest)}" placeholder="YYYY/MM/DD" />
      </td>
      <td>
        <input data-field="latest" type="text" value="${escapeAttr(item.latest)}" placeholder="YYYY/MM/DD" />
      </td>
      <td>
        <button data-action="open-row" class="btn ghost icon-btn-text" type="button">
          <i data-lucide="play"></i><span>打开</span>
        </button>
        <button data-action="remove-row" class="btn ghost danger icon-btn-text" type="button">
          <i data-lucide="trash-2"></i><span>删除</span>
        </button>
        ${duplicate ? '<span class="badge warn duplicate-tag">重复 URL</span>' : ""}
      </td>
    `;
    fragment.appendChild(tr);
  });
  if (!fragment.childNodes.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="9"><span class="empty-tip">无匹配结果</span></td>`;
    fragment.appendChild(tr);
  }
  body.appendChild(fragment);
  renderAccountPager(platform, "active");
  refreshIcons(body);
}

function renderDeletedRows(platform) {
  const key = accountRowsKey(platform);
  const body = deletedBodyRef(platform);
  if (!body) {
    return;
  }
  body.innerHTML = "";
  const fragment = document.createDocumentFragment();
  const page = pagedAccountRows(platform, "deleted");
  page.items.forEach(({ item, index }) => {
    const tr = document.createElement("tr");
    tr.dataset.platform = key;
    tr.dataset.index = String(index);
    tr.dataset.section = "deleted";
    tr.innerHTML = `
      <td>
        <input data-field="selected" type="checkbox" ${item.selected ? "checked" : ""} />
      </td>
      <td>${escapeAttr(item.mark)}</td>
      <td class="url-cell">${escapeAttr(item.url)}</td>
      <td>${escapeAttr(item.tab)}</td>
      <td>${escapeAttr(item.deleted_at || "-")}</td>
      <td>${escapeAttr(item.reason || "-")}</td>
      <td>
        <button data-action="open-row" class="btn ghost icon-btn-text" type="button">
          <i data-lucide="play"></i><span>打开</span>
        </button>
        <button data-action="restore-row" class="btn ghost icon-btn-text" type="button">
          <i data-lucide="refresh-cw"></i><span>撤销</span>
        </button>
        <button data-action="open-row-gallery" class="btn ghost account-action-icon" type="button" title="查看本地媒体" aria-label="查看本地媒体：${escapeAttr(item.mark || item.url)}">
          <i data-lucide="folder-open"></i>
        </button>
      </td>
    `;
    fragment.appendChild(tr);
  });
  if (!fragment.childNodes.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="7"><span class="empty-tip">无匹配结果</span></td>`;
    fragment.appendChild(tr);
  }
  body.appendChild(fragment);
  renderAccountPager(platform, "deleted");
  refreshIcons(body);
}

function setAccountRows(platform, rows) {
  const key = accountRowsKey(platform);
  state.accountRows[key] = normalizeAccountRows(rows);
  state.accountBoardDirty = true;
  renderAccountRows(platform);
}

function setDeletedRows(platform, rows) {
  const key = accountRowsKey(platform);
  state.deletedRows[key] = normalizeDeletedRows(rows);
  renderDeletedRows(platform);
}

function addAccountRow(platform) {
  const key = accountRowsKey(platform);
  state.accountRows[key].unshift(defaultAccountRow());
  accountPaginationState(platform, "active").page = 1;
  renderAccountRows(platform);
}

function removeAccountRow(platform, index, reason = "手动删除") {
  const key = accountRowsKey(platform);
  const rows = state.accountRows[key];
  if (!rows.length) {
    return;
  }
  const [removed] = rows.splice(index, 1);
  if (removed?.url) {
    state.deletedRows[key].unshift(
      defaultDeletedRow(),
    );
    state.deletedRows[key][0] = {
      ...state.deletedRows[key][0],
      ...removed,
      enable: false,
      selected: false,
      deleted_at: new Date().toISOString().slice(0, 19).replace("T", " "),
      reason,
    };
  }
  if (!rows.length) {
    rows.push(defaultAccountRow());
  }
  renderAccountRows(platform);
  renderDeletedRows(platform);
}

function updateAccountRow(platform, index, field, value, section = "active") {
  const key = accountRowsKey(platform);
  const source = section === "deleted" ? state.deletedRows[key] : state.accountRows[key];
  const row = source?.[index];
  if (!row) {
    return;
  }
  row[field] = value;
}

function restoreDeletedRow(platform, index) {
  const key = accountRowsKey(platform);
  const rows = state.deletedRows[key];
  const [row] = rows.splice(index, 1);
  if (row?.url) {
    state.accountRows[key].unshift({
      mark: row.mark,
      url: row.url,
      tab: row.tab || "post",
      earliest: row.earliest || "",
      latest: row.latest || "",
      enable: true,
      auto_update_earliest: Boolean(row.auto_update_earliest ?? false),
      selected: false,
    });
  }
  if (!state.accountRows[key].length) {
    state.accountRows[key].push(defaultAccountRow());
  }
  accountPaginationState(platform, "active").page = 1;
  renderAccountRows(platform);
  renderDeletedRows(platform);
}

function normalizeUrl(url) {
  const value = String(url || "").trim();
  if (!value) {
    return "";
  }
  try {
    const parsed = new URL(value);
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return value.split("?")[0].split("#")[0].replace(/\/$/, "");
  }
}

function formatAccountUrls(platform) {
  const key = accountRowsKey(platform);
  state.accountRows[key] = state.accountRows[key].map((item) => ({
    ...item,
    url: normalizeUrl(item.url),
  }));
  renderAccountRows(platform);
}

function selectedIndexes(platform, section = "active") {
  const key = accountRowsKey(platform);
  const rows = section === "deleted" ? state.deletedRows[key] : state.accountRows[key];
  return rows
    .map((item, index) => ({ selected: Boolean(item.selected), index }))
    .filter((item) => item.selected)
    .map((item) => item.index);
}

function sectionName(section = "active") {
  return section === "deleted" ? "deleted" : "active";
}

function getSelectionAnchor(platform, section = "active") {
  const key = accountRowsKey(platform);
  const sectionKey = sectionName(section);
  const value = state.selectionAnchors[sectionKey]?.[key];
  return Number.isInteger(value) ? value : null;
}

function setSelectionAnchor(platform, section = "active", index = null) {
  const key = accountRowsKey(platform);
  const sectionKey = sectionName(section);
  if (!state.selectionAnchors[sectionKey]) {
    state.selectionAnchors[sectionKey] = {};
  }
  state.selectionAnchors[sectionKey][key] = Number.isInteger(index) ? index : null;
}

function applySelectionRange(platform, section = "active", fromIndex, toIndex, selected = true) {
  const key = accountRowsKey(platform);
  const rows = section === "deleted" ? state.deletedRows[key] : state.accountRows[key];
  if (!rows.length) {
    return;
  }
  const start = Math.max(0, Math.min(rows.length - 1, Math.min(fromIndex, toIndex)));
  const end = Math.max(0, Math.min(rows.length - 1, Math.max(fromIndex, toIndex)));
  for (let index = start; index <= end; index += 1) {
    rows[index].selected = selected;
  }
  if (section === "deleted") {
    renderDeletedRows(platform);
  } else {
    renderAccountRows(platform);
  }
}

function selectAllRows(platform, section = "active", selected = true) {
  const key = accountRowsKey(platform);
  const rows = section === "deleted" ? state.deletedRows[key] : state.accountRows[key];
  if (selected) {
    pagedAccountRows(platform, section).items.forEach(({ index }) => {
      rows[index].selected = true;
    });
  } else {
    rows.forEach((item) => {
      item.selected = false;
    });
  }
  setSelectionAnchor(platform, section, null);
  if (section === "deleted") {
    renderDeletedRows(platform);
  } else {
    renderAccountRows(platform);
  }
}

function openUrls(urls) {
  urls.filter(Boolean).forEach((url) => window.open(url, "_blank", "noopener,noreferrer"));
}

function parseBatchBoolValue(value) {
  return parseBooleanValue(value, null);
}

function batchValuePlaceholder(field) {
  if (field === "enable" || field === "auto_update_earliest") {
    return "批量值：true / false / 启用 / 禁用";
  }
  if (field === "url") {
    return "批量值：账号主页链接";
  }
  if (field === "tab") {
    return "批量值：post / favorite / collection";
  }
  return `批量值：${field}`;
}

function syncBatchValuePlaceholder(platform) {
  const fieldRef =
    platform === "tiktok" ? refs.accountsTikTokBatchField : refs.accountsDouyinBatchField;
  const valueRef =
    platform === "tiktok" ? refs.accountsTikTokBatchValue : refs.accountsDouyinBatchValue;
  if (!fieldRef || !valueRef) {
    return;
  }
  valueRef.placeholder = batchValuePlaceholder(fieldRef.value || "earliest");
}

function applyBatchField(platform, field, rawValue) {
  const key = accountRowsKey(platform);
  const indexes = selectedIndexes(platform, "active");
  if (!indexes.length) {
    return { updated: 0, error: "请先勾选至少一行再批量替换" };
  }
  const editableFields = new Set([
    "mark",
    "url",
    "tab",
    "earliest",
    "latest",
    "enable",
    "auto_update_earliest",
  ]);
  if (!editableFields.has(field)) {
    return { updated: 0, error: `不支持字段: ${field}` };
  }
  let nextValue = rawValue;
  if (field === "enable" || field === "auto_update_earliest") {
    const parsed = parseBatchBoolValue(rawValue);
    if (parsed === null) {
      return {
        updated: 0,
        error: `${field} 只支持 true/false/1/0/启用/禁用`,
      };
    }
    nextValue = parsed;
  }
  indexes.forEach((index) => {
    const row = state.accountRows[key][index];
    if (!row) {
      return;
    }
    row[field] =
      field === "enable" || field === "auto_update_earliest"
        ? Boolean(nextValue)
        : String(nextValue ?? "");
  });
  renderAccountRows(platform);
  return { updated: indexes.length, field };
}

function collectAccountRows(platform) {
  const key = accountRowsKey(platform);
  return state.accountRows[key].map((item) => ({
    mark: String(item.mark || "").trim(),
    url: String(item.url || "").trim(),
    tab: String(item.tab || "post").trim() || "post",
    earliest: String(item.earliest || "").trim(),
    latest: String(item.latest || "").trim(),
    enable: Boolean(item.enable),
    auto_update_earliest: Boolean(item.auto_update_earliest),
  }));
}

function collectDeletedRows(platform) {
  const key = accountRowsKey(platform);
  return state.deletedRows[key].map((item) => ({
    mark: String(item.mark || "").trim(),
    url: String(item.url || "").trim(),
    tab: String(item.tab || "post").trim() || "post",
    earliest: String(item.earliest || "").trim(),
    latest: String(item.latest || "").trim(),
    enable: false,
    auto_update_earliest: Boolean(item.auto_update_earliest),
    deleted_at: String(item.deleted_at || "").trim(),
    reason: String(item.reason || "").trim(),
  }));
}

function setAccountsIoStatus(text) {
  if (!refs.accountsIoStatus) {
    return;
  }
  refs.accountsIoStatus.textContent = text;
}

function toggleAccountsSettings(forceCollapsed = null) {
  const block = refs.accountsSettingsBlock;
  if (!block) {
    return;
  }
  const nextCollapsed =
    typeof forceCollapsed === "boolean"
      ? forceCollapsed
      : !block.classList.contains("collapsed");
  block.classList.toggle("collapsed", nextCollapsed);
  if (refs.accountsToggleBtn) {
    refs.accountsToggleBtn.textContent = nextCollapsed ? "展开配置" : "收起配置";
  }
  try {
    localStorage.setItem(
      ACCOUNTS_COLLAPSE_STORAGE_KEY,
      nextCollapsed ? "1" : "0",
    );
  } catch {}
}

function accountExportPayload() {
  return {
    version: 1,
    generated_at: new Date().toISOString(),
    accounts_urls: collectAccountRows("douyin"),
    accounts_urls_tiktok: collectAccountRows("tiktok"),
    deleted_accounts: collectDeletedRows("douyin"),
    deleted_accounts_tiktok: collectDeletedRows("tiktok"),
  };
}

function exportAccountsJson() {
  const payload = accountExportPayload();
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const suffix = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const filename = `accounts_urls_${suffix}.json`;
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  setAccountsIoStatus(
    `已导出 JSON：抖音 ${payload.accounts_urls.length} 条，TikTok ${payload.accounts_urls_tiktok.length} 条，删除区 ${
      payload.deleted_accounts.length + payload.deleted_accounts_tiktok.length
    } 条`,
  );
}

function parseImportedAccountPayload(parsed) {
  if (Array.isArray(parsed)) {
    return {
      accounts_urls: parsed,
      accounts_urls_tiktok: [],
      deleted_accounts: [],
      deleted_accounts_tiktok: [],
    };
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("JSON 根节点必须为对象或数组");
  }
  const accountsDouyin =
    parsed.accounts_urls ??
    parsed.douyin ??
    parsed.douyin_accounts ??
    parsed.douyin_accounts_urls ??
    [];
  const accountsTikTok =
    parsed.accounts_urls_tiktok ??
    parsed.tiktok ??
    parsed.tiktok_accounts ??
    parsed.tiktok_accounts_urls ??
    [];
  if (!Array.isArray(accountsDouyin) || !Array.isArray(accountsTikTok)) {
    throw new Error("accounts_urls / accounts_urls_tiktok 必须是数组");
  }
  return {
    accounts_urls: accountsDouyin,
    accounts_urls_tiktok: accountsTikTok,
    deleted_accounts: parsed.deleted_accounts ?? [],
    deleted_accounts_tiktok: parsed.deleted_accounts_tiktok ?? [],
  };
}

async function importAccountsJsonFile(file) {
  if (!file) {
    return;
  }
  setAccountsIoStatus(`正在导入：${file.name}`);
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const extracted = parseImportedAccountPayload(parsed);
    setAccountRows("douyin", extracted.accounts_urls);
    setAccountRows("tiktok", extracted.accounts_urls_tiktok);
    setDeletedRows("douyin", extracted.deleted_accounts);
    setDeletedRows("tiktok", extracted.deleted_accounts_tiktok);
    setAccountsIoStatus(
      `导入成功：抖音 ${collectAccountRows("douyin").length} 条，TikTok ${collectAccountRows("tiktok").length} 条，删除区 ${
        collectDeletedRows("douyin").length + collectDeletedRows("tiktok").length
      } 条（记得点“保存配置”）`,
    );
    setApiStatus("就绪", "ok");
  } catch (error) {
    setAccountsIoStatus(`导入失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function mapSettingsToForm(settings) {
  state.settingsData = settings && typeof settings === "object" ? settings : {};
  const fields = [
    "root",
    "folder_name",
    "profile_avatar_folder",
    "earliest_update_days",
    "request_delay",
    "storage_format",
    "proxy",
    "proxy_tiktok",
    "run_command",
  ];
  for (const name of fields) {
    const element = refs.settingsForm.elements.namedItem(name);
    if (!element) {
      continue;
    }
    element.value = settings?.[name] ?? "";
  }

  const boolFields = [
    "download",
    "folder_mode",
    "music",
    "dynamic_cover",
    "static_cover",
    "auto_backfill_mark",
    "auto_archive_restricted_accounts",
    "tiktok_bridge_fallback_enabled",
  ];
  for (const name of boolFields) {
    const element = refs.settingsForm.elements.namedItem(name);
    if (!element) {
      continue;
    }
    element.checked = Boolean(settings?.[name] ?? (name === "auto_archive_restricted_accounts"));
  }

  setAccountRows("douyin", settings?.accounts_urls || []);
  setAccountRows("tiktok", settings?.accounts_urls_tiktok || []);
  setDeletedRows("douyin", settings?.deleted_accounts || []);
  setDeletedRows("tiktok", settings?.deleted_accounts_tiktok || []);
  syncQuickAuthEditors(settings);
}

function collectSettingsPayload() {
  const formData = new FormData(refs.settingsForm);
  const rawDays = Number(formData.get("earliest_update_days"));
  const earliestUpdateDays = Number.isFinite(rawDays) ? Math.max(0, Math.trunc(rawDays)) : 0;
  const rawRequestDelay = Number(formData.get("request_delay"));
  const requestDelay = Number.isFinite(rawRequestDelay) ? Math.max(0, rawRequestDelay) : 6;
  const payload = {
    root: String(formData.get("root") || "").trim(),
    folder_name: String(formData.get("folder_name") || "").trim(),
    profile_avatar_folder: String(formData.get("profile_avatar_folder") || "").trim(),
    earliest_update_days: earliestUpdateDays,
    request_delay: requestDelay,
    storage_format: String(formData.get("storage_format") || "").trim(),
    proxy: String(formData.get("proxy") || "").trim(),
    proxy_tiktok: String(formData.get("proxy_tiktok") || "").trim(),
    run_command: String(formData.get("run_command") || "").trim(),
    download: refs.settingsForm.elements.namedItem("download").checked,
    folder_mode: refs.settingsForm.elements.namedItem("folder_mode").checked,
    music: refs.settingsForm.elements.namedItem("music").checked,
    dynamic_cover: refs.settingsForm.elements.namedItem("dynamic_cover").checked,
    static_cover: refs.settingsForm.elements.namedItem("static_cover").checked,
    auto_backfill_mark: refs.settingsForm.elements.namedItem("auto_backfill_mark").checked,
    auto_archive_restricted_accounts: refs.settingsForm.elements.namedItem("auto_archive_restricted_accounts").checked,
    tiktok_bridge_fallback_enabled: refs.settingsForm.elements.namedItem(
      "tiktok_bridge_fallback_enabled",
    ).checked,
    accounts_urls: collectAccountRows("douyin"),
    accounts_urls_tiktok: collectAccountRows("tiktok"),
    deleted_accounts: collectDeletedRows("douyin"),
    deleted_accounts_tiktok: collectDeletedRows("tiktok"),
    ui_schedules: state.settingsData?.ui_schedules || [],
  };
  return payload;
}

let settingsLoaded = false;
let settingsRequest;
let rawSettingsLoaded = false;
let rawSettingsRequest;

// Keep unrelated edits in the settings form when untracking from another view.
window.addEventListener(TARGET_REMOVED, ({ detail }) => {
  state.accountBoardDirty = true;
  rawSettingsLoaded = false;
  const { platform, url, archived_account } = detail;
  state.collectorAssignmentsLoaded[platform] = false;
  if (!settingsLoaded) return;
  const key = accountRowsKey(platform);
  const keep = (row) => normalizeUrl(row.url) !== normalizeUrl(url);
  setAccountRows(platform, state.accountRows[key].filter(keep));
  if (archived_account) setDeletedRows(platform, [archived_account, ...state.deletedRows[key].filter(keep)]);
});

function ensureSettings(refresh = false) {
  if (!refresh && settingsLoaded) return Promise.resolve(true);
  if (!settingsRequest || settingsRequest.token !== state.token) {
    const request = { token: state.token };
    request.promise = loadSettings().finally(() => {
      if (settingsRequest === request) settingsRequest = null;
    });
    settingsRequest = request;
  }
  return settingsRequest.promise;
}

function ensureRawSettings(refresh = false) {
  const includeSecrets = refs.settingsRawIncludeSecrets.checked;
  if (!refresh && rawSettingsLoaded && state.rawSettingsSecretsIncluded === includeSecrets) return;
  if (!rawSettingsRequest || rawSettingsRequest.token !== state.token ||
      rawSettingsRequest.includeSecrets !== includeSecrets) {
    const request = { token: state.token, includeSecrets };
    rawSettingsRequest = request;
    request.promise = loadRawSettings(request).finally(() => {
      if (rawSettingsRequest === request) rawSettingsRequest = null;
    });
  }
  return rawSettingsRequest.promise;
}

async function loadSettings() {
  const token = state.token;
  refs.settingsSaveBtn.disabled = true;
  refs.settingsForm.inert = true;
  refs.accountsSettingsBlock.inert = true;
  refs.settingsStatus.textContent = "正在加载配置…";
  try {
    const settings = await fetchJson("/settings", {
      method: "GET",
      headers: headerOptions(false),
    });
    if (token !== state.token) return false;
    mapSettingsToForm(settings);
    settingsLoaded = true;
    refs.settingsForm.inert = false;
    refs.accountsSettingsBlock.inert = false;
    refs.settingsSaveBtn.disabled = false;
    refs.settingsStatus.textContent = "配置已加载";
    setApiStatus("就绪", "ok");
    return true;
  } catch (error) {
    if (token !== state.token) return false;
    refs.settingsStatus.textContent = `加载失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function saveSettings() {
  if (!settingsLoaded) {
    refs.settingsStatus.textContent = "请先重新加载配置";
    return;
  }
  refs.settingsStatus.textContent = "正在保存配置…";
  try {
    const payload = collectSettingsPayload();
    const settings = await fetchJson("/settings", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify(payload),
    });
    mapSettingsToForm(settings);
    refs.settingsStatus.textContent = "保存成功";
    setApiStatus("就绪", "ok");
  } catch (error) {
    refs.settingsStatus.textContent = `保存失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function accountStatusRef(platform) {
  return platform === "tiktok" ? refs.accountsTikTokStatus : refs.accountsDouyinStatus;
}

function accountVerifyIdentityRef(platform) {
  return platform === "tiktok" ? refs.accountsTikTokIdentity : refs.accountsDouyinIdentity;
}

function accountVerifyIdentityHelpRef(platform) {
  return platform === "tiktok"
    ? refs.accountsTikTokIdentityHelp
    : refs.accountsDouyinIdentityHelp;
}

function syncAccountVerifyIdentityHelp(platform) {
  const select = accountVerifyIdentityRef(platform);
  const help = accountVerifyIdentityHelpRef(platform);
  const platformLabel = workflowPlatformLabel(platform);
  if (!select || !help) {
    return;
  }
  delete help.dataset.state;
  const identityId = select.value || "";
  const identity = collectorIdentityById(identityId);
  if (!identityId) {
    help.textContent = `自动路由会按 ${platformLabel} 身份池策略逐个检测账号。`;
    return;
  }
  if (!collectorIdentityIsRoutable(identity)) {
    help.textContent = "当前选中的身份已不可路由，请改用自动路由或选择其他身份。";
    help.dataset.state = "warning";
    return;
  }
  help.textContent = `本次账号有效性检测固定使用“${identity.name}”。`;
}

function setAccountStatus(platform, text) {
  const element = accountStatusRef(platform);
  if (element) {
    element.textContent = text;
  }
}

async function persistAccountTables(reason = "accounts_batch_edit") {
  const payload = {
    accounts_urls: collectAccountRows("douyin"),
    accounts_urls_tiktok: collectAccountRows("tiktok"),
    deleted_accounts: collectDeletedRows("douyin"),
    deleted_accounts_tiktok: collectDeletedRows("tiktok"),
    backup: true,
    reason,
  };
  const result = await fetchJson("/ui/api/accounts", {
    method: "PUT",
    headers: headerOptions(true),
    body: JSON.stringify(payload),
  });
  setAccountRows("douyin", result.accounts_urls || payload.accounts_urls);
  setAccountRows("tiktok", result.accounts_urls_tiktok || payload.accounts_urls_tiktok);
  setDeletedRows("douyin", result.deleted_accounts || payload.deleted_accounts);
  setDeletedRows("tiktok", result.deleted_accounts_tiktok || payload.deleted_accounts_tiktok);
  return result;
}

function closeDeletedAccountsDialog({ restoreFocus = true } = {}) {
  if (refs.deletedAccountsDialog?.open) {
    refs.deletedAccountsDialog.close();
  }
  const focusTarget = state.deletedPurge.restoreFocus;
  state.deletedPurge = {
    platform: "",
    mode: "",
    restoreFocus: null,
  };
  if (restoreFocus && focusTarget instanceof HTMLElement && focusTarget.isConnected) {
    focusTarget.focus();
  }
}

function openDeletedAccountsDialog(platform, mode, trigger) {
  const key = accountRowsKey(platform);
  const count =
    mode === "selected"
      ? selectedIndexes(platform, "deleted").length
      : state.deletedRows[key].length;
  if (!count) {
    setAccountStatus(
      platform,
      mode === "selected" ? "请先勾选需要永久移除的记录" : "移出记录已经为空",
    );
    return;
  }
  const platformLabel = platform === "tiktok" ? "TikTok" : "抖音";
  state.deletedPurge = {
    platform,
    mode,
    restoreFocus: trigger instanceof HTMLElement ? trigger : null,
  };
  refs.deletedAccountsDialogTitle.textContent =
    mode === "selected" ? `永久移除所选 ${platformLabel} 记录` : `清空 ${platformLabel} 移出记录`;
  refs.deletedAccountsDialogSummary.textContent = `将永久移除 ${count.toLocaleString(
    "zh-CN",
  )} 条 Deleted Accounts 记录`;
  refs.deletedAccountsDialogStatus.textContent =
    "只清理配置记录；已下载媒体、账户目录和作品记录不会被删除。";
  refs.deletedAccountsDialogConfirmBtn.disabled = false;
  refs.deletedAccountsDialog.showModal();
  refreshIcons(refs.deletedAccountsDialog);
  refs.deletedAccountsDialogConfirmBtn.focus();
}

async function confirmDeletedAccountsPurge() {
  const { platform, mode } = state.deletedPurge;
  if (!platform || !mode) {
    return;
  }
  const key = accountRowsKey(platform);
  const previous = state.deletedRows[key].map((item) => ({ ...item }));
  const indexes =
    mode === "selected"
      ? selectedIndexes(platform, "deleted").sort((a, b) => b - a)
      : state.deletedRows[key].map((_, index) => index).sort((a, b) => b - a);
  if (!indexes.length) {
    refs.deletedAccountsDialogStatus.textContent = "没有可移除的记录";
    return;
  }
  refs.deletedAccountsDialogStatus.textContent = "正在备份配置并清理移出记录…";
  refs.deletedAccountsDialogConfirmBtn.disabled = true;
  try {
    indexes.forEach((index) => state.deletedRows[key].splice(index, 1));
    const result = await persistAccountTables(
      mode === "selected" ? "account_deleted_purge_selected" : "account_deleted_purge_all",
    );
    closeDeletedAccountsDialog({ restoreFocus: false });
    setAccountStatus(
      platform,
      `已永久移除 ${indexes.length} 条回收记录；配置备份: ${result.backup_path || "-"}`,
    );
    setApiStatus("就绪", "ok");
  } catch (error) {
    state.deletedRows[key] = previous;
    renderDeletedRows(platform);
    refs.deletedAccountsDialogStatus.textContent = `清理失败: ${error.message}`;
    refs.deletedAccountsDialogConfirmBtn.disabled = false;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function verifyAccounts(platform) {
  const identitySelect = accountVerifyIdentityRef(platform);
  if (!selectedCollectorIdentityIsRunnable(identitySelect)) {
    setAccountStatus(platform, "当前选中的身份已不可路由，请改用自动路由或选择其他身份");
    identitySelect.focus();
    return;
  }
  setAccountStatus(platform, "正在检测账号有效性…");
  try {
    await persistAccountTables("pre_verify_sync");
    const payload = {
      platform,
      use_settings: true,
      move_deleted: true,
      identity_id: identitySelect.value || "",
    };
    const result = await fetchJson("/ui/api/accounts/verify", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify(payload),
    });
    if (platform === "tiktok") {
      setAccountRows("tiktok", result.accounts || []);
      setDeletedRows("tiktok", result.deleted_accounts || []);
    } else {
      setAccountRows("douyin", result.accounts || []);
      setDeletedRows("douyin", result.deleted_accounts || []);
    }
    setAccountStatus(
      platform,
      `检测完成：${result.checked} 条，存在 ${result.exists}，未能确认 ${result.unverified || 0}，失效 ${result.missing}，转移 ${result.moved_to_deleted}`,
    );
    setApiStatus("就绪", "ok");
  } catch (error) {
    setAccountStatus(platform, `检测失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

const REDACTED_SENTINEL = "[REDACTED]";
const RAW_ACCOUNT_KEYS = new Set([
  "accounts_urls",
  "accounts_urls_tiktok",
  "deleted_accounts",
  "deleted_accounts_tiktok",
]);
const RAW_AUTH_KEYS = new Set([
  "cookie",
  "cookie_tiktok",
  "proxy",
  "proxy_tiktok",
  "browser_info",
  "browser_info_tiktok",
]);

function filterRawSettingsScope(settings, scope = "core") {
  const source = cloneSettingsObject(settings);
  if (scope === "full") {
    return source;
  }
  if (scope === "auth") {
    return Object.fromEntries(
      Object.entries(source).filter(([key]) => RAW_AUTH_KEYS.has(key)),
    );
  }
  if (scope === "automation") {
    return Object.fromEntries(
      Object.entries(source).filter(([key]) => {
        const normalized = key.toLowerCase();
        return (
          normalized.includes("schedule") ||
          normalized.includes("monitor") ||
          normalized.includes("collect") ||
          normalized.includes("backfill")
        );
      }),
    );
  }
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => !RAW_ACCOUNT_KEYS.has(key)),
  );
}

function updateRawEditorMeta() {
  const text = String(refs.settingsRawEditor?.value || "");
  const lines = text ? text.split("\n").length : 0;
  let validation = "JSON 有效";
  let stateName = "success";
  try {
    const parsed = JSON.parse(text || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("根节点必须是对象");
    }
  } catch (error) {
    validation = `JSON 无效：${error.message}`;
    stateName = "error";
  }
  const scopeLabel = refs.settingsRawScope?.selectedOptions?.[0]?.textContent || "当前范围";
  refs.settingsRawMeta.textContent = `${scopeLabel} · ${lines} 行 · ${text.length.toLocaleString(
    "zh-CN",
  )} 字符 · ${validation}`;
  refs.settingsRawMeta.dataset.state = stateName;
}

function renderRawSettingsSource() {
  const scope = refs.settingsRawScope?.value || "core";
  const filtered = filterRawSettingsScope(state.rawSettingsSource, scope);
  refs.settingsRawEditor.value = JSON.stringify(filtered, null, 2);
  updateRawEditorMeta();
}

async function loadRawSettings(request) {
  rawSettingsLoaded = false;
  refs.settingsRawSaveBtn.disabled = true;
  refs.settingsAuthSaveBtn.disabled = true;
  let includeSecrets = request.includeSecrets;
  if (
    includeSecrets &&
    !window.confirm(
      "敏感值会以明文显示在浏览器中。请确认当前屏幕和设备环境安全，是否继续？",
    )
  ) {
    includeSecrets = false;
    refs.settingsRawIncludeSecrets.checked = false;
    request.includeSecrets = false;
  }
  if (!includeSecrets) {
    state.rawSettingsSecretsIncluded = false;
    state.rawSettingsSource = {};
    refs.settingsRawEditor.value = "";
    syncQuickAuthEditors({});
  }
  refs.settingsRawStatus.textContent = includeSecrets
    ? "正在安全读取完整 settings.json…"
    : "正在读取 settings.json（敏感值隐藏）…";
  try {
    const query = new URLSearchParams({
      include_secrets: String(includeSecrets),
    });
    const payload = await fetchJson(`/ui/api/settings/raw?${query.toString()}`, {
      method: "GET",
      headers: headerOptions(false),
    });
    if (request !== rawSettingsRequest || request.token !== state.token) return;
    state.rawSettingsSecretsIncluded = Boolean(payload?.secrets_included);
    try {
      const parsed = JSON.parse(String(payload?.text || "{}"));
      state.rawSettingsSource = cloneSettingsObject(parsed);
      rawSettingsLoaded = true;
      refs.settingsRawSaveBtn.disabled = false;
      refs.settingsAuthSaveBtn.disabled = false;
      syncQuickAuthEditors(parsed);
      renderRawSettingsSource();
    } catch (error) {
      state.rawSettingsSource = {};
      refs.settingsRawEditor.value = String(payload?.text || "");
      syncQuickAuthEditors(state.settingsData);
      updateRawEditorMeta();
      throw new Error(`配置解析失败: ${error.message}`);
    }
    refs.settingsRawStatus.textContent = `${
      state.rawSettingsSecretsIncluded ? "已加载完整原文（含敏感值）" : "已加载安全原文（敏感值隐藏）"
    } · ${payload?.updated_at || ""}`;
    setApiStatus("就绪", "ok");
  } catch (error) {
    if (request !== rawSettingsRequest || request.token !== state.token) return;
    refs.settingsRawStatus.textContent = `读取失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function stringifySettingValue(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    return JSON.stringify(value, null, 2);
  }
  return "";
}

function cloneSettingsObject(value) {
  if (!value || typeof value !== "object") {
    return {};
  }
  return JSON.parse(JSON.stringify(value));
}

function syncQuickAuthEditors(settings = state.settingsData) {
  const next = settings && typeof settings === "object" ? settings : {};
  const syncSecretField = (element, value) => {
    const normalized = stringifySettingValue(value);
    const hidden = normalized === REDACTED_SENTINEL || normalized.includes(REDACTED_SENTINEL);
    element.value = hidden ? "" : normalized;
    element.dataset.secretConfigured = String(hidden || Boolean(normalized));
    element.placeholder = hidden ? "已配置（敏感值隐藏；留空将保留）" : element.dataset.defaultPlaceholder || "";
  };
  for (const element of [
    refs.settingsAuthCookieDouyin,
    refs.settingsAuthCookieTikTok,
    refs.settingsAuthTikTokDeviceId,
    refs.settingsAuthTikTokUserAgent,
  ]) {
    if (!element.dataset.defaultPlaceholder) {
      element.dataset.defaultPlaceholder = element.placeholder || "";
    }
  }
  syncSecretField(refs.settingsAuthCookieDouyin, next.cookie);
  syncSecretField(refs.settingsAuthCookieTikTok, next.cookie_tiktok);
  syncSecretField(refs.settingsAuthTikTokDeviceId, next?.browser_info_tiktok?.device_id);
  syncSecretField(refs.settingsAuthTikTokUserAgent, next?.browser_info_tiktok?.["User-Agent"]);
  refs.settingsAuthStatus.textContent = state.rawSettingsSecretsIncluded
    ? "已载入当前登录信息；敏感值正在明文显示"
    : "已配置的敏感值保持隐藏；留空保存不会覆盖";
}

function resolveSettingsEditorBase() {
  const rawText = String(refs.settingsRawEditor.value || "").trim();
  if (rawText) {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  }
  return cloneSettingsObject(state.settingsData);
}

function applyQuickAuthEditorsToSettings(base) {
  const next = cloneSettingsObject(base);
  const cookieDouyin = refs.settingsAuthCookieDouyin.value.trim();
  const cookieTikTok = refs.settingsAuthCookieTikTok.value.trim();
  if (cookieDouyin) {
    next.cookie = cookieDouyin;
  }
  if (cookieTikTok) {
    next.cookie_tiktok = cookieTikTok;
  }
  const browserInfoTikTok =
    next.browser_info_tiktok && typeof next.browser_info_tiktok === "object"
      ? cloneSettingsObject(next.browser_info_tiktok)
      : {};
  const deviceId = refs.settingsAuthTikTokDeviceId.value.trim();
  const userAgent = refs.settingsAuthTikTokUserAgent.value.trim();
  if (deviceId) {
    browserInfoTikTok.device_id = deviceId;
  }
  if (userAgent) {
    browserInfoTikTok["User-Agent"] = userAgent;
  }
  if (Object.keys(browserInfoTikTok).length) {
    next.browser_info_tiktok = browserInfoTikTok;
  }
  return next;
}

function applyQuickAuthEditorsToRaw() {
  refs.settingsAuthStatus.textContent = "正在写入原文编辑器…";
  try {
    const next = applyQuickAuthEditorsToSettings(resolveSettingsEditorBase());
    refs.settingsRawEditor.value = JSON.stringify(next, null, 2);
    updateRawEditorMeta();
    refs.settingsAuthStatus.textContent = "已写入原文编辑器，可继续检查后保存";
    refs.settingsRawStatus.textContent = "快捷登录信息已同步到原文编辑器";
  } catch (error) {
    refs.settingsAuthStatus.textContent = `写入失败: ${error.message}`;
  }
}

async function saveQuickAuthSettings() {
  refs.settingsAuthStatus.textContent = "正在保存登录信息…";
  try {
    const next = applyQuickAuthEditorsToSettings(resolveSettingsEditorBase());
    refs.settingsRawEditor.value = JSON.stringify(next, null, 2);
    updateRawEditorMeta();
    const payload = await fetchJson("/ui/api/settings/raw", {
      method: "PUT",
      headers: headerOptions(true),
      body: JSON.stringify({
        text: refs.settingsRawEditor.value,
      }),
    });
    refs.settingsAuthStatus.textContent = payload?.message || "登录信息保存成功";
    refs.settingsRawStatus.textContent = payload?.message || "登录信息保存成功";
    if (payload?.settings) {
      mapSettingsToForm(payload.settings);
    } else {
      await loadSettings();
    }
    setApiStatus("就绪", "ok");
  } catch (error) {
    refs.settingsAuthStatus.textContent = `保存失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function formatRawSettings() {
  try {
    const parsed = JSON.parse(refs.settingsRawEditor.value || "{}");
    refs.settingsRawEditor.value = JSON.stringify(parsed, null, 2);
    updateRawEditorMeta();
    refs.settingsRawStatus.textContent = "JSON 格式化完成";
  } catch (error) {
    refs.settingsRawStatus.textContent = `格式化失败: ${error.message}`;
  }
}

async function saveRawSettings() {
  refs.settingsRawStatus.textContent = "正在保存 settings.json 原文…";
  try {
    const text = refs.settingsRawEditor.value || "{}";
    const payload = await fetchJson("/ui/api/settings/raw", {
      method: "PUT",
      headers: headerOptions(true),
      body: JSON.stringify({ text }),
    });
    refs.settingsRawStatus.textContent = payload?.message || "保存成功";
    if (payload?.settings) {
      mapSettingsToForm(payload.settings);
    } else {
      await loadSettings();
    }
    state.rawSettingsSource = cloneSettingsObject({
      ...state.rawSettingsSource,
      ...JSON.parse(text),
    });
    updateRawEditorMeta();
    setApiStatus("就绪", "ok");
  } catch (error) {
    refs.settingsRawStatus.textContent = `保存失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function searchRawSettings() {
  const query = String(refs.settingsRawSearch?.value || "");
  if (!query) {
    refs.settingsRawSearch?.focus();
    return;
  }
  const text = refs.settingsRawEditor.value || "";
  const startAt = Number(refs.settingsRawEditor.dataset.searchIndex || 0);
  let index = text.toLowerCase().indexOf(query.toLowerCase(), startAt);
  if (index < 0 && startAt > 0) {
    index = text.toLowerCase().indexOf(query.toLowerCase());
  }
  if (index < 0) {
    refs.settingsRawStatus.textContent = `未找到：${query}`;
    return;
  }
  refs.settingsRawEditor.focus();
  refs.settingsRawEditor.setSelectionRange(index, index + query.length);
  refs.settingsRawEditor.dataset.searchIndex = String(index + query.length);
  const line = text.slice(0, index).split("\n").length;
  const lineHeight = Number.parseFloat(getComputedStyle(refs.settingsRawEditor).lineHeight) || 20;
  refs.settingsRawEditor.scrollTop = Math.max(0, (line - 3) * lineHeight);
  refs.settingsRawStatus.textContent = `已定位到第 ${line} 行`;
}

function toggleRawEditorWrap() {
  const wrapped = refs.settingsRawEditor.wrap === "soft";
  refs.settingsRawEditor.wrap = wrapped ? "off" : "soft";
  refs.settingsRawWrapBtn.setAttribute("aria-pressed", String(!wrapped));
  refs.settingsRawWrapBtn.textContent = wrapped ? "自动换行" : "取消换行";
}

function normalizeEntries(payload) {
  if (!payload) {
    return { entries: [], currentPath: "", parentPath: "", total: 0 };
  }
  if (Array.isArray(payload)) {
    return {
      entries: payload,
      currentPath: state.currentPath,
      parentPath: parentPath(state.currentPath),
      total: payload.length,
    };
  }
  return {
    entries: payload.entries || payload.items || payload.data || [],
    currentPath: payload.current_path ?? payload.path ?? state.currentPath,
    parentPath: payload.parent ?? parentPath(payload.current_path ?? payload.path ?? state.currentPath),
    total:
      payload.total ??
      payload.count ??
      (payload.entries || payload.items || payload.data || []).length,
    page: Number(payload.page || 1),
    pageSize: Number(payload.page_size || state.filePageSize),
    pages: Number(payload.pages || 1),
  };
}

function isDirectoryEntry(entry) {
  return Boolean(entry?.is_dir || entry?.kind === "dir");
}

function iconForEntry(entry) {
  if (isDirectoryEntry(entry)) {
    return "folder";
  }
  if (entry.kind === "image") {
    return "file-image";
  }
  if (entry.kind === "video") {
    return "file-video";
  }
  if (entry.kind === "audio") {
    return "file-audio";
  }
  if (entry.kind === "text") {
    return "file-text";
  }
  return "file";
}

function kindLabel(entry) {
  const labels = {
    dir: "文件夹",
    image: "图片",
    video: "视频",
    audio: "音频",
    text: "文本",
    file: "文件",
  };
  const kind = isDirectoryEntry(entry) ? "dir" : entry?.kind || "file";
  return labels[kind] || "文件";
}

function formatFileSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) {
    return "—";
  }
  if (size < 1024) {
    return `${size} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let normalized = size / 1024;
  let unit = units[0];
  for (const nextUnit of units.slice(1)) {
    if (normalized < 1024) {
      break;
    }
    normalized /= 1024;
    unit = nextUnit;
  }
  return `${normalized >= 10 ? normalized.toFixed(1) : normalized.toFixed(2)} ${unit}`;
}

function formatFileDate(value) {
  if (!value) {
    return "—";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return String(value);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

function fileAccessUrl(path) {
  return `/ui/api/file?scope=${encodeURIComponent(state.currentScope)}&path=${encodeURIComponent(
    path || "",
  )}`;
}

function fileLightboxEntries() {
  return filteredFileEntries().filter(
    (entry) =>
      !isDirectoryEntry(entry) &&
      (entry.kind === "image" || entry.kind === "video"),
  );
}

function stopFileLightboxMedia() {
  const video = refs.fileLightboxStage?.querySelector("video");
  if (video instanceof HTMLVideoElement) {
    video.pause();
  }
}

function renderFileLightbox() {
  const entries = fileLightboxEntries();
  const entry = entries[state.fileLightboxIndex];
  if (!entry || !refs.fileLightboxStage) {
    closeFileLightbox();
    return;
  }

  stopFileLightboxMedia();
  refs.fileLightboxStage.innerHTML = "";
  refs.fileLightboxTitle.textContent = entry.name || entry.path || "媒体预览";
  refs.fileLightboxMeta.textContent = [
    kindLabel(entry),
    formatFileSize(entry.size),
    formatFileDate(entry.modified_at),
  ].join(" · ");
  refs.fileLightboxPosition.textContent = `${state.fileLightboxIndex + 1} / ${entries.length}`;
  refs.fileLightboxOpenLink.href = fileAccessUrl(entry.path);
  refs.fileLightboxOpenLink.removeAttribute("aria-disabled");
  refs.fileLightboxPrevBtn.disabled = state.fileLightboxIndex <= 0;
  refs.fileLightboxNextBtn.disabled = state.fileLightboxIndex >= entries.length - 1;

  const fileUrl = fileAccessUrl(entry.path);
  if (entry.kind === "image") {
    const image = document.createElement("img");
    image.src = fileUrl;
    image.alt = entry.name || "放大图片";
    image.decoding = "async";
    refs.fileLightboxStage.appendChild(image);
  } else {
    const video = document.createElement("video");
    video.poster = `${fileUrl}&thumbnail=true`;
    video.src = fileUrl;
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.setAttribute("aria-label", entry.name || "放大视频");
    refs.fileLightboxStage.appendChild(video);
  }
}

function openFileLightbox(entry, restoreFocus = document.activeElement) {
  if (!entry || !["image", "video"].includes(entry.kind)) {
    return;
  }
  const entries = fileLightboxEntries();
  const index = entries.findIndex((item) => item.path === entry.path);
  if (index < 0) {
    return;
  }
  state.fileLightboxIndex = index;
  state.fileLightboxRestoreFocus =
    restoreFocus instanceof HTMLElement ? restoreFocus : null;
  renderFileLightbox();
  if (!refs.fileLightbox.open) {
    refs.fileLightbox.showModal();
  }
  refs.fileLightboxCloseBtn.focus();
}

function closeFileLightbox({ restoreFocus = true } = {}) {
  stopFileLightboxMedia();
  if (refs.fileLightbox?.open) {
    refs.fileLightbox.close();
  }
  const focusTarget = state.fileLightboxRestoreFocus;
  state.fileLightboxIndex = -1;
  state.fileLightboxRestoreFocus = null;
  if (restoreFocus && focusTarget?.isConnected) {
    focusTarget.focus();
  }
}

function moveFileLightbox(direction) {
  const entries = fileLightboxEntries();
  const nextIndex = Math.max(
    0,
    Math.min(entries.length - 1, state.fileLightboxIndex + direction),
  );
  if (nextIndex === state.fileLightboxIndex) {
    return;
  }
  state.fileLightboxIndex = nextIndex;
  renderFileLightbox();
}

function updateFileMasonryLayout() {
  state.fileMasonryFrame = 0;
  if (!refs.filesList || !refs.filesList.classList.contains("file-masonry")) {
    return;
  }
  const listStyle = window.getComputedStyle(refs.filesList);
  if (listStyle.display !== "grid") {
    return;
  }
  const rowHeight = Number.parseFloat(listStyle.gridAutoRows) || 8;
  const rowGap = Number.parseFloat(listStyle.rowGap) || 10;
  const cards = Array.from(refs.filesList.querySelectorAll(".file-card"));
  for (const card of cards) {
    card.style.gridRowEnd = "auto";
  }
  const heights = cards.map((card) => card.getBoundingClientRect().height);
  cards.forEach((card, index) => {
    const span = Math.max(
      1,
      Math.ceil((heights[index] + rowGap) / (rowHeight + rowGap)),
    );
    card.style.gridRowEnd = `span ${span}`;
  });
}

function scheduleFileMasonryLayout() {
  if (state.fileMasonryFrame) {
    window.cancelAnimationFrame(state.fileMasonryFrame);
  }
  state.fileMasonryFrame = window.requestAnimationFrame(updateFileMasonryLayout);
}

function observeFileMasonryCards() {
  state.fileMasonryObserver?.disconnect();
  state.fileMasonryObserver = null;
  const cards = refs.filesList?.querySelectorAll(".file-card") || [];
  if ("ResizeObserver" in window) {
    state.fileMasonryObserver = new ResizeObserver(() => {
      scheduleFileMasonryLayout();
    });
    cards.forEach((card) => state.fileMasonryObserver.observe(card));
  }
  scheduleFileMasonryLayout();
}

function filteredFileEntries() {
  return state.fileEntries || [];
}

function renderFiles() {
  const entries = filteredFileEntries();
  state.fileMasonryObserver?.disconnect();
  state.fileMasonryObserver = null;
  refs.filesList.innerHTML = "";
  const selectedIsVisible = entries.some((entry) => entry.path === state.selectedFilePath);
  if (!selectedIsVisible) {
    state.selectedFilePath = "";
  }
  if (!entries.length) {
    const tip = state.fileSearch.trim() ? "无匹配文件" : "目录为空";
    const empty = document.createElement("div");
    empty.className = "file-list-empty";
    empty.setAttribute("role", "status");
    const heading = document.createElement("strong");
    heading.textContent = tip;
    const copy = document.createElement("span");
    copy.textContent = state.fileSearch.trim()
      ? "尝试缩短关键词，或清除筛选。"
      : "这个目录目前没有可显示的文件。";
    empty.appendChild(heading);
    empty.appendChild(copy);
    refs.filesList.appendChild(empty);
    if (state.focusFilesAfterLoad) {
      state.focusFilesAfterLoad = false;
      refs.filesList.focus();
    }
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const [entryIndex, entry] of entries.entries()) {
    const card = document.createElement("article");
    card.className = `file-card file-card-${isDirectoryEntry(entry) ? "folder" : entry.kind || "file"}`;
    card.dataset.path = entry.path || "";
    card.setAttribute("role", "listitem");
    card.setAttribute("aria-selected", "false");
    card.setAttribute(
      "aria-label",
      `${kindLabel(entry)} ${entry.name || entry.path || "(未命名)"}`,
    );
    card.tabIndex = entryIndex === 0 ? 0 : -1;
    card.title = isDirectoryEntry(entry)
      ? "打开文件夹"
      : ["image", "video"].includes(entry.kind)
        ? "放大预览"
        : "新标签打开";
    if (entry.kind === "image" || entry.kind === "video") {
      card.setAttribute("aria-haspopup", "dialog");
    }

    const media = document.createElement("div");
    media.className = "file-card-media";
    if (entry.kind === "image") {
      const image = document.createElement("img");
      image.src = fileAccessUrl(entry.path);
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.addEventListener("load", scheduleFileMasonryLayout, { once: true });
      media.appendChild(image);
    } else if (entry.kind === "video") {
      const video = document.createElement("video");
      video.poster = `${fileAccessUrl(entry.path)}&thumbnail=true`;
      video.src = fileAccessUrl(entry.path);
      video.muted = true;
      video.preload = "metadata";
      video.playsInline = true;
      video.setAttribute("aria-hidden", "true");
      video.addEventListener("loadedmetadata", scheduleFileMasonryLayout, {
        once: true,
      });
      media.appendChild(video);
      const play = document.createElement("span");
      play.className = "file-card-play";
      play.innerHTML = '<i data-lucide="play"></i>';
      media.appendChild(play);
    } else {
      const icon = document.createElement("span");
      icon.className = "file-card-icon";
      icon.innerHTML = `<i data-lucide="${iconForEntry(entry)}"></i>`;
      media.appendChild(icon);
    }

    const details = document.createElement("div");
    details.className = "file-card-details";
    const name = document.createElement("strong");
    name.className = "file-card-name";
    name.textContent = entry.name || entry.path || "(未命名)";
    const meta = document.createElement("span");
    meta.className = "file-card-meta";
    meta.textContent = [
      kindLabel(entry),
      isDirectoryEntry(entry) ? "点击进入" : formatFileSize(entry.size),
      formatFileDate(entry.modified_at),
    ].join(" · ");
    details.appendChild(name);
    details.appendChild(meta);
    card.appendChild(media);
    card.appendChild(details);

    const selectCard = () => {
      for (const candidate of refs.filesList.querySelectorAll(".file-card")) {
        candidate.classList.remove("active");
        candidate.setAttribute("aria-selected", "false");
        candidate.tabIndex = candidate === card ? 0 : -1;
      }
      card.classList.add("active");
      card.setAttribute("aria-selected", "true");
      state.selectedFilePath = entry.path || "";
      updateFilesAccountContext();
    };

    const activateCard = (focusAfterLoad = false) => {
      if (isDirectoryEntry(entry)) {
        navigateToFilePath(entry.path || "", { focusAfterLoad });
        return;
      }
      selectCard();
      if (entry.kind === "image" || entry.kind === "video") {
        openFileLightbox(entry, card);
        return;
      }
      window.open(fileAccessUrl(entry.path), "_blank", "noopener,noreferrer");
    };

    card.addEventListener("click", () => activateCard(false));
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        activateCard(true);
        return;
      }
      if (event.key === " ") {
        event.preventDefault();
        activateCard(false);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        return;
      }
      event.preventDefault();
      const cards = Array.from(refs.filesList.querySelectorAll(".file-card"));
      const index = cards.indexOf(card);
      let nextIndex = index;
      if (event.key === "ArrowDown") {
        nextIndex = Math.min(cards.length - 1, index + 1);
      } else if (event.key === "ArrowUp") {
        nextIndex = Math.max(0, index - 1);
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = cards.length - 1;
      }
      const nextCard = cards[nextIndex];
      if (nextCard) {
        card.tabIndex = -1;
        nextCard.tabIndex = 0;
        nextCard.focus();
      }
    });

    fragment.appendChild(card);
  }
  refs.filesList.appendChild(fragment);
  refreshIcons(refs.filesList);
  observeFileMasonryCards();
  if (state.focusFilesAfterLoad) {
    state.focusFilesAfterLoad = false;
    refs.filesList.querySelector(".file-card")?.focus();
  }
}

function renderFileBreadcrumb() {
  if (!refs.filesBreadcrumb) {
    return;
  }
  refs.filesBreadcrumb.innerHTML = "";
  const rootLabel = state.currentScope === "download" ? "下载目录" : "项目目录";
  const segments = state.currentPath.split("/").filter(Boolean);
  const crumbs = [{ label: rootLabel, path: "" }];
  let accumulatedPath = "";
  for (const segment of segments) {
    accumulatedPath = accumulatedPath ? `${accumulatedPath}/${segment}` : segment;
    crumbs.push({ label: segment, path: accumulatedPath });
  }

  const fragment = document.createDocumentFragment();
  crumbs.forEach((crumb, index) => {
    if (index > 0) {
      const separator = document.createElement("span");
      separator.className = "file-breadcrumb-separator";
      separator.textContent = "/";
      separator.setAttribute("aria-hidden", "true");
      fragment.appendChild(separator);
    }
    const isCurrent = index === crumbs.length - 1;
    if (isCurrent) {
      const current = document.createElement("span");
      current.className = "file-breadcrumb-current";
      current.textContent = crumb.label;
      current.setAttribute("aria-current", "page");
      fragment.appendChild(current);
      return;
    }
    const button = document.createElement("button");
    button.className = "file-breadcrumb-button";
    button.type = "button";
    button.textContent = crumb.label;
    button.addEventListener("click", () => navigateToFilePath(crumb.path));
    fragment.appendChild(button);
  });
  refs.filesBreadcrumb.appendChild(fragment);
  refs.filesHomeBtn.disabled = !state.currentPath;
  refs.filesUpBtn.disabled = !state.currentPath;
}

function navigateToFilePath(path, { focusAfterLoad = false, keepSearch = false } = {}) {
  state.currentPath = String(path || "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  state.currentParentPath = parentPath(state.currentPath);
  state.selectedFilePath = "";
  state.filePage = 1;
  state.focusFilesAfterLoad = focusAfterLoad;
  refs.filesPath.value = state.currentPath;
  if (!keepSearch) {
    state.fileSearch = "";
    refs.filesSearch.value = "";
  }
  updateFilesAccountContext();
  renderFileBreadcrumb();
  return loadFiles();
}

function updateFilesAccountContext() {
  const context = state.fileAccountContext || {};
  const hasAccount = Boolean(context.url);
  const selected = state.fileEntries.find((item) => item.path === state.selectedFilePath);
  const fileLabel = selected?.name || selected?.path || "";
  const selectedHint = fileLabel ? ` · 已选文件: ${fileLabel}` : " · 未选择文件";
  if (refs.filesAccountTools) {
    refs.filesAccountTools.hidden = !hasAccount;
  }
  if (refs.filesAccountContext) {
    refs.filesAccountContext.textContent = hasAccount
      ? `账户上下文：${context.mark || "(未设置 mark)"} · ${context.url}${selectedHint}`
      : "账户上下文：未从看板选择账户";
  }
  const mediaSelected = Boolean(
    hasAccount &&
      selected &&
      !selected.is_dir &&
      (selected.kind === "image" || selected.kind === "video"),
  );
  const imageSelected = Boolean(
    hasAccount &&
      selected &&
      !selected.is_dir &&
      selected.kind === "image",
  );
  if (refs.filesPinProfileBtn) {
    refs.filesPinProfileBtn.disabled = !mediaSelected || state.currentScope !== "download";
  }
  if (refs.filesGenerateAvatarBtn) {
    refs.filesGenerateAvatarBtn.disabled = !mediaSelected;
  }
  if (refs.filesPinAvatarBtn) {
    refs.filesPinAvatarBtn.disabled = !imageSelected;
  }
}

function openBoardFolderInFiles(card) {
  const folderPath = card?.dataset?.folderPath || "";
  const url = card?.dataset?.url || "";
  if (!folderPath || !url) {
    setBoardStatus("当前卡片无目录或 URL，无法跳转文件浏览");
    return;
  }
  state.fileAccountContext = {
    platform: card.dataset.platform || state.accountBoard.platform,
    url,
    mark: card.dataset.mark || "",
  };
  state.currentScope = "download";
  refs.filesScope.value = "download";
  switchTab("files", { load: false });
  navigateToFilePath(folderPath);
}

function collectBoardCards() {
  return Array.from(refs.boardGrid?.querySelectorAll(".profile-card") || []);
}

function setBoardAvatarBatchBusy(busy) {
  state.boardAvatarBatchRunning = Boolean(busy);
  if (refs.boardAvatarPageBtn) {
    refs.boardAvatarPageBtn.disabled = state.boardAvatarBatchRunning;
  }
  if (refs.boardAvatarAllBtn) {
    refs.boardAvatarAllBtn.disabled = state.boardAvatarBatchRunning;
  }
}

async function generateBoardAvatarCurrentPage() {
  const urls = collectBoardCards()
    .filter((card) => !card.dataset.archived)
    .map((card) => card.dataset.url || "")
    .filter(Boolean);
  if (!urls.length) {
    setBoardStatus("当前页没有可处理的账号卡片");
    return;
  }
  await enqueueBoardAvatarBatch(urls, "当前页");
}

async function generateBoardAvatarAllUnpinned() {
  await enqueueBoardAvatarBatch([], "全部账户");
}

async function enqueueBoardAvatarBatch(urls = [], scopeLabel = "全部账户") {
  if (state.boardAvatarBatchRunning) {
    setBoardStatus("头像任务正在加入队列，请稍候");
    return;
  }
  setBoardAvatarBatchBusy(true);
  const platform = state.accountBoard.platform || "douyin";
  try {
    setBoardStatus(`正在创建${scopeLabel}头像任务…`);
    const payload = await fetchJson("/ui/api/accounts/board/avatar/batch", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform,
        urls,
        skip_existing: true,
        max_candidates: 12,
      }),
    });
    const taskId = payload?.task?.task_id || "";
    if (taskId) {
      state.selectedTaskId = taskId;
    }
    setBoardStatus(
      `${scopeLabel}头像任务已入队${taskId ? `（${taskId}）` : ""}：优先图片，无图片时抽取视频帧；可在任务中心暂停或继续`,
    );
    setApiStatus("就绪", "ok");
    await loadTaskList();
  } catch (error) {
    setBoardStatus(`创建头像任务失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  } finally {
    setBoardAvatarBatchBusy(false);
  }
}

async function pinFromFileBrowser() {
  const context = state.fileAccountContext || {};
  const selected = state.fileEntries.find((item) => item.path === state.selectedFilePath);
  if (!context.url) {
    setBoardStatus("请先从账户看板进入文件浏览");
    return;
  }
  if (!selected || selected.is_dir || (selected.kind !== "image" && selected.kind !== "video")) {
    setBoardStatus("请选择图片或视频文件后再执行 Profile Pin");
    return;
  }
  try {
    await fetchJson("/ui/api/accounts/board/pin", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform: context.platform || "douyin",
        url: context.url,
        path: selected.path,
      }),
    });
    setBoardStatus("已将当前文件设为该账号 Profile Pin");
    setApiStatus("就绪", "ok");
  } catch (error) {
    setBoardStatus(`Profile Pin 失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function generateAvatarFromFileBrowser() {
  const context = state.fileAccountContext || {};
  const selected = state.fileEntries.find((item) => item.path === state.selectedFilePath);
  if (!context.url) {
    setBoardStatus("请先从账户看板进入文件浏览");
    return;
  }
  if (!selected || selected.is_dir || (selected.kind !== "image" && selected.kind !== "video")) {
    setBoardStatus("请选择图片或视频文件后再执行头像生成");
    return;
  }
  setBoardStatus("正在基于当前文件生成人脸头像…");
  try {
    const payload = await fetchJson("/ui/api/accounts/board/avatar/generate", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform: context.platform || "douyin",
        url: context.url,
        scope: state.currentScope,
        path: selected.path,
      }),
    });
    const faces = payload?.details?.faces_detected || 0;
    setBoardStatus(`头像生成成功（识别 ${faces} 张人脸）`);
    setApiStatus("就绪", "ok");
  } catch (error) {
    setBoardStatus(`头像生成失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function pinAvatarFromFileBrowser() {
  const context = state.fileAccountContext || {};
  const selected = state.fileEntries.find((item) => item.path === state.selectedFilePath);
  if (!context.url) {
    setBoardStatus("请先从账户看板进入文件浏览");
    return;
  }
  if (!selected || selected.is_dir || selected.kind !== "image") {
    setBoardStatus("手动设头像仅支持图片文件");
    return;
  }
  try {
    await fetchJson("/ui/api/accounts/board/avatar/pin", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform: context.platform || "douyin",
        url: context.url,
        scope: state.currentScope,
        path: selected.path,
      }),
    });
    setBoardStatus("已将当前图片手动设为账号头像");
    setApiStatus("就绪", "ok");
  } catch (error) {
    setBoardStatus(`手动设头像失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function loadFileStats() {
  if (!refs.filesStats) {
    return;
  }
  refs.filesStats.textContent = "正在统计目录信息…";
  try {
    const query = new URLSearchParams({
      scope: state.currentScope,
      path: state.currentPath || "",
    });
    const payload = await fetchJson(`/ui/api/files/stats?${query.toString()}`, {
      method: "GET",
      headers: headerOptions(false),
    });
    refs.filesStats.textContent = `目录统计：文件 ${payload.files} · 图片 ${payload.images} · 视频 ${payload.videos} · 文件夹 ${payload.folders} · 占用 ${payload.size_human}`;
  } catch (error) {
    refs.filesStats.textContent = `统计失败: ${error.message}`;
  }
}

let fileRequestVersion = 0;

async function loadFiles() {
  const version = ++fileRequestVersion;
  refs.filesMeta.textContent = "正在加载目录…";
  renderFileBreadcrumb();
  try {
    const query = new URLSearchParams({
      scope: state.currentScope,
      path: state.currentPath || "",
      page: String(state.filePage),
      page_size: String(state.filePageSize),
      search: state.fileSearch.trim(),
    });
    const payload = await fetchJson(`/ui/api/files?${query.toString()}`, {
      method: "GET",
      headers: headerOptions(false),
    });
    if (version !== fileRequestVersion) return;
    const normalized = normalizeEntries(payload);
    state.fileEntries = normalized.entries || [];
    state.currentPath = normalized.currentPath || state.currentPath || "";
    state.currentParentPath = normalized.parentPath || parentPath(state.currentPath);
    state.filePage = normalized.page || 1;
    state.filePageSize = normalized.pageSize || state.filePageSize;
    state.filePages = normalized.pages || 1;
    state.fileTotal = normalized.total || 0;
    state.selectedFilePath = "";
    refs.filesPath.value = state.currentPath;
    renderFileBreadcrumb();
    renderFiles();
    updateFilesAccountContext();
    const start = state.fileTotal ? (state.filePage - 1) * state.filePageSize + 1 : 0;
    const end = state.fileTotal
      ? Math.min(state.fileTotal, start + state.fileEntries.length - 1)
      : 0;
    refs.filesMeta.textContent = state.fileSearch.trim()
      ? `“${state.fileSearch.trim()}” · ${start}–${end} / ${state.fileTotal} 项`
      : `${start}–${end} / ${state.fileTotal} 个项目`;
    refs.filesPageMeta.textContent = `第 ${state.filePage} / ${state.filePages} 页`;
    renderPageNumbers(refs.filesPageNumbers, state.filePage, state.filePages, (page) => {
      state.filePage = page;
      loadFiles();
    });
    refs.filesPageSize.value = String(state.filePageSize);
    if (refs.filesStats.textContent.includes("统计信息待加载")) {
      refs.filesStats.textContent = "目录统计按需加载，避免扫描大型下载目录";
    }
    setApiStatus("就绪", "ok");
  } catch (error) {
    if (version !== fileRequestVersion) return;
    state.fileEntries = [];
    state.selectedFilePath = "";
    refs.filesList.innerHTML = "";
    refs.filesMeta.textContent = `加载失败: ${error.message}`;
    refs.filesPageMeta.textContent = "第 1 / 1 页";
    refs.filesPageNumbers.replaceChildren();
    renderFileBreadcrumb();
    if (refs.filesStats) {
      refs.filesStats.textContent = "统计信息待加载…";
    }
    updateFilesAccountContext();
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function parentPath(path) {
  if (!path) {
    return "";
  }
  const items = path.split("/").filter(Boolean);
  items.pop();
  return items.join("/");
}

function boardAssetUrl(path, scope = "download") {
  return `/ui/api/file?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(path || "")}`;
}

const boardPreviewMetadata = new WeakMap();

function appendBoardMediaThumbnail(container, src, priority = "", dimensions) {
  const image = document.createElement("img");
  image.alt = "";
  image.loading = priority ? "eager" : "lazy";
  if (priority === "high") image.setAttribute("fetchpriority", "high");
  image.decoding = "async";
  image.addEventListener("error", () => {
    const message = document.createElement("span");
    message.className = "profile-empty";
    message.textContent = "预览不可用";
    image.replaceWith(message);
  }, { once: true });
  if (dimensions?.width > 0 && dimensions.height > 0) {
    image.width = dimensions.width;
    image.height = dimensions.height;
    setMediaRatio(container, dimensions.width, dimensions.height);
  } else {
    syncNaturalMediaRatio(image, container);
  }
  container.appendChild(image);
  image.src = src;
}

function persistAccountBoardState() {
  try {
    localStorage.setItem(
      BOARD_STATE_STORAGE_KEY,
      JSON.stringify({
        platform: state.accountBoard.platform,
        page: state.accountBoard.page,
        pageSize: state.accountBoard.pageSize,
        columns: state.accountBoard.columns,
        viewMode: state.accountBoard.viewMode,
        refreshKind: state.accountBoard.refreshKind,
        search: state.accountBoard.search,
        status: state.accountBoard.status,
        sort: state.accountBoard.sort,
        scrollY: Math.max(0, Math.round(window.scrollY || 0)),
      }),
    );
  } catch {}
}

function restoreAccountBoardState() {
  try {
    const saved = JSON.parse(localStorage.getItem(BOARD_STATE_STORAGE_KEY) || "null");
    if (!saved || typeof saved !== "object") {
      return;
    }
    if (["douyin", "tiktok"].includes(saved.platform)) {
      state.accountBoard.platform = saved.platform;
    }
    state.accountBoard.page = Math.max(1, Number(saved.page || 1));
    if ([12, 18, 24, 36].includes(Number(saved.pageSize))) {
      state.accountBoard.pageSize = Number(saved.pageSize);
    }
    state.accountBoard.columns = Math.max(1, Math.min(12, Number(saved.columns || 4)));
    if (["avatar", "media", "immersive"].includes(saved.viewMode)) {
      state.accountBoard.viewMode = saved.viewMode;
    }
    if (["auto", "video", "image"].includes(saved.refreshKind)) {
      state.accountBoard.refreshKind = saved.refreshKind;
    }
    state.accountBoard.search = String(saved.search || "").slice(0, 500);
    state.accountBoard.status = String(saved.status || "all");
    state.accountBoard.sort = String(saved.sort || "configured");
    state.accountBoard.restoreScrollY = Math.max(0, Number(saved.scrollY || 0));
  } catch {}
}

function legacyBoardPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(BOARD_STATE_STORAGE_KEY) || "{}");
    const mode = localStorage.getItem(BOARD_VIEW_MODE_STORAGE_KEY);
    const columns = localStorage.getItem(BOARD_COLUMNS_STORAGE_KEY);
    if (mode) saved.viewMode = mode;
    if (columns) saved.columns = Number(columns);
    return Object.fromEntries(boardPreferenceKeys.filter((key) => saved[key] !== undefined)
      .map((key) => [key, saved[key]]));
  } catch { return {}; }
}

const boardPreferences = createBoardPreferences((preferences) => {
  let changed = false;
  for (const key of boardPreferenceKeys) {
    if (preferences[key] !== undefined && state.accountBoard[key] !== preferences[key]) {
      state.accountBoard[key] = preferences[key];
      changed = true;
    }
  }
  if (!changed) return;
  refs.boardViewMode.value = state.accountBoard.viewMode;
  refs.boardPageSize.value = String(state.accountBoard.pageSize);
  refs.boardRefreshKind.value = state.accountBoard.refreshKind;
  refs.boardPlatform.value = state.accountBoard.platform;
  refs.boardStatusFilter.value = state.accountBoard.status;
  refs.boardSort.value = state.accountBoard.sort;
  state.accountBoard.page = 1;
  state.accountBoard.restoreScrollY = null;
  state.accountBoardDirty = true;
  applyBoardColumns(true);
  try { localStorage.setItem(BOARD_VIEW_MODE_STORAGE_KEY, state.accountBoard.viewMode); } catch {}
  persistAccountBoardState();
}, legacyBoardPreferences());

function saveBoardPreference(key) {
  persistAccountBoardState();
  boardPreferences.save(key);
}

function jumpToValidatedPage(input, pages, onValid, onInvalid) {
  const requested = Number(input?.value || 0);
  if (!Number.isInteger(requested) || requested < 1 || requested > pages) {
    onInvalid?.(`请输入 1 到 ${pages} 之间的页码`);
    input?.focus();
    return;
  }
  onValid(requested);
}

function setMediaRatio(container, width, height) {
  container.style.setProperty("--media-aspect", `${width} / ${height}`);
  container.dataset.orientation =
    width > height ? "landscape" : width < height ? "portrait" : "square";
}

function syncNaturalMediaRatio(element, container) {
  if (!element || !container) {
    return;
  }
  const isVideo = element instanceof HTMLVideoElement;
  const update = () => {
    const width = Number(isVideo ? element.videoWidth : element.naturalWidth);
    const height = Number(isVideo ? element.videoHeight : element.naturalHeight);
    if (!(width > 0 && height > 0)) {
      return false;
    }
    setMediaRatio(container, width, height);
    return true;
  };
  if (!update()) {
    element.addEventListener(isVideo ? "loadedmetadata" : "load", () => {
      if (element.parentElement === container) update();
    }, { once: true });
  }
}

function safeExternalHttpUrl(value) {
  const input = String(value || "").trim();
  if (!input) {
    return "";
  }
  try {
    const parsed = new URL(input);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function conciseAccountUrl(value) {
  try {
    const parsed = new URL(value);
    const path = parsed.pathname.replace(/\/$/, "");
    return `${parsed.host}${path}`;
  } catch {
    return String(value || "").trim();
  }
}

function boardColumnsCap() {
  const compactMode = state.accountBoard.viewMode !== "media";
  const viewportWidth = window.innerWidth || 1280;
  const boardWidth =
    refs.boardGrid?.clientWidth ||
    document.getElementById("panel-profiles")?.clientWidth ||
    viewportWidth;
  const gap = compactMode ? 8 : 10;
  const minimumCardWidth = compactMode ? 156 : 248;
  const widthCap = Math.max(
    1,
    Math.floor((boardWidth + gap) / (minimumCardWidth + gap)),
  );
  if (viewportWidth <= 460) {
    return compactMode ? Math.min(2, widthCap) : 1;
  }
  if (viewportWidth <= 700) {
    return compactMode ? Math.min(3, widthCap) : Math.min(2, widthCap);
  }
  return Math.min(compactMode ? 10 : 6, widthCap);
}

let boardMasonryObserver;

function layoutBoardMasonry() {
  const board = refs.boardGrid;
  if (typeof ResizeObserver !== "function") return;

  const cards = Array.from(board.querySelectorAll(":scope > .profile-card"));
  if (!cards.length) return;
  const styles = getComputedStyle(board);
  const rowSize = parseFloat(styles.getPropertyValue("--board-masonry-unit"));
  const gap = parseFloat(styles.getPropertyValue("--board-masonry-gap"));
  const setSpan = (card, height) => {
    if (!height) return;
    const span = String(Math.max(1, Math.ceil((height + gap) / rowSize)));
    if (card.style.getPropertyValue("--board-rows") !== span) {
      card.style.setProperty("--board-rows", span);
    }
  };

  const heights = cards.map((card) => card.getBoundingClientRect().height);
  cards.forEach((card, index) => setSpan(card, heights[index]));
  board.classList.add("profile-board-masonry");
  // Single-column spans let Grid pack by height while keeping account and tab order.
  boardMasonryObserver = new ResizeObserver((entries) => {
    for (const { target, borderBoxSize } of entries) {
      setSpan(target, borderBoxSize?.[0]?.blockSize ?? target.offsetHeight);
    }
  });
  cards.forEach((card) => boardMasonryObserver.observe(card, { box: "border-box" }));
}

function applyBoardColumns(persist = true) {
  const cap = boardColumnsCap();
  const inputColumns = Number(state.accountBoard.columns || 4);
  const next = Math.max(1, Math.min(inputColumns, cap));
  if (refs.boardDensity) {
    refs.boardDensity.max = String(cap);
    refs.boardDensity.value = String(next);
  }
  refs.boardDensity?.setAttribute("aria-valuetext", `${next} 列`);
  if (refs.boardGrid) {
    refs.boardGrid.style.setProperty("--board-columns", String(next));
    refs.boardGrid.classList.toggle("profile-board-immersive", state.accountBoard.viewMode === "immersive");
    refs.boardGrid.classList.toggle("profile-board-compact", state.accountBoard.viewMode === "avatar");
    refs.boardGrid.classList.toggle(
      "profile-board-ultra",
      state.accountBoard.viewMode === "avatar" && next >= 8,
    );
  }
  if (persist) {
    try {
      localStorage.setItem(BOARD_COLUMNS_STORAGE_KEY, String(inputColumns));
    } catch {}
  }
}

function updateBoardMeta() {
  const filtered = state.accountBoard.total;
  const all = state.accountBoard.unfilteredTotal;
  const countText =
    filtered === all ? `共 ${filtered} 账号` : `筛选 ${filtered} / 全部 ${all} 账号`;
  refs.boardMeta.textContent = `第 ${state.accountBoard.page} / ${state.accountBoard.pages} 页 · ${countText}`;
  refs.boardPageInput.value = String(state.accountBoard.page);
  refs.boardPageInput.max = String(state.accountBoard.pages);
}

function setBoardStatus(text) {
  refs.boardStatus.textContent = text;
}

function formatBoardDate(value) {
  const text = String(value || "").trim();
  if (!text) {
    return "暂无记录";
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    return text.replace("T", " ").slice(0, 19);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function selectedBoardPreview(card) {
  if (!card) {
    return {
      path: "",
      kind: "",
      scope: "download",
      pinned: false,
    };
  }
  const mediaPreview = {
    path: card.dataset.mediaPath || "",
    kind: card.dataset.mediaKind || "",
    scope: "download",
    pinned: card.dataset.pinned === "1",
  };
  const hasMedia = Boolean(mediaPreview.path && mediaPreview.kind);
  const avatarPreview = {
    path: card.dataset.avatarPath || "",
    kind: "image",
    scope: card.dataset.avatarScope || "project",
    pinned: true,
  };
  const hasAvatar = Boolean(avatarPreview.path);
  const forcedMode = String(card.dataset.previewMode || "").toLowerCase();
  if (forcedMode === "avatar" && hasAvatar) {
    return avatarPreview;
  }
  if (hasMedia) {
    return mediaPreview;
  }
  if (hasAvatar) {
    return {
      ...avatarPreview,
    };
  }
  return mediaPreview;
}

function renderBoardCardPreview(card, { reuseMedia = false } = {}) {
  const mediaWrap = card.querySelector(".profile-media-wrap");
  const galleryButtons = card.querySelectorAll('[data-action="board-open-gallery"]');
  const filesBtn = card.querySelector('[data-action="board-open-files"]');
  const pinBtn = card.querySelector('[data-action="board-pin-media"]');
  const refreshBtn = card.querySelector('[data-action="board-refresh-media"]');
  const refreshVideoBtn = card.querySelector('[data-action="board-refresh-video"]');
  const pinBadge = card.querySelector(".profile-pin-badge");
  const avatarBadge = card.querySelector(".profile-avatar-badge");
  const displayBadge = card.querySelector(".profile-display-badge");
  const avatarBtn = card.querySelector('[data-action="board-generate-avatar"]');
  const preview = selectedBoardPreview(card);

  if (pinBadge) {
    pinBadge.textContent = "已固定";
    pinBadge.hidden = card.dataset.pinned !== "1";
    pinBadge.classList.toggle("ok", card.dataset.pinned === "1");
  }
  if (avatarBadge) {
    avatarBadge.textContent = card.dataset.avatarPath ? "已设头像" : "未设置头像";
    avatarBadge.classList.toggle("ok", Boolean(card.dataset.avatarPath));
  }
  if (displayBadge) {
    const isPinnedProfile = card.dataset.pinned === "1";
    const compactMode = state.accountBoard.viewMode === "avatar";
    displayBadge.hidden = false;
    if (compactMode && !preview.path) {
      displayBadge.textContent = "无预览";
      displayBadge.classList.add("warn");
      displayBadge.classList.remove("ok");
    } else if (compactMode && isPinnedProfile) {
      displayBadge.textContent = "封面已固定";
      displayBadge.classList.add("ok");
      displayBadge.classList.remove("warn");
    } else if (compactMode) {
      displayBadge.hidden = true;
      displayBadge.classList.remove("ok", "warn");
    } else if (preview.path && preview.scope === "project") {
      displayBadge.textContent = "展示头像";
      displayBadge.classList.add("ok");
      displayBadge.classList.remove("warn");
    } else if (isPinnedProfile && card.dataset.mediaPath) {
      displayBadge.textContent = "固定媒体";
      displayBadge.classList.add("ok");
      displayBadge.classList.remove("warn");
    } else if (preview.path) {
      displayBadge.textContent = "媒体";
      displayBadge.classList.remove("ok", "warn");
    } else {
      displayBadge.textContent = "无预览";
      displayBadge.classList.add("warn");
      displayBadge.classList.remove("ok");
    }
  }
  if (pinBtn) {
    const label = pinBtn.querySelector("span");
    if (label) {
      label.textContent =
        card.dataset.pinned === "1" ? "媒体已固定" : "固定当前媒体";
    }
    pinBtn.disabled = !card.dataset.mediaPath || card.dataset.pinned === "1";
  }
  if (refreshBtn) {
    refreshBtn.disabled = !card.dataset.folderPath;
  }
  if (refreshVideoBtn) {
    refreshVideoBtn.disabled = !card.dataset.folderPath;
  }
  if (avatarBtn) {
    avatarBtn.disabled = !card.dataset.mediaPath;
  }
  for (const galleryBtn of galleryButtons) {
    // The gallery also provides account details and the platform homepage
    // when no media has been downloaded. Keep that entry point available.
    galleryBtn.disabled = !card.dataset.url;
  }
  if (filesBtn) {
    filesBtn.disabled = !card.dataset.folderPath;
  }
  if (!mediaWrap || reuseMedia) {
    return;
  }
  mediaWrap.innerHTML = "";
  mediaWrap.style.removeProperty("--media-aspect");
  mediaWrap.removeAttribute("data-orientation");
  mediaWrap.classList.remove("profile-media-wrap-image", "profile-media-wrap-video");
  if (!preview.path || !preview.kind) {
    const empty = document.createElement("div");
    empty.className = "profile-empty";
    if (card.dataset.folderPath) {
      empty.textContent = "目录存在，但未找到可预览媒体";
    } else if (card.dataset.hasWorkRecord === "1") {
      empty.textContent = "有作品记录，未找到对应的本地目录";
    } else if (card.dataset.lastStatus === "failed") {
      empty.textContent = "上次采集失败，暂无本地媒体目录";
    } else if (card.dataset.lastStatus === "never") {
      empty.textContent = "尚无采集记录，暂无本地媒体目录";
    } else {
      empty.textContent = "暂无可匹配的本地媒体目录";
    }
    mediaWrap.appendChild(empty);
    return;
  }
  mediaWrap.classList.add(`profile-media-wrap-${preview.kind}`);
  if (preview.kind === "image" || preview.kind === "video") {
    const hint = boardPreviewMetadata.get(card);
    const metadata = hint?.path === preview.path && hint.scope === preview.scope ? hint : null;
    const query = new URLSearchParams({
      path: preview.path,
      scope: preview.scope,
      v: metadata?.version || "",
    });
    if (preview.kind === "video" && Number(card.dataset.posterSecond) > 0) {
      query.set("second", card.dataset.posterSecond);
    }
    appendBoardMediaThumbnail(mediaWrap, `/ui/api/feed/thumb?${query}`, card.dataset.previewPriority, metadata);
    return;
  }
  const empty = document.createElement("div");
  empty.className = "profile-empty";
  empty.textContent = "媒体类型暂不支持预览";
  mediaWrap.appendChild(empty);
}

function setBoardCardMedia(card, mediaPath, mediaKind, pinned = false, second = 0, metadata) {
  if (metadata !== undefined) boardPreviewMetadata.set(card, metadata);
  card.dataset.posterSecond = String(second);
  card.dataset.mediaPath = mediaPath || "";
  card.dataset.mediaKind = mediaKind || "";
  card.dataset.pinned = pinned ? "1" : "0";
  renderBoardCardPreview(card);
}

function selectedAccountGalleryItem() {
  return state.accountGallery.items[state.accountGallery.selectedIndex] || null;
}

function accountGalleryPositionKey(platform = state.accountGallery.platform, url = state.accountGallery.url) {
  return `${platform}|${url}`;
}

function rememberAccountGalleryPosition() {
  const gallery = state.accountGallery;
  if (!gallery.url) {
    return;
  }
  gallery.positions[accountGalleryPositionKey()] = {
    kind: gallery.kind,
    page: gallery.page,
    pageSize: gallery.pageSize,
    selectedIndex: gallery.selectedIndex,
  };
}

function stopAccountGalleryMedia() {
  const video = refs.accountGalleryStage?.querySelector("video");
  if (video instanceof HTMLVideoElement) {
    video.pause();
  }
}

function setAccountGalleryLink(link, href) {
  if (!link) {
    return;
  }
  if (href) {
    link.href = href;
    link.removeAttribute("aria-disabled");
    link.tabIndex = 0;
    return;
  }
  link.removeAttribute("href");
  link.setAttribute("aria-disabled", "true");
  link.tabIndex = -1;
}

function setAccountGalleryEmpty(title, detail = "", stateName = "empty") {
  stopAccountGalleryMedia();
  refs.accountGalleryStage.innerHTML = "";
  const empty = document.createElement("div");
  empty.className = `account-gallery-empty account-gallery-empty-${stateName}`;
  const heading = document.createElement("strong");
  heading.textContent = title;
  empty.appendChild(heading);
  if (detail) {
    const copy = document.createElement("span");
    copy.textContent = detail;
    empty.appendChild(copy);
  }
  refs.accountGalleryStage.appendChild(empty);
}

function updateAccountGalleryControls() {
  const gallery = state.accountGallery;
  const item = selectedAccountGalleryItem();
  const selectedPosition = item
    ? (gallery.page - 1) * gallery.pageSize + gallery.selectedIndex + 1
    : 0;
  refs.accountGalleryCounts.textContent = gallery.loading
    ? "正在加载媒体…"
    : `图片 ${gallery.imageTotal} · 视频 ${gallery.videoTotal} · 当前筛选 ${gallery.total}${gallery.truncated ? ` · 已达到 ${gallery.indexLimit} 项索引上限` : ""}`;
  refs.accountGalleryPageMeta.textContent = `第 ${gallery.page} / ${gallery.pages} 页`;
  refs.accountGalleryPageInput.value = String(gallery.page);
  refs.accountGalleryPageInput.max = String(gallery.pages);
  renderPageNumbers(refs.accountGalleryPageNumbers, gallery.page, gallery.pages, (page) => {
    gallery.page = page;
    loadAccountGallery();
  }, gallery.loading);
  refs.accountGalleryMediaPrevBtn.disabled =
    gallery.loading || !item || (gallery.page <= 1 && gallery.selectedIndex <= 0);
  refs.accountGalleryMediaNextBtn.disabled =
    gallery.loading ||
    !item ||
    (gallery.page >= gallery.pages && gallery.selectedIndex >= gallery.items.length - 1);
  refs.accountGalleryReloadBtn.disabled = gallery.loading;
  refs.accountGalleryKind.disabled = gallery.loading;
  refs.accountGalleryPageSize.disabled = gallery.loading;
  refs.accountGalleryPinBtn.disabled = gallery.archived || gallery.loading || !item;
  refs.accountGallerySelectionName.textContent = item?.name || "尚未选择媒体";
  refs.accountGallerySelectionMeta.textContent = item
    ? `${kindLabel(item)} · ${formatFileSize(item.size)} · ${formatFileDate(item.modified_at)} · ${selectedPosition} / ${gallery.total}`
    : "—";
  setAccountGalleryLink(
    refs.accountGalleryOpenLink,
    item ? boardAssetUrl(item.path, "download") : "",
  );
}

function closeAccountGalleryLightbox() {
  stopAccountGalleryMedia();
  refs.accountGalleryStage.replaceChildren();
  refs.accountGalleryLightbox.close();
  refs.accountGalleryGrid.querySelector('[aria-current="true"]')?.focus();
}

function positionGalleryImage(image, scale, x, y) {
  const tx = Math.max((1 - scale) * image.clientWidth, Math.min(0, x));
  const ty = Math.max((1 - scale) * image.clientHeight, Math.min(0, y));
  image.style.transform = `matrix(${scale}, 0, 0, ${scale}, ${tx}, ${ty})`;
}

function enableGalleryImagePan(image) {
  let drag = null;
  image.draggable = false;
  image.addEventListener("pointerdown", (event) => {
    if (!image.style.transform || drag || event.button !== 0) return;
    image.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    image.classList.add("is-dragging");
  });
  image.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId || !image.style.transform) return;
    const matrix = new DOMMatrixReadOnly(image.style.transform);
    positionGalleryImage(image, matrix.a,
      matrix.e + event.clientX - drag.x, matrix.f + event.clientY - drag.y);
    drag.x = event.clientX;
    drag.y = event.clientY;
  });
  image.addEventListener("lostpointercapture", (event) => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    image.classList.remove("is-dragging");
  });
}

function renderAccountGalleryStage() {
  if (!refs.accountGalleryLightbox.open) {
    return;
  }
  const gallery = state.accountGallery;
  const item = selectedAccountGalleryItem();
  if (!item) {
    const title = gallery.folderFound ? "当前筛选没有媒体" : "未匹配到账户目录";
    const detail = gallery.folderFound
      ? "切换媒体类型或刷新后再试。"
      : "完成一次账户下载后，Gallery 会自动匹配该账户目录。";
    setAccountGalleryEmpty(title, detail);
    updateAccountGalleryControls();
    return;
  }

  stopAccountGalleryMedia();
  refs.accountGalleryStage.innerHTML = "";
  const mediaUrl = boardAssetUrl(item.path, "download");
  const mediaFrame = document.createElement("div");
  mediaFrame.className = `account-gallery-media-frame account-gallery-media-frame-${item.kind}`;
  if (item.kind === "image") {
    const image = document.createElement("img");
    image.src = mediaUrl;
    image.alt = `${gallery.mark || "账户媒体"} · ${item.name || "图片"}`;
    image.decoding = "async";
    enableGalleryImagePan(image);
    syncNaturalMediaRatio(image, mediaFrame);
    mediaFrame.appendChild(image);
    refs.accountGalleryStage.appendChild(mediaFrame);
  } else if (item.kind === "video") {
    const video = document.createElement("video");
    video.poster = `${mediaUrl}&thumbnail=true`;
    video.src = mediaUrl;
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.setAttribute("aria-label", item.name || "账户视频");
    syncNaturalMediaRatio(video, mediaFrame);
    mediaFrame.appendChild(video);
    refs.accountGalleryStage.appendChild(mediaFrame);
  } else {
    setAccountGalleryEmpty("暂不支持预览该媒体", item.name || "");
  }
  updateAccountGalleryControls();
}

function selectAccountGalleryItem(index, { focus = false } = {}) {
  const gallery = state.accountGallery;
  if (!gallery.items.length) {
    gallery.selectedIndex = -1;
    renderAccountGalleryStage();
    return;
  }
  gallery.selectedIndex = Math.max(0, Math.min(Number(index) || 0, gallery.items.length - 1));
  for (const [thumbIndex, thumb] of Array.from(
    refs.accountGalleryGrid.querySelectorAll(".account-gallery-thumb"),
  ).entries()) {
    const active = thumbIndex === gallery.selectedIndex;
    thumb.classList.toggle("active", active);
    if (active) {
      thumb.setAttribute("aria-current", "true");
    } else {
      thumb.removeAttribute("aria-current");
    }
    thumb.tabIndex = active ? 0 : -1;
    if (active && focus && !refs.accountGalleryLightbox.open) {
      thumb.focus();
      thumb.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  renderAccountGalleryStage();
}

function renderAccountGalleryGrid() {
  const gallery = state.accountGallery;
  refs.accountGalleryGrid.innerHTML = "";
  if (!gallery.items.length) {
    const empty = document.createElement("div");
    empty.className = "account-gallery-list-empty";
    empty.textContent = gallery.folderFound ? "此筛选暂无媒体" : "账户目录尚未建立";
    refs.accountGalleryGrid.appendChild(empty);
    renderAccountGalleryStage();
    return;
  }

  const fragment = document.createDocumentFragment();
  gallery.items.forEach((item, index) => {
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "account-gallery-thumb";
    thumb.setAttribute("aria-label", `${kindLabel(item)} ${item.name || "未命名媒体"}`);
    thumb.tabIndex = index === gallery.selectedIndex ? 0 : -1;
    if (index === gallery.selectedIndex) {
      thumb.classList.add("active");
      thumb.setAttribute("aria-current", "true");
    }

    const media = document.createElement("span");
    media.className = `account-gallery-thumb-media account-gallery-thumb-media-${item.kind}`;
    const src = boardAssetUrl(item.path, "download");
    appendBoardMediaThumbnail(media, item.kind === "video" ? src + "&thumbnail=true" : src);
    if (item.kind === "video") {
      const play = document.createElement("span");
      play.className = "account-gallery-thumb-play";
      play.innerHTML = '<i data-lucide="play"></i>';
      media.appendChild(play);
    }
    const label = document.createElement("span");
    label.className = "account-gallery-thumb-label";
    label.textContent = item.name || "未命名媒体";
    thumb.appendChild(media);
    thumb.appendChild(label);
    thumb.addEventListener("click", () => {
      refs.accountGalleryLightbox.showModal();
      selectAccountGalleryItem(index);
    });
    fragment.appendChild(thumb);
  });
  refs.accountGalleryGrid.appendChild(fragment);
  refreshIcons(refs.accountGalleryGrid);
  renderAccountGalleryStage();
}

async function loadAccountGallery({ selection = "first" } = {}) {
  const gallery = state.accountGallery;
  if (!gallery.url) {
    return;
  }
  const requestId = gallery.requestId + 1;
  gallery.requestId = requestId;
  gallery.loading = true;
  gallery.items = [];
  gallery.selectedIndex = -1;
  refs.accountGalleryGrid.innerHTML =
    '<div class="account-gallery-list-empty loading-state" role="status">正在建立账户媒体索引…</div>';
  setAccountGalleryEmpty("正在加载媒体", "账户较大时可能需要几秒钟。", "loading");
  updateAccountGalleryControls();
  try {
    const query = new URLSearchParams({
      platform: gallery.platform,
      url: gallery.url,
      page: String(gallery.page),
      page_size: String(gallery.pageSize),
      kind: gallery.kind,
    });
    const payload = await fetchJson(`/ui/api/accounts/board/gallery?${query.toString()}`, {
      method: "GET",
      headers: headerOptions(false),
    });
    if (requestId !== gallery.requestId) {
      return;
    }
    gallery.mark = payload.mark || gallery.mark;
    gallery.folderPath = payload.folder_path || "";
    gallery.folderFound = Boolean(payload.folder_found);
    gallery.page = Number(payload.page || 1);
    gallery.pageSize = Number(payload.page_size || gallery.pageSize);
    gallery.pages = Number(payload.pages || 1);
    gallery.total = Number(payload.total || 0);
    gallery.imageTotal = Number(payload.image_total || 0);
    gallery.videoTotal = Number(payload.video_total || 0);
    gallery.truncated = Boolean(payload.truncated);
    gallery.indexLimit = Number(payload.index_limit || 10000);
    gallery.items = Array.isArray(payload.items) ? payload.items : [];
    gallery.selectedIndex = gallery.items.length
      ? typeof selection === "number"
        ? Math.max(0, Math.min(gallery.items.length - 1, selection))
        : selection === "last"
          ? gallery.items.length - 1
          : 0
      : -1;
    rememberAccountGalleryPosition();
    refs.accountGalleryTitle.textContent = gallery.mark || "未设置 mark";
    refs.accountGalleryMeta.textContent = gallery.folderFound
      ? `${gallery.platform} · ${gallery.folderPath}`
      : `${gallery.platform} · 尚未匹配下载目录`;
    refs.accountGalleryKind.value = gallery.kind;
    refs.accountGalleryPageSize.value = String(gallery.pageSize);
    renderAccountGalleryGrid();
    setApiStatus("就绪", "ok");
  } catch (error) {
    if (requestId !== gallery.requestId) {
      return;
    }
    gallery.items = [];
    gallery.selectedIndex = -1;
    refs.accountGalleryGrid.innerHTML = "";
    const errorState = document.createElement("div");
    errorState.className = "account-gallery-list-empty error-state";
    errorState.setAttribute("role", "alert");
    errorState.textContent = `Gallery 加载失败：${error.message}`;
    refs.accountGalleryGrid.appendChild(errorState);
    setAccountGalleryEmpty("媒体加载失败", error.message, "error");
    setApiStatus(`异常: ${error.message}`, "error");
  } finally {
    if (requestId === gallery.requestId) {
      gallery.loading = false;
      updateAccountGalleryControls();
    }
  }
}

function openAccountGallery(card, restoreFocus = document.activeElement) {
  const url = card?.dataset?.url || "";
  if (!url) {
    setBoardStatus("当前卡片缺少账号 URL，无法打开 Gallery");
    return;
  }
  const gallery = state.accountGallery;
  gallery.platform = card.dataset.platform || state.accountBoard.platform;
  gallery.url = url;
  gallery.archived = Boolean(card.dataset.archived);
  gallery.mark = card.dataset.mark || "";
  gallery.folderPath = card.dataset.folderPath || "";
  gallery.folderFound = Boolean(gallery.folderPath);
  const savedPosition = gallery.positions[accountGalleryPositionKey(gallery.platform, url)] || {};
  gallery.kind = savedPosition.kind || refs.accountGalleryKind?.value || "all";
  gallery.page = Math.max(1, Number(savedPosition.page || 1));
  gallery.pageSize = Number(
    savedPosition.pageSize || refs.accountGalleryPageSize?.value || "24",
  );
  gallery.pages = 1;
  gallery.total = 0;
  gallery.imageTotal = 0;
  gallery.videoTotal = 0;
  gallery.truncated = false;
  gallery.items = [];
  gallery.selectedIndex = -1;
  gallery.restoreFocus = restoreFocus instanceof HTMLElement ? restoreFocus : null;
  refs.accountGalleryTitle.textContent = gallery.mark || "未设置 mark";
  refs.accountGalleryMeta.textContent = `${gallery.platform} · 正在加载账户媒体`;
  setAccountGalleryLink(refs.accountGalleryAccountLink, gallery.url);
  if (!refs.accountGalleryDialog.open) {
    refs.accountGalleryDialog.showModal();
  }
  refs.accountGalleryCloseBtn.focus();
  loadAccountGallery({
    selection: Math.max(0, Number(savedPosition.selectedIndex || 0)),
  });
}

function closeAccountGallery({ restoreFocus = true } = {}) {
  const gallery = state.accountGallery;
  rememberAccountGalleryPosition();
  gallery.requestId += 1;
  gallery.loading = false;
  if (refs.accountGalleryLightbox.open) closeAccountGalleryLightbox();
  if (refs.accountGalleryDialog?.open) {
    refs.accountGalleryDialog.close();
  }
  const focusTarget = gallery.restoreFocus;
  gallery.restoreFocus = null;
  if (restoreFocus && focusTarget?.isConnected) {
    focusTarget.focus();
  }
}

async function moveAccountGallery(direction) {
  const gallery = state.accountGallery;
  if (gallery.loading || !gallery.items.length) {
    return;
  }
  const nextIndex = gallery.selectedIndex + direction;
  if (nextIndex >= 0 && nextIndex < gallery.items.length) {
    selectAccountGalleryItem(nextIndex, { focus: true });
    return;
  }
  if (direction < 0 && gallery.page > 1) {
    gallery.page -= 1;
    await loadAccountGallery({ selection: "last" });
    refs.accountGalleryGrid.querySelector('[aria-current="true"]')?.focus();
    return;
  }
  if (direction > 0 && gallery.page < gallery.pages) {
    gallery.page += 1;
    await loadAccountGallery({ selection: "first" });
    refs.accountGalleryGrid.querySelector('[aria-current="true"]')?.focus();
  }
}

async function pinAccountGalleryMedia() {
  const gallery = state.accountGallery;
  const item = selectedAccountGalleryItem();
  if (!gallery.url || !item?.path) {
    return;
  }
  try {
    const payload = await fetchJson("/ui/api/accounts/board/pin", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform: gallery.platform,
        url: gallery.url,
        path: item.path,
      }),
    });
    const card = collectBoardCards().find(
      (candidate) =>
        candidate.dataset.platform === gallery.platform &&
        candidate.dataset.url === gallery.url,
    );
    if (card) {
      card.dataset.previewMode = "media";
      setBoardCardMedia(card, item.path, item.kind || "", true, payload.poster_second, payload.preview);
    }
    setBoardStatus(`已将 ${item.name || "当前媒体"} 设为看板媒体`);
    setApiStatus("就绪", "ok");
  } catch (error) {
    setBoardStatus(`固定媒体失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

const BOARD_OUTCOMES = {
  collection: "仅保存收藏作品，未加入定期采集",
  success: "采集完成", failed: "采集失败", skipped: "已跳过", never: "尚无检查记录",
  no_updates: "已检查，无符合范围的新作品", legacy_success: "历史成功（结果未细分）",
};

const BOARD_COMPACT_OUTCOMES = {
  collection: { label: "收藏采集", tone: "success" },
  success: { label: "采集完成", tone: "success" },
  failed: { label: "采集失败", tone: "danger" },
  skipped: { label: "已跳过", tone: "warning" },
  never: { label: "未检查" },
  no_updates: { label: "无新作品" },
  legacy_success: { label: "历史成功" },
};

function boardOutcomeText(item) {
  const label = BOARD_OUTCOMES[item.outcome] || BOARD_OUTCOMES[item.last_status] || BOARD_OUTCOMES.never;
  const reason = item.last_error || (item.outcome === "skipped" && TASK_ACCOUNT_OUTCOME_LABELS[item.outcome_code]);
  return reason && reason !== label ? `${label} · ${reason}` : label;
}

function renderAttentionTable(items) {
  const table = document.createElement("table");
  table.className = "attention-table";
  table.setAttribute("aria-label", "需要关注的账号");
  const head = table.createTHead().insertRow();
  for (const label of ["账号主页", "最近检查", "最近保存的作品", "结果"]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    head.append(th);
  }
  const body = table.createTBody();
  for (const item of items) {
    const row = body.insertRow();
    const first = row.insertCell();
    const url = safeExternalHttpUrl(item.url);
    const name = item.mark || item.url || "未命名账号";
    if (url) {
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = name;
      first.append(link);
    } else first.textContent = name;
    first.append(monitorActions(item, () => loadAccountBoard(false), setBoardStatus));
    row.insertCell().textContent = formatBoardDate(item.last_checked_at);
    row.insertCell().textContent = formatBoardDate(item.latest_saved_work_at);
    const result = row.insertCell();
    result.textContent = boardOutcomeText(item);
    if (item.coverage) result.append(document.createElement("br"), coverageLabel(item.coverage));
  }
  refs.boardGrid.append(table);
}

function blockedAccountActions(item) {
  const group = document.createElement("div");
  group.className = "profile-review-actions";
  const unblock = document.createElement("button");
  unblock.type = "button";
  unblock.className = "btn ghost";
  unblock.textContent = "解除屏蔽";
  group.append(unblock);
  unblock.addEventListener("click", async () => {
    unblock.disabled = true;
    try {
      const { setAccountBlocked } = await import("../feed/api");
      await setAccountBlocked(`${item.platform}::${item.url}`, false);
      await loadAccountBoard(false);
    } catch (error) {
      setBoardStatus(`操作失败：${error.message}`);
    } finally {
      unblock.disabled = false;
    }
  });
  return group;
}

function renderAccountBoard(items) {
  boardMasonryObserver?.disconnect();
  refs.boardGrid.classList.remove("profile-board-masonry");
  refs.boardGrid.innerHTML = "";
  if (!Array.isArray(items) || !items.length) {
    refs.boardGrid.innerHTML = '<div class="empty-tip">当前页没有可展示账号</div>';
    return;
  }
  if (state.accountBoard.status === "attention") {
    renderAttentionTable(items);
    return;
  }
  const fragment = document.createDocumentFragment();
  const leadingCards = Number(refs.boardDensity.value);
  let previews = 0;
  for (const [index, item] of items.entries()) {
    const card = document.createElement("article");
    card.className = "profile-card";
    card.dataset.platform = item.platform || state.accountBoard.platform;
    card.dataset.url = item.url || "";
    if (item.archive) card.dataset.archived = "1";
    card.dataset.mark = item.mark || "";
    card.dataset.folderPath = item.folder_path || "";
    card.dataset.mediaPath = item.media_path || "";
    card.dataset.mediaKind = item.media_kind || "";
    card.dataset.pinned = item.pinned ? "1" : "0";
    card.dataset.avatarPath = item.avatar_path || "";
    card.dataset.avatarScope = item.avatar_scope || "";
    card.dataset.latestWorkAt = item.latest_work_at || "";
    card.dataset.hasWorkRecord = item.latest_saved_work_at ? "1" : "0";
    card.dataset.lastCheckedAt = item.last_checked_at || "";
    card.dataset.lastStatus = item.last_status || "never";
    card.dataset.previewMode = "";
    const preview = selectedBoardPreview(card);
    if (index < leadingCards && preview.path && preview.kind) {
      card.dataset.previewPriority = previews++ === 0 ? "high" : "eager";
    }

    const mediaWrap = document.createElement("button");
    mediaWrap.type = "button";
    mediaWrap.className = "profile-media-wrap profile-gallery-trigger";
    mediaWrap.dataset.action = "board-open-gallery";
    mediaWrap.setAttribute("aria-label", `打开 ${item.mark || "该账户"} 的账户 Gallery`);

    const body = document.createElement("div");
    body.className = "profile-body";

    const titleRow = document.createElement("div");
    titleRow.className = "profile-title";

    const name = document.createElement("div");
    name.className = "profile-name";
    name.textContent = item.mark || "未设置 mark";
    name.title = item.mark || item.url || "未设置 mark";

    const badges = document.createElement("div");
    badges.className = "profile-state-row";
    const avatarBadge = document.createElement("span");
    avatarBadge.className = "badge profile-avatar-badge";
    const displayBadge = document.createElement("span");
    displayBadge.className = "badge profile-display-badge";
    displayBadge.textContent = item.pinned
      ? "固定媒体"
      : item.avatar_path
        ? "展示头像"
        : item.media_path
          ? "媒体"
          : "无预览";
    badges.appendChild(avatarBadge);
    badges.appendChild(displayBadge);

    titleRow.append(name, monitorActions(item, () => loadAccountBoard(false), setBoardStatus));
    if (item.blocked) {
      const badge = document.createElement("span");
      badge.className = "badge warn";
      badge.textContent = "已屏蔽";
      titleRow.append(badge);
    }

    const url = document.createElement("div");
    url.className = "profile-url";
    url.textContent = item.url || "-";

    const folder = document.createElement("div");
    folder.className = "profile-folder";
    folder.textContent = item.folder_path
      ? `目录: ${item.folder_path}`
      : "目录: (未匹配)";

    const activity = document.createElement("div");
    activity.className = "profile-activity";
    activity.dataset.state = item.last_status || "never";
    if (item.last_error) {
      activity.title = item.last_error;
    }
    const latestLine = document.createElement("span");
    latestLine.className = "profile-latest-line";
    const latestLabel = document.createElement("span");
    latestLabel.className = "profile-activity-label";
    latestLabel.textContent = "最新";
    const latestValue = document.createElement("strong");
    latestValue.className = "profile-latest-full";
    latestValue.textContent = formatBoardDate(item.latest_work_at);
    const latestShortValue = document.createElement("strong");
    latestShortValue.className = "profile-latest-short";
    latestShortValue.textContent = item.latest_work_at
      ? formatBoardDate(item.latest_work_at).slice(0, 10)
      : "暂无记录";
    latestLine.appendChild(latestLabel);
    latestLine.appendChild(latestValue);
    latestLine.appendChild(latestShortValue);
    if (item.latest_work_source === "filename") {
      const source = document.createElement("span");
      source.className = "profile-latest-source";
      source.textContent = "文件索引";
      latestLine.appendChild(source);
    }
    const checkedLine = document.createElement("span");
    checkedLine.className = "profile-check-line";
    const statusLabel = boardOutcomeText(item);
    const compactOutcome = BOARD_COMPACT_OUTCOMES[item.outcome]
      || BOARD_COMPACT_OUTCOMES[item.last_status] || BOARD_COMPACT_OUTCOMES.never;
    const outcomeBadge = document.createElement("span");
    outcomeBadge.className = "dashboard-status profile-outcome-badge";
    outcomeBadge.dataset.tone = compactOutcome.tone || "neutral";
    outcomeBadge.textContent = compactOutcome.label;
    outcomeBadge.title = item.last_checked_at
      ? `${statusLabel} · ${formatBoardDate(item.last_checked_at)}`
      : statusLabel;
    titleRow.append(outcomeBadge);
    checkedLine.textContent = item.last_checked_at
      ? `${statusLabel} · ${formatBoardDate(item.last_checked_at)}`
      : statusLabel;
    activity.appendChild(latestLine);
    activity.appendChild(checkedLine);
    if (item.coverage) activity.append(coverageLabel(item.coverage));

    const actions = document.createElement("div");
    actions.className = "profile-actions";
    actions.innerHTML = `
      <button class="btn ghost profile-action-primary" type="button" data-action="board-open-gallery">
        <i data-lucide="eye" aria-hidden="true"></i><span>Gallery</span>
      </button>
      <button class="btn ghost profile-action-primary" type="button" data-action="board-refresh-media" title="更换并固定此账号的封面">
        <i data-lucide="refresh-cw" aria-hidden="true"></i><span>换封面</span>
      </button>
      <details class="profile-actions-menu">
        <summary class="btn ghost profile-more-btn" role="button" aria-haspopup="menu" aria-label="更多账户操作" title="更多账户操作">
          <i data-lucide="ellipsis" aria-hidden="true"></i>
        </summary>
        <div class="profile-actions-popover" role="menu">
          <button class="profile-menu-item" type="button" role="menuitem" data-action="board-open-files">
            <i data-lucide="folder-open" aria-hidden="true"></i><span>浏览原始目录</span>
          </button>
          <button class="profile-menu-item" type="button" role="menuitem" data-action="board-open-account">
            <i data-lucide="external-link" aria-hidden="true"></i><span>打开主页</span>
          </button>
          <button class="profile-menu-item" type="button" role="menuitem" data-action="board-refresh-video">
            <i data-lucide="video" aria-hidden="true"></i><span>换封面（视频优先）</span>
          </button>
          <button class="profile-menu-item" type="button" role="menuitem" data-action="board-generate-avatar">
            <i data-lucide="image-plus" aria-hidden="true"></i><span>处理头像</span>
          </button>
          <button class="profile-menu-item bin-danger" type="button" role="menuitem" data-action="board-trash">
            <i data-lucide="trash-2" aria-hidden="true"></i><span>将账号移入回收站</span>
          </button>
          <button class="profile-menu-item" type="button" role="menuitem" data-action="board-pin-media">
            <i data-lucide="pin" aria-hidden="true"></i><span>固定当前媒体</span>
          </button>
        </div>
      </details>
    `;

    body.appendChild(titleRow);
    body.appendChild(badges);
    body.appendChild(url);
    body.appendChild(folder);
    body.appendChild(activity);
    if (item.archive) {
      for (const button of actions.querySelectorAll("button")) {
        if (!["board-open-gallery", "board-open-account", "board-open-files", "board-trash"].includes(button.dataset.action)) button.remove();
      }
    }
    body.appendChild(actions);

    card.appendChild(mediaWrap);
    card.appendChild(body);
    if (item.blocked && state.accountBoard.status === "blocked") card.append(blockedAccountActions(item));
    setBoardCardMedia(
      card, item.media_path || "", item.media_kind || "", Boolean(item.pinned), item.poster_second, item.preview,
    );
    if (item.cover_pending) card.dataset.coverPending = "1";
    fragment.appendChild(card);
  }
  refs.boardGrid.appendChild(fragment);
  void improveBoardCovers(refs.boardGrid.querySelectorAll('[data-cover-pending="1"]'));
  refreshIcons(refs.boardGrid);
  layoutBoardMasonry();
}

let boardRequestVersion = 0;

async function loadAccountBoard(resetPage = false) {
  const version = ++boardRequestVersion;
  if (!refs.boardPlatform || !refs.boardPageSize) {
    return;
  }
  if (resetPage) {
    state.accountBoard.page = 1;
  }
  state.accountBoard.platform = refs.boardPlatform.value || "douyin";
  state.accountBoard.pageSize = Number(refs.boardPageSize.value || "24");
  state.accountBoard.search = refs.boardSearch?.value.trim() || "";
  state.accountBoard.status = refs.boardStatusFilter?.value || "all";
  state.accountBoard.sort = refs.boardSort?.value || "configured";
  setBoardStatus("正在加载账户媒体看板…");
  try {
    const query = new URLSearchParams({
      platform: state.accountBoard.platform,
      page: String(state.accountBoard.page),
      page_size: String(state.accountBoard.pageSize),
      search: state.accountBoard.search,
      status: state.accountBoard.status,
      sort: state.accountBoard.sort,
    });
    const payload = await fetchJson(`/ui/api/accounts/board?${query.toString()}`, {
      method: "GET",
      headers: headerOptions(false),
    });
    if (version !== boardRequestVersion) return;
    state.accountBoard.page = Number(payload.page || 1);
    state.accountBoard.pageSize = Number(payload.page_size || state.accountBoard.pageSize);
    state.accountBoard.pages = Number(payload.pages || 1);
    state.accountBoard.total = Number(payload.total || 0);
    state.accountBoard.unfilteredTotal = Number(
      payload.unfiltered_total ?? state.accountBoard.total,
    );
    renderPageNumbers(refs.boardPageNumbers, state.accountBoard.page, state.accountBoard.pages, (page) => {
      state.accountBoard.page = page;
      loadAccountBoard(false);
    });
    updateBoardMeta();
    renderAccountBoard(payload.items || []);
    setBoardStatus(
      `已加载 ${state.accountBoard.platform} · 第 ${state.accountBoard.page}/${state.accountBoard.pages} 页`,
    );
    state.accountBoardDirty = false;
    persistAccountBoardState();
    if (state.accountBoard.restoreScrollY !== null) {
      const targetScroll = state.accountBoard.restoreScrollY;
      state.accountBoard.restoreScrollY = null;
      window.requestAnimationFrame(() => window.scrollTo({ top: targetScroll }));
    }
    setApiStatus("就绪", "ok");
  } catch (error) {
    if (version !== boardRequestVersion) return;
    refs.boardGrid.innerHTML = "";
    refs.boardPageNumbers.replaceChildren();
    setBoardStatus(`加载失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function improveBoardCovers(cards) {
  for (const card of cards) {
    if (!card.isConnected) break;
    if (card.dataset.coverPending === "1") await refreshBoardCard(card, "auto", true);
  }
}

async function refreshBoardCard(card, preferKind = "auto", automatic = false) {
  const platform = card.dataset.platform || state.accountBoard.platform;
  const url = card.dataset.url || "";
  if (!url) {
    setBoardStatus("当前卡片缺少账号 URL，无法刷新");
    return;
  }
  const initialPath = card.dataset.mediaPath;
  delete card.dataset.coverPending;
  if (!automatic) setBoardStatus("正在挑选人脸封面…");
  try {
    const payload = await fetchJson("/ui/api/accounts/board/random", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform,
        url,
        current_path: card.dataset.mediaPath || "",
        prefer_kind: preferKind,
        pin: true,
        face_cover: automatic ? "auto" : "replace",
      }),
    });
    if (!card.isConnected || card.dataset.mediaPath !== initialPath) return;
    if (payload.outcome === "no_face" || payload.outcome === "superseded") {
      if (!automatic) setBoardStatus(payload.outcome === "no_face" ? "本次未找到合适的人脸，已保留当前封面" : "封面已更新");
      return;
    }
    card.dataset.previewMode = "media";
    setBoardCardMedia(
      card,
      payload.media_path || "",
      payload.media_kind || "",
      Boolean(payload.pinned),
      payload.poster_second,
      payload.preview,
    );
    if (automatic) return;
    const usedKind = String(payload.media_kind || "").trim();
    const preferText =
      preferKind === "video"
        ? "视频优先"
        : preferKind === "image"
          ? "图片优先"
          : "自动";
    setBoardStatus(`已更新卡片封面（${preferText}，当前: ${usedKind || "无"}）`);
    setApiStatus("就绪", "ok");
  } catch (error) {
    if (automatic) return;
    setBoardStatus(`刷新失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function pinBoardCard(card) {
  const platform = card.dataset.platform || state.accountBoard.platform;
  const url = card.dataset.url || "";
  const path = card.dataset.mediaPath || "";
  if (!url || !path) {
    setBoardStatus("当前卡片无可 Pin 的媒体");
    return;
  }
  try {
    await fetchJson("/ui/api/accounts/board/pin", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform,
        url,
        path,
      }),
    });
    setBoardCardMedia(card, path, card.dataset.mediaKind || "", true, card.dataset.posterSecond);
    setBoardStatus("已固定该账号 Profile 媒体");
    setApiStatus("就绪", "ok");
  } catch (error) {
    setBoardStatus(`固定失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function pinCurrentBoardPage() {
  const cards = collectBoardCards().filter((card) => !card.dataset.archived);
  const items = cards
    .map((card) => ({
      url: card.dataset.url || "",
      path: card.dataset.mediaPath || "",
    }))
    .filter((item) => item.url && item.path);
  if (!items.length) {
    setBoardStatus("当前页没有可批量 Pin 的媒体");
    return;
  }
  try {
    const result = await fetchJson("/ui/api/accounts/board/pin-all", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({
        platform: state.accountBoard.platform,
        items,
      }),
    });
    for (const card of cards) {
      if (!card.dataset.mediaPath) {
        continue;
      }
      setBoardCardMedia(card, card.dataset.mediaPath, card.dataset.mediaKind || "", true, card.dataset.posterSecond);
    }
    setBoardStatus(`批量固定完成：${result.updated || 0} / ${result.requested || items.length}`);
    setApiStatus("就绪", "ok");
  } catch (error) {
    setBoardStatus(`批量固定失败: ${error.message}`);
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function resolveShareLink() {
  const platform = refs.sharePlatform.value;
  const text = refs.shareInput.value.trim();
  if (!text) {
    refs.shareStatus.textContent = "请输入分享文本";
    return;
  }
  refs.shareStatus.textContent = "解析中…";
  refs.shareResult.textContent = "";
  refs.shareResult.removeAttribute("href");
  try {
    const payload = await fetchJson(`/${platform}/share`, {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({ text }),
    });
    const url = payload?.url || "";
    refs.shareStatus.textContent = payload?.message || "解析完成";
    if (url) {
      refs.shareResult.textContent = url;
      refs.shareResult.href = url;
    }
    setApiStatus("就绪", "ok");
  } catch (error) {
    refs.shareStatus.textContent = `解析失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function copyShareResult() {
  const text = refs.shareResult.textContent?.trim();
  if (!text) {
    refs.shareStatus.textContent = "暂无可复制结果";
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    refs.shareStatus.textContent = "结果已复制";
  } catch (error) {
    refs.shareStatus.textContent = `复制失败: ${error.message}`;
  }
}

function getTaskTemplate(endpoint) {
  const template = TASK_TEMPLATES[endpoint] || {
    cookie: "",
    proxy: "",
    source: false,
  };
  return JSON.stringify(template, null, 2);
}

function taskEndpointPlatform(endpoint = refs.taskEndpoint.value) {
  return String(endpoint || "").startsWith("/tiktok/") ||
    String(endpoint || "").startsWith("/workflow/tiktok/")
    ? "tiktok"
    : "douyin";
}

function applyTaskIdentityToPayload(payload) {
  const nextPayload = { ...payload };
  const identityId = refs.taskIdentity.value || "";
  nextPayload.identity_id = identityId;
  if (identityId) {
    nextPayload.cookie = "";
    nextPayload.proxy = "";
  }
  return nextPayload;
}

function syncTaskIdentityControls() {
  const identityId = refs.taskIdentity.value || "";
  const identity = collectorIdentityById(identityId);
  refs.taskPayload.dataset.identityControlled = identityId ? "true" : "false";
  delete refs.taskIdentityHelp.dataset.state;
  if (!identityId) {
    refs.taskIdentityHelp.textContent = `自动路由使用 ${workflowPlatformLabel(
      taskEndpointPlatform(),
    )} 身份池策略；Payload 中的空 identity_id 会保留自动选择。`;
    return;
  }
  if (!collectorIdentityIsRoutable(identity)) {
    refs.taskIdentityHelp.textContent = "当前身份已不可路由；仅保留用于识别，请重新选择。";
    refs.taskIdentityHelp.dataset.state = "warning";
    return;
  }
  let hasLegacyOverride = false;
  try {
    const payload = parseTaskPayload(refs.taskPayload.value);
    hasLegacyOverride = Boolean(String(payload.cookie || "").trim() || String(payload.proxy || "").trim());
  } catch {}
  refs.taskIdentityHelp.textContent = hasLegacyOverride
    ? `已选择“${identity.name}”；提交时会清空 Payload 中的 cookie / proxy，改用身份凭据。`
    : `已选择“${identity.name}”；本次任务固定使用该身份，cookie / proxy 已由身份托管。`;
  if (hasLegacyOverride) {
    refs.taskIdentityHelp.dataset.state = "warning";
  }
}

function rewriteTaskPayloadForIdentity() {
  const payload = parseTaskPayload(refs.taskPayload.value);
  const normalized = applyTaskIdentityToPayload(payload);
  refs.taskPayload.value = JSON.stringify(normalized, null, 2);
  syncTaskIdentityControls();
  return normalized;
}

function syncTaskIdentitySelector() {
  populateCollectorIdentitySelect(
    refs.taskIdentity,
    taskEndpointPlatform(),
    "自动路由",
    { preserveUnavailable: true },
  );
  syncTaskIdentityControls();
}

function loadTaskTemplate() {
  refs.taskPayload.value = getTaskTemplate(refs.taskEndpoint.value);
  rewriteTaskPayloadForIdentity();
  refs.taskLabStatus.textContent = "已加载模板，可直接修改后执行";
  delete refs.taskLabStatus.dataset.state;
}

function summarizeTaskResponse(payload) {
  const parts = [];
  if (payload?.message) {
    parts.push(`message: ${payload.message}`);
  }
  if (Array.isArray(payload?.data)) {
    parts.push(`data items: ${payload.data.length}`);
  } else if (payload?.data && typeof payload.data === "object") {
    parts.push(`data fields: ${Object.keys(payload.data).length}`);
  } else if (payload?.url) {
    parts.push("url ready");
  }
  if (payload?.time) {
    parts.push(`time: ${payload.time}`);
  }
  return parts.join(" · ");
}

function parseTaskPayload(text) {
  if (!text.trim()) {
    return {};
  }
  let payload = {};
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`Payload JSON 解析失败: ${error.message}`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Payload 必须是 JSON 对象");
  }
  return payload;
}

async function enqueueTaskRequest(endpoint, payload) {
  const result = await fetchJson("/ui/api/tasks", {
    method: "POST",
    headers: headerOptions(true),
    body: JSON.stringify({
      endpoint,
      payload,
    }),
  });
  return result?.task;
}

async function runTaskRequest() {
  const endpoint = refs.taskEndpoint.value;
  if (!selectedCollectorIdentityIsRunnable(refs.taskIdentity)) {
    refs.taskLabStatus.textContent = "当前选中的身份已不可路由，请改用自动路由或选择其他身份";
    refs.taskLabStatus.dataset.state = "error";
    refs.taskIdentity.focus();
    return;
  }
  refs.taskLabStatus.textContent = "任务入队中…";
  delete refs.taskLabStatus.dataset.state;
  try {
    const payload = rewriteTaskPayloadForIdentity();
    const task = await enqueueTaskRequest(endpoint, payload);
    state.selectedTaskId = task?.task_id || "";
    refs.taskLabStatus.textContent = `任务已入队：${state.selectedTaskId || endpoint}`;
    refs.taskLabStatus.dataset.state = "success";
    if (task) {
      renderTaskResult(task);
    }
    await loadTaskList();
    setApiStatus("就绪", "ok");
  } catch (error) {
    refs.taskLabStatus.textContent = `执行失败：${error.message}`;
    refs.taskLabStatus.dataset.state = "error";
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

const {
  collectorAuthModeLabel,
  renderCollectorIdentities,
  collectorIdentityIsRoutable,
  collectorIdentityById,
  populateCollectorIdentitySelect,
  syncCollectorIdentitySelectors,
  loadCollectorIdentities,
  setCollectorStatus,
  syncCollectorCredentialFields,
  openCollectorIdentityDialog,
  closeCollectorIdentityDialog,
  reconnectCollectorLoginBrowser,
  openCollectorLoginBrowser,
  closeCollectorLoginBrowserDialog,
  stopCollectorLoginBrowser,
  captureCollectorLoginBrowserCredentials,
  toggleCollectorLoginBrowserFullscreen,
  saveCollectorIdentity,
  runCollectorIdentityAction,
  loadCollectorPolicy,
  saveCollectorPolicy,
  collectorAssignmentPageState,
  loadCollectorAssignments,
  loadCollectorAssignmentIntoForm,
  saveCollectorAssignment,
  removeCollectorAssignment,
  previewCollectorRouting,
} = createCollectorController({
  escapeHtml,
  parseBooleanValue,
  renderCollectMonitorList: (...args) => renderCollectMonitorList(...args),
  renderScheduleList: (...args) => renderScheduleList(...args),
  syncAccountVerifyIdentityHelp: (...args) => syncAccountVerifyIdentityHelp(...args),
  syncMonitorIdentityOverrides: (...args) => syncMonitorIdentityOverrides(...args),
  syncScheduleIdentityOverrides: (...args) => syncScheduleIdentityOverrides(...args),
  syncTaskIdentitySelector: (...args) => syncTaskIdentitySelector(...args),
  syncWorkflowAccountIdentityOverrides: (...args) => syncWorkflowAccountIdentityOverrides(...args),
  syncWorkflowDetailIdentitySelector: (...args) => syncWorkflowDetailIdentitySelector(...args),
});

function workflowAccountEndpoint(platform) {
  return platform === "tiktok"
    ? "/workflow/tiktok/account_batch"
    : "/workflow/douyin/account_batch";
}

function workflowDetailEndpoint(platform) {
  return platform === "tiktok"
    ? "/workflow/tiktok/detail_links"
    : "/workflow/douyin/detail_links";
}

function syncIdentityOverrideControls(identitySelect, cookieInput, proxyInput, help, contextLabel) {
  const identityId = identitySelect.value;
  const selectedIdentity = collectorIdentityById(identityId);
  const usesIdentity = Boolean(identityId);
  if (usesIdentity) {
    cookieInput.value = "";
    proxyInput.value = "";
  }
  cookieInput.disabled = usesIdentity;
  proxyInput.disabled = usesIdentity;
  cookieInput.setAttribute("aria-disabled", String(usesIdentity));
  proxyInput.setAttribute("aria-disabled", String(usesIdentity));
  if (!help) {
    return;
  }
  delete help.dataset.state;
  if (usesIdentity) {
    help.textContent = selectedIdentity
      ? `已选择“${selectedIdentity.name}”；${contextLabel}使用该身份保存的 Cookie 与代理，兼容覆盖已停用。`
      : `已选择指定身份；${contextLabel}使用身份凭据，兼容覆盖已停用。`;
    return;
  }
  if (cookieInput.value.trim() || proxyInput.value.trim()) {
    help.textContent = `已填写兼容覆盖；${contextLabel}将绕过身份池，直接使用这些临时 Cookie / 代理。`;
    help.dataset.state = "warning";
    return;
  }
  help.textContent = `${contextLabel}使用当前平台的已保存路由策略；不填写兼容覆盖时才会进入身份池。`;
}

function syncWorkflowAccountIdentityOverrides() {
  syncIdentityOverrideControls(
    refs.workflowAccountIdentity,
    refs.workflowAccountCookie,
    refs.workflowAccountProxy,
    refs.workflowAccountIdentityHelp,
    "本次批量任务",
  );
}

function syncScheduleIdentityOverrides() {
  syncIdentityOverrideControls(
    refs.scheduleIdentity,
    refs.scheduleCookie,
    refs.scheduleProxy,
    refs.scheduleIdentityHelp,
    "该定时任务",
  );
  refs.scheduleIdentityHelp.textContent = `${
    refs.scheduleIdentityHelp.textContent || ""
  } 身份异常策略只针对已配置或已路由身份；普通无 Cookie 采集不会触发暂停。`;
}

function syncWorkflowDetailIdentityOverrides() {
  syncIdentityOverrideControls(
    refs.workflowDetailIdentity,
    refs.workflowDetailCookie,
    refs.workflowDetailProxy,
    refs.workflowDetailIdentityHelp,
    "本次链接下载任务",
  );
}

function syncMonitorIdentityOverrides() {
  syncIdentityOverrideControls(
    refs.monitorIdentity,
    refs.monitorCookie,
    refs.monitorProxy,
    refs.monitorIdentityHelp,
    "该收藏夹监控",
  );
  syncMonitorMode(refs);
}

function selectedCollectorIdentityIsRunnable(select) {
  const identityId = select.value;
  return !identityId || collectorIdentityIsRoutable(collectorIdentityById(identityId));
}

async function runWorkflowAccountTask() {
  const platform = refs.workflowAccountPlatform.value;
  const source = refs.workflowAccountSource.value;
  if (!selectedCollectorIdentityIsRunnable(refs.workflowAccountIdentity)) {
    setCollectorStatus(
      refs.workflowAccountStatus,
      "当前选中的身份已不可路由，请改用自动路由或选择其他身份",
      "error",
    );
    refs.workflowAccountIdentity.focus();
    return;
  }
  setCollectorStatus(refs.workflowAccountStatus, "正在创建账号批量任务…");
  refs.workflowAccountSummary.textContent = "";
  try {
    const useSettings = source === "settings";
    if (!useSettings && !(await ensureSettings())) throw new Error("无法读取账号配置");
    const identityId = refs.workflowAccountIdentity.value || "";
    const payload = {
      use_settings: useSettings,
      items: useSettings
        ? []
        : collectAccountRows(platform === "tiktok" ? "tiktok" : "douyin"),
      cookie: identityId ? "" : refs.workflowAccountCookie.value.trim(),
      proxy: identityId ? "" : refs.workflowAccountProxy.value.trim(),
      identity_id: identityId,
    };
    const endpoint = workflowAccountEndpoint(platform);
    const task = await enqueueTaskRequest(endpoint, payload);
    state.selectedTaskId = task?.task_id || "";
    setCollectorStatus(refs.workflowAccountStatus, `任务已入队: ${task?.task_id || endpoint}`, "success");
    refs.workflowAccountSummary.textContent = `${task?.status || "pending"} · ${
      task?.endpoint || endpoint
    }`;
    if (task) {
      renderTaskResult(task);
    }
    await loadTaskList();
    setApiStatus("就绪", "ok");
  } catch (error) {
    setCollectorStatus(refs.workflowAccountStatus, `创建失败: ${error.message}`, "error");
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function parseWorkflowLinks(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function detectWorkflowLinkPlatform(value) {
  const text = String(value || "");
  const hasTikTok = /(?:^|[\s/:.])(?:vm\.|vt\.|www\.)?tiktok\.com(?:[\s/?#:]|$)/i.test(text);
  const hasDouyin = /(?:^|[\s/:.])(?:(?:v|www)\.)?douyin\.com(?:[\s/?#:]|$)|iesdouyin\.com/i.test(text);
  if (hasTikTok && hasDouyin) {
    return "mixed";
  }
  if (hasTikTok) {
    return "tiktok";
  }
  if (hasDouyin) {
    return "douyin";
  }
  return "";
}

function resolveWorkflowDetailPlatform(links) {
  const selected = refs.workflowDetailPlatform.value;
  if (selected === "douyin" || selected === "tiktok") {
    return { platform: selected, error: "" };
  }
  const detected = new Set();
  for (const link of links) {
    const platform = detectWorkflowLinkPlatform(link);
    if (platform === "mixed") {
      detected.add("douyin");
      detected.add("tiktok");
    } else if (platform) {
      detected.add(platform);
    }
  }
  if (detected.size > 1) {
    return {
      platform: "",
      error: "检测到抖音和 TikTok 链接，请按平台分两批提交",
    };
  }
  if (detected.size === 0) {
    return {
      platform: "",
      error: "暂时无法识别平台，请手动选择抖音或 TikTok",
    };
  }
  return { platform: Array.from(detected)[0], error: "" };
}

function workflowPlatformLabel(platform) {
  return platform === "tiktok" ? "TikTok" : "抖音";
}

function setWorkflowDetailStatus(text, kind = "") {
  refs.workflowDetailStatus.textContent = text;
  if (kind) {
    refs.workflowDetailStatus.dataset.state = kind;
  } else {
    delete refs.workflowDetailStatus.dataset.state;
  }
}

function syncWorkflowDetailIdentitySelector() {
  const links = parseWorkflowLinks(refs.workflowDetailLinks.value);
  const resolution = resolveWorkflowDetailPlatform(links);
  const platform = resolution.error ? "" : resolution.platform;
  populateCollectorIdentitySelect(
    refs.workflowDetailIdentity,
    platform,
    platform ? "自动路由" : "自动路由（识别平台后可选）",
    { preserveUnavailable: true },
  );
  syncWorkflowDetailIdentityOverrides();
}

function syncWorkflowDetailInputState() {
  const links = parseWorkflowLinks(refs.workflowDetailLinks.value);
  syncWorkflowDetailIdentitySelector();
  if (refs.workflowDetailStatus.dataset.state) {
    setWorkflowDetailStatus(links.length ? "等待提交" : "等待输入");
    refs.workflowDetailSummary.textContent = "";
  }
  if (!links.length) {
    refs.workflowDetailCount.textContent = "等待输入链接";
    return;
  }
  const resolution = resolveWorkflowDetailPlatform(links);
  if (resolution.error) {
    refs.workflowDetailCount.textContent = `${links.length} 条 · ${resolution.error}`;
    return;
  }
  const mode = refs.workflowDetailPlatform.value === "auto" ? "已识别" : "已指定";
  refs.workflowDetailCount.textContent = `${links.length} 条 · ${mode} ${workflowPlatformLabel(
    resolution.platform,
  )}`;
}

async function runWorkflowDetailTask() {
  const links = parseWorkflowLinks(refs.workflowDetailLinks.value);
  if (!links.length) {
    setWorkflowDetailStatus("请至少输入一条链接", "error");
    refs.workflowDetailSummary.textContent = "";
    return;
  }
  const resolution = resolveWorkflowDetailPlatform(links);
  if (resolution.error) {
    setWorkflowDetailStatus(resolution.error, "error");
    refs.workflowDetailSummary.textContent = "";
    return;
  }
  const platform = resolution.platform;
  if (!selectedCollectorIdentityIsRunnable(refs.workflowDetailIdentity)) {
    setWorkflowDetailStatus(
      "当前选中的身份已不可路由，请改用自动路由或选择其他身份",
      "error",
    );
    refs.workflowDetailIdentity.focus();
    return;
  }
  setWorkflowDetailStatus("正在创建链接下载任务…");
  refs.workflowDetailSummary.textContent = "";
  try {
    const endpoint = workflowDetailEndpoint(platform);
    const identityId = refs.workflowDetailIdentity.value || "";
    const payload = {
      links,
      identity_id: identityId,
      cookie: identityId ? "" : refs.workflowDetailCookie.value.trim(),
      proxy: identityId ? "" : refs.workflowDetailProxy.value.trim(),
    };
    const task = await enqueueTaskRequest(endpoint, payload);
    state.selectedTaskId = task?.task_id || "";
    setWorkflowDetailStatus(`任务已入队: ${task?.task_id || endpoint}`, "success");
    refs.workflowDetailSummary.textContent = `${workflowPlatformLabel(platform)} · ${
      task?.status || "pending"
    } · ${
      task?.endpoint || endpoint
    } · ${links.length} 条链接`;
    if (task) {
      renderTaskResult(task);
    }
    await loadTaskList();
    setApiStatus("就绪", "ok");
  } catch (error) {
    setWorkflowDetailStatus(`创建失败: ${error.message}`, "error");
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function schedulePayloadFromForm() {
  const platform = refs.schedulePlatform.value;
  const useSettings = refs.scheduleSource.value === "settings";
  const identityId = refs.scheduleIdentity.value || "";
  return {
    name: refs.scheduleName.value.trim(),
    platform,
    use_settings: useSettings,
    items: useSettings
      ? []
      : collectAccountRows(platform === "tiktok" ? "tiktok" : "douyin"),
    hour: Number(refs.scheduleHour.value || 0),
    minute: Number(refs.scheduleMinute.value || 0),
    identity_id: identityId,
    cookie: identityId ? "" : refs.scheduleCookie.value.trim(),
    proxy: identityId ? "" : refs.scheduleProxy.value.trim(),
    uptime_kuma_url: refs.scheduleUptimeKumaUrl?.value.trim(),
    bark_url: refs.scheduleBarkUrl?.value.trim(),
    overlap_policy: refs.scheduleOverlapPolicy?.value || "wait",
    identity_failure_action: refs.scheduleIdentityFailureAction?.value || "continue",
    identity_failure_threshold: Math.max(
      1,
      Math.min(Number(refs.scheduleIdentityFailureThreshold?.value || 3), 20),
    ),
    notify_on_identity_failure: Boolean(refs.scheduleNotifyIdentityFailure?.checked),
    enabled: true,
  };
}

function collectorIdentityReferenceLabel(identityId) {
  if (!identityId) {
    return "自动路由";
  }
  const identity = collectorIdentityById(identityId);
  if (!identity) {
    return `${identityId}（身份已不存在）`;
  }
  return collectorIdentityIsRoutable(identity)
    ? `${identity.name} · ${identity.identity_id}`
    : `${identity.name} · ${identity.identity_id}（当前不可路由）`;
}

function renderScheduleList(items) {
  if (!refs.scheduleList) {
    return;
  }
  refs.scheduleList.innerHTML = "";
  if (!Array.isArray(items) || !items.length) {
    refs.scheduleList.innerHTML =
      '<div class="task-row"><div class="task-main"><span class="task-endpoint">暂无定时任务</span></div></div>';
    return;
  }
  const fragment = document.createDocumentFragment();
  items.forEach((item) => {
    const isEnabled = parseBooleanValue(item.enabled, false);
    const scheduleId = String(item.schedule_id || "");
    const hour = Number.isFinite(Number(item.hour)) ? Number(item.hour) : 0;
    const minute = Number.isFinite(Number(item.minute)) ? Number(item.minute) : 0;
    const overlapLabels = {
      wait: "等待上次完成",
      skip: "重叠时跳过",
      allow: "允许并行",
    };
    const overlapLabel = overlapLabels[item.overlap_policy] || overlapLabels.wait;
    const identityFailureLabel =
      item.identity_failure_action === "pause"
        ? `身份连续失败 ${Number(item.identity_failure_threshold || 3)} 次时暂停`
        : "身份异常时继续";
    const barkConfigured = Boolean(String(item.bark_url || "").trim());
    const notificationLabel = barkConfigured
      ? parseBooleanValue(item.notify_on_identity_failure, true)
        ? "Bark：任务结束通知 + 身份异常即时通知"
        : "Bark：每次任务结束通知"
      : "Bark：未配置";
    const row = document.createElement("div");
    row.className = "task-row";
    row.innerHTML = `
      <span class="task-state-text ${isEnabled ? "is-active" : "is-muted"}">${
      isEnabled ? "已启用" : "已停用"
    }</span>
      <div class="task-main">
        <span class="task-id">${escapeHtml(scheduleId || "-")}</span>
        <span class="task-endpoint">${escapeHtml(item.name || "-")} · ${escapeHtml(
      item.platform || "-",
    )}</span>
        <span class="task-time">每日 ${String(hour).padStart(2, "0")}:${String(
      minute,
    ).padStart(2, "0")} · ${escapeHtml(overlapLabel)} · ${escapeHtml(
      identityFailureLabel,
    )} · 身份 ${escapeHtml(
      collectorIdentityReferenceLabel(item.identity_id),
    )} · 最近任务 ${escapeHtml(item.last_task_id || "-")} · 下次 ${escapeHtml(
      item.next_run_at || "-",
    )}</span>
        <span class="task-time task-notification ${barkConfigured ? "is-configured" : ""}">
          ${escapeHtml(notificationLabel)}
        </span>
      </div>
      <div class="task-actions">
        <button class="btn ghost" type="button" data-action="run" aria-label="立即执行 ${escapeAttr(
          item.name || scheduleId,
        )}">立即执行</button>
        <button class="btn ghost" type="button" data-action="toggle" aria-label="${
          isEnabled ? "停用" : "启用"
        } ${escapeAttr(item.name || scheduleId)}">${
          isEnabled ? "停用" : "启用"
        }</button>
        <button class="btn ghost danger" type="button" data-action="delete" aria-label="删除 ${escapeAttr(
          item.name || scheduleId,
        )}">删除</button>
      </div>
    `;
    row.querySelector('[data-action="run"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "执行中", () => runScheduleNow(scheduleId));
    });
    row.querySelector('[data-action="toggle"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "更新中", () => toggleSchedule(scheduleId, !isEnabled));
    });
    row.querySelector('[data-action="delete"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "删除中", () => deleteSchedule(scheduleId));
    });
    fragment.appendChild(row);
  });
  refs.scheduleList.appendChild(fragment);
}

async function loadSchedules() {
  try {
    const payload = await fetchJson("/ui/api/schedules", {
      method: "GET",
      headers: headerOptions(false),
    });
    state.settingsData.ui_schedules = payload.items || [];
    renderScheduleList(payload.items || []);
  } catch (error) {
    refs.scheduleStatus.textContent = `加载定时任务失败: ${error.message}`;
  }
}

async function createSchedule() {
  if (!selectedCollectorIdentityIsRunnable(refs.scheduleIdentity)) {
    setCollectorStatus(
      refs.scheduleStatus,
      "当前选中的身份已不可路由，请改用自动路由或选择其他身份",
      "error",
    );
    refs.scheduleIdentity.focus();
    return;
  }
  setCollectorStatus(refs.scheduleStatus, "正在创建定时任务…");
  try {
    if (refs.scheduleSource.value !== "settings" && !(await ensureSettings())) throw new Error("无法读取账号配置");
    const payload = schedulePayloadFromForm();
    await fetchJson("/ui/api/schedules", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify(payload),
    });
    setCollectorStatus(refs.scheduleStatus, "定时任务创建成功", "success");
    await loadSchedules();
    setApiStatus("就绪", "ok");
  } catch (error) {
    setCollectorStatus(refs.scheduleStatus, `创建失败: ${error.message}`, "error");
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function toggleSchedule(scheduleId, enabled) {
  try {
    await fetchJson(`/ui/api/schedules/${encodeURIComponent(scheduleId)}/toggle`, {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({ enabled }),
    });
    await loadSchedules();
    setCollectorStatus(refs.scheduleStatus, "定时任务状态已更新", "success");
  } catch (error) {
    setCollectorStatus(refs.scheduleStatus, `更新失败: ${error.message}`, "error");
  }
}

async function runScheduleNow(scheduleId) {
  setCollectorStatus(refs.scheduleStatus, "正在创建下载任务…");
  try {
    const result = await fetchJson(`/ui/api/schedules/${encodeURIComponent(scheduleId)}/run`, {
      method: "POST",
      headers: headerOptions(false),
    });
    if (result.overlap_action === "enqueue") {
      setCollectorStatus(
        refs.scheduleStatus,
        `已触发执行: ${result.task?.task_id || scheduleId}`,
        "success",
      );
    } else if (result.overlap_action === "skip") {
      setCollectorStatus(
        refs.scheduleStatus,
        `已有任务 ${result.task?.task_id || "-"}，本次已跳过`,
        "warn",
      );
    } else {
      setCollectorStatus(
        refs.scheduleStatus,
        `已有任务 ${result.task?.task_id || "-"}，未创建重复任务`,
        "warn",
      );
    }
    if (result?.task) {
      renderTaskResult(result.task);
      await loadTaskList();
    }
  } catch (error) {
    setCollectorStatus(refs.scheduleStatus, `触发失败: ${error.message}`, "error");
  }
}

async function deleteSchedule(scheduleId) {
  try {
    await fetchJson(`/ui/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "DELETE",
      headers: headerOptions(false),
    });
    setCollectorStatus(refs.scheduleStatus, "定时任务已删除", "success");
    await loadSchedules();
  } catch (error) {
    setCollectorStatus(refs.scheduleStatus, `删除失败: ${error.message}`, "error");
  }
}

async function repairCollectMonitorIdentity(identityId) {
  switchTab("collectors", { load: false });
  refs.collectorPlatformFilter.value = "douyin";
  refs.collectorStatusFilter.value = "all";
  await loadTabData("collectors");
  const identity = collectorIdentityById(identityId);
  if (!identity) {
    setCollectorStatus(
      refs.collectorListStatus,
      "未找到本次失败使用的身份，请选择抖音身份，再点击“管理账号登录”。",
      "error",
    );
    refs.collectorIdentityList.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const card = Array.from(
    refs.collectorIdentityList.querySelectorAll("[data-identity-id]"),
  ).find((item) => item.dataset.identityId === identity.identity_id);
  const loginButton = card?.querySelector('[data-collector-action="login-browser"]');
  card?.scrollIntoView({ behavior: "smooth", block: "center" });
  await openCollectorLoginBrowser(identity, loginButton || refs.collectorCreateBtn);
}

function renderCollectMonitorList(items) {
  if (!refs.monitorList) {
    return;
  }
  const expanded = new Map(Array.from(refs.monitorList.querySelectorAll("details[data-monitor]"),
    (details) => [details.dataset.monitor, details.open]));
  const activeControl = document.activeElement?.closest("[data-action]");
  const activeRow = activeControl?.closest("[data-monitor-row]");
  refs.monitorList.replaceChildren();
  if (!Array.isArray(items) || !items.length) {
    refs.monitorList.innerHTML =
      '<div class="task-row"><div class="task-main"><span class="task-endpoint">暂无收藏夹监控</span></div></div>';
    return;
  }
  const fragment = document.createDocumentFragment();
  items.forEach((item) => {
    const lastResult = item?.last_result && typeof item.last_result === "object" ? item.last_result : {};
    const works = item.monitor_mode === "works";
    const live = item.live_progress;
    const isEnabled = parseBooleanValue(item.enabled, false);
    const scheduleId = String(item.schedule_id || "");
    const hasLastResult = Object.keys(lastResult).length > 0;
    const lastRunOk = hasLastResult ? parseBooleanValue(lastResult.ok, false) : null;
    const barkConfigured = Boolean(String(item.bark_url || "").trim());
    let statusClass = "is-pending";
    let statusLabel = "等待首次运行";
    if (live) {
      statusClass = "is-running";
      statusLabel = "执行中";
    } else if (!isEnabled) {
      statusClass = "is-muted";
      statusLabel = "已停用";
    } else if (lastRunOk === true) {
      statusClass = "is-success";
      statusLabel = "上次运行正常";
    } else if (lastRunOk === false) {
      statusClass = "is-error";
      statusLabel = "上次运行失败";
    }
    const lastError = String(lastResult.error || "").trim();
    const lastErrorCode = String(lastResult.error_code || "").trim();
    const requiresLogin =
      parseBooleanValue(lastResult.requires_login, false) ||
      lastResult.action === "reauthenticate_identity" ||
      lastErrorCode === "douyin_auth_required";
    const failedIdentityId = String(
      lastResult.selected_identity_id || item.identity_id || "",
    ).trim();
    const row = document.createElement("div");
    row.className = "task-row";
    row.dataset.monitorRow = scheduleId;
    row.innerHTML = `
      <span class="task-state-text ${statusClass}">${escapeHtml(statusLabel)}</span>
      <div class="task-main">
        <span class="task-id">${escapeHtml(scheduleId || "-")}</span>
        <span class="task-endpoint">${escapeHtml(item.name || "-")} · collect_id=${escapeHtml(
      item.collect_id || "-",
    )}</span>
        <span class="task-time">
          ${works ? "作品监控" : "账号监控 · limit " + escapeHtml(item.limit || "-")} · 每 ${escapeHtml(item.interval_minutes || "-")} 分钟 · 下次 ${escapeHtml(item.next_run_at || "-")}
        </span>
        <span class="task-time">
          上次 ${escapeHtml(item.last_run_at || "-")} · 作品 ${escapeHtml(
      lastResult.fetched_aweme || 0,
    )} · ${works
      ? escapeHtml(worksSummary(lastResult))
      : `新增 ${escapeHtml(lastResult.added_accounts || 0)} · 去重 ${escapeHtml(lastResult.duplicate_accounts || 0)}`}
        </span>
        ${
          lastRunOk === false
            ? `<span class="task-time task-result-error">${escapeHtml(
                [lastErrorCode, lastError].filter(Boolean).join(" · ") || "本轮执行失败",
              )}</span>`
            : ""
        }
        <span class="task-time">身份 ${escapeHtml(
          collectorIdentityReferenceLabel(item.identity_id),
        )}</span>
        <span class="task-time task-notification ${barkConfigured ? "is-configured" : ""}">
          ${barkConfigured ? (works ? "Bark：作品保存后通知" : "Bark：异常或发现新增账号时通知") : "Bark：未配置"}
        </span>
      </div>
      <div class="task-actions">
        ${
          requiresLogin
            ? `<button class="btn primary" type="button" data-action="reauthenticate" aria-label="重新登录 ${escapeAttr(
                item.name || scheduleId,
              )} 使用的采集身份">重新登录身份</button>`
            : ""
        }
        <button class="btn ghost" type="button" data-action="run" aria-label="立即执行 ${escapeAttr(
          item.name || scheduleId,
        )}" ${live ? "disabled" : ""}>立即执行</button>
        <button class="btn ghost" type="button" data-action="toggle" aria-label="${
          isEnabled ? "停用" : "启用"
        } ${escapeAttr(item.name || scheduleId)}">${isEnabled ? "停用" : "启用"}</button>
        <button class="btn ghost danger" type="button" data-action="delete" aria-label="删除 ${escapeAttr(
          item.name || scheduleId,
        )}">删除</button>
      </div>
    `;
    row.querySelector('[data-action="run"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "执行中", () => runCollectMonitorNow(scheduleId));
    });
    row.querySelector('[data-action="reauthenticate"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "正在打开", () =>
        repairCollectMonitorIdentity(failedIdentityId),
      );
    });
    row.querySelector('[data-action="toggle"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "更新中", () =>
        toggleCollectMonitor(scheduleId, !isEnabled),
      );
    });
    row.querySelector('[data-action="delete"]')?.addEventListener("click", (event) => {
      withBusyButton(event.currentTarget, "删除中", () => deleteCollectMonitor(scheduleId));
    });
    const run = live || (item.last_scrape_progress?.accounts?.length ? item.last_scrape_progress : null);
    if (run) {
      const accounts = run.accounts || [];
      const finished = accounts.filter((account) => !["pending", "running"].includes(account.status)).length;
      const total = accounts.reduce((count, account) => count + (account.new_works || 0), 0);
      const details = document.createElement("details");
      details.className = "monitor-crawl";
      details.dataset.monitor = scheduleId;
      details.open = expanded.get(scheduleId) ?? true;
      const heading = document.createElement("summary");
      heading.textContent = live
        ? `${run.label || "执行中"}${accounts.length ? ` · ${finished} / ${accounts.length} 个账号 · ${total} 件新入库` : ""}`
        : `最近一次新增账号采集 · ${accounts.length} 个账号${accounts.some((account) => account.new_works !== undefined) ? ` · ${total} 件新入库` : ""}`;
      if (!live && run.finished_at) heading.textContent += ` · ${run.finished_at}`;
      details.append(heading);
      if (live && accounts.length) {
        const progress = document.createElement("progress");
        progress.max = accounts.length;
        progress.value = finished;
        progress.setAttribute("aria-label", "收藏夹新增账号采集进度");
        details.append(progress);
      }
      if (accounts.length) {
        const statuses = { pending: "等待", running: "采集中", success: "成功", skipped: "跳过", failed: "失败", done: "已处理" };
        const list = document.createElement("ul");
        for (const account of accounts) {
          const entry = document.createElement("li");
          const url = safeExternalHttpUrl(account.url);
          const name = document.createElement(url ? "a" : "span");
          name.textContent = account.name || conciseAccountUrl(account.url) || "未命名账号";
          if (url) {
            name.href = url;
            name.target = "_blank";
            name.rel = "noopener noreferrer";
          }
          const status = document.createElement("span");
          status.className = `task-state-text ${taskStateClass(account.status)}`;
          status.textContent = statuses[account.status] || "—";
          const count = document.createElement("span");
          count.textContent = account.new_works === undefined ? "—" : `${account.new_works} 件新入库`;
          entry.append(name, status, count);
          list.append(entry);
        }
        details.append(list);
      }
      row.append(details);
    }
    fragment.appendChild(row);
  });
  refs.monitorList.appendChild(fragment);
  if (activeRow) {
    const replacement = Array.from(refs.monitorList.querySelectorAll("[data-monitor-row]"))
      .find((row) => row.dataset.monitorRow === activeRow.dataset.monitorRow);
    const button = Array.from(replacement?.querySelectorAll("[data-action]") || [])
      .find((element) => element.dataset.action === activeControl.dataset.action);
    button?.focus({ preventScroll: true });
  }
}

let monitorRequest = 0;
let monitorRequestPending = false;

async function loadCollectMonitors() {
  const request = ++monitorRequest;
  monitorRequestPending = true;
  try {
    const payload = await fetchJson("/ui/api/collect-monitors", {
      method: "GET",
      headers: headerOptions(false),
    });
    if (request !== monitorRequest) return;
    if (refs.monitorStatus.dataset.monitorLoadError) {
      delete refs.monitorStatus.dataset.monitorLoadError;
      refs.monitorStatus.textContent = "";
    }
    const items = payload.items || [];
    if (refs.monitorList.childElementCount && JSON.stringify(items) === JSON.stringify(state.collectMonitorItems)) return;
    state.collectMonitorItems = items;
    renderCollectMonitorList(items);
  } catch (error) {
    if (request !== monitorRequest) return;
    refs.monitorStatus.dataset.monitorLoadError = "1";
    refs.monitorStatus.textContent = `加载监控失败：${error.message}`;
  } finally {
    if (request === monitorRequest) monitorRequestPending = false;
  }
}

async function createCollectMonitor() {
  if (refs.monitorMode.value === "works" && !refs.monitorIdentity.value) {
    setCollectorStatus(refs.monitorStatus, "请选择收藏夹所属的采集身份", "error");
    refs.monitorIdentity.focus();
    return;
  }
  if (!selectedCollectorIdentityIsRunnable(refs.monitorIdentity)) {
    refs.monitorStatus.textContent = "当前选中的身份已不可路由，请改用自动路由或选择其他身份";
    refs.monitorIdentity.focus();
    return;
  }
  refs.monitorStatus.textContent = "正在创建收藏夹监控…";
  try {
    const payload = collectMonitorPayloadFromForm(refs);
    await fetchJson("/ui/api/collect-monitors", {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify(payload),
    });
    refs.monitorStatus.textContent = "收藏夹监控创建成功";
    await loadCollectMonitors();
    setApiStatus("就绪", "ok");
  } catch (error) {
    refs.monitorStatus.textContent = `创建失败: ${error.message}`;
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

async function toggleCollectMonitor(scheduleId, enabled) {
  try {
    await fetchJson(`/ui/api/collect-monitors/${encodeURIComponent(scheduleId)}/toggle`, {
      method: "POST",
      headers: headerOptions(true),
      body: JSON.stringify({ enabled }),
    });
    setCollectorStatus(refs.monitorStatus, "监控状态已更新", "success");
    await loadCollectMonitors();
  } catch (error) {
    setCollectorStatus(refs.monitorStatus, `更新失败: ${error.message}`, "error");
  }
}

async function runCollectMonitorNow(scheduleId) {
  setCollectorStatus(refs.monitorStatus, "正在检查收藏夹…");
  try {
    const payload = await fetchJson(`/ui/api/collect-monitors/${encodeURIComponent(scheduleId)}/run`, {
      method: "POST",
      headers: headerOptions(false),
    });
    const result = payload?.result || {};
    if (result.ok) {
      setCollectorStatus(
        refs.monitorStatus,
        result.monitor_mode === "works" ? worksSummary(result)
          : `执行完成: 新增 ${result.added_accounts || 0} · 去重 ${result.duplicate_accounts || 0}`,
        "success",
      );
    } else {
      setCollectorStatus(
        refs.monitorStatus,
        `执行失败: ${[result.error_code, result.error].filter(Boolean).join(" · ") || "unknown"}`,
        "error",
      );
    }
    await loadCollectMonitors();
    if (payload?.result?.immediate_result) {
      refs.workflowAccountSummary.textContent = `监控触发下载: ${payload.result.immediate_result.message || "-"}`;
    }
  } catch (error) {
    setCollectorStatus(refs.monitorStatus, `触发失败: ${error.message}`, "error");
  }
}

async function deleteCollectMonitor(scheduleId) {
  try {
    await fetchJson(`/ui/api/collect-monitors/${encodeURIComponent(scheduleId)}`, {
      method: "DELETE",
      headers: headerOptions(false),
    });
    setCollectorStatus(refs.monitorStatus, "监控已删除", "success");
    await loadCollectMonitors();
  } catch (error) {
    setCollectorStatus(refs.monitorStatus, `删除失败: ${error.message}`, "error");
  }
}

function formatWorkflowAccountSummary(task) {
  const endpoint = String(task?.endpoint || "");
  if (!endpoint.endsWith("/account_batch")) {
    return "";
  }
  const result = task?.result;
  const data = result && typeof result === "object" ? result.data : null;
  if (!data || typeof data !== "object") {
    return `${task?.status || "-"} · ${endpoint}`;
  }
  const parts = [task?.status || "-"];
  const numericFields = [
    ["total", "total"],
    ["queued", "queued"],
    ["success", "success"],
    ["failed", "failed"],
    ["skipped", "skipped"],
  ];
  for (const [key, label] of numericFields) {
    const value = Number(data[key]);
    if (Number.isFinite(value) && value >= 0) {
      parts.push(`${label} ${value}`);
    }
  }
  const markBackfilled = Number(data.mark_backfilled);
  if (Number.isFinite(markBackfilled) && markBackfilled > 0) {
    parts.push(`mark回填 ${markBackfilled}`);
  }
  const earliestUpdated = Number(data.earliest_updated);
  if (Number.isFinite(earliestUpdated) && earliestUpdated > 0) {
    parts.push(`earliest更新 ${earliestUpdated}`);
  }
  return parts.join(" · ");
}

const TASK_STATUS_LABELS = {
  pending: "排队中",
  running: "执行中",
  pausing: "暂停中",
  paused: "已暂停",
  canceling: "取消中",
  canceled: "已取消",
  success: "成功",
  partial_success: "部分成功",
  failed: "失败",
};

function taskStatusLabel(status) {
  const normalized = String(status || "");
  return TASK_STATUS_LABELS[normalized] || normalized || "未知";
}

const TASK_ENDPOINT_LABELS = {
  "/workflow/douyin/account_batch": "抖音账号批量采集",
  "/workflow/tiktok/account_batch": "TikTok 账号批量采集",
  "/workflow/douyin/detail_batch": "抖音作品批量下载",
  "/workflow/tiktok/detail_batch": "TikTok 作品批量下载",
  "/workflow/accounts/avatar_batch": "账户头像批量更新",
};

const ACTIVE_TASK_STATUSES = new Set([
  "pending",
  "running",
  "pausing",
  "paused",
  "canceling",
]);
const TASK_POLL_ACTIVE_MS = 2000;
const TASK_POLL_IDLE_MS = 15000;

function taskEndpointLabel(endpoint, refill = false) {
  if (refill) return "抖音作品核验与补全";
  const normalized = String(endpoint || "");
  return TASK_ENDPOINT_LABELS[normalized] || normalized || "未知任务";
}

function taskStateClass(status) {
  const normalized = String(status || "");
  if (normalized === "running") return "is-running";
  if (["partial_success", "paused", "pausing", "canceling", "skipped"].includes(normalized)) {
    return "is-warning";
  }
  if (normalized === "pending") return "is-pending";
  if (normalized === "success") {
    return "is-success";
  }
  if (normalized === "failed") return "is-error";
  return "is-muted";
}

function taskMatchesFilter(task, filter) {
  const status = String(task?.status || "");
  if (filter === "active") {
    return ACTIVE_TASK_STATUSES.has(status);
  }
  if (filter === "attention") {
    return (
      ["partial_success", "failed", "canceled"].includes(status) ||
      Number(task?.account_summary?.failed || 0) > 0
    );
  }
  if (filter === "complete") {
    return status === "success" && Number(task?.account_summary?.failed || 0) === 0;
  }
  return true;
}

function taskMatchesSearch(task, search) {
  const normalized = String(search || "").trim().toLocaleLowerCase("zh-CN");
  if (!normalized) {
    return true;
  }
  return [
    task?.task_id,
    task?.endpoint,
    taskEndpointLabel(task?.endpoint, task?.refill),
    taskStatusLabel(task?.status),
    task?.message,
    task?.error,
  ].some((value) => String(value || "").toLocaleLowerCase("zh-CN").includes(normalized));
}

function normalizeTaskProgress(task) {
  const progress = task?.progress && typeof task.progress === "object" ? task.progress : {};
  const total = Math.max(0, Number(progress.total || 0));
  const current = Math.max(0, Math.min(total || Number.MAX_SAFE_INTEGER, Number(progress.current || 0)));
  const percent = total
    ? Math.max(0, Math.min(100, Number(progress.percent ?? Math.round((current * 100) / total))))
    : 0;
  return {
    current,
    total,
    percent,
    success: Math.max(0, Number(progress.success || 0)),
    failed: Math.max(0, Number(progress.failed || 0)),
    skipped: Math.max(0, Number(progress.skipped || 0)),
    label: String(progress.label || ""),
  };
}

function taskRenderKey(task) {
  const progress = normalizeTaskProgress(task);
  const summary =
    task?.account_summary && typeof task.account_summary === "object"
      ? task.account_summary
      : {};
  return [
    task?.task_id,
    task?.endpoint,
    task?.status,
    task?.updated_at,
    task?.message,
    task?.error,
    task?.pause_supported,
    task?.recovered_after_restart,
    progress.current,
    progress.total,
    progress.percent,
    progress.success,
    progress.failed,
    progress.skipped,
    progress.label,
    summary.total,
    summary.success,
    summary.failed,
    summary.skipped,
    summary.pending,
  ]
    .map((value) => String(value ?? ""))
    .join("\u001f");
}

function taskListRenderKey(items) {
  return items.map((task) => taskRenderKey(task)).join("\u001e");
}

function formatOverviewCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    return "—";
  }
  return new Intl.NumberFormat("zh-CN", {
    maximumFractionDigits: 0,
  }).format(number);
}

function formatOverviewDate(value) {
  const text = String(value || "").trim();
  if (!text) {
    return "—";
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
    ? text.replace(" ", "T")
    : text;
  return formatFileDate(normalized);
}

function scheduleOverviewRefresh(mediaStatus) {
  if (state.overviewRefreshTimer) {
    window.clearTimeout(state.overviewRefreshTimer);
    state.overviewRefreshTimer = null;
  }
  if (!["scanning", "refreshing"].includes(mediaStatus)) {
    return;
  }
  state.overviewRefreshTimer = window.setTimeout(() => {
    state.overviewRefreshTimer = null;
    if (!document.hidden && state.activeTab === "workbench") {
      loadOverview();
    }
  }, mediaStatus === "scanning" ? 4000 : 8000);
}

let overviewLastPayload = null;
let overviewCollectorRange = "24h";
try {
  const saved = localStorage.getItem("webui.overview.collector_range");
  if (["1h", "24h", "7d", "all"].includes(saved)) overviewCollectorRange = saved;
} catch { /* Storage can be unavailable in private browsers. */ }

function renderOverview(payload) {
  overviewLastPayload = payload;
  const rangeSelect = document.getElementById("overview-collector-range");
  if (rangeSelect) {
    rangeSelect.value = overviewCollectorRange;
    rangeSelect.onchange = () => {
      overviewCollectorRange = rangeSelect.value;
      try { localStorage.setItem("webui.overview.collector_range", overviewCollectorRange); } catch {}
      renderOverview(overviewLastPayload);
    };
  }
  const media = payload?.media && typeof payload.media === "object" ? payload.media : {};
  const crawl = payload?.crawl && typeof payload.crawl === "object" ? payload.crawl : {};
  const collectors =
    payload?.collectors && typeof payload.collectors === "object" ? payload.collectors : {};
  const maintenance =
    payload?.maintenance && typeof payload.maintenance === "object" ? payload.maintenance : {};
  const storage = media?.storage && typeof media.storage === "object" ? media.storage : {};
  const integrity = media?.integrity && typeof media.integrity === "object" ? media.integrity : {};
  const hasMediaStats = Number.isFinite(Number(media.size));

  refs.overviewMediaSize.textContent = hasMediaStats ? formatFileSize(media.size) : "—";
  refs.overviewVideoCount.textContent = hasMediaStats
    ? formatOverviewCount(media.videos)
    : "—";
  refs.overviewImageCount.textContent = hasMediaStats
    ? formatOverviewCount(media.images)
    : "—";
  refs.overviewFileCount.textContent = hasMediaStats
    ? formatOverviewCount(media.files)
    : "—";
  refs.overviewStoragePercent.textContent = Number.isFinite(Number(storage.used_percent))
    ? `${Number(storage.used_percent).toFixed(1)}%`
    : "—";
  refs.overviewStorageFree.textContent = Number.isFinite(Number(storage.free))
    ? formatFileSize(storage.free)
    : "—";
  const integrityCount =
    Number(integrity.zero_byte_files || 0) +
    Number(integrity.temporary_files || 0) +
    Number(integrity.scan_errors || 0);
  refs.overviewIntegrityCount.textContent = hasMediaStats
    ? formatOverviewCount(integrityCount)
    : "—";
  refs.overviewStoragePercent.dataset.state = Number(storage.alert_level || 0) >= 85
    ? "error"
    : Number(storage.alert_level || 0) >= 75
      ? "warning"
      : "ok";

  const platformStats = document.getElementById("overview-media-platforms");
  if (platformStats) {
    const breakdown = media.platforms;
    platformStats.innerHTML = breakdown ? `<table>
      <thead><tr><th scope="col">平台</th><th scope="col">视频</th><th scope="col">图片</th><th scope="col">文件</th><th scope="col">空间</th></tr></thead>
      <tbody>${[["douyin", "抖音"], ["tiktok", "TikTok"]]
        .map(([key, label]) => {
          const row = breakdown[key] || {};
          return `<tr><th scope="row">${label}</th><td>${formatOverviewCount(row.videos)}</td><td>${formatOverviewCount(row.images)}</td><td>${formatOverviewCount(row.files)}</td><td>${formatFileSize(Number(row.size || 0))}</td></tr>`;
        }).join("")}</tbody></table>` : '<span class="muted">平台明细等待后台统计</span>';
  }

  const mediaMeta = [];
  const otherLocal = media.platforms?.unclassified;
  if (Number(otherLocal?.files) > 0) {
    mediaMeta.push(`其他本地文件 ${formatOverviewCount(otherLocal.files)} · ${formatFileSize(Number(otherLocal.size || 0))}（计入总量）`);
  }
  if (media.status === "scanning") {
    mediaMeta.push("正在后台统计大型下载目录");
  } else if (media.status === "refreshing") {
    mediaMeta.push("正在后台刷新，当前显示上次统计");
  } else if (media.status === "error") {
    mediaMeta.push(media.error || "媒体目录统计失败");
  }
  if (hasMediaStats) {
    mediaMeta.push(`文件夹 ${formatOverviewCount(media.folders)}`);
    mediaMeta.push(`其他文件 ${formatOverviewCount(media.other_files)}`);
    mediaMeta.push(`零字节 ${formatOverviewCount(integrity.zero_byte_files || 0)}`);
    mediaMeta.push(`临时残留 ${formatOverviewCount(integrity.temporary_files || 0)}`);
  }
  if (media.latest_updated_at) {
    mediaMeta.push(`最新媒体 ${formatOverviewDate(media.latest_updated_at)}`);
  } else if (media.refreshed_at) {
    mediaMeta.push(`统计于 ${formatOverviewDate(media.refreshed_at)}`);
  }
  refs.overviewMediaMeta.textContent = mediaMeta.join(" · ") || "等待首次后台统计";
  if (media.status === "error") {
    refs.overviewMediaMeta.dataset.state = "error";
  } else {
    delete refs.overviewMediaMeta.dataset.state;
  }

  const currentTask = crawl.current || null;
  const displayTask = currentTask || crawl.latest || null;
  const latestEnded = crawl.latest_ended || null;
  const latestSuccess = crawl.latest_success || null;
  const taskStatus = String(displayTask?.status || "");
  refs.overviewCrawlStatus.textContent = displayTask
    ? `${taskStatusLabel(taskStatus)}${displayTask.recovered_after_restart ? " · 已恢复" : ""}`
    : "暂无任务";
  if (["pending", "running", "pausing", "paused", "canceling"].includes(taskStatus)) {
    refs.overviewCrawlStatus.dataset.state = "running";
  } else if (taskStatus === "partial_success") {
    refs.overviewCrawlStatus.dataset.state = "warning";
  } else if (["failed", "canceled"].includes(taskStatus)) {
    refs.overviewCrawlStatus.dataset.state = "failed";
  } else if (displayTask?.status === "success") {
    refs.overviewCrawlStatus.dataset.state = "success";
  } else {
    delete refs.overviewCrawlStatus.dataset.state;
  }

  const progress = normalizeTaskProgress(displayTask);
  refs.overviewCrawlProgressBlock.hidden = !displayTask || progress.total <= 0;
  refs.overviewCrawlTask.textContent = displayTask?.task_id || "—";
  refs.overviewCrawlProgressValue.textContent = `${formatOverviewCount(
    progress.current,
  )} / ${formatOverviewCount(progress.total)}`;
  refs.overviewCrawlProgress.value = progress.percent;
  refs.overviewCrawlProgress.textContent = `${progress.percent}%`;
  refs.overviewCrawlStarted.textContent = formatOverviewDate(
    (currentTask || displayTask)?.started_at || (currentTask || displayTask)?.created_at,
  );
  refs.overviewCrawlFinished.textContent = formatOverviewDate(
    latestEnded?.finished_at || (!currentTask ? displayTask?.finished_at : ""),
  );

  const crawlMeta = [];
  if (displayTask && progress.total > 0) {
    crawlMeta.push(`成功 ${formatOverviewCount(progress.success)}`);
    crawlMeta.push(`失败 ${formatOverviewCount(progress.failed)}`);
    if (Number(displayTask.throughput_per_minute || 0) > 0) {
      crawlMeta.push(`速度 ${Number(displayTask.throughput_per_minute).toFixed(1)} 账号/分钟`);
    }
    if (displayTask.eta_at) {
      crawlMeta.push(`预计完成 ${formatOverviewDate(displayTask.eta_at)}`);
    }
  }
  if (latestSuccess?.finished_at) {
    crawlMeta.push(`最近完整成功 ${formatOverviewDate(latestSuccess.finished_at)}`);
  } else if (displayTask?.updated_at) {
    crawlMeta.push(`状态更新 ${formatOverviewDate(displayTask.updated_at)}`);
  }
  refs.overviewCrawlMeta.textContent = crawlMeta.join(" · ") || "等待任务记录";

  refs.overviewCollectorTotal.textContent = formatOverviewCount(collectors.total);
  refs.overviewCollectorRoutable.textContent = formatOverviewCount(collectors.routable);
  refs.overviewCollectorProxy.textContent = formatOverviewCount(collectors.proxy_configured);
  refs.overviewCollectorLeases.textContent = formatOverviewCount(collectors.active_leases);
  const recent = collectors.statistics?.windows?.[overviewCollectorRange];
  const allHistory = overviewCollectorRange === "all";
  refs.overviewCollectorRisk.textContent = formatOverviewCount(allHistory ? collectors.risk_failures : recent?.risk_failures);
  refs.overviewCollectorRisk.previousElementSibling.textContent = allHistory ? "403 / 风控 · 全部历史" : `403 / 风控 · ${rangeSelect?.selectedOptions[0]?.textContent || "最近 24 小时"}`;
  refs.overviewCollectorCooldown.textContent = formatOverviewCount(collectors.cooldown);
  const platforms = collectors.platforms || {};
  refs.overviewCollectorMeta.textContent = [
    `抖音 ${formatOverviewCount(platforms.douyin)}`,
    `TikTok ${formatOverviewCount(platforms.tiktok)}`,
    `匿名 ${formatOverviewCount(collectors.anonymous)}`,
    `Cookie ${formatOverviewCount(collectors.cookie_configured)}`,
    `路由身份 + 代理 ${formatOverviewCount(collectors.route_and_proxy)}`,
    `需处理 ${formatOverviewCount(collectors.attention)}`,
  ].join(" · ");
  const coverage = !allHistory && recent?.partial
    ? ` · 近期统计自 ${formatOverviewDate(collectors.statistics.started_at)} 起累计，所选时段尚未完整覆盖`
    : !allHistory && !recent ? " · 近期统计暂不可用" : "";
  refs.overviewCollectorMeta.textContent += coverage;
  const identityRows = (Array.isArray(collectors.identities) ? collectors.identities : []).map(identity => {
    if (allHistory) return identity;
    const counts = recent?.identities?.[identity.identity_id] || { successes: 0, failures: 0, risk_failures: 0 };
    const attempts = counts.successes + counts.failures;
    return { ...identity, ...counts, success_rate: attempts ? counts.successes / attempts * 100 : null };
  });
  refs.overviewIdentityHealth.innerHTML = identityRows.length
    ? identityRows
        .map((identity) => {
          const successRate = identity.success_rate != null && Number.isFinite(Number(identity.success_rate))
            ? `${Number(identity.success_rate).toFixed(1)}%`
            : allHistory ? "暂无样本" : recent ? "近期无采集结果" : "近期统计暂不可用";
          const cooldown = identity.cooldown_until
            ? ` · 冷却至 ${escapeHtml(formatOverviewDate(identity.cooldown_until))}`
            : "";
          const authMode = identity.platform === "tiktok"
            ? ` · ${escapeHtml(collectorAuthModeLabel(identity.auth_mode))}`
            : "";
          return `<div class="overview-identity-row">
            <strong>${escapeHtml(identity.name || identity.identity_id || "未命名身份")}</strong>
            <span>${loginBadge(identity.login)} ${escapeHtml(identity.platform || "-")}${authMode} · 成功率 ${successRate} · 成功 ${formatOverviewCount(identity.successes)} / 失败 ${formatOverviewCount(identity.failures)} · 403/风控 ${formatOverviewCount(identity.risk_failures)}${cooldown}</span>
          </div>`;
        })
        .join("")
    : '<span class="overview-identity-empty">暂无采集身份</span>';

  const generatedAt = formatOverviewDate(payload?.generated_at);
  const freshnessParts = [`概览更新 ${generatedAt}`];
  if (["scanning", "refreshing"].includes(media.status)) {
    freshnessParts.push("媒体统计进行中");
  } else if (media.refreshed_at) {
    freshnessParts.push(`媒体统计 ${formatOverviewDate(media.refreshed_at)}`);
  }
  if (maintenance.latest_snapshot?.created_at) {
    freshnessParts.push(`最近备份 ${formatOverviewDate(maintenance.latest_snapshot.created_at)}`);
  }
  refs.overviewFreshness.textContent = freshnessParts.join(" · ");
  delete refs.overviewFreshness.dataset.state;
  refs.overview.setAttribute("aria-busy", "false");
  scheduleOverviewRefresh(media.status);
}

async function createOverviewSnapshot() {
  const payload = await fetchJson("/ui/api/maintenance/snapshot", {
    method: "POST",
    headers: headerOptions(false),
  });
  refs.overviewFreshness.textContent = `${payload.message || "备份完成"} · ${payload.snapshot?.name || ""}`;
  await loadOverview();
}

async function startOverviewIntegrityScan() {
  const payload = await fetchJson("/ui/api/maintenance/integrity-scan", {
    method: "POST",
    headers: headerOptions(false),
  });
  refs.overviewFreshness.textContent = payload.message || "媒体完整性扫描已启动";
  scheduleOverviewRefresh(payload.media?.status || "scanning");
}

async function loadOverview({ refreshMedia = false } = {}) {
  if (state.overviewLoading || !refs.overview) {
    return;
  }
  state.overviewLoading = true;
  refs.overview.setAttribute("aria-busy", "true");
  try {
    const query = refreshMedia ? "?refresh_media=true" : "";
    const payload = await fetchJson(`/ui/api/overview${query}`, {
      method: "GET",
      headers: headerOptions(false),
    });
    renderOverview(payload);
  } catch (error) {
    refs.overviewFreshness.textContent = `概览暂时不可用：${error.message}`;
    refs.overviewFreshness.dataset.state = "error";
    refs.overview.setAttribute("aria-busy", "false");
  } finally {
    state.overviewLoading = false;
  }
}

function renderTaskProgress(task) {
  const progress = normalizeTaskProgress(task);
  const visible = progress.total > 0;
  refs.taskProgressBlock.hidden = !visible;
  if (!visible) {
    return;
  }
  refs.taskProgress.value = progress.percent;
  refs.taskProgress.textContent = `${progress.percent}%`;
  refs.taskProgressLabel.textContent = progress.label || taskStatusLabel(task.status);
  refs.taskProgressValue.textContent = `${progress.current} / ${progress.total}`;
  refs.taskProgressMeta.textContent = `成功 ${progress.success} · 失败 ${progress.failed} · 跳过 ${progress.skipped} · ${progress.percent}%`;
}

const TASK_ACCOUNT_STATUS_LABELS = {
  pending: "等待",
  running: "执行中",
  success: "成功",
  failed: "失败",
  skipped: "跳过",
};

const TASK_ACCOUNT_CATEGORY_LABELS = {
  identity: "身份 / 风控",
  visibility: "私密 / 可见性",
  account_unavailable: "账号不可用",
  network: "网络 / 代理",
  download: "下载 / 保存",
  parse: "解析失败",
  other: "其他",
};

const TASK_ACCOUNT_OUTCOME_LABELS = {
  success: "采集完成",
  no_matching_items: "没有符合范围的新作品",
  no_works: "账号暂无作品",
  account_deleted: "账号已注销或不可访问",
  account_banned: "账号已封禁",
  account_muted: "账号已禁言",
  account_follow_restricted: "账号关注受限",
  target_removed: "账号已移出采集名单",
  invalid_account_url: "账号链接无效",
  private_followed_empty: "已关注的私密账号未返回作品",
  private_not_visible: "私密账号对当前身份不可见",
  works_not_visible: "资料有作品但列表不可见",
  profile_unavailable: "账号资料不可用",
  account_items_empty: "作品列表异常为空",
  identity_forbidden: "身份或访问权限失效",
  rate_limited: "身份触发频率限制",
  risk_control: "平台风控或验证",
  api_rejected: "平台接口拒绝请求",
  request_timeout: "采集请求超时",
  network_error: "采集网络失败",
  upstream_unavailable: "平台接口暂不可用",
  parse_failed: "账号数据解析失败",
  download_failed: "作品文件下载失败",
  identity_runtime_unavailable: "身份运行环境不可用",
  legacy_empty_result: "旧版采集器未返回原因",
  runtime_error: "账号处理异常",
};

function renderTaskAccountSummary(task) {
  const isAccountBatch = String(task?.endpoint || "").endsWith("/account_batch");
  refs.taskAccountCheckpoints.hidden = !isAccountBatch;
  if (!isAccountBatch) {
    refs.taskAccountList.innerHTML = "";
    return;
  }
  const summary =
    task?.account_summary && typeof task.account_summary === "object"
      ? task.account_summary
      : {};
  const total = Number(summary.total || 0);
  refs.taskAccountSummary.textContent = total
    ? `共 ${total} · 成功 ${Number(summary.success || 0)} · 失败 ${Number(
        summary.failed || 0,
      )} · 无需下载 ${Number(summary.skipped || 0)} · 等待 ${Number(summary.pending || 0)}`
    : "任务开始后生成账号快照";
}

function syncAccountTablesFromPayload(payload) {
  if (Array.isArray(payload?.accounts_urls)) {
    setAccountRows("douyin", payload.accounts_urls);
  }
  if (Array.isArray(payload?.accounts_urls_tiktok)) {
    setAccountRows("tiktok", payload.accounts_urls_tiktok);
  }
  if (Array.isArray(payload?.deleted_accounts)) {
    setDeletedRows("douyin", payload.deleted_accounts);
  }
  if (Array.isArray(payload?.deleted_accounts_tiktok)) {
    setDeletedRows("tiktok", payload.deleted_accounts_tiktok);
  }
}

function taskAccountSelectionKey(platform, url) {
  const normalizedPlatform = platform === "tiktok" ? "tiktok" : "douyin";
  return `${normalizedPlatform}:${normalizeUrl(url)}`;
}

function selectedTaskAccountItems() {
  return Array.from(state.taskAccountSelected.values());
}

function updateTaskAccountBulkToolbar() {
  const selectedCount = state.taskAccountSelected.size;
  const visibleItems = state.taskAccountVisible;
  const selectedVisibleCount = visibleItems.filter((item) =>
    state.taskAccountSelected.has(item.key),
  ).length;
  refs.taskAccountSelectionStatus.textContent = `已选 ${selectedCount}（跨页累计） · 本页可选 ${visibleItems.length}`;
  refs.taskAccountSelectPageBtn.disabled =
    !visibleItems.length || selectedVisibleCount === visibleItems.length;
  refs.taskAccountClearSelectionBtn.disabled = !selectedCount;
  refs.taskAccountOpenSelectedBtn.disabled = !selectedCount;
  refs.taskAccountArchiveSelectedBtn.disabled = !selectedCount || state.taskAccountArchivePending;
}

function selectVisibleTaskAccounts() {
  state.taskAccountVisible.forEach((item) => {
    state.taskAccountSelected.set(item.key, item);
  });
  renderTaskAccounts(state.taskAccounts.payload || { items: [] });
}

function clearTaskAccountSelection() {
  state.taskAccountSelected.clear();
  renderTaskAccounts(state.taskAccounts.payload || { items: [] });
}

async function archiveTaskAccounts({ platform, url, mark, items, trigger }) {
  if (state.taskAccountArchivePending) return;
  const candidates = Array.isArray(items) ? items : [{ platform, url, mark }];
  const normalizedItems = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const candidateUrl = safeExternalHttpUrl(candidate?.url);
    if (!candidateUrl) {
      continue;
    }
    const candidatePlatform = candidate?.platform === "tiktok" ? "tiktok" : "douyin";
    const key = taskAccountSelectionKey(candidatePlatform, candidateUrl);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalizedItems.push({
      platform: candidatePlatform,
      url: candidateUrl,
      mark: String(candidate?.mark || conciseAccountUrl(candidateUrl) || candidateUrl),
      key,
    });
  }
  if (!normalizedItems.length) {
    return;
  }
  const normalizedPlatform = normalizedItems[0].platform;
  const samePlatformItems = normalizedItems.filter(
    (candidate) => candidate.platform === normalizedPlatform,
  );
  const archivedItems = samePlatformItems;
  const isBatch = archivedItems.length > 1;
  const taskId = state.selectedTaskId;
  state.taskAccountArchivePending = true;
  updateTaskAccountBulkToolbar();
  refs.taskAccountList.querySelectorAll(".task-account-archive").forEach((button) => {
    button.disabled = true;
  });
  const previousMarkup = trigger?.innerHTML;
  if (trigger) {
    trigger.disabled = true;
    trigger.setAttribute("aria-busy", "true");
    if (!trigger.classList.contains("account-action-icon")) {
      trigger.textContent = "移出中…";
    }
  }
  try {
    const result = await fetchJson(
      isBatch ? "/ui/api/accounts/archive-batch" : "/ui/api/accounts/archive",
      {
        method: "POST",
        headers: headerOptions(true),
        body: JSON.stringify({
          platform: normalizedPlatform,
          ...(isBatch
            ? { urls: archivedItems.map((item) => item.url) }
            : { url: archivedItems[0].url }),
          reason: `任务 ${taskId || "-"}：手动移出采集名单`,
        }),
      },
    );
    syncAccountTablesFromPayload(result);
    state.accountBoardDirty = true;
    archivedItems.forEach((item) => state.taskAccountSelected.delete(item.key));
    await loadTaskAccounts();
    if (state.selectedTaskId === taskId && state.activeTab === "workbench") {
      refs.taskAccountList.focus({ preventScroll: true });
    }
    const archivedCount = Number(result.archived_count || 0);
    setApiStatus(isBatch
      ? archivedCount ? `已将 ${archivedCount} 个账号移入删除区` : "所选账号已不在采集名单中"
      : result.archived ? `已将 ${archivedItems[0].mark} 移入删除区` : `${archivedItems[0].mark} 已不在采集名单中`,
    "ok");
  } catch (error) {
    setApiStatus(`移出失败：${error.message}，可重试`, "error");
  } finally {
    state.taskAccountArchivePending = false;
    if (trigger?.isConnected) {
      trigger.innerHTML = previousMarkup;
      trigger.removeAttribute("aria-busy");
    }
    refs.taskAccountList.querySelectorAll(".task-account-archive").forEach((button) => {
      button.disabled = false;
    });
    updateTaskAccountBulkToolbar();
  }
}

function renderTaskAccounts(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  state.taskAccounts.payload = payload;
  state.taskAccountVisible = [];
  refs.taskAccountList.innerHTML = "";
  if (!items.length) {
    refs.taskAccountList.innerHTML =
      '<div class="empty-state">当前任务还没有账号检查点。</div>';
    updateTaskAccountBulkToolbar();
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const account of items) {
    const row = document.createElement("div");
    const status = String(account.status || "pending");
    const item = account.item && typeof account.item === "object" ? account.item : {};
    const category = String(account.failure_category || "");
    const accountUrl = safeExternalHttpUrl(item.url);
    const accountUrlLabel = conciseAccountUrl(accountUrl || item.url);
    const accountName = String(item.mark || accountUrlLabel || "未命名账号");
    const selectedTask = state.taskListItems.find(
      (task) => task.task_id === state.selectedTaskId,
    );
    const platform =
      String(account.platform || "").toLowerCase() === "tiktok" ||
      String(selectedTask?.endpoint || "").toLowerCase().includes("/tiktok/")
        ? "tiktok"
        : "douyin";
    const configured = account.configured !== false;
    const selectionKey = accountUrl
      ? taskAccountSelectionKey(platform, accountUrl)
      : "";
    const selectable = status === "failed" && configured && Boolean(accountUrl);
    const selectionItem = selectable
      ? {
          platform,
          url: accountUrl,
          mark: accountName,
          key: selectionKey,
        }
      : null;
    if (!configured && selectionKey) {
      state.taskAccountSelected.delete(selectionKey);
    }
    if (selectionItem) {
      state.taskAccountVisible.push(selectionItem);
    }
    const position = Number(account.position || 0);
    const outcomeCode = String(account.outcome_code || "");
    const outcomeLabel = TASK_ACCOUNT_OUTCOME_LABELS[outcomeCode] || outcomeCode;
    const attempts = Array.isArray(account.attempted_identities)
      ? account.attempted_identities.filter((attempt) => attempt && typeof attempt === "object")
      : [];
    const attemptedIdentityIds = attempts
      .map((attempt) => String(attempt.identity_id || "").trim())
      .filter(Boolean);
    const reason = String(account.reason || "").trim();
    row.className = "task-account-row";

    const selectionControl = document.createElement(selectable ? "label" : "span");
    selectionControl.className = selectable
      ? "task-account-select"
      : "task-account-select-spacer";
    if (selectable) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = state.taskAccountSelected.has(selectionKey);
      checkbox.setAttribute("aria-label", `选择账号：${accountName}`);
      row.classList.toggle("selected", checkbox.checked);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          state.taskAccountSelected.set(selectionKey, selectionItem);
        } else {
          state.taskAccountSelected.delete(selectionKey);
        }
        row.classList.toggle("selected", checkbox.checked);
        updateTaskAccountBulkToolbar();
      });
      selectionControl.appendChild(checkbox);
    }

    const statusNode = document.createElement("span");
    statusNode.className = `task-state-text ${taskStateClass(status)}`;
    statusNode.textContent = TASK_ACCOUNT_STATUS_LABELS[status] || status;

    const main = document.createElement("div");
    main.className = "task-account-main";
    const heading = document.createElement("div");
    heading.className = "task-account-heading";
    const nameNode = accountUrl ? document.createElement("a") : document.createElement("span");
    nameNode.className = accountUrl ? "task-account-name task-account-link" : "task-account-name";
    if (accountUrl) {
      nameNode.href = accountUrl;
      nameNode.target = "_blank";
      nameNode.rel = "noopener noreferrer";
      nameNode.setAttribute("aria-label", `打开账号：${accountName}`);
    }
    const nameLabel = document.createElement("span");
    nameLabel.className = "task-account-name-label";
    nameLabel.textContent = accountName;
    nameNode.appendChild(nameLabel);
    if (accountUrl) {
      const nameIcon = document.createElement("i");
      nameIcon.dataset.lucide = "external-link";
      nameNode.appendChild(nameIcon);
    }
    heading.appendChild(nameNode);

    const meta = document.createElement("span");
    meta.className = "task-account-meta";
    meta.textContent = [`#${position}`, item.mark ? accountUrlLabel : "未设置标记"]
      .filter(Boolean)
      .join(" · ");
    if (accountUrlLabel) {
      meta.title = accountUrlLabel;
      meta.setAttribute("aria-label", `账号链接 ${accountUrlLabel}`);
    }

    const reasonNode = document.createElement("span");
    reasonNode.className = "task-account-reason";
    reasonNode.textContent =
      reason ||
      (status === "success"
        ? "账号采集及下载流程完成"
        : status === "skipped"
          ? "该账号当前无需下载"
          : status === "failed"
            ? "采集器未提供具体失败原因"
            : "等待账号处理结果");

    const diagnostics = document.createElement("dl");
    diagnostics.className = "task-account-diagnostic-grid";
    const context = account.context && typeof account.context === "object" ? account.context : {};
    const diagnosticItems = [
      ["结果", outcomeLabel],
      ["分类", TASK_ACCOUNT_CATEGORY_LABELS[category]],
      [
        "身份",
        attemptedIdentityIds.length
          ? attemptedIdentityIds.join(" → ")
          : String(account.identity_id || ""),
      ],
      [
        "路由",
        account.recovered_by_identity
          ? `已自动切换并固定 ${account.recovered_by_identity}`
          : "",
      ],
      [
        "重试",
        typeof account.retryable === "boolean" && status === "failed"
          ? account.retryable
            ? "可重试"
            : "无需重试"
          : "",
      ],
      [
        "作品",
        Number.isFinite(Number(context.item_count))
          ? `本轮 ${Number(context.item_count)} 条`
          : "",
      ],
    ].filter(([, value]) => value);
    for (const [label, value] of diagnosticItems) {
      const diagnosticItem = document.createElement("div");
      const term = document.createElement("dt");
      const description = document.createElement("dd");
      term.textContent = label;
      description.textContent = value;
      diagnosticItem.append(term, description);
      diagnostics.appendChild(diagnosticItem);
    }
    if (attempts.length) {
      diagnostics.setAttribute(
        "aria-label",
        attempts
          .map((attempt) => {
            const identityId = String(attempt.identity_id || "未命名身份");
            const label =
              TASK_ACCOUNT_OUTCOME_LABELS[String(attempt.outcome_code || "")] ||
              String(attempt.outcome_code || "未知结果");
            return `${identityId}：${label}`;
          })
          .join("；"),
      );
    }
    main.append(heading, meta, reasonNode);
    if (diagnosticItems.length) {
      main.appendChild(diagnostics);
    }

    const actions = document.createElement("div");
    actions.className = "task-account-actions";
    const action = accountUrl ? document.createElement("a") : document.createElement("span");
    action.className = accountUrl ? "btn ghost task-account-open account-action-icon" : "task-account-open";
    if (accountUrl) {
      action.href = accountUrl;
      action.target = "_blank";
      action.rel = "noopener noreferrer";
      action.setAttribute("aria-label", `在新标签页打开账号：${accountName}`);
      action.title = "打开账号主页";
      const actionIcon = document.createElement("i");
      actionIcon.dataset.lucide = "external-link";
      action.appendChild(actionIcon);
    } else {
      action.setAttribute("aria-disabled", "true");
      action.textContent = "无可用链接";
    }

    actions.appendChild(action);
    if (accountUrl) {
      const galleryAction = document.createElement("button");
      galleryAction.type = "button";
      galleryAction.className = "btn ghost task-account-gallery account-action-icon";
      galleryAction.title = "查看本地媒体";
      galleryAction.setAttribute("aria-label", `查看本地媒体：${accountName}`);
      const galleryIcon = document.createElement("i");
      galleryIcon.dataset.lucide = "folder-open";
      galleryAction.appendChild(galleryIcon);
      galleryAction.addEventListener("click", () => {
        openAccountGallery({ dataset: { platform, url: accountUrl, mark: accountName } }, galleryAction);
      });
      actions.appendChild(galleryAction);
    }
    if (status === "failed" && accountUrl) {
      if (configured) {
        const archiveAction = document.createElement("button");
        archiveAction.type = "button";
        archiveAction.disabled = state.taskAccountArchivePending;
        archiveAction.className = "btn ghost danger task-account-archive account-action-icon";
        archiveAction.title = "移出采集名单";
        archiveAction.setAttribute("aria-label", `将账号移出采集名单：${accountName}`);
        const archiveIcon = document.createElement("i");
        archiveIcon.dataset.lucide = "trash-2";
        archiveAction.appendChild(archiveIcon);
        archiveAction.addEventListener("click", () => {
          void archiveTaskAccounts({
            platform,
            url: accountUrl,
            mark: accountName,
            trigger: archiveAction,
          });
        });
        actions.appendChild(archiveAction);
      } else {
        const archivedState = document.createElement("span");
        archivedState.className = "task-account-archived";
        archivedState.textContent = "已移出名单";
        actions.appendChild(archivedState);
      }
    }

    row.append(selectionControl, statusNode, main, actions);
    fragment.appendChild(row);
  }
  refs.taskAccountList.appendChild(fragment);
  updateTaskAccountBulkToolbar();
  refreshIcons(refs.taskAccountList);
}

let taskAccountsRequest;

async function loadTaskAccounts(taskId = state.selectedTaskId) {
  if (!taskId || taskId !== state.selectedTaskId) {
    return;
  }
  const query = new URLSearchParams({
    page: String(state.taskAccounts.page),
    page_size: String(state.taskAccounts.pageSize),
    status: state.taskAccounts.status,
    category: state.taskAccounts.category,
  });
  const url = `/ui/api/tasks/${encodeURIComponent(taskId)}/accounts?${query.toString()}`;
  const taskStatus = state.selectedTaskStatus;
  if (taskAccountsRequest?.url === url && taskAccountsRequest.taskStatus === taskStatus) {
    return;
  }
  taskAccountsRequest?.controller.abort();
  const request = { url, taskStatus, controller: new AbortController() };
  taskAccountsRequest = request;
  state.taskAccountVisible = [];
  updateTaskAccountBulkToolbar();
  refs.taskAccountList.setAttribute("aria-busy", "true");
  refs.taskAccountList.innerHTML = '<div class="loading-state">正在加载账号检查点…</div>';
  try {
    const payload = await fetchJson(url, {
      headers: headerOptions(false),
      signal: request.controller.signal,
    });
    if (taskAccountsRequest !== request || state.selectedTaskId !== taskId) {
      return;
    }
    renderTaskAccounts(payload);
    state.taskAccounts.page = Number(payload.page || 1);
    state.taskAccounts.pages = Number(payload.pages || 1);
    refs.taskAccountPageInput.value = String(state.taskAccounts.page);
    refs.taskAccountPageInput.max = String(state.taskAccounts.pages);
    refs.taskAccountPageMeta.textContent = `第 ${state.taskAccounts.page} / ${state.taskAccounts.pages} 页 · ${Number(payload.filtered_total || 0)} 条`;
    renderPageNumbers(refs.taskAccountPageNumbers, state.taskAccounts.page, state.taskAccounts.pages, (page) => {
      state.taskAccounts.page = page;
      loadTaskAccounts();
    });
    const categoryCounts = payload?.category_counts || {};
    const visibilityCount = Number(categoryCounts.visibility || 0);
    refs.taskAccountVisibilityWarning.textContent = `${visibilityCount} 个账号作品不可见`;
    refs.taskAccountVisibilityWarning.hidden =
      visibilityCount <= 0 || ACTIVE_TASK_STATUSES.has(state.selectedTaskStatus);
    refs.taskAccountCategorySummary.textContent = Object.entries(
      TASK_ACCOUNT_CATEGORY_LABELS,
    )
      .map(([key, label]) => `${label} ${Number(categoryCounts[key] || 0)}`)
      .join(" · ");
    const summary = payload?.summary || {};
    refs.taskAccountSummary.textContent = `共 ${Number(
      summary.total || 0,
    )} · 成功 ${Number(summary.success || 0)} · 失败 ${Number(
      summary.failed || 0,
    )} · 无需下载 ${Number(summary.skipped || 0)} · 等待 ${Number(summary.pending || 0)}`;
  } catch (error) {
    if (taskAccountsRequest === request && state.selectedTaskId === taskId) {
      refs.taskAccountList.innerHTML = `<div class="error-state">检查点加载失败：${escapeHtml(
        error.message,
      )}</div>`;
    }
  } finally {
    if (taskAccountsRequest === request) {
      taskAccountsRequest = undefined;
      refs.taskAccountList.setAttribute("aria-busy", "false");
    }
  }
}

async function retryTaskAccountCategory() {
  const category = state.taskAccounts.category;
  if (!state.selectedTaskId) {
    return;
  }
  const query = category ? `?category=${encodeURIComponent(category)}` : "";
  const result = await fetchJson(
    `/ui/api/tasks/${encodeURIComponent(state.selectedTaskId)}/retry-failed${query}`,
    { method: "POST", headers: headerOptions(false) },
  );
  if (result?.task) {
    renderTaskResult(result.task);
  }
  await loadTaskList();
}

async function exportTaskAccountUrls() {
  if (!state.selectedTaskId) {
    return;
  }
  const category = state.taskAccounts.category;
  const query = category ? `?category=${encodeURIComponent(category)}` : "";
  const payload = await fetchJson(
    `/ui/api/tasks/${encodeURIComponent(state.selectedTaskId)}/accounts/export${query}`,
    { method: "GET", headers: headerOptions(false) },
  );
  const urls = Array.isArray(payload.urls) ? payload.urls : [];
  const blob = new Blob([`${urls.join("\n")}${urls.length ? "\n" : ""}`], {
    type: "text/plain;charset=utf-8",
  });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = `${state.selectedTaskId}_${category || "all-failed"}_urls.txt`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
  refs.taskAccountCategorySummary.textContent = `已导出 ${urls.length} 条失败账号 URL`;
}

function syncSelectedTaskRow() {
  refs.taskQueueList.querySelectorAll(".task-row[data-task-id]").forEach((row) => {
    const selected = row.dataset.taskId === state.selectedTaskId;
    row.classList.toggle("active", selected);
    const mainButton = row.querySelector(".task-main-button");
    if (mainButton) {
      mainButton.setAttribute("aria-current", selected ? "true" : "false");
    }
  });
}

let detailRequestVersion = 0;
let pendingDetailId = "";

async function loadTaskDetail(taskId) {
  const version = ++detailRequestVersion;
  pendingDetailId = taskId;
  try {
    const response = await fetchJson(`/ui/api/tasks/${encodeURIComponent(taskId)}`, {
      headers: headerOptions(false),
    });
    if (version === detailRequestVersion) renderTaskResult(response.task);
  } catch (error) {
    if (version === detailRequestVersion) setApiStatus(`任务详情加载失败: ${error.message}`, "error");
  } finally {
    if (version === detailRequestVersion) pendingDetailId = "";
  }
}

let arrivalsRequest = 0;

async function renderTaskArrivals(taskId, show) {
  const request = ++arrivalsRequest;
  const section = refs.taskArrivals;
  section.hidden = !show;
  section.replaceChildren();
  if (!show) return;
  const title = document.createElement("h4");
  title.textContent = "新入库";
  const info = document.createElement("p");
  info.textContent = "正在读取新增作品…";
  section.append(title, info);
  try {
    const params = new URLSearchParams({ source: "arrivals", task_id: taskId, limit: "3" });
    const page = await fetchJson(`/ui/api/feed/posts?${params}`, { headers: headerOptions(false) });
    if (request !== arrivalsRequest) return;
    const summary = page.summary;
    if (!summary?.tracked && !summary?.total) {
      info.textContent = "此任务没有逐作品入库记录";
      return;
    }
    title.textContent = `新入库 ${summary.total} 件作品`;
    const counts = [`${summary.videos} 个视频`, `${summary.images} 个图集`];
    if (summary.live) counts.push(`${summary.live} 个实况`);
    if (summary.partial) counts.push("仅含启用记录后的下载");
    if (page.available_total > 0 && page.available_total < summary.total) counts.push(`可浏览 ${page.available_total} 件`);
    info.textContent = counts.join(" · ");
    if (!page.items?.length) {
      if (summary.total) info.textContent += " · 暂无可浏览作品";
      return;
    }
    const browse = document.createElement("a");
    browse.className = "btn primary";
    browse.textContent = "浏览新增作品";
    browse.href = `/ui/feed?arrivals=${encodeURIComponent(taskId)}`;
    browse.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      openedTaskArrivals = true;
      history.pushState({ arrivalRoute: true }, "", browse.href);
      switchTab("feed");
    });
    section.append(browse);
    const previews = document.createElement("div");
    previews.className = "task-arrivals-previews";
    for (const post of page.items) {
      const image = document.createElement("img");
      image.loading = "lazy";
      image.alt = post.caption || post.author.name;
      image.src = `/ui/api/feed/thumb?${new URLSearchParams({ path: post.cover, w: "320" })}`;
      previews.append(image);
    }
    section.append(previews);
  } catch (error) {
    if (request !== arrivalsRequest) return;
    info.textContent = `读取失败：${error.message}`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn ghost";
    retry.textContent = "重试";
    retry.onclick = () => void renderTaskArrivals(taskId, true);
    section.append(retry);
  }
}

window.addEventListener("popstate", (event) => {
  if (event.state?.arrivalRoute && state.activeTab !== "feed") {
    openedTaskArrivals = true;
    switchTab("feed");
  } else if (openedTaskArrivals && !new URLSearchParams(location.search).has("arrivals")) {
    openedTaskArrivals = false;
    switchTab("workbench");
  }
});

function renderTaskResult(task) {
  detailRequestVersion++;
  pendingDetailId = "";
  if (!task) {
    return;
  }
  const nextTaskId = task.task_id || "";
  const taskChanged = state.selectedTaskId !== nextTaskId;
  const previousStatus = state.selectedTaskStatus;
  const status = String(task.status || "");
  state.selectedTaskId = nextTaskId;
  if (taskChanged || ACTIVE_TASK_STATUSES.has(status)) {
    refs.taskAccountVisibilityWarning.hidden = true;
  }
  if (taskChanged) {
    state.taskAccounts.page = 1;
    state.taskAccounts.status = Number(task?.account_summary?.failed || 0) > 0 ? "failed" : "";
    state.taskAccounts.category = "";
    state.taskAccountSelected.clear();
    state.taskAccountVisible = [];
    delete state.taskAccounts.payload;
    updateTaskAccountBulkToolbar();
    refs.taskAccountStatusFilter.value = state.taskAccounts.status;
    refs.taskAccountCategoryFilter.value = "";
  }
  const endpoint = String(task.endpoint || "");
  const isAccountBatch = endpoint.endsWith("/account_batch");
  const taskFinishedWhileSelected =
    !taskChanged && ACTIVE_TASK_STATUSES.has(previousStatus) && !ACTIVE_TASK_STATUSES.has(status);
  if (taskChanged || status !== previousStatus) {
    void renderTaskArrivals(nextTaskId, isAccountBatch && ["success", "partial_success", "failed", "canceled"].includes(status));
  }
  state.selectedTaskStatus = status;
  state.selectedTaskRenderKey = taskRenderKey(task);
  refs.taskSummary.textContent = `${task.task_id || "-"} · ${taskStatusLabel(
    status,
  )} · ${taskEndpointLabel(endpoint, task.refill)}`;
  refs.taskSummary.title = endpoint;
  refs.taskStatus.textContent =
    task.message || task.error || `任务状态：${taskStatusLabel(status)}`;
  renderTaskProgress(task);
  renderTaskAccountSummary(task);
  if (taskChanged) {
    refs.taskRawResult.open = !isAccountBatch;
    if (isAccountBatch && !refs.taskAccountCheckpoints.hidden) {
      refs.taskAccountCheckpoints.open = true;
    }
  }
  if (
    (taskChanged || taskFinishedWhileSelected) &&
    refs.taskAccountCheckpoints.open &&
    !refs.taskAccountCheckpoints.hidden
  ) {
    window.queueMicrotask(() => loadTaskAccounts(nextTaskId));
  }
  if (["failed", "canceled"].includes(status)) {
    refs.taskStatus.dataset.state = "error";
  } else if (["success", "partial_success"].includes(status)) {
    refs.taskStatus.dataset.state = "success";
  } else {
    delete refs.taskStatus.dataset.state;
  }
  syncSelectedTaskRow();
  const workflowSummary = formatWorkflowAccountSummary(task);
  if (workflowSummary && refs.workflowAccountSummary) {
    refs.workflowAccountSummary.textContent = workflowSummary;
  }
  if (workflowSummary && refs.workflowAccountStatus && task.message) {
    refs.workflowAccountStatus.textContent = task.message;
  }
  if (typeof task.result !== "undefined" && task.result !== null) {
    refs.taskResult.textContent = JSON.stringify(task.result, null, 2);
    return;
  }
  if (task.error) {
    refs.taskResult.textContent = JSON.stringify(
      {
        error: task.error,
      },
      null,
      2,
    );
    return;
  }
  refs.taskResult.textContent = "暂无结果";
}

async function taskControl(taskId, action) {
  try {
    const result = await fetchJson(`/ui/api/tasks/${encodeURIComponent(taskId)}/${action}`, {
      method: "POST",
      headers: headerOptions(false),
    });
    if (result?.task) {
      renderTaskResult(result.task);
    }
    await loadTaskList();
    setApiStatus("就绪", "ok");
  } catch (error) {
    const actionLabel =
      {
        pause: "暂停",
        resume: "继续",
        cancel: "取消",
        retry: "重试",
        "retry-failed": "仅重试失败账号",
      }[action] || "操作";
    refs.taskStatus.textContent = `${actionLabel}失败：${error.message}`;
    refs.taskStatus.dataset.state = "error";
    setApiStatus(`异常: ${error.message}`, "error");
  }
}

function renderTaskList(items, emptyMessage = "还没有任务。粘贴作品链接后，任务会显示在这里。") {
  const previousScrollTop = refs.taskQueueList.scrollTop;
  const activeElement = document.activeElement;
  const focusedRow = activeElement?.closest?.(".task-row[data-task-id]");
  const focusedTaskId = focusedRow?.dataset.taskId || "";
  const focusedTaskAction = activeElement?.dataset?.taskAction || "";
  refs.taskQueueList.innerHTML = "";
  if (!Array.isArray(items) || !items.length) {
    const emptyState = document.createElement("div");
    emptyState.className = "empty-state";
    emptyState.textContent = emptyMessage;
    refs.taskQueueList.appendChild(emptyState);
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const task of items) {
    const taskStatus = String(task.status || "");
    const row = document.createElement("div");
    row.className = "task-row";
    row.dataset.taskId = task.task_id || "";
    row.classList.toggle("active", row.dataset.taskId === state.selectedTaskId);

    const status = document.createElement("span");
    status.className = `task-state-text ${taskStateClass(taskStatus)}`;
    status.textContent = taskStatusLabel(taskStatus);

    const main = document.createElement("button");
    main.type = "button";
    main.className = "task-main task-main-button";
    main.dataset.taskAction = "main";
    main.setAttribute(
      "aria-label",
      `查看任务 ${task.endpoint || "未知端点"}，状态${taskStatusLabel(taskStatus)}`,
    );
    main.setAttribute(
      "aria-current",
      row.dataset.taskId === state.selectedTaskId ? "true" : "false",
    );
    main.innerHTML = `
      <span class="task-id">${escapeHtml(task.task_id || "-")}</span>
      <span class="task-endpoint">${escapeHtml(taskEndpointLabel(task.endpoint, task.refill))}</span>
      <span class="task-time">${escapeHtml(task.updated_at || task.created_at || "")}</span>
    `;
    main.title = String(task.endpoint || "");
    const progress = normalizeTaskProgress(task);
    if (progress.total > 0) {
      const progressRow = document.createElement("span");
      progressRow.className = "task-row-progress";
      progressRow.setAttribute(
        "aria-label",
        `进度 ${progress.current} / ${progress.total}，${progress.percent}%`,
      );
      progressRow.innerHTML = `
        <span class="task-row-progress-track" aria-hidden="true">
          <span style="width: ${progress.percent}%"></span>
        </span>
        <span>${progress.current}/${progress.total}</span>
      `;
      main.appendChild(progressRow);
    }
    main.addEventListener("click", () => {
      void loadTaskDetail(task.task_id);
    });

    const actions = document.createElement("div");
    actions.className = "task-actions";

    if (taskStatus === "running" && task.pause_supported) {
      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = "btn ghost";
      pauseBtn.dataset.taskAction = "pause";
      pauseBtn.textContent = "暂停";
      pauseBtn.title = "当前账号完成后安全暂停";
      pauseBtn.addEventListener("click", () => {
        withBusyButton(pauseBtn, "暂停中", () => taskControl(task.task_id, "pause"));
      });
      actions.appendChild(pauseBtn);
    }

    if (["pausing", "paused"].includes(taskStatus)) {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.className = "btn ghost";
      resumeBtn.dataset.taskAction = "resume";
      resumeBtn.textContent = "继续";
      resumeBtn.addEventListener("click", () => {
        withBusyButton(resumeBtn, "继续中", () => taskControl(task.task_id, "resume"));
      });
      actions.appendChild(resumeBtn);
    }

    if (["pending", "running", "pausing", "paused"].includes(taskStatus)) {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "btn ghost";
      cancelBtn.dataset.taskAction = "cancel";
      cancelBtn.textContent = "取消";
      cancelBtn.addEventListener("click", () => {
        withBusyButton(cancelBtn, "取消中", () => taskControl(task.task_id, "cancel"));
      });
      actions.appendChild(cancelBtn);
    } else if (taskStatus === "canceling") {
      const cancelingBtn = document.createElement("button");
      cancelingBtn.type = "button";
      cancelingBtn.className = "btn ghost";
      cancelingBtn.dataset.taskAction = "cancel";
      cancelingBtn.textContent = "取消中";
      cancelingBtn.disabled = true;
      actions.appendChild(cancelingBtn);
    } else if (["failed", "canceled"].includes(taskStatus)) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn ghost";
      retryBtn.dataset.taskAction = "retry";
      retryBtn.textContent = "全部重试";
      retryBtn.addEventListener("click", () => {
        withBusyButton(retryBtn, "重试中", () => taskControl(task.task_id, "retry"));
      });
      actions.appendChild(retryBtn);
    }
    const failedCheckpoints = Number(task?.account_summary?.failed || 0);
    if (
      failedCheckpoints > 0 &&
      ["success", "failed", "canceled"].includes(taskStatus)
    ) {
      const retryFailedBtn = document.createElement("button");
      retryFailedBtn.type = "button";
      retryFailedBtn.className = "btn ghost";
      retryFailedBtn.dataset.taskAction = "retry-failed";
      retryFailedBtn.textContent = `重试失败项 (${failedCheckpoints})`;
      retryFailedBtn.addEventListener("click", () => {
        withBusyButton(retryFailedBtn, "创建中", () =>
          taskControl(task.task_id, "retry-failed"),
        );
      });
      actions.appendChild(retryFailedBtn);
    }

    row.appendChild(status);
    row.appendChild(main);
    row.appendChild(actions);
    fragment.appendChild(row);
  }
  refs.taskQueueList.appendChild(fragment);
  refs.taskQueueList.scrollTop = previousScrollTop;
  if (focusedTaskId) {
    const nextFocusedRow = Array.from(
      refs.taskQueueList.querySelectorAll(".task-row[data-task-id]"),
    ).find((row) => row.dataset.taskId === focusedTaskId);
    const matchingAction = Array.from(
      nextFocusedRow?.querySelectorAll("[data-task-action]") || [],
    ).find(
      (element) =>
        element.dataset.taskAction === focusedTaskAction && !element.disabled,
    );
    const focusTarget = matchingAction || nextFocusedRow?.querySelector(".task-main-button");
    focusTarget?.focus({ preventScroll: true });
  }
}

function renderFilteredTaskList() {
  const items = Array.isArray(state.taskListItems) ? state.taskListItems : [];
  const counts = {
    all: items.length,
    active: items.filter((task) => taskMatchesFilter(task, "active")).length,
    attention: items.filter((task) => taskMatchesFilter(task, "attention")).length,
    complete: items.filter((task) => taskMatchesFilter(task, "complete")).length,
  };
  const visibleItems = items.filter(
    (task) =>
      taskMatchesFilter(task, state.taskFilter) && taskMatchesSearch(task, state.taskSearch),
  );
  refs.taskFilterGroup.querySelectorAll("[data-task-filter]").forEach((button) => {
    const filter = button.dataset.taskFilter || "all";
    button.setAttribute("aria-pressed", filter === state.taskFilter ? "true" : "false");
    const countNode = button.querySelector("[data-task-filter-count]");
    if (countNode) {
      countNode.textContent = String(counts[filter] || 0);
    }
  });
  refs.taskQueueMeta.textContent = `显示 ${visibleItems.length} / ${items.length} · 进行中 ${
    counts.active
  } · 需处理 ${counts.attention} · 已完成 ${counts.complete}`;
  renderTaskList(
    visibleItems,
    items.length
      ? "没有符合当前筛选条件的任务。可以切换状态或清空搜索。"
      : "还没有任务。粘贴作品链接后，任务会显示在这里。",
  );
}

function renderTaskListError(message) {
  refs.taskQueueList.innerHTML = "";
  const errorState = document.createElement("div");
  errorState.className = "error-state";
  const errorText = document.createElement("span");
  errorText.textContent = `任务加载失败：${message}`;
  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "btn ghost";
  retryBtn.textContent = "重试";
  retryBtn.addEventListener("click", () => {
    withBusyButton(retryBtn, "重试中", loadTaskList);
  });
  errorState.appendChild(errorText);
  errorState.appendChild(retryBtn);
  refs.taskQueueList.appendChild(errorState);
}

async function loadTaskList() {
  if (state.taskListLoading) {
    return;
  }
  state.taskListLoading = true;
  state.taskLastPollAt = Date.now();
  const isInitialLoad = !state.taskListRenderKey;
  if (isInitialLoad) {
    refs.taskQueueList.setAttribute("aria-busy", "true");
  }
  try {
    const payload = await fetchJson("/ui/api/tasks?limit=120&summary=true", {
      method: "GET",
      headers: headerOptions(false),
    });
    const items = payload?.items || [];
    const nextListRenderKey = taskListRenderKey(items);
    const listChanged = nextListRenderKey !== state.taskListRenderKey;
    state.taskListItems = items;
    if (listChanged) {
      state.taskListRenderKey = nextListRenderKey;
      renderFilteredTaskList();
    }
    if (state.selectedTaskId) {
      const selected = items.find((item) => item.task_id === state.selectedTaskId);
      if (!pendingDetailId && selected && taskRenderKey(selected) !== state.selectedTaskRenderKey) {
        await loadTaskDetail(selected.task_id);
      }
    }
  } catch (error) {
    if (isInitialLoad) {
      refs.taskQueueMeta.textContent = "任务: 0 · 队列暂时无法加载";
      renderTaskListError(error.message);
    }
    setApiStatus(`异常: ${error.message}`, "error");
  } finally {
    state.taskListLoading = false;
    if (isInitialLoad) {
      refs.taskQueueList.setAttribute("aria-busy", "false");
    }
  }
}

async function copyTaskResult() {
  const text = refs.taskResult.textContent?.trim();
  if (!text) {
    refs.taskStatus.textContent = "暂无可复制内容";
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    refs.taskStatus.textContent = "结果已复制";
  } catch (error) {
    refs.taskStatus.textContent = `复制失败: ${error.message}`;
  }
}

function bindEvents() {
  boardActivity = bindAccountActivity({
    formatDate: formatFileDate,
    formatCount: formatOverviewCount,
    jumpToValidatedPage,
    onShowCards: () => loadTabData("profiles"),
    onOpenAccount: (item, button) => openAccountGallery({
      dataset: { platform: item.platform, url: item.url, mark: item.mark },
    }, button),
  });
  bindAccountMediaStats({
    formatSize: formatFileSize,
    formatCount: formatOverviewCount,
    formatDate: formatFileDate,
    jumpToValidatedPage,
  });
  document.querySelectorAll(".workbench-collapsible > summary").forEach((summary) => {
    summary.addEventListener("click", (event) => {
      // Busy actions disable their button immediately; keep that click from
      // also activating the enclosing native disclosure.
      if (event.target.closest("button")) event.preventDefault();
    }, { capture: true });
  });
  const revealTaskCenter = () => {
    document.getElementById("workbench-task-center").open = true;
  };
  document.querySelectorAll('a[href="#workbench-task-center"]').forEach((link) => {
    link.addEventListener("click", revealTaskCenter);
  });
  window.addEventListener("hashchange", () => {
    if (window.location.hash === "#workbench-task-center") revealTaskCenter();
  });
  if (window.location.hash === "#workbench-task-center") revealTaskCenter();

  document.addEventListener("keydown", handlePageShortcut);
  refs.sidebarToggleBtn?.addEventListener("click", () => {
    const collapsed = !document.querySelector(".app-shell")?.classList.contains("sidebar-collapsed");
    applySidebarCollapsed(collapsed);
    window.requestAnimationFrame(() => applyBoardColumns(false));
  });

  refs.tabButtons.forEach((button, index) => {
    button.addEventListener("click", () => {
      switchTab(button.dataset.tabTarget || "workbench");
    });
    button.addEventListener("keydown", (event) => {
      if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)) {
        return;
      }
      event.preventDefault();
      let nextIndex = index;
      if (["ArrowDown", "ArrowRight"].includes(event.key)) {
        nextIndex = (index + 1) % refs.tabButtons.length;
      } else if (["ArrowUp", "ArrowLeft"].includes(event.key)) {
        nextIndex = (index - 1 + refs.tabButtons.length) % refs.tabButtons.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = refs.tabButtons.length - 1;
      }
      const nextButton = refs.tabButtons[nextIndex];
      switchTab(nextButton.dataset.tabTarget || "workbench");
      nextButton.focus();
    });
  });

  bindTokenSettings(async (previousToken) => {
    const changed = previousToken !== state.token;
    settingsLoaded = false;
    rawSettingsLoaded = false;
    if (changed) {
      boardPreferences.reset();
      refs.settingsRawIncludeSecrets.checked = false;
      state.rawSettingsSource = {};
      refs.settingsRawEditor.value = "";
      syncQuickAuthEditors({});
    }
    state.accountBoardDirty = true;
    await loadTabData(state.activeTab, true);
    connectLogSocket({ replace: changed });
  });

  refs.logsAutoscroll.addEventListener("change", (event) => {
    state.autoScroll = Boolean(event.target.checked);
  });

  refs.logsDebugToggle.addEventListener("change", (event) => {
    state.showDebugLogs = Boolean(event.target.checked);
    try {
      localStorage.setItem(
        LOG_DEBUG_STORAGE_KEY,
        state.showDebugLogs ? "1" : "0",
      );
    } catch {}
    rerenderLogs();
  });

  refs.logsClearBtn.addEventListener("click", () => {
    clearLogs();
  });

  refs.settingsReloadBtn.addEventListener("click", () => {
    withBusyButton(refs.settingsReloadBtn, "加载中", () => ensureSettings(true));
  });

  refs.settingsSaveBtn.addEventListener("click", () => {
    withBusyButton(refs.settingsSaveBtn, "保存中", saveSettings);
  });

  refs.settingsRawDisclosure.addEventListener("toggle", () => {
    if (refs.settingsRawDisclosure.open && state.activeTab === "control") void ensureRawSettings();
  });

  refs.settingsRawLoadBtn.addEventListener("click", () => {
    withBusyButton(refs.settingsRawLoadBtn, "加载中", () => ensureRawSettings(true));
  });

  refs.settingsRawFormatBtn.addEventListener("click", () => {
    formatRawSettings();
  });

  refs.settingsRawSaveBtn.addEventListener("click", () => {
    withBusyButton(refs.settingsRawSaveBtn, "保存中", saveRawSettings);
  });

  refs.settingsRawScope.addEventListener("change", () => {
    renderRawSettingsSource();
    refs.settingsRawStatus.textContent = "已切换编辑范围；未显示的字段保存时保持不变";
  });

  refs.settingsRawIncludeSecrets.addEventListener("change", () => {
    void ensureRawSettings(true);
  });

  refs.settingsRawSearchBtn.addEventListener("click", searchRawSettings);
  refs.settingsRawSearch.addEventListener("input", () => {
    refs.settingsRawEditor.dataset.searchIndex = "0";
  });
  refs.settingsRawSearch.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchRawSettings();
    }
  });
  refs.settingsRawEditor.addEventListener("input", updateRawEditorMeta);
  refs.settingsRawWrapBtn.addEventListener("click", toggleRawEditorWrap);

  refs.settingsAuthLoadBtn.addEventListener("click", () => {
    syncQuickAuthEditors(
      Object.keys(state.rawSettingsSource).length ? state.rawSettingsSource : state.settingsData,
    );
  });

  refs.settingsAuthApplyBtn.addEventListener("click", () => {
    applyQuickAuthEditorsToRaw();
  });

  refs.settingsAuthSaveBtn.addEventListener("click", () => {
    withBusyButton(refs.settingsAuthSaveBtn, "保存中", saveQuickAuthSettings);
  });

  refs.accountsDouyinAddBtn.addEventListener("click", () => {
    addAccountRow("douyin");
  });

  refs.accountsTiktokAddBtn.addEventListener("click", () => {
    addAccountRow("tiktok");
  });

  refs.accountsToggleBtn.addEventListener("click", () => {
    toggleAccountsSettings();
  });

  refs.accountsExportJsonBtn.addEventListener("click", () => {
    exportAccountsJson();
  });

  refs.accountsImportJsonBtn.addEventListener("click", () => {
    refs.accountsImportJsonFile.value = "";
    refs.accountsImportJsonFile.click();
  });

  refs.accountsImportJsonFile.addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    importAccountsJsonFile(file);
  });

  const bindAccountBodies = (body, section = "active") => {
    body.addEventListener("input", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) {
        return;
      }
      const row = target.closest("tr");
      if (!row) {
        return;
      }
      const platform = row.dataset.platform || "douyin";
      const index = Number(row.dataset.index || "0");
      const field = target.dataset.field || "";
      if (!field) {
        return;
      }
      const checkedFields = new Set(["enable", "auto_update_earliest", "selected"]);
      updateAccountRow(
        platform,
        index,
        field,
        checkedFields.has(field) ? target.checked : target.value,
        section,
      );
      if (field === "selected") {
        renderAccountPager(platform, section);
      }
    });

    body.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) {
        return;
      }
      const row = target.closest("tr");
      if (!row) {
        return;
      }
      const platform = row.dataset.platform || "douyin";
      const field = target.dataset.field || "";
      if (section === "active" && field === "url") {
        renderAccountRows(platform);
      }
    });

    body.addEventListener("click", async (event) => {
      const target = event.target;
      // Icon clicks target SVG/path elements, which are not HTMLElements.
      if (!(target instanceof Element)) {
        return;
      }
      if (
        target instanceof HTMLInputElement &&
        target.dataset.field === "selected"
      ) {
        const row = target.closest("tr");
        if (!row) {
          return;
        }
        const platform = row.dataset.platform || "douyin";
        const index = Number(row.dataset.index || "-1");
        if (!Number.isInteger(index) || index < 0) {
          return;
        }
        if (event.shiftKey) {
          const anchor = getSelectionAnchor(platform, section);
          if (Number.isInteger(anchor)) {
            applySelectionRange(platform, section, anchor, index, target.checked);
          }
        }
        setSelectionAnchor(platform, section, index);
        return;
      }
      const actionTarget = target.closest("[data-action]");
      const action = actionTarget?.dataset.action;
      if (!action) {
        return;
      }
      const row = actionTarget.closest("tr");
      if (!row) {
        return;
      }
      const platform = row.dataset.platform || "douyin";
      const index = Number(row.dataset.index || "0");
      if (action === "open-row-gallery" && section === "deleted") {
        const item = state.deletedRows[accountRowsKey(platform)][index];
        if (item?.url) {
          openAccountGallery({ dataset: { platform, url: item.url, mark: item.mark } }, actionTarget);
        }
        return;
      }
      if (action === "open-row") {
        const rows =
          section === "deleted"
            ? state.deletedRows[accountRowsKey(platform)]
            : state.accountRows[accountRowsKey(platform)];
        openUrls([rows[index]?.url || ""]);
        return;
      }
      if (action === "remove-row" && section === "active") {
        removeAccountRow(platform, index);
        const result = await persistAccountTables("account_remove_row");
        setAccountStatus(platform, `已删除并备份: ${result.backup_path || "-"}`);
        return;
      }
      if (action === "restore-row" && section === "deleted") {
        restoreDeletedRow(platform, index);
        const result = await persistAccountTables("account_restore_row");
        setAccountStatus(platform, `已撤销并备份: ${result.backup_path || "-"}`);
      }
    });
  };

  bindAccountBodies(refs.accountsDouyinBody, "active");
  bindAccountBodies(refs.accountsTiktokBody, "active");
  bindAccountBodies(refs.deletedDouyinBody, "deleted");
  bindAccountBodies(refs.deletedTikTokBody, "deleted");

  const bindSearch = (input, platform) => {
    input.addEventListener("input", () => {
      accountPaginationState(platform, "active").page = 1;
      accountPaginationState(platform, "deleted").page = 1;
      renderAccountRows(platform);
      renderDeletedRows(platform);
    });
  };
  bindSearch(refs.accountsDouyinSearch, "douyin");
  bindSearch(refs.accountsTikTokSearch, "tiktok");

  refs.accountsDouyinFormatBtn.addEventListener("click", () => {
    withBusyButton(refs.accountsDouyinFormatBtn, "规则化中", async () => {
      formatAccountUrls("douyin");
      const result = await persistAccountTables("account_format_url");
      setAccountStatus("douyin", `URL 已规则化并备份: ${result.backup_path || "-"}`);
    });
  });
  refs.accountsTikTokFormatBtn.addEventListener("click", () => {
    withBusyButton(refs.accountsTikTokFormatBtn, "规则化中", async () => {
      formatAccountUrls("tiktok");
      const result = await persistAccountTables("account_format_url");
      setAccountStatus("tiktok", `URL 已规则化并备份: ${result.backup_path || "-"}`);
    });
  });

  refs.accountsDouyinCheckBtn.addEventListener("click", () =>
    withBusyButton(refs.accountsDouyinCheckBtn, "检测中", () => verifyAccounts("douyin")),
  );
  refs.accountsTikTokCheckBtn.addEventListener("click", () =>
    withBusyButton(refs.accountsTikTokCheckBtn, "检测中", () => verifyAccounts("tiktok")),
  );
  refs.accountsDouyinIdentity.addEventListener("change", () => {
    syncAccountVerifyIdentityHelp("douyin");
  });
  refs.accountsTikTokIdentity.addEventListener("change", () => {
    syncAccountVerifyIdentityHelp("tiktok");
  });

  refs.accountsDouyinSelectAllBtn.addEventListener("click", () =>
    selectAllRows("douyin", "active", true),
  );
  refs.accountsDouyinClearSelectBtn.addEventListener("click", () =>
    selectAllRows("douyin", "active", false),
  );
  refs.accountsTikTokSelectAllBtn.addEventListener("click", () =>
    selectAllRows("tiktok", "active", true),
  );
  refs.accountsTikTokClearSelectBtn.addEventListener("click", () =>
    selectAllRows("tiktok", "active", false),
  );

  refs.deletedDouyinSelectAllBtn.addEventListener("click", () =>
    selectAllRows("douyin", "deleted", true),
  );
  refs.deletedDouyinClearSelectBtn.addEventListener("click", () =>
    selectAllRows("douyin", "deleted", false),
  );
  refs.deletedTikTokSelectAllBtn.addEventListener("click", () =>
    selectAllRows("tiktok", "deleted", true),
  );
  refs.deletedTikTokClearSelectBtn.addEventListener("click", () =>
    selectAllRows("tiktok", "deleted", false),
  );

  refs.accountsDouyinOpenSelectedBtn.addEventListener("click", () => {
    const key = accountRowsKey("douyin");
    openUrls(
      selectedIndexes("douyin", "active").map((index) => state.accountRows[key][index]?.url || ""),
    );
  });
  refs.accountsTikTokOpenSelectedBtn.addEventListener("click", () => {
    const key = accountRowsKey("tiktok");
    openUrls(
      selectedIndexes("tiktok", "active").map((index) => state.accountRows[key][index]?.url || ""),
    );
  });

  refs.deletedDouyinOpenSelectedBtn.addEventListener("click", () => {
    const key = accountRowsKey("douyin");
    openUrls(
      selectedIndexes("douyin", "deleted").map(
        (index) => state.deletedRows[key][index]?.url || "",
      ),
    );
  });
  refs.deletedTikTokOpenSelectedBtn.addEventListener("click", () => {
    const key = accountRowsKey("tiktok");
    openUrls(
      selectedIndexes("tiktok", "deleted").map(
        (index) => state.deletedRows[key][index]?.url || "",
      ),
    );
  });

  refs.accountsDouyinBatchField.addEventListener("change", () => {
    syncBatchValuePlaceholder("douyin");
  });
  refs.accountsTikTokBatchField.addEventListener("change", () => {
    syncBatchValuePlaceholder("tiktok");
  });

  refs.accountsDouyinApplyBatchBtn.addEventListener("click", () => {
    withBusyButton(refs.accountsDouyinApplyBatchBtn, "替换中", async () => {
      const field = refs.accountsDouyinBatchField.value;
      const value = refs.accountsDouyinBatchValue.value;
      const resultState = applyBatchField("douyin", field, value);
      if (resultState.error) {
        setAccountStatus("douyin", resultState.error);
        return;
      }
      const result = await persistAccountTables("account_batch_replace");
      setAccountStatus(
        "douyin",
        `已批量替换 ${resultState.updated} 行 ${field}: ${result.backup_path || "-"}`,
      );
    });
  });
  refs.accountsTikTokApplyBatchBtn.addEventListener("click", () => {
    withBusyButton(refs.accountsTikTokApplyBatchBtn, "替换中", async () => {
      const field = refs.accountsTikTokBatchField.value;
      const value = refs.accountsTikTokBatchValue.value;
      const resultState = applyBatchField("tiktok", field, value);
      if (resultState.error) {
        setAccountStatus("tiktok", resultState.error);
        return;
      }
      const result = await persistAccountTables("account_batch_replace");
      setAccountStatus(
        "tiktok",
        `已批量替换 ${resultState.updated} 行 ${field}: ${result.backup_path || "-"}`,
      );
    });
  });

  refs.accountsDouyinDeleteSelectedBtn.addEventListener("click", () => {
    withBusyButton(refs.accountsDouyinDeleteSelectedBtn, "删除中", async () => {
      selectedIndexes("douyin", "active")
        .sort((a, b) => b - a)
        .forEach((index) => removeAccountRow("douyin", index, "批量删除"));
      const result = await persistAccountTables("account_batch_delete");
      setAccountStatus("douyin", `批量删除已保存: ${result.backup_path || "-"}`);
    });
  });
  refs.accountsTikTokDeleteSelectedBtn.addEventListener("click", () => {
    withBusyButton(refs.accountsTikTokDeleteSelectedBtn, "删除中", async () => {
      selectedIndexes("tiktok", "active")
        .sort((a, b) => b - a)
        .forEach((index) => removeAccountRow("tiktok", index, "批量删除"));
      const result = await persistAccountTables("account_batch_delete");
      setAccountStatus("tiktok", `批量删除已保存: ${result.backup_path || "-"}`);
    });
  });

  refs.deletedDouyinRestoreSelectedBtn.addEventListener("click", () => {
    withBusyButton(refs.deletedDouyinRestoreSelectedBtn, "撤销中", async () => {
      selectedIndexes("douyin", "deleted")
        .sort((a, b) => b - a)
        .forEach((index) => restoreDeletedRow("douyin", index));
      const result = await persistAccountTables("account_batch_restore");
      setAccountStatus("douyin", `批量撤销已保存: ${result.backup_path || "-"}`);
    });
  });
  refs.deletedTikTokRestoreSelectedBtn.addEventListener("click", () => {
    withBusyButton(refs.deletedTikTokRestoreSelectedBtn, "撤销中", async () => {
      selectedIndexes("tiktok", "deleted")
        .sort((a, b) => b - a)
        .forEach((index) => restoreDeletedRow("tiktok", index));
      const result = await persistAccountTables("account_batch_restore");
      setAccountStatus("tiktok", `批量撤销已保存: ${result.backup_path || "-"}`);
    });
  });

  refs.deletedDouyinPurgeSelectedBtn.addEventListener("click", (event) => {
    openDeletedAccountsDialog("douyin", "selected", event.currentTarget);
  });
  refs.deletedDouyinPurgeAllBtn.addEventListener("click", (event) => {
    openDeletedAccountsDialog("douyin", "all", event.currentTarget);
  });
  refs.deletedTikTokPurgeSelectedBtn.addEventListener("click", (event) => {
    openDeletedAccountsDialog("tiktok", "selected", event.currentTarget);
  });
  refs.deletedTikTokPurgeAllBtn.addEventListener("click", (event) => {
    openDeletedAccountsDialog("tiktok", "all", event.currentTarget);
  });
  refs.deletedAccountsDialogCloseBtn.addEventListener("click", () => {
    closeDeletedAccountsDialog();
  });
  refs.deletedAccountsDialogCancelBtn.addEventListener("click", () => {
    closeDeletedAccountsDialog();
  });
  refs.deletedAccountsDialogConfirmBtn.addEventListener("click", () => {
    confirmDeletedAccountsPurge();
  });
  refs.deletedAccountsDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDeletedAccountsDialog();
  });
  refs.deletedAccountsDialog.addEventListener("click", (event) => {
    if (event.target === refs.deletedAccountsDialog) {
      closeDeletedAccountsDialog();
    }
  });

  refs.boardPlatform.addEventListener("change", () => {
    state.accountBoard.platform = refs.boardPlatform.value || "douyin";
    saveBoardPreference("platform");
    state.accountBoard.page = 1;
    loadAccountBoard(true);
  });

  refs.boardSearch.addEventListener("input", () => {
    state.accountBoard.search = refs.boardSearch.value.trim();
    state.accountBoard.page = 1;
    window.clearTimeout(state.accountBoard.searchTimer);
    state.accountBoard.searchTimer = window.setTimeout(() => {
      loadAccountBoard(true);
    }, 260);
  });

  refs.boardSearchClearBtn.addEventListener("click", () => {
    window.clearTimeout(state.accountBoard.searchTimer);
    refs.boardSearch.value = "";
    state.accountBoard.search = "";
    state.accountBoard.page = 1;
    loadAccountBoard(true);
    refs.boardSearch.focus();
  });

  refs.boardStatusFilter.addEventListener("change", () => {
    state.accountBoard.status = refs.boardStatusFilter.value || "all";
    saveBoardPreference("status");
    state.accountBoard.page = 1;
    loadAccountBoard(true);
  });

  refs.boardSort.addEventListener("change", () => {
    state.accountBoard.sort = refs.boardSort.value || "configured";
    saveBoardPreference("sort");
    state.accountBoard.page = 1;
    loadAccountBoard(true);
  });

  refs.boardRefreshKind.addEventListener("change", () => {
    state.accountBoard.refreshKind = refs.boardRefreshKind.value || "auto";
    saveBoardPreference("refreshKind");
  });

  refs.boardViewMode.addEventListener("change", () => {
    state.accountBoard.viewMode = refs.boardViewMode.value || "avatar";
    saveBoardPreference("viewMode");
    try {
      localStorage.setItem(BOARD_VIEW_MODE_STORAGE_KEY, state.accountBoard.viewMode);
    } catch {}
    applyBoardColumns(true);
    for (const card of refs.boardGrid.querySelectorAll(".profile-card")) {
      renderBoardCardPreview(card, { reuseMedia: true });
    }
  });

  refs.boardDensity.addEventListener("input", () => {
    state.accountBoard.columns = Number(refs.boardDensity.value || "4");
    applyBoardColumns(false);
  });

  refs.boardDensity.addEventListener("change", () => {
    applyBoardColumns(true);
    saveBoardPreference("columns");
  });

  refs.boardPageSize.addEventListener("change", () => {
    state.accountBoard.pageSize = Number(refs.boardPageSize.value || "24");
    saveBoardPreference("pageSize");
    state.accountBoard.page = 1;
    loadAccountBoard(true);
  });

  const jumpBoardPage = () =>
    jumpToValidatedPage(
      refs.boardPageInput,
      state.accountBoard.pages,
      (page) => {
        state.accountBoard.page = page;
        loadAccountBoard(false);
      },
      setBoardStatus,
    );
  refs.boardPageJumpBtn.addEventListener("click", jumpBoardPage);
  refs.boardPageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      jumpBoardPage();
    }
  });

  refs.boardReloadBtn.addEventListener("click", () => {
    withBusyButton(refs.boardReloadBtn, "刷新中", () => loadAccountBoard(false));
  });

  refs.boardAvatarPageBtn.addEventListener("click", () => {
    generateBoardAvatarCurrentPage();
  });

  refs.boardAvatarAllBtn.addEventListener("click", () => {
    generateBoardAvatarAllUnpinned();
  });

  refs.boardPinAllBtn.addEventListener("click", () => {
    withBusyButton(refs.boardPinAllBtn, "Pin 中", pinCurrentBoardPage);
  });

  refs.boardGrid.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    const actionButton = target.closest("button[data-action]");
    if (!(actionButton instanceof HTMLButtonElement)) {
      return;
    }
    const card = actionButton.closest(".profile-card");
    if (!(card instanceof HTMLElement)) {
      return;
    }
    const action = actionButton.dataset.action || "";
    actionButton.closest(".profile-actions-menu")?.removeAttribute("open");
    if (action === "board-open-account") {
      openUrls([card.dataset.url || ""]);
      return;
    }
    if (action === "board-trash") return trashAccount(card.dataset, () => loadAccountBoard(false), setBoardStatus);
    if (action === "board-open-gallery") {
      openAccountGallery(card, actionButton);
      return;
    }
    if (action === "board-open-files") {
      openBoardFolderInFiles(card);
      return;
    }
    if (action === "board-refresh-media") {
      refreshBoardCard(card, state.accountBoard.refreshKind || "auto");
      return;
    }
    if (action === "board-refresh-video") {
      refreshBoardCard(card, "video");
      return;
    }
    if (action === "board-generate-avatar") {
      enqueueBoardAvatarBatch([card.dataset.url || ""], "单个账户");
      return;
    }
    if (action === "board-pin-media") {
      pinBoardCard(card);
    }
  });

  refs.boardGrid.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") {
      return;
    }
    const menu = event.target.closest(".profile-actions-menu[open]");
    if (!(menu instanceof HTMLDetailsElement)) {
      return;
    }
    event.preventDefault();
    menu.removeAttribute("open");
    menu.querySelector("summary")?.focus();
  });

  document.addEventListener("click", (event) => {
    for (const menu of refs.boardGrid.querySelectorAll(".profile-actions-menu[open]")) {
      if (!menu.contains(event.target)) {
        menu.removeAttribute("open");
      }
    }
  });

  bindGalleryTrash({loadAccountGallery, loadAccountBoard, closeAccountGallery, closeAccountGalleryLightbox, setBoardStatus});
  refs.accountGalleryCloseBtn.addEventListener("click", () => {
    closeAccountGallery();
  });

  refs.accountGalleryReloadBtn.addEventListener("click", () => {
    loadAccountGallery();
  });

  refs.accountGalleryKind.addEventListener("change", () => {
    state.accountGallery.kind = refs.accountGalleryKind.value || "all";
    state.accountGallery.page = 1;
    loadAccountGallery();
  });

  refs.accountGalleryPageSize.addEventListener("change", () => {
    state.accountGallery.pageSize = Number(refs.accountGalleryPageSize.value || "24");
    state.accountGallery.page = 1;
    loadAccountGallery();
  });


  const jumpGalleryPage = () =>
    jumpToValidatedPage(
      refs.accountGalleryPageInput,
      state.accountGallery.pages,
      (page) => {
        rememberAccountGalleryPosition();
        state.accountGallery.page = page;
        loadAccountGallery();
      },
      (message) => {
        refs.accountGalleryCounts.textContent = message;
      },
    );
  refs.accountGalleryPageJumpBtn.addEventListener("click", jumpGalleryPage);
  refs.accountGalleryPageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      jumpGalleryPage();
    }
  });

  refs.accountGalleryMediaPrevBtn.addEventListener("click", () => {
    moveAccountGallery(-1);
  });

  refs.accountGalleryMediaNextBtn.addEventListener("click", () => {
    moveAccountGallery(1);
  });

  refs.accountGalleryPinBtn.addEventListener("click", () => {
    withBusyButton(refs.accountGalleryPinBtn, "设置中", pinAccountGalleryMedia);
  });

  refs.accountGalleryLightboxClose.addEventListener("click", closeAccountGalleryLightbox);
  refs.accountGalleryLightbox.addEventListener("wheel", (event) => {
    if (event.ctrlKey) return;
    event.preventDefault();
    const image = refs.accountGalleryStage.querySelector("img");
    if (!image || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;

    const bounds = image.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const current = new DOMMatrixReadOnly(image.style.transform || undefined);
    const pixelsPerUnit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? window.innerHeight : 1;
    const scale = Math.max(1, Math.min(6, current.a * Math.exp(-event.deltaY * pixelsPerUnit / 500)));
    if (scale === current.a) return;
    if (scale === 1) {
      image.classList.remove("is-zoomed");
      image.style.removeProperty("transform");
      return;
    }

    // Keep the image point beneath the cursor in place as the scale changes.
    const ratio = scale / current.a;
    const x = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
    const y = Math.max(0, Math.min(bounds.height, event.clientY - bounds.top));
    image.classList.add("is-zoomed");
    positionGalleryImage(image, scale,
      current.e + x * (1 - ratio), current.f + y * (1 - ratio));
  }, { passive: false });
  refs.accountGalleryLightbox.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeAccountGalleryLightbox();
  });
  refs.accountGalleryLightbox.addEventListener("click", (event) => {
    if (!event.target.closest("img, video, button, a")) closeAccountGalleryLightbox();
  });
  refs.accountGalleryLightbox.addEventListener("keydown", (event) => {
    if (event.target.closest("video")) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      moveAccountGallery(event.key === "ArrowLeft" ? -1 : 1);
    }
  });

  refs.accountGalleryDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeAccountGallery();
  });

  refs.accountGalleryDialog.addEventListener("click", (event) => {
    if (event.target === refs.accountGalleryDialog) {
      closeAccountGallery();
    }
  });

  refs.accountGalleryDialog.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) {
      return;
    }
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    if (!target.closest(".account-gallery-thumb")) {
      return;
    }
    event.preventDefault();
    moveAccountGallery(event.key === "ArrowLeft" ? -1 : 1);
  });

  refs.filesBackToBoardBtn.addEventListener("click", () => {
    switchTab("profiles");
    const targetScroll = state.accountBoard.restoreScrollY;
    if (targetScroll !== null) {
      state.accountBoard.restoreScrollY = null;
      window.requestAnimationFrame(() => window.scrollTo({ top: targetScroll }));
    }
  });

  refs.filesPinProfileBtn.addEventListener("click", () => {
    withBusyButton(refs.filesPinProfileBtn, "设置中", pinFromFileBrowser);
  });

  refs.filesGenerateAvatarBtn.addEventListener("click", () => {
    withBusyButton(refs.filesGenerateAvatarBtn, "生成中", generateAvatarFromFileBrowser);
  });

  refs.filesPinAvatarBtn.addEventListener("click", () => {
    withBusyButton(refs.filesPinAvatarBtn, "设置中", pinAvatarFromFileBrowser);
  });

  refs.filesScope.addEventListener("change", () => {
    state.currentScope = refs.filesScope.value;
    navigateToFilePath("");
  });

  refs.filesSearch.addEventListener("input", () => {
    state.fileSearch = refs.filesSearch.value || "";
    state.filePage = 1;
    window.clearTimeout(state.fileSearchTimer);
    state.fileSearchTimer = window.setTimeout(() => {
      loadFiles();
    }, 260);
  });

  refs.filesSearchClearBtn.addEventListener("click", () => {
    window.clearTimeout(state.fileSearchTimer);
    state.fileSearch = "";
    state.filePage = 1;
    refs.filesSearch.value = "";
    loadFiles();
    refs.filesSearch.focus();
  });

  refs.filesPageSize.addEventListener("change", () => {
    state.filePageSize = Number(refs.filesPageSize.value) || 24;
    state.filePage = 1;
    loadFiles();
  });

  refs.filesOpenBtn.addEventListener("click", () => {
    withBusyButton(refs.filesOpenBtn, "打开中", async () => {
      await navigateToFilePath(refs.filesPath.value.trim());
    });
  });

  refs.filesPath.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    refs.filesOpenBtn.click();
  });

  refs.filesHomeBtn.addEventListener("click", () => {
    navigateToFilePath("");
  });

  refs.filesUpBtn.addEventListener("click", () => {
    navigateToFilePath(state.currentParentPath || parentPath(state.currentPath), {
      focusAfterLoad: true,
    });
  });

  refs.filesRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.filesRefreshBtn, "刷新中", loadFiles);
  });

  refs.filesStatsRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.filesStatsRefreshBtn, "统计中", loadFileStats);
  });

  refs.fileLightboxCloseBtn.addEventListener("click", () => {
    closeFileLightbox();
  });

  refs.fileLightboxPrevBtn.addEventListener("click", () => {
    moveFileLightbox(-1);
  });

  refs.fileLightboxNextBtn.addEventListener("click", () => {
    moveFileLightbox(1);
  });

  refs.fileLightbox.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeFileLightbox();
  });

  refs.fileLightbox.addEventListener("click", (event) => {
    if (event.target === refs.fileLightbox) {
      closeFileLightbox();
    }
  });

  refs.fileLightbox.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFileLightbox(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFileLightbox(1);
    }
  });

  refs.shareResolveBtn.addEventListener("click", () => {
    withBusyButton(refs.shareResolveBtn, "解析中", resolveShareLink);
  });

  refs.shareCopyBtn.addEventListener("click", () => {
    copyShareResult();
  });

  refs.workflowAccountRunBtn.addEventListener("click", () => {
    withBusyButton(refs.workflowAccountRunBtn, "入队中", runWorkflowAccountTask);
  });

  refs.workflowDetailForm.addEventListener("submit", (event) => {
    event.preventDefault();
    withBusyButton(refs.workflowDetailRunBtn, "入队中", runWorkflowDetailTask);
  });

  refs.workflowDetailLinks.addEventListener("input", syncWorkflowDetailInputState);
  refs.workflowDetailPlatform.addEventListener("change", syncWorkflowDetailInputState);
  refs.workflowDetailIdentity.addEventListener("change", syncWorkflowDetailIdentityOverrides);
  refs.workflowDetailCookie.addEventListener("input", syncWorkflowDetailIdentityOverrides);
  refs.workflowDetailProxy.addEventListener("input", syncWorkflowDetailIdentityOverrides);
  refs.workflowDetailLinks.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      refs.workflowDetailForm.requestSubmit();
    }
  });

  refs.scheduleCreateBtn.addEventListener("click", () => {
    withBusyButton(refs.scheduleCreateBtn, "创建中", createSchedule);
  });

  refs.scheduleRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.scheduleRefreshBtn, "刷新中", loadSchedules);
  });

  refs.monitorCreateBtn.addEventListener("click", () => {
    withBusyButton(refs.monitorCreateBtn, "创建中", createCollectMonitor);
  });

  refs.monitorRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.monitorRefreshBtn, "刷新中", loadCollectMonitors);
  });
  refs.monitorMode.addEventListener("change", syncMonitorIdentityOverrides);
  refs.monitorIdentity.addEventListener("change", syncMonitorIdentityOverrides);
  refs.monitorCookie.addEventListener("input", syncMonitorIdentityOverrides);
  refs.monitorProxy.addEventListener("input", syncMonitorIdentityOverrides);

  refs.collectorCreateBtn.addEventListener("click", (event) => {
    openCollectorIdentityDialog("", event.currentTarget);
  });

  refs.collectorRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.collectorRefreshBtn, "刷新中", async () => {
      await Promise.all([
        loadCollectorIdentities(),
        loadCollectorPolicy(refs.collectorPolicyPlatform.value),
        loadCollectorAssignments(refs.collectorAssignmentPlatform.value),
      ]);
    });
  });

  refs.collectorPlatformFilter.addEventListener("change", renderCollectorIdentities);
  refs.collectorStatusFilter.addEventListener("change", renderCollectorIdentities);

  refs.collectorIdentityList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-collector-action]");
    if (!(button instanceof HTMLButtonElement)) {
      return;
    }
    const action = button.dataset.collectorAction;
    if (action === "create") {
      openCollectorIdentityDialog("", button);
      return;
    }
    if (action === "clear-filter") {
      refs.collectorPlatformFilter.value = "all";
      refs.collectorStatusFilter.value = "all";
      renderCollectorIdentities();
      refs.collectorPlatformFilter.focus();
      return;
    }
    if (action === "retry") {
      withBusyButton(button, "重试中", loadCollectorIdentities);
      return;
    }
    const card = button.closest("[data-identity-id]");
    if (!card?.dataset.identityId) {
      return;
    }
    runCollectorIdentityAction(action, card.dataset.identityId, button);
  });

  refs.collectorIdentityForm.addEventListener("submit", (event) => {
    event.preventDefault();
    withBusyButton(refs.collectorDialogSaveBtn, "保存中", saveCollectorIdentity);
  });

  refs.collectorDialogCloseBtn.addEventListener("click", closeCollectorIdentityDialog);
  refs.collectorDialogCancelBtn.addEventListener("click", closeCollectorIdentityDialog);
  refs.collectorIdentityDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeCollectorIdentityDialog();
  });
  refs.collectorIdentityDialog.addEventListener("click", (event) => {
    if (event.target === refs.collectorIdentityDialog) {
      closeCollectorIdentityDialog();
    }
  });
  refs.collectorIdentityPlatform.addEventListener("change", syncCollectorCredentialFields);
  refs.collectorIdentityAuthMode.addEventListener("change", syncCollectorCredentialFields);

  refs.collectorLoginBrowserCloseBtn.addEventListener(
    "click",
    closeCollectorLoginBrowserDialog,
  );
  refs.collectorLoginBrowserDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeCollectorLoginBrowserDialog();
  });
  refs.collectorLoginBrowserDialog.addEventListener("click", (event) => {
    if (event.target === refs.collectorLoginBrowserDialog) {
      closeCollectorLoginBrowserDialog();
    }
  });
  refs.collectorLoginBrowserReconnectBtn.addEventListener("click", () => {
    withBusyButton(
      refs.collectorLoginBrowserReconnectBtn,
      "连接中",
      reconnectCollectorLoginBrowser,
    );
  });
  refs.collectorLoginBrowserFullscreenBtn.addEventListener(
    "click",
    toggleCollectorLoginBrowserFullscreen,
  );
  refs.collectorLoginBrowserStopBtn.addEventListener("click", () => {
    withBusyButton(
      refs.collectorLoginBrowserStopBtn,
      "停止中",
      stopCollectorLoginBrowser,
    );
  });
  refs.collectorLoginBrowserSaveBtn.addEventListener("click", () => {
    withBusyButton(
      refs.collectorLoginBrowserSaveBtn,
      "检测并保存中",
      captureCollectorLoginBrowserCredentials,
    );
  });
  document.addEventListener("fullscreenchange", () => {
    const frame = refs.collectorLoginBrowserViewport.closest(
      ".collector-login-browser-frame",
    );
    const fullscreen = document.fullscreenElement === frame;
    refs.collectorLoginBrowserFullscreenBtn.innerHTML = fullscreen
      ? '<i data-lucide="minimize-2" aria-hidden="true"></i><span>退出全屏</span>'
      : '<i data-lucide="maximize-2" aria-hidden="true"></i><span>全屏</span>';
    refreshIcons(refs.collectorLoginBrowserFullscreenBtn);
  });

  refs.collectorPolicyPlatform.addEventListener("change", () => {
    loadCollectorPolicy(refs.collectorPolicyPlatform.value);
  });
  refs.collectorPolicyForm.addEventListener("submit", (event) => {
    event.preventDefault();
    withBusyButton(refs.collectorPolicySaveBtn, "保存中", saveCollectorPolicy);
  });

  refs.collectorAssignmentPlatform.addEventListener("change", () => {
    const platform = refs.collectorAssignmentPlatform.value;
    const pagination = collectorAssignmentPageState(platform);
    refs.collectorBindingSearch.value = pagination.search;
    refs.collectorBindingPageSize.value = String(pagination.pageSize);
    populateCollectorIdentitySelect(
      refs.collectorAssignmentIdentity,
      platform,
      "选择一个可路由身份",
      { preserveUnavailable: true },
    );
    refs.collectorPreviewResult.hidden = true;
    setCollectorStatus(refs.collectorAssignmentStatus, "等待填写账号主页 URL");
    setCollectorStatus(refs.collectorPreviewStatus, "预览只读，不会创建任务或修改绑定");
    Promise.allSettled([
      loadCollectorPolicy(platform),
      loadCollectorAssignments(platform),
    ]);
  });
  refs.collectorAssignmentForm.addEventListener("submit", (event) => {
    event.preventDefault();
    withBusyButton(refs.collectorAssignmentSaveBtn, "保存中", saveCollectorAssignment);
  });
  refs.collectorAssignmentUnbindBtn.addEventListener("click", () => {
    withBusyButton(refs.collectorAssignmentUnbindBtn, "解绑中", () =>
      removeCollectorAssignment(
        refs.collectorAssignmentPlatform.value,
        refs.collectorAssignmentKey.value,
      ),
    );
  });
  refs.collectorAssignmentList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-collector-binding-action]");
    if (!(button instanceof HTMLButtonElement)) {
      return;
    }
    const action = button.dataset.collectorBindingAction;
    const platform = refs.collectorAssignmentPlatform.value;
    if (action === "retry") {
      withBusyButton(button, "重试中", () => loadCollectorAssignments(platform));
      return;
    }
    if (action === "clear-search") {
      clearTimeout(state.collectorAssignmentSearchTimer);
      const pagination = collectorAssignmentPageState(platform);
      pagination.search = "";
      pagination.page = 1;
      refs.collectorBindingSearch.value = "";
      loadCollectorAssignments(platform);
      refs.collectorBindingSearch.focus();
      return;
    }
    const row = button.closest("[data-target-key]");
    const targetKey = row?.dataset.targetKey || "";
    const assignment = (state.collectorAssignments[platform] || []).find(
      (item) => item.target_key === targetKey,
    );
    if (!assignment) {
      return;
    }
    if (action === "load") {
      loadCollectorAssignmentIntoForm(assignment);
      return;
    }
    if (action === "unbind") {
      withBusyButton(button, "解绑中", () =>
        removeCollectorAssignment(platform, assignment.target_key),
      );
    }
  });
  refs.collectorBindingSearch.addEventListener("input", () => {
    clearTimeout(state.collectorAssignmentSearchTimer);
    state.collectorAssignmentSearchTimer = setTimeout(() => {
      const platform = refs.collectorAssignmentPlatform.value;
      const pagination = collectorAssignmentPageState(platform);
      const search = refs.collectorBindingSearch.value.trim();
      if (search === pagination.search) {
        return;
      }
      pagination.search = search;
      pagination.page = 1;
      loadCollectorAssignments(platform);
    }, 250);
  });
  refs.collectorBindingSearchClearBtn.addEventListener("click", () => {
    clearTimeout(state.collectorAssignmentSearchTimer);
    const platform = refs.collectorAssignmentPlatform.value;
    const pagination = collectorAssignmentPageState(platform);
    refs.collectorBindingSearch.value = "";
    if (pagination.search) {
      pagination.search = "";
      pagination.page = 1;
      loadCollectorAssignments(platform);
    }
    refs.collectorBindingSearch.focus();
  });
  refs.collectorBindingPageSize.addEventListener("change", () => {
    const platform = refs.collectorAssignmentPlatform.value;
    const pagination = collectorAssignmentPageState(platform);
    pagination.pageSize = Number(refs.collectorBindingPageSize.value || 50);
    pagination.page = 1;
    loadCollectorAssignments(platform);
  });
  const jumpCollectorAssignmentPage = () => {
    const platform = refs.collectorAssignmentPlatform.value;
    const pagination = collectorAssignmentPageState(platform);
    if (state.collectorAssignmentsLoading[platform]) {
      return;
    }
    jumpToValidatedPage(
      refs.collectorBindingPageInput,
      pagination.pages,
      (page) => {
        pagination.page = page;
        loadCollectorAssignments(platform);
      },
      (message) => {
        refs.collectorBindingListStatus.textContent = message;
      },
    );
  };
  refs.collectorBindingPageJumpBtn.addEventListener(
    "click",
    jumpCollectorAssignmentPage,
  );
  refs.collectorBindingPageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      jumpCollectorAssignmentPage();
    }
  });
  refs.collectorPreviewBtn.addEventListener("click", () => {
    withBusyButton(refs.collectorPreviewBtn, "计算中", previewCollectorRouting);
  });

  refs.workflowAccountPlatform.addEventListener("change", () => {
    populateCollectorIdentitySelect(
      refs.workflowAccountIdentity,
      refs.workflowAccountPlatform.value,
      "自动路由",
      { preserveUnavailable: true },
    );
    syncWorkflowAccountIdentityOverrides();
  });
  refs.workflowAccountIdentity.addEventListener("change", syncWorkflowAccountIdentityOverrides);
  refs.workflowAccountCookie.addEventListener("input", syncWorkflowAccountIdentityOverrides);
  refs.workflowAccountProxy.addEventListener("input", syncWorkflowAccountIdentityOverrides);
  refs.schedulePlatform.addEventListener("change", () => {
    populateCollectorIdentitySelect(
      refs.scheduleIdentity,
      refs.schedulePlatform.value,
      "自动路由",
      { preserveUnavailable: true },
    );
    syncScheduleIdentityOverrides();
  });
  refs.scheduleIdentity.addEventListener("change", syncScheduleIdentityOverrides);
  refs.scheduleCookie.addEventListener("input", syncScheduleIdentityOverrides);
  refs.scheduleProxy.addEventListener("input", syncScheduleIdentityOverrides);

  refs.taskEndpoint.addEventListener("change", () => {
    syncTaskIdentitySelector();
    loadTaskTemplate();
  });

  refs.taskIdentity.addEventListener("change", () => {
    try {
      rewriteTaskPayloadForIdentity();
    } catch (error) {
      syncTaskIdentityControls();
      refs.taskIdentityHelp.textContent = `Payload JSON 无法更新：${error.message}`;
      refs.taskIdentityHelp.dataset.state = "warning";
    }
  });

  refs.taskPayload.addEventListener("input", syncTaskIdentityControls);
  refs.taskPayload.addEventListener("blur", () => {
    if (!refs.taskIdentity.value) {
      return;
    }
    try {
      rewriteTaskPayloadForIdentity();
    } catch {}
  });

  refs.taskTemplateBtn.addEventListener("click", () => {
    loadTaskTemplate();
  });

  refs.taskRunBtn.addEventListener("click", () => {
    withBusyButton(refs.taskRunBtn, "入队中", runTaskRequest);
  });

  refs.taskCopyBtn.addEventListener("click", () => {
    copyTaskResult();
  });

  refs.taskQueueRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.taskQueueRefreshBtn, "刷新中", loadTaskList);
  });

  refs.taskFilterGroup.addEventListener("click", (event) => {
    const button = event.target.closest("[data-task-filter]");
    if (!(button instanceof HTMLButtonElement)) {
      return;
    }
    state.taskFilter = button.dataset.taskFilter || "all";
    renderFilteredTaskList();
  });

  refs.taskSearchInput.addEventListener("input", () => {
    state.taskSearch = refs.taskSearchInput.value || "";
    renderFilteredTaskList();
  });

  refs.overviewRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.overviewRefreshBtn, "刷新中", () =>
      loadOverview({ refreshMedia: true }),
    );
  });

  refs.overviewBackupBtn.addEventListener("click", () => {
    withBusyButton(refs.overviewBackupBtn, "备份中", createOverviewSnapshot);
  });

  refs.overviewIntegrityBtn.addEventListener("click", () => {
    withBusyButton(refs.overviewIntegrityBtn, "扫描中", startOverviewIntegrityScan);
  });

  refs.taskAccountCheckpoints.addEventListener("toggle", () => {
    if (refs.taskAccountCheckpoints.open) {
      loadTaskAccounts();
    }
  });

  refs.taskAccountRefreshBtn.addEventListener("click", () => {
    withBusyButton(refs.taskAccountRefreshBtn, "刷新中", () => loadTaskAccounts());
  });

  refs.taskAccountStatusFilter.addEventListener("change", () => {
    state.taskAccounts.status = refs.taskAccountStatusFilter.value || "";
    if (state.taskAccounts.status && state.taskAccounts.status !== "failed") {
      state.taskAccounts.category = "";
      refs.taskAccountCategoryFilter.value = "";
    }
    state.taskAccounts.page = 1;
    loadTaskAccounts();
  });

  refs.taskAccountCategoryFilter.addEventListener("change", () => {
    state.taskAccounts.category = refs.taskAccountCategoryFilter.value || "";
    if (state.taskAccounts.category) {
      state.taskAccounts.status = "failed";
      refs.taskAccountStatusFilter.value = "failed";
    }
    state.taskAccounts.page = 1;
    loadTaskAccounts();
  });

  refs.taskAccountRetryCategoryBtn.addEventListener("click", () => {
    withBusyButton(refs.taskAccountRetryCategoryBtn, "创建中", retryTaskAccountCategory);
  });

  refs.taskAccountExportBtn.addEventListener("click", () => {
    withBusyButton(refs.taskAccountExportBtn, "导出中", exportTaskAccountUrls);
  });

  refs.taskAccountSelectPageBtn.addEventListener("click", () => {
    selectVisibleTaskAccounts();
  });

  refs.taskAccountClearSelectionBtn.addEventListener("click", () => {
    clearTaskAccountSelection();
  });

  refs.taskAccountOpenSelectedBtn.addEventListener("click", () => {
    openUrls(selectedTaskAccountItems().map((item) => item.url));
  });

  refs.taskAccountArchiveSelectedBtn.addEventListener("click", () => {
    void archiveTaskAccounts({
      items: selectedTaskAccountItems(),
      trigger: refs.taskAccountArchiveSelectedBtn,
    });
  });


  const jumpTaskAccountPage = () =>
    jumpToValidatedPage(
      refs.taskAccountPageInput,
      state.taskAccounts.pages,
      (page) => {
        state.taskAccounts.page = page;
        loadTaskAccounts();
      },
      (message) => {
        refs.taskAccountCategorySummary.textContent = message;
      },
    );
  refs.taskAccountPageJumpBtn.addEventListener("click", jumpTaskAccountPage);
  refs.taskAccountPageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      jumpTaskAccountPage();
    }
  });



  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.activeTab === "workbench") {
      loadTaskList();
      loadOverview();
    }
  });

  window.addEventListener("resize", () => {
    applyBoardColumns(false);
    scheduleFileMasonryLayout();
    syncTabOrientation();
  });

  window.addEventListener("pagehide", () => {
    if (state.activeTab === "profiles") {
      persistAccountBoardState();
    }
  });
}

function startLogFallbackPolling() {
  setInterval(() => {
    if (!state.wsActive) {
      pollLogs();
    }
  }, 1500);

  setInterval(() => {
    if (!state.wsActive) {
      connectLogSocket();
    }
  }, 6000);
}

function startTaskPolling() {
  setInterval(() => {
    const hasActiveTasks = state.taskListItems.some((task) =>
      ACTIVE_TASK_STATUSES.has(String(task?.status || "")),
    );
    const pollInterval = hasActiveTasks ? TASK_POLL_ACTIVE_MS : TASK_POLL_IDLE_MS;
    const pollDue = Date.now() - state.taskLastPollAt >= pollInterval;
    if (document.hidden) return;
    if (state.activeTab === "workbench" && pollDue) {
      loadTaskList();
    } else if (state.activeTab === "monitor" && !monitorRequestPending) {
      void loadCollectMonitors();
    }
  }, TASK_POLL_ACTIVE_MS);
}

function syncVisibleBoardPreferences() {
  if (!document.hidden && state.activeTab === "profiles" && !document.querySelector("dialog[open]")) {
    void loadTabData("profiles");
  }
}
window.addEventListener("focus", syncVisibleBoardPreferences);
document.addEventListener("visibilitychange", syncVisibleBoardPreferences);

function startOverviewPolling() {
  setInterval(() => {
    if (!document.hidden && state.activeTab === "workbench") {
      loadOverview();
    } else if (!document.hidden && state.activeTab === "collectors" &&
        !document.querySelector("dialog[open]")) {
      loadCollectorIdentities({ silent: true });
    }
  }, 10000);
}

function restoreWorkbenchSections() {
  for (const section of document.querySelectorAll("details.workbench-collapsible[id]")) {
    const key = `webui.workbench.${section.id}.open`;
    section.open = readStoredBoolean(key, section.open);
    section.addEventListener("toggle", () => {
      try {
        localStorage.setItem(key, String(section.open));
      } catch {
        // Collapsing still works when browser storage is unavailable.
      }
    });
  }
}

async function bootstrap() {
  restoreWorkbenchSections();
  state.token = readStoredToken();
  refs.tokenInput.value = state.token;
  refreshIcons(document);
  applySidebarCollapsed(readStoredBoolean(SIDEBAR_COLLAPSE_STORAGE_KEY), false);
  bindEvents();
  syncWorkflowAccountIdentityOverrides();
  syncScheduleIdentityOverrides();
  syncTabOrientation();
  setBoardAvatarBatchBusy(false);
  syncBatchValuePlaceholder("douyin");
  syncBatchValuePlaceholder("tiktok");
  state.accountBoard.platform = refs.boardPlatform.value || "douyin";
  state.accountBoard.pageSize = Number(refs.boardPageSize.value || "24");
  state.accountBoard.refreshKind = refs.boardRefreshKind.value || "auto";
  state.accountBoard.viewMode = refs.boardViewMode?.value || "avatar";
  state.accountBoard.search = refs.boardSearch?.value.trim() || "";
  state.accountBoard.status = refs.boardStatusFilter?.value || "all";
  state.accountBoard.sort = refs.boardSort?.value || "configured";
  restoreAccountBoardState();
  try {
    state.accountBoard.columns = Number(localStorage.getItem(BOARD_COLUMNS_STORAGE_KEY) || "4");
  } catch {
    state.accountBoard.columns = 4;
  }
  try {
    state.accountBoard.viewMode =
      localStorage.getItem(BOARD_VIEW_MODE_STORAGE_KEY) ||
      state.accountBoard.viewMode ||
      "avatar";
  } catch {}
  if (refs.boardViewMode) {
    refs.boardViewMode.value = state.accountBoard.viewMode;
  }
  refs.boardPlatform.value = state.accountBoard.platform;
  refs.boardPageSize.value = String(state.accountBoard.pageSize);
  refs.boardRefreshKind.value = state.accountBoard.refreshKind;
  refs.boardSearch.value = state.accountBoard.search;
  refs.boardStatusFilter.value = state.accountBoard.status;
  refs.boardSort.value = state.accountBoard.sort;
  refs.boardDensity.value = String(state.accountBoard.columns);
  applyBoardColumns(false);
  state.currentScope = refs.filesScope.value;
  state.currentPath = refs.filesPath.value.trim();
  state.fileSearch = refs.filesSearch?.value || "";
  state.filePageSize = Number(refs.filesPageSize?.value || "24");
  updateFilesAccountContext();
  try {
    state.showDebugLogs = localStorage.getItem(LOG_DEBUG_STORAGE_KEY) === "1";
  } catch {
    state.showDebugLogs = false;
  }
  if (refs.logsDebugToggle) {
    refs.logsDebugToggle.checked = state.showDebugLogs;
  }
  let activeTab = "workbench";
  try {
    activeTab = localStorage.getItem(ACTIVE_TAB_STORAGE_KEY) || "workbench";
  } catch {}
  if (window.location.pathname === FEED_PATH) {
    activeTab = "feed";
  }
  switchTab(activeTab, { load: false });
  let isCollapsed = false;
  try {
    isCollapsed = localStorage.getItem(ACCOUNTS_COLLAPSE_STORAGE_KEY) === "1";
  } catch {}
  toggleAccountsSettings(isCollapsed);
  setAccountRows("douyin", []);
  setAccountRows("tiktok", []);
  setDeletedRows("douyin", []);
  setDeletedRows("tiktok", []);
  syncCollectorCredentialFields();
  syncCollectorIdentitySelectors();
  syncWorkflowDetailInputState();
  loadTaskTemplate();
  if (state.token) {
    try {
      await establishWebUiSession();
      setApiStatus("已恢复保存的令牌", "ok");
    } catch (error) {
      setApiStatus(`保存的令牌无效: ${error.message}`, "error");
    }
  }
  connectLogSocket();
  startLogFallbackPolling();
  startTaskPolling();
  startOverviewPolling();
  pollLogs();
  await loadTabData(state.activeTab);
}

void bootstrap();

export {};
