// Adapted from DeepSeek Harness ui-trajectory's event ledger model (MIT).
// See THIRD_PARTY_NOTICES.md for the source revision and license.
export const componentLabels = { system: "系统指令", tool: "工具定义", mcp_tools: "MCP 定义", conversation: "对话", messages: "消息", tool_results: "工具结果", skills: "技能", images: "图片" };
const identity = (item) => `${item.type}:${item.name}`;
const signature = (message) => JSON.stringify([message.role, message.kind, message.fingerprint ?? message.text, (message.toolCalls ?? []).map((call) => [call.id, call.name]), message.toolCallId]);
export const eventLabels = { turn: "轮次", request: "请求", context: "上下文", user: "用户", assistant: "助手", tool: "工具", compaction: "压缩" };
export const statusLabels = { complete: "已完成", pending: "等待响应", interrupted: "已中断", error: "错误", response_missing: "响应缺失" };

export function componentsOf(request) {
  const components = request.request?.components ?? [];
  // Older Chat captures counted system messages again in the message category.
  return components.filter((item) => !(item.type === "messages" && /^(system|developer)_\d+$/.test(item.name) && components.some((system) => system.type === "system" && system.hash === item.hash)));
}

export function componentDelta(current, previous) {
  const before = new Map(previous.map((item) => [identity(item), item]));
  const after = new Map(current.map((item) => [identity(item), item]));
  return {
    added: current.filter((item) => !before.has(identity(item))),
    changed: current.filter((item) => before.has(identity(item)) && before.get(identity(item)).hash !== item.hash),
    removed: previous.filter((item) => !after.has(identity(item))),
  };
}

export function projectTrajectory(requests, prefix = {}) {
  const events = [];
  const calls = new Map();
  const issuedCalls = new Set();
  const compactions = new Set();
  const totals = { input: prefix.input ?? null, output: prefix.output ?? null, cached: prefix.cached ?? null, cacheWrite: prefix.cacheWrite ?? null, reasoning: prefix.reasoning ?? null };
  let previousMessages = [];
  let previousComponents = [];
  let previousResponse = "";
  let previousSummary = "";
  let turnId = null;
  for (const [index, request] of requests.entries()) {
    const components = componentsOf(request);
    const messages = (request.request?.messages ?? []).map((message, messageIndex) => ({ ...message, messageIndex })).filter((message) => message.kind !== "system");
    const continuation = Boolean(request.request?.previousResponseId);
    const delta = componentDelta(components, continuation ? previousComponents.filter((item) => components.some((current) => identity(current) === identity(item))) : previousComponents);
    let shared = 0;
    while (!continuation && shared < messages.length && shared < previousMessages.length && signature(messages[shared]) === signature(previousMessages[shared])) shared++;
    const fresh = messages.slice(shared);
    const user = fresh.findLast((message) => message.kind === "user");
    const explicitCompaction = request.request?.hasCompactionMarker && fresh.some((message) => isCompaction(message) && !compactions.has(signature(message)));
    const betweenTurns = explicitCompaction && !user && !request.response?.text && !request.response?.toolCalls?.length && !fresh.some((message) => message.kind === "tool_result" || message.toolCalls?.length);
    const requestNumber = (prefix.count ?? 0) + index + 1;
    const startsTurn = user || turnId === null || betweenTurns;
    if (startsTurn && !betweenTurns) turnId = request.id;
    const base = { traceId: request.id, requestIndex: index, requestNumber, turnId: betweenTurns ? request.id : turnId, startedAt: request.startedAt };
    const counts = {};
    const add = (kind, text, detail = {}) => {
      const ordinal = counts[kind] ?? 0;
      counts[kind] = ordinal + 1;
      const event = { ...base, id: `${request.id}:${kind}:${ordinal}`, kind, text, ...detail };
      events.push(event);
      return event;
    };
    if (startsTurn) add("turn", betweenTurns ? "轮次之间" : user ? `轮次 · ${user.text || "附件"}` : "轮次起点未记录");
    const definitions = (items) => items.filter((item) => ["system", "tool", "mcp_tools"].includes(item.type));
    const added = definitions(delta.added);
    const changed = definitions(delta.changed);
    const removed = definitions(delta.removed);
    if (added.length || changed.length || removed.length) {
      add("context", index === 0 ? `${prefix.count ? "已加载起点的" : "初始"}指令与工具 · ${added.length} 项` : `指令与工具更新 · 新增 ${added.length}、修改 ${changed.length}、移除 ${removed.length}`, { components: [...added, ...changed], removed });
    }
    if (!continuation && shared < previousMessages.length) add("context", `历史上下文已替换 · 原 ${previousMessages.length} 条，现 ${messages.length} 条`, { note: "根据相邻请求的消息快照识别替换，不据此推断压缩。" });
    const tool = (call, fromResponse = false) => {
      const key = call.id && JSON.stringify([call.id, call.name]);
      let event = key && issuedCalls.has(key) ? calls.get(call.id) : null;
      if (event && event.call.name !== call.name) event = null;
      if (!event || (fromResponse && request.id !== event.traceId)) {
        const schema = request.request?.tools?.find((item) => item.name === call.name)?.text;
        const observedAt = fromResponse ? request.endedAt : request.startedAt;
        event = add("tool", call.name || "未命名工具", { call: { ...call }, schema, output: fromResponse, startedAt: observedAt });
        if (key) {
          issuedCalls.add(key);
          calls.set(call.id, event);
        }
      }
      return event;
    };
    let skipResponse = previousResponse;
    let skipSummary = previousSummary;
    for (const message of fresh) {
      if (isCompaction(message)) {
        const marker = signature(message);
        if (!compactions.has(marker)) add("compaction", "上下文压缩", { content: message.text, note: "请求包含明确的压缩项。实际压缩耗时未知。" });
        compactions.add(marker);
        continue;
      }
      if (message.kind === "tool_result") {
        const event = calls.get(message.toolCallId);
        if (event && !event.resultTraceId) {
          event.call = { ...event.call, result: { content: message.text, isError: message.isError === true } };
          event.resultTraceId = request.id;
          event.resultObservedAt = request.startedAt;
        } else if (!event) add("tool", message.toolName || "工具结果", { content: message.text, isError: message.isError === true });
        continue;
      }
      for (const call of message.toolCalls ?? []) tool(call);
      if (!message.text && !message.imageCount && !message.attachments?.length) continue;
      if (message.kind === "assistant" && skipResponse === message.text) { skipResponse = ""; continue; }
      if (message.kind === "reasoning" && skipSummary === message.text) { skipSummary = ""; continue; }
      add(message.kind === "user" ? "user" : message.kind === "assistant" || message.kind === "reasoning" ? "assistant" : "context", message.text, { content: message.text, message });
    }
    const response = request.response;
    for (const key of Object.keys(totals)) {
      if (Number.isFinite(request.usage?.[key])) totals[key] = (totals[key] ?? 0) + request.usage[key];
    }
    const failed = ["error", "interrupted", "response_missing"].includes(request.status);
    const separator = add("request", request.model || "未知模型", { request, durationMs: request.durationMs, isError: failed, totals: { ...totals } });
    if (response?.text || response?.reasoningSummary || response?.messages?.length) {
      const result = add("assistant", response.text || response.reasoningSummary || "附件", { content: response.text, reasoning: response.reasoningSummary, messages: response.messages, output: true, isError: failed, startedAt: request.endedAt, totals: separator.totals });
      separator.outputId = result.id;
    }
    for (const call of response?.toolCalls ?? []) tool(call, true);
    previousComponents = components;
    previousMessages = messages;
    previousResponse = response?.text ?? "";
    previousSummary = response?.reasoningSummary ?? "";
  }
  return events;
}

function isCompaction(message) {
  return message.kind === "compaction" || (message.role === "system" && message.kind === "other" && message.text === "[compaction item]");
}
