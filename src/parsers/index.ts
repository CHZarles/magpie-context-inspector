import type { HookContext, ParsedRequest, ParsedResponse } from "../types";
import { parseChatRequest, parseChatResponse } from "./chat";
import { parseResponsesRequest, parseResponsesResponse } from "./responses";

export function parseRequest(protocol: string | undefined, body: unknown, ctx: HookContext = {}): ParsedRequest | null {
  if (protocol === "chat") return parseChatRequest(body, ctx);
  if (protocol === "responses") return parseResponsesRequest(body, ctx);
  return null;
}

export function parseResponse(protocol: string | undefined, body: unknown): ParsedResponse | null {
  if (protocol === "chat") return parseChatResponse(body);
  if (protocol === "responses") return parseResponsesResponse(body);
  return null;
}
