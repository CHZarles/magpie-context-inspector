import type { ContextComponent, ParsedRequest, ParsedResponse } from "./types";

export function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n[truncated]` : value;
}

const keep = (value: string) => truncate(value, 400);
export const compactComponent = (item: ContextComponent) => ({ ...item, text: keep(item.text) });

export function compactTrace(request: ParsedRequest | null, response?: ParsedResponse | null, conversationText = false): { request: ParsedRequest | null; response: ParsedResponse | null } {
  const compactRequest: ParsedRequest | null = request ? {
    ...request,
    system: request.system.map(compactComponent),
    tools: request.tools.map(compactComponent),
    components: request.components.map(compactComponent),
    messages: request.messages.map((item) => ({
      ...item,
      text: conversationText && ["user", "assistant", "tool_result"].includes(item.kind) ? item.text : keep(item.text),
      toolCalls: item.toolCalls?.map((call) => ({
        ...call,
        arguments: conversationText ? call.arguments : keep(call.arguments),
        result: call.result ? { ...call.result, content: conversationText ? call.result.content : keep(call.result.content) } : undefined,
      })),
    })),
    toolCalls: request.toolCalls.map((call) => ({
      ...call,
      arguments: conversationText ? call.arguments : keep(call.arguments),
      result: call.result ? { ...call.result, content: conversationText ? call.result.content : keep(call.result.content) } : undefined,
    })),
  } : null;
  const compactResponse = response ? {
    ...response,
    text: conversationText ? response.text : keep(response.text),
    reasoningSummary: keep(response.reasoningSummary),
    messages: response.messages?.map((item) => ({ ...item, text: conversationText && ["user", "assistant", "tool_result"].includes(item.kind) ? item.text : keep(item.text) })),
    toolCalls: response.toolCalls.map((call) => ({
      ...call,
      arguments: conversationText ? call.arguments : keep(call.arguments),
      result: call.result ? { ...call.result, content: conversationText ? call.result.content : keep(call.result.content) } : undefined,
    })),
  } : null;
  return { request: compactRequest, response: compactResponse };
}
