(() => {
  const address = document.getElementById("inspector-address");
  const open = document.getElementById("open-inspector");
  const retry = document.getElementById("retry-address");
  const copy = document.getElementById("copy-address");
  const service = document.getElementById("entry-service");
  const status = document.getElementById("entry-status");
  const requests = document.getElementById("entry-requests");
  const lastRequest = document.getElementById("entry-last-request");
  const storage = document.getElementById("entry-storage");
  const labels = {
    zh: {
      loading: "正在读取地址", ready: "地址已获取", unavailable: "未获取到地址", open: "在浏览器打开", retry: "重新读取",
      title: "上下文轨迹", description: "查看模型请求、工具调用与上下文变化。", address: "检查器地址", copy: "复制地址",
      overview: "采集概况", requests: "近 24 小时请求", lastRequest: "最近一次采集", storage: "内容存储模式",
      privacy: "轨迹存储在本机。默认仅保存摘要和结构信息。", raw: "完整请求/响应包", conversation: "对话文字", summary: "仅保存摘要", empty: "尚未采集",
      openHint: "完整轨迹将在本机默认浏览器打开。", copyHint: "复制地址后，粘贴到本机浏览器打开。",
      failed: "无法读取地址。若重试仍失败，请查看插件的 service.log。", copied: "地址已复制。",
      manual: "地址已选中，可以手动复制。", openFailed: "浏览器未能打开。请复制地址后手动打开。",
    },
    en: {
      loading: "Reading address", ready: "Address available", unavailable: "Address unavailable", open: "Open in browser", retry: "Try again",
      title: "Context Inspector", description: "Review model requests, tool calls, and context changes.", address: "Inspector address", copy: "Copy address",
      overview: "Capture overview", requests: "Requests in the last 24 hours", lastRequest: "Last captured request", storage: "Storage mode",
      privacy: "Traces stay on this computer. The default stores summaries and structure.", raw: "Full request/response bodies", conversation: "Conversation text", summary: "Summaries only", empty: "No requests yet",
      openHint: "The full trace opens in your default browser.", copyHint: "Copy the address and paste it into a browser on this computer.",
      failed: "Could not read the address. If retrying fails, check the plugin’s service.log.", copied: "Address copied.",
      manual: "Address selected. You can copy it manually.", openFailed: "Could not open the browser. Copy the address to open it manually.",
    },
  };
  let locale = "zh-CN";
  let preferred;
  let port;
  let snapshot;
  let phase = "loading";
  let feedback = "";
  let reading = false;

  function t(key) {
    return (locale.startsWith("zh") ? labels.zh : labels.en)[key];
  }

  function render() {
    const canOpen = Boolean(magpie.openLocalService);
    const available = phase === "ready";
    const fresh = available && snapshot && Date.now() - snapshot.updatedAt < 45_000;
    service.dataset.state = phase;
    if (service.textContent !== t(phase)) service.textContent = t(phase);
    const url = available ? `http://127.0.0.1:${port}` : "";
    if (address.value !== url) address.value = url;
    open.classList.toggle("hidden", !available || !canOpen);
    copy.classList.toggle("primary", available && !canOpen);
    copy.disabled = !available;
    retry.classList.toggle("hidden", phase !== "unavailable");
    requests.textContent = fresh ? new Intl.NumberFormat(locale).format(snapshot.requests) : "—";
    lastRequest.textContent = !fresh ? "—" : snapshot.lastRequestAt === null ? t("empty") : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(snapshot.lastRequestAt);
    storage.textContent = fresh ? t(snapshot.recordRaw ? "raw" : snapshot.recordConversationText ? "conversation" : "summary") : "—";
    let message = "";
    if (feedback) message = t(feedback);
    else if (available) message = t(canOpen ? "openHint" : "copyHint");
    else if (phase === "unavailable") message = t("failed");
    if (status.textContent !== message) status.textContent = message;
  }

  function localize(theme) {
    locale = theme?.lang || "zh-CN";
    for (const node of document.querySelectorAll("[data-label]")) node.textContent = t(node.dataset.label);
    address.setAttribute("aria-label", t("address"));
    render();
  }

  function readService(preferredPort) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      globalThis.inspectorPort = undefined;
      globalThis.inspectorDashboard = undefined;
      script.src = `.runtime/inspector-port-${preferredPort}.js?t=${Date.now()}`;
      script.onerror = error;
      script.onload = () => {
        const published = globalThis.inspectorPort;
        if (!Number.isInteger(published) || published < 1 || published > 65535) return error();
        script.remove();
        resolve({ port: published, snapshot: globalThis.inspectorDashboard });
      };
      function error() {
        script.remove();
        reject(new Error("Inspector address unavailable"));
      }
      document.head.appendChild(script);
    });
  }

  async function refresh(showLoading) {
    if (reading) return;
    reading = true;
    if (showLoading) {
      phase = "loading";
      feedback = "";
      render();
    }
    try {
      if (!preferred) {
        const configured = Number((await magpie.options.get()).port);
        preferred = Number.isInteger(configured) && configured >= 1 && configured <= 65535 ? configured : 3478;
      }
      ({ port, snapshot } = await readService(preferred));
      if (snapshot && Date.now() - snapshot.updatedAt >= 45_000) throw new Error("Inspector address expired");
      phase = "ready";
    } catch {
      phase = "unavailable";
      feedback = "";
    } finally {
      reading = false;
      render();
    }
  }

  retry.onclick = () => refresh(true);

  open.onclick = async (event) => {
    if (!event.isTrusted || phase !== "ready") return;
    open.disabled = true;
    try {
      await magpie.openLocalService(port);
      feedback = "";
    } catch {
      feedback = "openFailed";
    } finally {
      open.disabled = false;
      render();
    }
  };

  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(address.value);
      feedback = "copied";
    } catch {
      address.focus({ preventScroll: true });
      address.select();
      try { feedback = document.execCommand("copy") ? "copied" : "manual"; }
      catch { feedback = "manual"; }
    }
    status.textContent = t(feedback);
  };

  globalThis.magpie?.ready.then((theme) => {
    localize(theme);
    magpie.onTheme?.(localize);
    magpie.onVisibility?.((visible) => { if (visible) void refresh(false); });
    void refresh(true);
    setInterval(() => { if (magpie.visible !== false && !document.hidden) void refresh(false); }, 15_000);
  });
})();
