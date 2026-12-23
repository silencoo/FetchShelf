const loginLabels = {
  authenticated: ["已登录", "success"],
  expired: ["登录失效", "danger"],
  challenge: ["需安全验证", "warning"],
  network: ["网络异常", "warning"],
  unknown: ["登录待核验", "neutral"],
  stale: ["登录需复核", "warning"],
  unconfigured: ["未保存登录", "neutral"],
  anonymous: ["匿名", "neutral"],
};

export function loginLabel(login) {
  return (loginLabels[login?.status] || loginLabels.unknown)[0];
}

export function loginBadge(login) {
  if (!login || login.status === "anonymous") return "";
  const [label, tone] = loginLabels[login.status] || loginLabels.unknown;
  return `<span class="dashboard-status" data-tone="${tone}">${label}</span>`;
}

export function loginAttention(identity) {
  return identity.enabled && identity.login &&
    !["authenticated", "anonymous"].includes(identity.login.status);
}
