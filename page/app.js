import { setupOverview } from "./overview.js";
import { codeProgram, dateTime, duration, escapeHtml, number, setupInspector } from "./inspector.js";
import { componentsOf, conversationMarkdown, eventLabels, projectTrajectory, statusLabels } from "./trajectory.js";

const $ = (id) => document.getElementById(id);
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const state = {
  sessions: [], selected: null, version: 0, requests: [], events: [], byId: new Map(), search: new Map(),
  older: null, prefix: {}, detail: null, query: "", focus: null, mode: "sequence",
  turns: new Set(), calls: new Set(), withTools: new Set(), grouped: true, showDuration: false, following: true,
  loading: false, readingOlder: false, initialLoading: false,
};
const ledger = $("ledger");
const trajectory = $("trajectory");
let rows = [];
let offsets = [0];
let renderKey;
let rowRevision = 0;
let toastTimer;
let modelWindows = {};

function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.add("hidden"), 3500);
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { "Content-Type": "application/json", ...options.headers } });
  if (!response.ok) throw Object.assign(new Error(`${response.status} ${await response.text()}`), { status: response.status });
  return response.json();
}

async function refreshModelWindows() {
  const windows = await api("/api/model-windows").catch(() => ({}));
  if (JSON.stringify(modelWindows) === JSON.stringify(windows)) return;
  modelWindows = windows;
  rowRevision++;
  renderWindow();
}

const overview = setupOverview($("overview-track"), $("overview-tooltip"), navigate, (focus) => {
  state.focus = focus;
  $("clear-focus").classList.toggle("hidden", !focus);
});
const inspect = setupInspector($("detail-body"), api, toast, navigate);
const short = (value, length = 600) => String(value ?? "").replace(/\s+/g, " ").slice(0, length);
const nearTail = () => ledger.scrollHeight - ledger.clientHeight - ledger.scrollTop <= 28;

function renderSessions() {
  const query = $("session-search").value.toLowerCase();
  const sessions = state.sessions.filter((session) => `${session.title} ${session.sessionId} ${session.cwd}`.toLowerCase().includes(query));
  $("session-count").textContent = sessions.length;
  const html = sessions.map((session) => `
    <button class="session-item ${session.sessionKey === state.selected ? "active" : ""}" aria-pressed="${session.sessionKey === state.selected}" data-session="${escapeHtml(session.sessionKey)}">
      <strong>${escapeHtml(session.title || "未命名会话")}</strong><small>${escapeHtml(session.agent)} · ${escapeHtml(dateTime(session.lastSeen))}</small>
    </button>`).join("") || '<p class="list-empty">没有匹配的会话</p>';
  if ($("sessions").dataset.content !== html) {
    $("sessions").dataset.content = html;
    $("sessions").innerHTML = html;
  }
}

function readPage(key, before, signal) {
  return api(`/api/trajectory?${new URLSearchParams({ key, ...(before ? { before } : {}) })}`, { signal });
}

function mergePages(...pages) {
  const requests = new Map();
  for (const page of pages) for (const request of page) requests.set(request.id, request);
  return [...requests.values()].sort((left, right) => left.startedAt - right.startedAt || left.position - right.position);
}

function resetSession(key) {
  state.selected = key;
  state.version++;
  state.requests = [];
  state.events = [];
  state.withTools.clear();
  state.byId = new Map();
  state.search.clear();
  state.older = null;
  state.prefix = {};
  state.focus = null;
  state.turns.clear();
  state.calls.clear();
  state.following = true;
  state.initialLoading = Boolean(key);
  state.readingOlder = false;
  closeDetail(false);
  updateHeader();
  overview.update([], state.mode, true);
  renderRows();
}

async function loadSession(key, reset = false) {
  if (reset || state.selected !== key) resetSession(key);
  const version = state.version;
  try {
    const tail = await readPage(key);
    if (state.version !== version) return;
    const firstSeen = state.sessions.find((session) => session.sessionKey === key)?.firstSeen ?? -Infinity;
    let retained = state.requests.filter((request) => request.startedAt >= firstSeen);
    if (!tail.requests.length) retained = [];
    let page = tail;
    let newer = tail.requests;
    if (retained.length && !retained.some((request) => request.id === newer[0]?.id)) {
      const last = retained.at(-1);
      while (page.older && newer[0]?.position > last.position) {
        page = await readPage(key, page.older);
        if (state.version !== version) return;
        newer = mergePages(page.requests, newer);
      }
    }
    const loaded = mergePages(retained, newer);
    if (!retained.length) {
      state.prefix = page.prefix ?? {};
      state.older = page.older;
    } else if (retained[0].id !== state.requests[0]?.id) {
      state.prefix = {};
      state.older = null;
    }
    state.initialLoading = false;
    if (JSON.stringify(loaded) !== JSON.stringify(state.requests)) setRequests(loaded, false);
    else { updateHeader(); renderRows(); }
  } catch (error) {
    if (state.version !== version) return;
    state.initialLoading = false;
    updateHeader();
    toast(`无法读取轨迹：${error.message}`);
  }
}

async function loadOlder() {
  if (!state.older || state.readingOlder) return;
  const version = state.version;
  const cursor = state.older;
  state.readingOlder = true;
  updateHeader();
  try {
    const page = await readPage(state.selected, cursor);
    if (state.version !== version) return;
    state.prefix = page.prefix ?? state.prefix;
    state.older = page.older;
    state.readingOlder = false;
    setRequests(mergePages(page.requests, state.requests), true);
  } catch (error) {
    if (state.version !== version) return;
    if (error.status === 409) await loadSession(state.selected, true);
    else toast(`无法加载历史：${error.message}`);
  } finally {
    if (state.version === version) { state.readingOlder = false; updateHeader(); }
  }
}

async function refreshSessions() {
  if (state.loading) return;
  state.loading = true;
  const version = state.version;
  try {
    state.sessions = (await api("/api/sessions")).sessions;
    renderSessions();
    if (version !== state.version || state.initialLoading || state.readingOlder) return;
    const key = state.sessions.some((session) => session.sessionKey === state.selected) ? state.selected : state.sessions[0]?.sessionKey;
    if (key) await loadSession(key);
    else if (state.selected !== null) resetSession(null);
    else updateHeader();
  } catch (error) { toast(`无法读取会话：${error.message}`); }
  finally { state.loading = false; }
}

function updateHeader() {
  renderSessions();
  const session = state.sessions.find((item) => item.sessionKey === state.selected);
  $("session-title").textContent = session?.title ?? "选择一个会话";
  $("open-export").disabled = !session;
  $("session-meta").textContent = session ? `${state.requests.length} / ${session.requestCount} 请求 · ${session.cwd || session.sessionId || "未关联会话"}` : "";
  $("empty").classList.toggle("hidden", state.initialLoading || Boolean(state.requests.length));
  $("initial-loading").classList.toggle("hidden", !state.initialLoading);
  $("load-older").classList.toggle("hidden", !state.older);
  $("load-older").disabled = state.readingOlder;
  $("load-older").textContent = state.readingOlder ? "正在加载历史…" : "加载更早的请求";
}

function setRequests(requests, prepend) {
  const follow = state.following && !prepend && !state.query && !state.focus;
  const index = rowAt(Math.max(0, ledger.scrollTop - trajectory.offsetTop));
  const anchors = rows.slice(index, index + 4).map((event, offset) => [event.id, offsets[index + offset] + trajectory.offsetTop - ledger.scrollTop]);
  const previous = state.byId.get(state.detail);
  state.requests = requests;
  state.events = projectTrajectory(requests, state.prefix);
  state.withTools = new Set(state.events.filter((event) => event.kind === "tool").map((event) => event.traceId));
  state.byId = new Map(state.events.map((event) => [event.id, event]));
  state.search = new Map(state.events.map((event) => [event.id, `${eventLabels[event.kind]} ${statusLabels[event.request?.status] ?? ""} ${JSON.stringify(event)}`.toLowerCase()]));
  updateHeader();
  overview.update(state.events, state.mode, false);
  if (previous) {
    const current = state.byId.get(state.detail);
    if (!current) closeDetail(false);
    else if (JSON.stringify(previous) !== JSON.stringify(current)) showEvent(current, true);
  }
  renderRows();
  if (follow) toTail();
  else {
    for (const [id, top] of anchors) {
      const current = rows.findIndex((event) => event.id === id);
      if (current >= 0) { ledger.scrollTop = trajectory.offsetTop + offsets[current] - top; break; }
    }
  }
}

function renderRows() {
  const matching = (event) => !state.query || state.search.get(event.id)?.includes(state.query);
  const filtered = Boolean(state.query || state.focus);
  const matches = state.events.filter((event) => event.kind !== "turn" && matching(event) && (!state.focus || state.focus.has(event.id)));
  const matchedTurns = new Set(matches.map((event) => event.turnId));
  const matchedEvents = new Set(matches.map((event) => event.id));
  rows = state.events.filter((event) => {
    if (event.kind === "turn") return !filtered || matchedTurns.has(event.turnId);
    if (event.kind === "request" && !state.grouped) return false;
    if (filtered) return matchedEvents.has(event.id);
    if (state.turns.has(event.turnId)) return false;
    return !(event.kind === "tool" && state.calls.has(event.traceId));
  });
  offsets = [0];
  for (const event of rows) offsets.push(offsets.at(-1) + (event.kind === "request" || event.kind === "turn" ? 26 : 38));
  rowRevision++;
  updateActions();
  renderWindow();
}

function updateActions() {
  for (const [id, events, folded, identifier] of [["fold-turns", state.events.filter((event) => event.kind === "turn"), state.turns, "turnId"], ["fold-calls", state.events.filter((event) => event.kind === "tool"), state.calls, "traceId"]]) {
    $(id).disabled = !events.length;
    $(id).setAttribute("aria-pressed", String(Boolean(events.length) && events.every((event) => folded.has(event[identifier]))));
  }
  $("follow-tail").setAttribute("aria-pressed", String(state.following));
}

function rowAt(position) {
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (offsets[middle + 1] <= position) start = middle + 1;
    else end = middle;
  }
  return start;
}

function renderWindow() {
  const top = Math.max(0, ledger.scrollTop - trajectory.offsetTop);
  const start = Math.max(0, rowAt(top) - 10);
  const end = Math.min(rows.length, rowAt(top + ledger.clientHeight) + 11);
  const key = `${rowRevision}:${start}:${end}:${state.detail}`;
  if (renderKey === key) return;
  renderKey = key;
  if (!rows.length) {
    trajectory.innerHTML = state.requests.length ? '<p class="list-empty">没有匹配的轨迹</p>' : "";
    return;
  }
  trajectory.innerHTML = `<div aria-hidden="true" style="height:${offsets[start]}px"></div>${rows.slice(start, end).map(rowHtml).join("")}<div aria-hidden="true" style="height:${offsets.at(-1) - offsets[end]}px"></div>`;
}

function rowHtml(event) {
  const stateClass = state.detail === event.id ? "selected" : "";
  const attrs = `data-event="${escapeHtml(event.id)}" data-kind="${event.kind}" aria-pressed="${state.detail === event.id}"`;
  if (event.kind === "turn") return `<div class="turn-row"><button class="fold-button" data-fold="turn" data-target="${escapeHtml(event.turnId)}" aria-label="折叠或展开轮次" aria-expanded="${!state.turns.has(event.turnId)}">${state.turns.has(event.turnId) ? "▸" : "▾"}</button><button ${attrs} class="trajectory-row turn-button ${stateClass}"><span class="row-text">${escapeHtml(short(event.text))}</span></button></div>`;
  const request = event.request;
  const inputTokens = request?.usage?.input;
  const contextTokens = inputTokens ?? (request?.request?.components ? componentsOf(request).reduce((sum, item) => sum + item.estimatedTokens, 0) : null);
  const estimate = inputTokens == null ? "≈" : "";
  const window = Object.hasOwn(modelWindows, request?.model) ? modelWindows[request.model] : null;
  const ratio = contextTokens != null && window ? contextTokens / window : null;
  const share = ratio == null ? "" : ` (${estimate}${ratio > 0 && ratio < 0.001 ? `<${percent.format(0.001)}` : percent.format(ratio)})`;
  const contextLength = contextTokens == null ? "未知" : `${estimate}${number(contextTokens)} tokens${share}`;
  const contextSource = inputTokens != null ? "响应报告的输入 Token" : contextTokens != null ? "按已记录的输入组件估算" : "没有记录上下文长度";
  const contextTitle = window ? `${contextSource}；请求模型的当前窗口：${number(window)} tokens（Magpie 模型目录）` : contextSource;
  const result = event.call?.result?.content;
  const failed = event.isError || event.call?.result?.isError;
  const tools = event.kind === "request" && state.withTools.has(event.traceId);
  const description = event.kind === "tool" ? codeProgram(event)?.description || event.call?.arguments || event.content || "" : "";
  const text = event.kind === "tool" ? `${event.text}${description ? ` · ${description}` : ""}${result ? ` → ${result}` : ""}` : event.text;
  const messages = event.messages ?? (event.message ? [event.message] : []);
  const images = messages.reduce((total, message) => total + message.imageCount, 0);
  const files = messages.reduce((total, message) => total + (message.attachments?.filter((item) => item.kind === "file").length ?? 0), 0);
  return `<div class="event-row ${request ? "request-wrap" : ""}">${tools ? `<button class="fold-button" data-fold="call" data-target="${escapeHtml(event.traceId)}" aria-label="折叠或展开工具调用" aria-expanded="${!state.calls.has(event.traceId)}">${state.calls.has(event.traceId) ? "▸" : "▾"}</button>` : ""}<button class="trajectory-row ${request ? "request-row" : ""} ${stateClass}" ${attrs}>
    <span class="row-index">${request ? `#${event.requestNumber}` : ""}</span><span class="tag tag-${event.kind}">${eventLabels[event.kind]}</span><span class="row-text">${escapeHtml(short(text))}</span>
    ${images || files ? `<small>${[images ? `${images} 图` : "", files ? `${files} 文件` : ""].filter(Boolean).join(" · ")}</small>` : ""}
    ${request ? `<span class="row-status ${failed ? "error" : "muted"}">${statusLabels[request.status] ?? "未知"}</span>` : failed ? '<span class="error">错误</span>' : ""}
    ${request ? `<span class="row-context muted" title="${escapeHtml(contextTitle)}">上下文 ${escapeHtml(contextLength)}</span>` : ""}
    ${request?.usage?.output != null ? `<span class="row-usage muted">输出 ${number(request.usage.output)} tokens</span>` : ""}
    ${state.showDuration && event.durationMs != null ? `<span class="row-time">${duration(event.durationMs)}</span>` : ""}</button></div>`;
}

function showEvent(event, refresh = false) {
  state.detail = event.id;
  $("detail").classList.remove("hidden");
  document.querySelector("main").classList.add("detail-open");
  $("detail-title").textContent = `${eventLabels[event.kind]} · 请求 #${event.requestNumber}`;
  const scroll = refresh ? $("detail-body").scrollTop : 0;
  const request = state.requests[event.requestIndex];
  inspect(event, request, state.requests[event.requestIndex - 1], refresh);
  $("detail-body").scrollTop = scroll;
  overview.select(event.id);
  renderWindow();
}

function navigate(id) {
  const event = state.byId.get(id);
  if (!event) return;
  if (state.focus && !state.focus.has(id)) overview.clear();
  if (state.query && !state.search.get(id)?.includes(state.query)) $("search").value = state.query = "";
  state.turns.delete(event.turnId);
  state.calls.delete(event.traceId);
  if (event.kind === "request" && !state.grouped) {
    state.grouped = true;
    $("group-requests").setAttribute("aria-pressed", "true");
  }
  renderRows();
  showEvent(event);
  const index = rows.findIndex((row) => row.id === id);
  if (index < 0) return;
  const top = offsets[index] + trajectory.offsetTop;
  if (top < ledger.scrollTop || top + 38 > ledger.scrollTop + ledger.clientHeight) ledger.scrollTop = top - ledger.clientHeight / 2;
  renderWindow();
}

function closeDetail(render = true) {
  state.detail = null;
  const dialog = $("lightbox");
  if (dialog.open) dialog.close();
  $("detail").classList.add("hidden");
  document.querySelector("main").classList.remove("detail-open");
  inspect(null);
  overview.select(null);
  if (render) renderWindow();
}

function toTail() {
  ledger.scrollTop = ledger.scrollHeight;
  state.following = true;
  $("follow-tail").setAttribute("aria-pressed", "true");
  renderWindow();
}

function setMode(mode) {
  state.mode = mode;
  overview.update(state.events, mode, true);
  renderRows();
}

function toggleSet(ids, set, expand) {
  for (const id of ids) {
    if (expand) set.delete(id);
    else set.add(id);
  }
  renderRows();
}

function setupExport() {
  const dialog = $("conversation-export");
  const form = $("export-form");
  const status = $("export-status");
  const filters = $("export-filters");
  const download = $("download-conversation");
  let sessionKey;
  let pending;

  $("open-export").onclick = () => {
    const session = state.sessions.find((item) => item.sessionKey === state.selected);
    if (!session) return;
    pending?.abort();
    pending = undefined;
    sessionKey = session.sessionKey;
    $("export-session").textContent = session.title || "未命名会话";
    form.reset();
    $("export-keyword").value = $("search").value;
    status.textContent = "";
    filters.disabled = download.disabled = false;
    dialog.showModal();
  };
  form.oninput = () => {
    download.disabled = !filters.querySelector("input[type=checkbox]:checked");
    status.textContent = "";
  };
  dialog.onclose = () => { if (!dialog.open) pending?.abort(); };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (pending) return;
    const roles = new Set(new FormData(form).getAll("role"));
    if (!roles.size) return;
    const key = sessionKey;
    const keyword = $("export-keyword").value;
    const request = new AbortController();
    pending = request;
    filters.disabled = download.disabled = true;
    status.textContent = "正在读取会话记录…";
    try {
      const pages = [];
      let before;
      do {
        const page = await readPage(key, before, request.signal);
        pages.push(page.requests);
        before = page.older;
      } while (before);
      if (request.signal.aborted || !dialog.open) return;
      const markdown = conversationMarkdown(pages.reverse().flat(), roles, keyword);
      if (!markdown) {
        status.textContent = "没有符合筛选条件的消息。";
        return;
      }
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "magpie-conversation.md";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
      status.textContent = "已发起 Markdown 下载。";
    } catch (error) {
      if (!request.signal.aborted) status.textContent = error.status === 409 ? "会话记录已变化，请重试。" : "无法读取会话，请重试。";
    } finally {
      if (pending === request) {
        pending = undefined;
        filters.disabled = download.disabled = false;
      }
    }
  };
}

async function boot() {
  setupExport();
  $("session-search").oninput = renderSessions;
  $("sessions").onclick = (click) => {
    const key = click.target.closest("[data-session]")?.dataset.session;
    if (key && key !== state.selected) void loadSession(key);
  };
  $("search").oninput = (event) => { state.query = event.target.value.trim().toLowerCase(); ledger.scrollTop = 0; renderRows(); };
  $("close-detail").onclick = () => closeDetail();
  $("lightbox").onclose = () => $("lightbox").querySelector("img").removeAttribute("src");
  $("load-older").onclick = loadOlder;
  $("follow-tail").onclick = toTail;
  $("clear-focus").onclick = () => { overview.clear(); renderRows(); };
  $("overview-track").addEventListener("pointerup", () => renderRows());
  $("timeline-modes").onclick = (event) => {
    const mode = event.target.dataset.mode;
    if (!mode) return;
    $("timeline-modes").querySelectorAll("[data-mode]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.mode === mode)));
    setMode(mode);
  };
  for (const [id, key] of [["show-duration", "showDuration"], ["group-requests", "grouped"]]) {
    $(id).onclick = () => { state[key] = !state[key]; $(id).setAttribute("aria-pressed", String(state[key])); renderRows(); };
  }
  $("fold-turns").onclick = () => toggleSet(state.events.filter((event) => event.kind === "turn").map((event) => event.turnId), state.turns, $("fold-turns").getAttribute("aria-pressed") === "true");
  $("fold-calls").onclick = () => toggleSet(state.events.filter((event) => event.kind === "tool").map((event) => event.traceId), state.calls, $("fold-calls").getAttribute("aria-pressed") === "true");
  trajectory.onclick = (click) => {
    const fold = click.target.closest("[data-fold]");
    if (fold) {
      const set = fold.dataset.fold === "turn" ? state.turns : state.calls;
      toggleSet([fold.dataset.target], set, set.has(fold.dataset.target));
      trajectory.querySelector(`[data-fold="${fold.dataset.fold}"][data-target="${CSS.escape(fold.dataset.target)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const id = click.target.closest("[data-event]")?.dataset.event;
    const event = state.byId.get(id);
    if (event) {
      showEvent(event);
      trajectory.querySelector(`[data-event="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
    }
  };
  ledger.addEventListener("scroll", () => {
    state.following = nearTail();
    $("follow-tail").setAttribute("aria-pressed", String(state.following));
    renderWindow();
  }, { passive: true });
  new ResizeObserver(renderWindow).observe(ledger);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !document.querySelector("dialog[open]")) closeDetail(); });
  $("clear").onclick = async () => {
    if (!confirm("确定清空所有上下文和独立采集记录？此操作不可撤销。")) return;
    try { await api("/api/traces", { method: "DELETE" }); state.sessions = []; resetSession(null); await refreshSessions(); toast("记录已清空"); }
    catch (error) { toast(error.message); }
  };
  $("raw").onchange = async (event) => {
    const input = event.target;
    input.disabled = true;
    try {
      const settings = await api("/api/settings", { method: "POST", body: JSON.stringify({ recordRaw: input.checked, ...(input.checked ? { recordConversationText: false } : {}) }) });
      input.checked = settings.recordRaw;
      $("conversation-text").checked = settings.recordConversationText;
      closeDetail();
      if (!settings.recordRaw && state.selected) await loadSession(state.selected, true);
      toast(settings.recordRaw ? "后续请求/响应将保存完整 JSON 正文" : "已停止保存完整请求/响应包");
    } catch (error) { input.checked = !input.checked; toast(error.message); }
    finally { input.disabled = false; }
  };
  $("conversation-text").onchange = async (event) => {
    const input = event.target;
    input.disabled = true;
    try {
      const settings = await api("/api/settings", { method: "POST", body: JSON.stringify({ recordConversationText: input.checked, ...(input.checked ? { recordRaw: false } : {}) }) });
      input.checked = settings.recordConversationText;
      $("raw").checked = settings.recordRaw;
      closeDetail();
      if (state.selected) await loadSession(state.selected, true);
      toast(settings.recordConversationText ? "后续会保存完整对话文字和工具内容" : "后续记录将只保存截断摘要");
    } catch (error) { input.checked = !input.checked; toast(error.message); }
    finally { input.disabled = false; }
  };
  try {
    const settings = await api("/api/status");
    $("raw").checked = settings.recordRaw === true;
    $("conversation-text").checked = settings.recordConversationText === true;
    $("raw").disabled = false;
    $("conversation-text").disabled = false;
  }
  catch (error) { toast(`无法读取记录设置：${error.message}`); }
  void refreshModelWindows();
  await refreshSessions();
  setInterval(() => { if (!document.hidden) void refreshSessions(); }, 3000);
  setInterval(() => { if (!document.hidden) void refreshModelWindows(); }, 60_000);
}

boot().catch((error) => toast(error.message));
