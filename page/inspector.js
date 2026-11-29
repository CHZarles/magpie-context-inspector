import { componentDelta, componentLabels, componentsOf, eventLabels, statusLabels } from "./trajectory.js";

const evidence = { confirmed: "明确", inferred: "推断", unknown: "未知" };
export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
export const number = (value) => value == null ? "未知" : Number(value).toLocaleString();
export const dateTime = (value) => value == null ? "未知" : new Date(value).toLocaleString(undefined, { hour12: false, fractionalSecondDigits: 3 });
export const duration = (value) => value == null ? "未知" : `${number(value)} ms`;

const pre = (value) => `<pre>${escapeHtml(value)}</pre>`;
const heading = (title, content) => `<section class="detail-section"><h3>${title}</h3>${content}</section>`;
const facts = (fields) => `<dl class="detail-facts">${fields.map(([key, value]) => `<dt>${key}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>`;
const fold = (title, content) => `<details><summary>${title}</summary>${content}</details>`;

function componentRows(items) {
  return items.map((item) => fold(`<span class="component-name">${escapeHtml(item.name)}</span><span class="component-meta">${escapeHtml(componentLabels[item.type] ?? item.type)} · ${number(item.estimatedTokens)} tokens · ${evidence[item.evidence] ?? "未知"}</span>`, pre(item.text || "（无可见内容）"))).join("");
}

function usage(request, event) {
  const usage = request.usage ?? {};
  const totals = event.totals ?? {};
  return facts([["实际输入", number(usage.input)], ["缓存输入", number(usage.cached)], ["缓存写入", number(usage.cacheWrite)], ["输出", number(usage.output)], ["推理 Token", number(usage.reasoning)], ["已记录累计输入", number(totals.input)], ["已记录累计缓存", number(totals.cached)], ["已记录累计缓存写入", number(totals.cacheWrite)], ["已记录累计输出", number(totals.output)], ["已记录累计推理", number(totals.reasoning)]]);
}

function context(request, previous, event) {
  const components = componentsOf(request);
  const groups = new Map();
  for (const item of components) groups.set(item.type, (groups.get(item.type) ?? 0) + item.estimatedTokens);
  const estimated = [...groups.values()].reduce((sum, value) => sum + value, 0);
  const delta = componentDelta(components, previous ? componentsOf(previous) : []);
  return `<section class="detail-section"><h3>上下文组成 <span class="muted">估算 ${number(estimated)} tokens</span></h3><div class="composition-list">${[...groups].map(([type, tokens]) => `<div><span>${escapeHtml(componentLabels[type] ?? type)}</span><span>${number(tokens)}</span><i style="width:${estimated ? tokens / estimated * 100 : 0}%"></i></div>`).join("")}</div></section>
    <section class="detail-section"><h3>相邻请求变化</h3><p id="diff-content">${!previous ? (event.requestNumber === 1 ? "首条请求建立基线" : "前一条请求未加载") : `新增 ${delta.added.length} · 修改 ${delta.changed.length} · 移除 ${delta.removed.length}`}</p>${previous ? [["新增", delta.added], ["修改", delta.changed], ["移除", delta.removed]].filter(([, items]) => items.length).map(([title, items]) => fold(title, componentRows(items))).join("") : ""}</section>
    ${fold("请求中的全部组件", componentRows(components))}`;
}

function parse(value) {
  try { return JSON.parse(value); } catch { return undefined; }
}

function prettyJSON(value) {
  const parsed = parse(value);
  return parsed === undefined ? value || "（无参数）" : JSON.stringify(parsed, null, 2);
}

export function codeProgram(event) {
  if (!['run_code', 'cua_run_code'].includes(event.call?.name)) return null;
  const raw = event.call.arguments;
  const args = parse(raw);
  if (typeof args?.code !== "string" || (args.description !== undefined && typeof args.description !== "string")) return null;
  const schema = parse(event.schema);
  const definition = schema?.function ?? schema;
  const declared = /^Execute a program in `([^`]+)`/.exec(definition?.description ?? "")?.[1].toLowerCase();
  const description = definition?.parameters?.properties?.code?.description ?? "";
  const ts = declared === "typescript" || /\bTypeScript\b/i.test(description);
  const python = declared === "python" || /\bPython\b/i.test(description);
  return { raw, source: args.code, description: args.description?.trim() || args.code.split(/\r?\n/).find((line) => line.trim())?.trim() || "", language: (declared && !["typescript", "python"].includes(declared)) || ts === python ? null : ts ? "typescript" : "python" };
}

function shellProgram(event) {
  const args = parse(event.call?.arguments);
  const source = typeof args?.command === "string" ? args.command : typeof args?.cmd === "string" ? args.cmd : null;
  return source && /bash|shell|terminal|exec|command/i.test(event.call?.name ?? "") ? { source, language: "bash" } : null;
}

function highlight(line, language) {
  if (!language) return escapeHtml(line);
  const keywords = language === "python" ? "async|await|def|return|import|from|as|class|if|elif|else|with|for|in|while|try|except|raise|None|True|False" : language === "bash" ? "if|then|else|elif|fi|for|in|do|done|case|esac|while|until|function|export|local|readonly|return|exit|set|source|cd|echo|printf|grep|awk|sed|cat|sudo|mkdir|rm|cp|mv|git|curl|wget|npm|bun|go|python|node" : "async|await|const|let|var|function|return|type|interface|import|from|export|class|new|if|else|for|of|try|catch|throw|null|true|false";
  const tokens = new RegExp(`${language === "python" || language === "bash" ? "#.*" : "//.*"}|"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\\b(?:${keywords})\\b|\\$[A-Za-z_][A-Za-z0-9_]*|\\b\\d+(?:\\.\\d+)?\\b`, "g");
  let cursor = 0;
  let result = "";
  for (const token of line.matchAll(tokens)) {
    result += `${escapeHtml(line.slice(cursor, token.index))}<span class="syntax">${escapeHtml(token[0])}</span>`;
    cursor = token.index + token[0].length;
  }
  return result + escapeHtml(line.slice(cursor));
}

function programCode(program, wrap) {
  return `<pre class="program ${wrap ? "wrap" : ""}">${program.source.split("\n").map((line, index) => `<span class="code-line"><span aria-hidden="true">${index + 1}</span><code>${highlight(line, program.language)}</code></span>`).join("")}</pre>`;
}

function markdown(value) {
  const inline = (text) => escapeHtml(text).replace(/`([^`]+)`|\*\*([^*]+)\*\*/g, (match, code, bold) => code ? `<code>${code}</code>` : `<strong>${bold}</strong>`);
  return `<div class="rendered-text">${String(value ?? "").split(/(^```[^\n]*\n[\s\S]*?^```[ \t]*$)/m).map((part, index) => index % 2 ? pre(part.replace(/^```[^\n]*\n|\n```[ \t]*$/g, "")) : part.split(/\n{2,}/).map((paragraph) => {
    const lines = paragraph.trim().split("\n");
    if (lines.every((line) => /^[-*] /.test(line))) return `<ul>${lines.map((line) => `<li>${inline(line.slice(2))}</li>`).join("")}</ul>`;
    return `<p>${lines.map((line) => /^#{1,6} /.test(line) ? `<strong>${inline(line.replace(/^#{1,6} /, ""))}</strong>` : inline(line)).join("<br>")}</p>`;
  }).join("")).join("")}</div>`;
}

function jsonTree(value) {
  if (value === null || typeof value !== "object") {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const preview = text.split("\n").slice(0, 12).join("\n").slice(0, 1200);
    return preview === text ? pre(text) : fold(escapeHtml(preview) + "…", pre(text));
  }
  return `<details class="json-node"><summary>${Array.isArray(value) ? "数组" : "对象"} · ${Object.keys(value).length}</summary></details>`;
}

function bindTree(root, value, label) {
  root.innerHTML = jsonTree(value);
  const details = root.querySelector(".json-node");
  if (!details) return;
  details.querySelector("summary").prepend(`${label ? `${label}: ` : ""}`);
  details.addEventListener("toggle", () => {
    if (!details.open) return;
    for (const [key, child] of Object.entries(value)) {
      const row = document.createElement("div");
      const entry = document.createElement("div");
      row.className = "json-entry";
      row.textContent = `${key}: `;
      bindTree(entry, child, "");
      row.append(entry);
      details.append(row);
    }
  }, { once: true });
  return details;
}

const eventMessages = (event) => event.messages ?? (event.message ? [event.message] : []);

function recordedContent(message, output, raw) {
  if (output) return raw?.rawResponse?.choices?.[message.messageIndex]?.message?.content ?? raw?.rawResponse?.output?.[message.messageIndex]?.content;
  return (raw?.rawRequest?.messages ?? raw?.rawRequest?.input)?.[message.messageIndex]?.content;
}

function attachments(event, raw) {
  let ordinal = 0;
  return eventMessages(event).flatMap((message) => {
    const payload = recordedContent(message, event.output, raw);
    const items = message.attachments ?? Array.from({ length: message.imageCount ?? 0 }, (_, index) => ({ kind: "image", index }));
    return items.map((item) => renderAttachment(item, payload, ++ordinal));
  }).join("");
}

function renderAttachment(item, payload, ordinal) {
  const part = Array.isArray(payload) ? payload[item.index] : null;
  const url = part?.image_url?.url ?? part?.image_url;
  const inline = item.kind === "image" && typeof url === "string" && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(url);
  const name = item.name || `${item.kind === "image" ? "图片" : "文件"} ${ordinal}`;
  const metadata = [item.mime, item.width && item.height ? `${item.width}×${item.height}` : null, item.bytes != null ? `${number(item.bytes)} B` : null].filter(Boolean).join(" · ");
  return `<div class="attachment">${inline ? `<button type="button" data-lightbox aria-label="查看${escapeHtml(name)}"><img src="${escapeHtml(url)}" alt="" loading="lazy"></button>` : `<span aria-hidden="true">${item.kind === "image" ? "▧" : "▤"}</span>`}<div><strong title="${escapeHtml(name)}">${escapeHtml(name)}</strong>${metadata ? `<small>${escapeHtml(metadata)}</small>` : ""}</div></div>`;
}

function rawRecord(event, raw) {
  const messageBlocks = eventMessages(event).map((message) => recordedContent(message, event.output, raw)).filter((content) => content != null);
  if (messageBlocks.length) return `<div class="detail-actions"><button class="quiet" data-copy-raw>复制原文</button></div>${messageBlocks.map((content) => Array.isArray(content) ? content.map((block) => typeof block?.text === "string" ? pre(block.text) : fold(escapeHtml(block?.type ?? "内容块"), pre(JSON.stringify(block, null, 2)))).join("") : pre(content)).join("")}`;
  const present = [["请求原文", raw.rawRequest], ["响应原文", raw.rawResponse]].filter(([, value]) => value != null);
  return present.length ? `<div class="detail-actions"><button class="quiet" data-copy-raw>复制原文</button></div>${present.map(([title, value]) => fold(title, pre(typeof value === "string" ? value : JSON.stringify(value, null, 2)))).join("")}` : "未保存原文";
}

function rawRecordText(event, raw) {
  const messageBlocks = eventMessages(event).map((message) => recordedContent(message, event.output, raw)).filter((content) => content != null);
  if (messageBlocks.length) return messageBlocks.map((content) => typeof content === "string" ? content : JSON.stringify(content, null, 2)).join("\n\n");
  return [["请求原文", raw.rawRequest], ["响应原文", raw.rawResponse]].filter(([, value]) => value != null).map(([title, value]) => `${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`).join("\n\n");
}

export function setupInspector(body, api, notify, navigate) {
  let selection;
  let currentTab = "summary";
  let lastWrap = false;
  let wrap = false;
  let rawArgs = false;

  return function show(event, request, previous, refresh = false) {
    const token = {};
    selection = token;
    if (!event) { body.replaceChildren(); return; }
    if (!refresh) { currentTab = "summary"; wrap = lastWrap; rawArgs = false; }
    const program = codeProgram(event);
    const call = event.call;
    const shell = shellProgram(event);
    const output = call?.result?.content ?? event.content;
    const failed = event.isError || call?.result?.isError;
    const tabs = [["summary", "概述"]];
    if (event.kind === "request" || call || event.kind === "user" || event.components) tabs.push(["input", "输入"]);
    if (["request", "assistant", "tool"].includes(event.kind)) tabs.push(["output", call ? "结果" : "输出"]);
    tabs.push(["timing", "计时"]);
    if (program || shell) tabs.push(["code", "代码"]);
    if (request.hasRaw) tabs.push(["raw", "原文"]);
    if (!tabs.some(([key]) => key === currentTab)) currentTab = "summary";
    const nav = document.createElement("nav");
    nav.className = "detail-tabs";
    nav.setAttribute("aria-label", "详情分类");
    const panel = document.createElement("div");
    body.replaceChildren(nav, panel);
    let trace;
    let rawClipboard = "";
    const getTrace = () => trace ??= api(`/api/trace?id=${encodeURIComponent(event.traceId)}`).catch((error) => { trace = null; throw error; });
    const copy = (text) => navigator.clipboard.writeText(text).then(() => notify("已复制"), () => notify("无法复制，请手动选择内容"));
    const copyAction = (name, value) => typeof value === "string" && value.length ? `<button class="quiet detail-copy" data-copy="${name}">复制</button>` : "";
    const result = () => output == null ? '<p class="muted">尚未在后续请求中观察到结果</p>' : failed ? pre(output || "工具报告错误") : `<div data-tree="result"></div>`;
    const response = () => {
      if (!event.outputId && !request.response?.toolCalls?.length) return `<p class="muted">${escapeHtml(request.error || "未记录模型输出")}</p>`;
      return `${event.outputId ? '<button class="quiet" data-reply>定位助手输出</button>' : ""}${request.response.reasoningSummary ? heading("响应推理摘要", markdown(request.response.reasoningSummary)) : ""}${markdown(request.response.text)}${(request.response.toolCalls ?? []).map((tool) => pre(tool.name)).join("")}`;
    };
    const tabBody = (tab) => {
      if (tab === "raw") return '<p class="muted" data-raw>正在读取原文…</p>';
      if (tab === "code") return shell ? `<div class="detail-actions">${copyAction("source", shell.source)}</div>${programCode(shell, true)}` : `<div class="detail-actions"><button class="quiet" data-wrap aria-pressed="${wrap}">换行</button><button class="quiet" data-args aria-pressed="${rawArgs}">{ }</button>${copyAction(rawArgs ? "arguments" : "source", rawArgs ? program.raw : program.source)}</div>${rawArgs ? pre(program.raw) : programCode(program, wrap)}`;
      if (tab === "timing") return facts(event.kind === "request" || event.output && event.kind === "assistant" ? [["网关收到请求", dateTime(request.startedAt)], ["完成通知", request.durationMs == null ? "未知" : dateTime(request.endedAt)], ["请求总时长", duration(request.durationMs)], ["首 Token (TTFT)", "未采集"], ["生成时间 / 速率", "未采集"], ["重试次数", "未采集"]] : [["观察时间", dateTime(event.startedAt)], ...(event.kind === "tool" ? [["首次观察到结果", dateTime(event.resultObservedAt)], ["工具执行耗时", "未采集"]] : [])]);
      if (tab === "input") {
        if (call) return `${copyAction("arguments", call.arguments)}${heading("参数", '<div data-tree="arguments"></div>')}${event.schema ? fold("当时的工具定义", pre(event.schema)) : ""}`;
        if (event.kind === "request") return componentRows(componentsOf(request)) || "没有记录组件";
        return `${pre(event.content)}${event.components ? componentRows(event.components) : ""}<div data-attachments>${attachments(event)}</div>`;
      }
      if (tab === "output") {
        if (call || event.kind === "tool") return `<p class="muted">仅显示网关观察到的结果，不包含运行时工具原值。</p>${copyAction("output", output)}${result()}${event.resultTraceId ? '<button class="quiet" data-jump>定位观察到结果的请求</button>' : ""}`;
        if (event.kind === "request") return response();
        return `${copyAction("output", output)}${event.reasoning ? heading("响应推理摘要", markdown(event.reasoning)) : ""}${markdown(output)}<div data-attachments>${attachments(event)}</div>`;
      }
      if (event.kind === "request") return `<div class="detail-actions"><button class="quiet" data-copy-panel>复制概述</button></div>${facts([["模型", request.model || "未知"], ["状态", statusLabels[request.status] ?? "未知"], ["结束原因", request.finishReason || "未知"], ["请求时长", duration(request.durationMs)], ...(request.error ? [["错误", request.error]] : [])])}${usage(request, event)}${context(request, previous, event)}`;
      if (event.kind === "tool") return `<div class="detail-actions"><button class="quiet" data-copy-panel>复制概述</button></div>${facts([["工具", event.text], ["状态", failed ? "错误" : output == null ? "尚未观察到结果" : "已观察到结果"]])}${call ? heading("参数", shell ? programCode(shell, true) : program ? pre(program.description) : pre(prettyJSON(call.arguments))) : ""}${heading("结果", result())}`;
      return `<div class="detail-actions"><button class="quiet" data-copy-panel>复制概述</button></div>${event.note ? `<p class="muted">${escapeHtml(event.note)}</p>` : ""}${failed ? '<p class="error">请求未成功完成，已记录的部分输出仍可查看。</p>' : ""}${event.output ? usage(request, event) : ""}${event.reasoning ? heading("响应推理摘要", markdown(event.reasoning)) : ""}${markdown(event.content ?? (event.kind === "turn" ? event.text : ""))}<div data-attachments>${attachments(event)}</div>${event.components ? componentRows(event.components) : ""}${event.removed?.length ? heading("已移除", componentRows(event.removed)) : ""}`;
    };

    function render(tab) {
      currentTab = tab;
      nav.innerHTML = tabs.map(([key, label]) => `<button type="button" data-tab="${key}" aria-pressed="${tab === key}">${label}</button>`).join("");
      panel.innerHTML = tabBody(tab);
      const tree = (key, value, allowJSON) => {
        const root = panel.querySelector(`[data-tree="${key}"]`);
        if (!root) return;
        const parsed = allowJSON ? parse(value) : undefined;
        if (parsed === undefined) root.innerHTML = pre(value || "（无可见内容）");
        else bindTree(root, parsed, "")?.setAttribute("open", "");
      };
      tree("result", output, !failed);
      tree("arguments", call?.arguments, true);
      const spot = panel.querySelector("[data-raw], [data-attachments]");
      if (!spot || !request.hasRaw || (!spot.hasAttribute("data-raw") && !eventMessages(event).some((message) => message.imageCount))) return;
      getTrace().then((raw) => {
        if (selection !== token || !spot.isConnected) return;
        if (spot.hasAttribute("data-attachments")) spot.innerHTML = attachments(event, raw);
        else {
          rawClipboard = rawRecordText(event, raw);
          spot.innerHTML = rawRecord(event, raw);
        }
      }, () => { if (spot.isConnected && spot.hasAttribute("data-raw")) spot.textContent = "无法读取原文"; });
    }

    nav.onclick = (click) => {
      const tab = click.target.dataset.tab;
      if (tab) { render(tab); nav.querySelector(`[data-tab="${tab}"]`)?.focus(); body.scrollTop = 0; }
    };
    panel.onclick = (click) => {
      const button = click.target.closest("button");
      if (!button) return;
      if (button.hasAttribute("data-wrap")) { lastWrap = wrap = !wrap; render("code"); panel.querySelector("[data-wrap]").focus(); }
      if (button.hasAttribute("data-args")) { rawArgs = !rawArgs; render("code"); panel.querySelector("[data-args]").focus(); }
      if (button.dataset.copy) void copy({ output, arguments: call?.arguments, source: program?.source ?? shell?.source }[button.dataset.copy]);
      if (button.hasAttribute("data-copy-panel")) {
        const content = panel.cloneNode(true);
        content.querySelectorAll("button").forEach((item) => item.remove());
        void copy(content.innerText.trim());
      }
      if (button.hasAttribute("data-copy-raw")) void copy(rawClipboard);
      if (button.hasAttribute("data-jump")) navigate(`${event.resultTraceId}:request:0`);
      if (button.hasAttribute("data-reply")) navigate(event.outputId);
      if (button.hasAttribute("data-lightbox")) {
        const dialog = document.getElementById("lightbox");
        dialog.querySelector("img").src = button.querySelector("img").src;
        dialog.showModal();
      }
    };
    render(currentTab);
  };
}
