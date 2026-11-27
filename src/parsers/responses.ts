import type { HookContext, ParsedRequest, ParsedResponse, ToolCall } from "../types";
import {
  component,
  contentText,
  emptyUsage,
  list,
  message,
  numberOrNull,
  object,
  parseArguments,
  summarize,
  text,
  toolIdentity,
} from "./common";

function responseTool(value: unknown): ToolCall {
  const item = object(value);
  const name = text(item.name);
  return {
    id: text(item.call_id) || text(item.id),
    name,
    ...toolIdentity(name),
    arguments: parseArguments(item.arguments ?? item.input),
  };
}

function toolsFrom(value: unknown, prefix = ""): ParsedRequest["tools"] {
  const tools: ParsedRequest["tools"] = [];
  for (const raw of list(value)) {
    const item = object(raw);
    const nested = list(item.tools);
    if (nested.length > 0) {
      const namespace = text(item.name);
      for (const child of nested) {
        const definition = object(child);
        const name = text(definition.name);
        const fullName = namespace === "functions" ? name : `${prefix}${namespace}__${name}`;
        tools.push(component(
          fullName.startsWith("mcp__") ? "mcp_tools" : "tool",
          fullName,
          definition,
          "confirmed",
          { namespace },
        ));
      }
      continue;
    }
    const name = text(item.name) || text(item.type);
    tools.push(component(
      name.startsWith("mcp__") ? "mcp_tools" : "tool",
      name || `tool_${tools.length}`,
      item,
    ));
  }
  return tools;
}

export function parseResponsesRequest(body: unknown, ctx: HookContext = {}): ParsedRequest {
  const request = object(body);
  const system = text(request.instructions) ? [component("system", "instructions", request.instructions)] : [];
  const tools = toolsFrom(request.tools);
  const messages: ParsedRequest["messages"] = [];
  const toolCalls: ToolCall[] = [];
  let hasCompactionMarker = false;
  const input = typeof request.input === "string"
    ? [message("user", request.input, "user")]
    : list(request.input).map((value) => {
        const item = object(value);
        const type = text(item.type) || (text(item.role) ? "message" : "");
        const role = text(item.role);
        if (type === "message") {
          if (role === "user") return message(role, item.content, "user");
          if (role === "assistant") return message(role, item.content, "assistant");
          if (role === "system" || role === "developer") return message(role, item.content, "system");
          return message(role, item.content, "other");
        }
        if (type === "function_call" || type === "custom_tool_call" || type === "local_shell_call") {
          const call = responseTool(item);
          toolCalls.push(call);
          return message("assistant", "", "assistant", { toolCalls: [call] });
        }
        if (["function_call_output", "custom_tool_call_output", "local_shell_call_output"].includes(type)) {
          const output = contentText(item.output);
          return message("tool", output, "tool_result", {
            toolCallId: text(item.call_id),
            isError: /^(?:error|failed)\b/i.test(output.trim()),
          });
        }
        if (type === "reasoning") {
          const summary = list(item.summary).map((part) => text(object(part).text)).join("\n");
          return message("assistant", summary, "reasoning", {
            text: summarize(summary),
          });
        }
        if (type === "compaction" || type === "compaction_summary") {
          hasCompactionMarker = true;
          return message("system", text(item.summary) || "[compaction item]", "compaction", { fingerprint: component("compaction", "compaction", item).hash });
        }
        if (type === "additional_tools") {
          tools.push(...toolsFrom(item.tools));
          return message("system", "[additional tools]", "other");
        }
        return message(type || "unknown", item, "other");
      });
  messages.push(...input);
  for (const [index, item] of messages.filter((item) => item.kind === "system").entries()) {
    system.push(component("system", index ? `input_system_${index}` : "input_system", item.text));
  }
  for (const call of toolCalls) {
    const result = messages.find((item) => item.kind === "tool_result" && item.toolCallId === call.id);
    if (result) {
      call.result = {
        content: result.text,
        isError: result.isError === true,
      };
    }
  }
  const latestUser = messages.findLast((item) => item.kind === "user");
  const hasToolResults = messages.at(-1)?.kind === "tool_result";
  const isSubagent = ctx.kind === "subagent";
  const kind = isSubagent ? "subagent"
    : hasCompactionMarker ? "compaction"
      : hasToolResults ? "tool_followup"
          : tools.length === 0 ? "pure_prompt"
            : "conversation";
  return {
    protocol: "responses",
    model: text(request.model) || text(ctx.model),
    stream: request.stream === true,
    kind,
    kindEvidence: isSubagent || hasCompactionMarker ? "confirmed" : "inferred",
    kindConfidence: isSubagent || hasCompactionMarker ? 1 : 0.7,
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
    hasCompactionMarker,
    previousResponseId: text(request.previous_response_id) || undefined,
  };
}

export function parseResponsesResponse(body: unknown): ParsedResponse {
  const response = object(body);
  const output = list(response.output);
  const texts: string[] = [];
  const reasoning: string[] = [];
  const toolCalls: ToolCall[] = [];
  const messages: NonNullable<ParsedResponse["messages"]> = [];
  for (const [messageIndex, value] of output.entries()) {
    const item = object(value);
    if (item.type === "message") {
      const parsed = message("assistant", item.content, "assistant");
      texts.push(parsed.text);
      if (parsed.attachments?.length) messages.push({ ...parsed, messageIndex });
    }
    if (item.type === "reasoning") {
      reasoning.push(list(item.summary).map((part) => text(object(part).text)).join("\n"));
    }
    if (["function_call", "custom_tool_call", "local_shell_call"].includes(text(item.type))) {
      toolCalls.push(responseTool(item));
    }
  }
  const usage = object(response.usage);
  const inputDetails = object(usage.input_tokens_details);
  const outputDetails = object(usage.output_tokens_details);
  return {
    text: texts.filter(Boolean).join("\n"),
    ...(messages.length ? { messages } : {}),
    toolCalls,
    usage: Object.keys(usage).length === 0 ? emptyUsage() : {
      input: numberOrNull(usage.input_tokens),
      output: numberOrNull(usage.output_tokens),
      cached: numberOrNull(inputDetails.cached_tokens),
      cacheWrite: numberOrNull(inputDetails.cache_write_tokens),
      reasoning: numberOrNull(outputDetails.reasoning_tokens),
      source: "response",
    },
    reasoningSummary: summarize(reasoning.filter(Boolean).join("\n")),
    finishReason: text(response.status) || undefined,
    providerRequestId: text(response.id) || undefined,
  };
}
