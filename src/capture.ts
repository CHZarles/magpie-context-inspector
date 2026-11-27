import { randomUUID } from "node:crypto";
import { TraceStore } from "./store";
import { parseRequest, parseResponse } from "./parsers";
import { contextDiff } from "./diff";
import { redact } from "./privacy";
import type { HookContext, ParsedRequest } from "./types";

export function createCapture(targetStore: TraceStore) {
  return {
    async onRequest(body: unknown, ctx: HookContext): Promise<undefined> {
      const traceId = randomUUID();
      const privateState = ctx.state ??= {};
      privateState.traceId = traceId;
      try {
        applyOptions(targetStore, ctx.options);
        const protocol = ctx.protocol === "chat" || ctx.protocol === "responses" ? ctx.protocol : undefined;
        const safe = redact(body);
        const parsed = parseRequest(protocol, safe, ctx);
        if (!parsed) return undefined;
        const row = targetStore.begin({ id: traceId, ctx, parsed, body: safe });
        setTimeout(() => computeDiff(targetStore, traceId, row.sessionKey), 0).unref();
      } catch {
        delete privateState.traceId;
      }
      return undefined;
    },
    onResponse(reply: unknown, ctx: HookContext): void {
      const traceId = ctx.state?.traceId;
      if (typeof traceId !== "string") return;
      try {
        const protocol = ctx.protocol === "chat" || ctx.protocol === "responses" ? ctx.protocol : undefined;
        const safe = redact(reply);
        const response = parseResponse(protocol, safe);
        targetStore.finish(traceId, response, ctx.success, safe, ctx.success === false ? "response failed" : undefined);
      } catch {
        return;
      }
    },
  };
}

function applyOptions(store: TraceStore, options: HookContext["options"]): void {
  if (typeof options?.recordRaw === "boolean") store.setRawDefault(options.recordRaw);
  if (typeof options?.retentionDays === "number") store.setRetention(options.retentionDays);
  if (typeof options?.maxDatabaseMB === "number") store.setCapacity(options.maxDatabaseMB);
}

function computeDiff(targetStore: TraceStore, traceId: string, sessionKey: string): void {
  try {
    const current = targetStore.get(traceId);
    if (!current) return;
    const parsed = JSON.parse(current.parsedRequestJson) as { components?: ParsedRequest["components"] };
    const previous = targetStore.db.query(`
      SELECT id, parsed_request_json FROM traces WHERE session_key = ?
        AND (started_at, rowid) < (SELECT started_at, rowid FROM traces WHERE id = ?)
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    `).get(sessionKey, traceId) as { id: string; parsed_request_json: string } | null;
    if (!previous) {
      const diff = contextDiff(parsed.components ?? []);
      diff.traceId = traceId;
      targetStore.putDiff(traceId, diff);
      return;
    }
    const before = JSON.parse(previous.parsed_request_json) as { components?: ParsedRequest["components"] };
    const diff = contextDiff(parsed.components ?? [], before.components);
    diff.traceId = traceId;
    diff.baselineTraceId = previous.id;
    targetStore.putDiff(traceId, diff);
  } catch {
    return;
  }
}
