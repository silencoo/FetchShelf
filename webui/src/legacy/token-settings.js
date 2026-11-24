import { refs } from "./dom-refs.js";
import {
  clearWebUiSession,
  establishWebUiSession,
  fetchJson,
  persistToken,
  setApiStatus,
  withBusyButton,
} from "./runtime.js";
import { state } from "./state.js";

export function bindTokenSettings(onApplied) {
  refs.applyTokenBtn.addEventListener("click", () => {
    void withBusyButton(refs.applyTokenBtn, "应用中", async () => {
      const nextToken = refs.tokenInput.value.trim();
      const previousToken = state.token;
      state.token = nextToken;
      try {
        if (nextToken) {
          await establishWebUiSession();
        } else {
          await clearWebUiSession();
        }
      } catch (error) {
        state.token = previousToken;
        setApiStatus(`令牌验证失败: ${error.message}`, "error");
        return;
      }
      const saved = persistToken(nextToken);
      const message = nextToken
        ? (saved ? "令牌已验证并保存" : "令牌已验证（浏览器未允许保存）")
        : "令牌与浏览器会话已清除";
      setApiStatus(message, "ok");
      refs.applyTokenBtn.textContent = nextToken ? "已验证，正在加载数据…" : "正在刷新…";
      await onApplied(previousToken);
    });
  });

  const opener = document.getElementById("rotate-token-btn");
  const dialog = document.getElementById("rotate-token-dialog");
  const form = dialog.querySelector("form");
  const submit = form.querySelector("button[type=submit]");
  const cancel = document.getElementById("rotate-token-cancel");
  const current = document.getElementById("rotate-token-current");
  const next = document.getElementById("rotate-token-new");
  const confirm = document.getElementById("rotate-token-confirm");
  const status = document.getElementById("rotate-token-status");
  const feedback = document.getElementById("token-rotation-feedback");
  const lockedWhileSaving = [cancel, current, next, confirm];

  opener.addEventListener("click", () => {
    feedback.textContent = "";
    dialog.showModal();
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => {
    if (submit.disabled) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    form.reset();
    status.textContent = "";
    opener.focus();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const nextToken = next.value;
    if (!/^[A-Za-z0-9_-]{24,128}$/.test(nextToken) || nextToken !== confirm.value) {
      status.textContent = nextToken === confirm.value
        ? "新令牌需使用 24–128 个字母、数字、连字符或下划线。"
        : "两次输入的新令牌不一致。";
      status.dataset.state = "error";
      return;
    }
    const currentToken = current.value.trim();
    void withBusyButton(submit, "更换中…", async () => {
      status.textContent = "";
      for (const field of lockedWhileSaving) field.disabled = true;
      try {
        await fetchJson("/ui/api/session/token", {
          method: "PUT",
          headers: { "Content-Type": "application/json", token: currentToken },
          body: JSON.stringify({ new_token: nextToken }),
          signal: AbortSignal.timeout(15000),
        });
      } catch (error) {
        status.textContent = error instanceof TypeError || error.name === "TimeoutError"
          ? "未能确认更换结果。请检查连接，再尝试使用新令牌登录。"
          : error.message;
        status.dataset.state = "error";
        return;
      } finally {
        for (const field of lockedWhileSaving) field.disabled = false;
      }
      const previousToken = state.token;
      state.token = nextToken;
      refs.tokenInput.value = nextToken;
      const saved = persistToken(nextToken);
      dialog.close();
      feedback.textContent = saved
        ? "服务器令牌已更换。其他设备请使用新令牌。"
        : "服务器令牌已更换。此浏览器未允许保存，请保管新令牌。";
      feedback.dataset.state = "success";
      setApiStatus("服务器令牌已更换", "ok");
      await onApplied(previousToken);
    });
  });
}
