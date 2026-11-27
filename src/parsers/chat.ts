import type { HookContext, ParsedRequest, ParsedResponse, ToolCall } from "../types";
import {
  component,
  contentText,
  emptyUsage,
  estimateTokens,
  list,
  message,
  numberOrNull,
  object,
  parseArguments,
  summarize,
  text,
  toolIdentity,
} from "./common";

function chatTool(value: unknown): ToolCall {
  const item = object(value);
  const fn = object(item.function);
  const name = text(fn.name);
  return {
    id: text(item.id),
    name,
    ...toolIdentity(name),
    arguments: parseArguments(fn.arguments),
  };
}

export function parseChatRequest(body: unknown, ctx: HookContext = {}): ParsedRequest {
  const request = object(body);
  const messages = list(request.messages).map((value) => {
    const item = object(value);
    const role = text(item.role);
    const calls = list(item.tool_calls).map(chatTool);
    if (role === "tool" || role === "function") {
      const name = text(item.name);
      const resultText = contentText(item.content);
      return message(role, item.content, "tool_result", {
        toolCallId: text(item.tool_call_id),
        toolName: name,
        isError: /^(?:error|failed)\b/i.test(resultText.trim()),
      });
    }
    if (role === "assistant") return message(role, item.content, "assistant", { toolCalls: calls });
    if (role === "user") return message(role, item.content, "user");
    if (role === "system" || role === "developer") return message(role, item.content, "system");
    return message(role, item.content, "other");
  });
  const system = messages.filter((item) => item.kind === "system").map((item, index) =>
    component("system", index ? `client_system_${index}` : "client_system", item.text));
  const tools = list(request.tools).map((value, index) => {
    const item = object(value);
    const fn = object(item.function);
    const name = text(fn.name) || `tool_${index}`;
    return component(name.startsWith("mcp__") ? "mcp_tools" : "tool", name, item);
  });
  const toolCalls = messages.flatMap((item) => item.toolCalls ?? []);
  for (const call of toolCalls) {
    const result = messages.find((item) => item.kind === "tool_result" && item.toolCallId === call.id);
    if (result) call.result = { content: result.text, isError: result.isError === true };
  }
  const hasToolResults = messages.at(-1)?.kind === "tool_result";
  const latestUser = messages.findLast((item) => item.kind === "user");
  const isSubagent = ctx.kind === "subagent";
  const kind = isSubagent ? "subagent"
    : hasToolResults ? "tool_followup"
        : tools.length === 0 ? "pure_prompt"
          : "conversation";
  return {
    protocol: "chat",
    model: text(request.model) || text(ctx.model),
    stream: request.stream === true,
    kind,
    kindEvidence: isSubagent ? "confirmed" : "inferred",
    kindConfidence: isSubagent ? 1 : 0.7,
    query: text(ctx.query) || summarize(latestUser?.text ?? ""),
    system,
    tools,
    messages,
    components: [
      ...system,
      ...tools,
      ...messages.filter((item) => item.kind !== "system").map((item, index) => component(
        item.kind === "tool_result" ? "tool_results" : item.kind === "user" ? "conversation" : "messages",
        `${item.role}_${index}`,
        item.text,
        "confirmed",
        { imageCount: item.imageCount },
      )),
    ],
    toolCalls,
    hasToolResults,
    hasCompactionMarker: false,
  };
}

export function parseChatResponse(body: unknown): ParsedResponse {
  const response = object(body);
  const choices = list(response.choices);
  const choice = object(choices[0]);
  const item = object(choice.message);
  const toolCalls = list(item.tool_calls).map((value) => {
    const call = chatTool(value);
    call.sourceTraceId = text(response.id);
    return call;
  });
  const usage = object(response.usage);
  const promptDetails = object(usage.prompt_tokens_details);
  const completionDetails = object(usage.completion_tokens_details);
  const output = message("assistant", item.content, "assistant");
  return {
    text: output.text,
    ...(output.attachments?.length ? { messages: [{ ...output, messageIndex: 0 }] } : {}),
    toolCalls,
    usage: {
      input: numberOrNull(usage.prompt_tokens),
      output: numberOrNull(usage.completion_tokens),
      cached: numberOrNull(promptDetails.cached_tokens),
      cacheWrite: numberOrNull(promptDetails.cache_write_tokens),
      reasoning: numberOrNull(completionDetails.reasoning_tokens),
      source: numberOrNull(usage.prompt_tokens) === null ? "unknown" : "response",
    },
    reasoningSummary: summarize(text(item.reasoning_content)),
    finishReason: text(choice.finish_reason) || undefined,
    providerRequestId: text(response.id) || undefined,
  };
}

export function estimateChatContext(request: ParsedRequest): number {
  return request.components.reduce((total, item) => total + item.estimatedTokens, 0) +
    request.toolCalls.reduce((total, item) => total + estimateTokens(item.arguments), 0);
}
