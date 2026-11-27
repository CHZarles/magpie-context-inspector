import { object } from "./parsers/common";
import type { ContextComponent, ParsedRequest, ParsedResponse } from "./types";

const sensitiveKey = /^(?:authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|x-api-key|token|access_token|refresh_token|provider_token)$/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 20) return "[depth limit]";
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(object(value)).map(([key, item]) => [
      key,
      sensitiveKey.test(key) ? "[redacted]" : key === "arguments" && typeof item === "string" ? redactArguments(item, depth + 1) : redact(item, depth + 1),
    ]));
  }
  return value;
}

function redactArguments(value: string, depth: number): string {
  try {
    const parsed = JSON.parse(value);
    const safe = JSON.stringify(redact(parsed, depth));
    return safe === JSON.stringify(parsed) ? value : safe;
  } catch { return value; }
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n[truncated]` : value;
}

const keep = (value: string) => truncate(value, 400);
export const compactComponent = (item: ContextComponent) => ({ ...item, text: keep(item.text) });

export function compactTrace(request: ParsedRequest | null, response?: ParsedResponse | null): { request: ParsedRequest | null; response: ParsedResponse | null } {
  if (!request) return { request: null, response: response ? {
    ...response,
    text: keep(response.text),
    reasoningSummary: keep(response.reasoningSummary),
    messages: response.messages?.map((item) => ({ ...item, text: keep(item.text) })),
    toolCalls: response.toolCalls.map((call) => ({ ...call, arguments: keep(call.arguments) })),
  } : null };
  const compactRequest: ParsedRequest = {
    ...request,
    system: request.system.map(compactComponent),
    tools: request.tools.map(compactComponent),
    components: request.components.map(compactComponent),
    messages: request.messages.map((item) => ({
      ...item,
      text: keep(item.text),
      toolCalls: item.toolCalls?.map((call) => ({
        ...call,
        arguments: keep(call.arguments),
        result: call.result ? { ...call.result, content: keep(call.result.content) } : undefined,
      })),
    })),
    toolCalls: request.toolCalls.map((call) => ({
      ...call,
      arguments: keep(call.arguments),
      result: call.result ? { ...call.result, content: keep(call.result.content) } : undefined,
    })),
  };
  const compactResponse = response ? {
    ...response,
    text: keep(response.text),
    reasoningSummary: keep(response.reasoningSummary),
    messages: response.messages?.map((item) => ({ ...item, text: keep(item.text) })),
    toolCalls: response.toolCalls.map((call) => ({ ...call, arguments: keep(call.arguments) })),
  } : null;
  return { request: compactRequest, response: compactResponse };
}
