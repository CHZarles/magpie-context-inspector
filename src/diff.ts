import { createHash } from "node:crypto";
import type { ContextComponent } from "./types";

export interface ContextDelta {
  traceId: string;
  baselineTraceId: string | null;
  systemHashChanged: boolean;
  toolCount: number;
  mcpToolCount: number;
  toolHashChanged: boolean;
  added: ContextComponent[];
  removed: ContextComponent[];
  changed: ContextComponent[];
  unchanged: number;
}

function fingerprint(item: ContextComponent): string {
  return `${item.type}:${item.name}`;
}

function stableHash(items: ContextComponent[]): string {
  const value = items.map((item) => `${fingerprint(item)}:${item.hash}`).sort().join("|");
  return createHash("sha256").update(value).digest("hex");
}

export function contextDiff(current: ContextComponent[], previous?: ContextComponent[]): ContextDelta {
  if (!previous) return {
    traceId: "", baselineTraceId: null, systemHashChanged: false,
    toolCount: current.filter((item) => item.type === "tool" || item.type === "mcp_tools").length,
    mcpToolCount: current.filter((item) => item.type === "mcp_tools").length,
    toolHashChanged: false, added: current, removed: [], changed: [], unchanged: 0,
  };
  const before = new Map(previous.map((item) => [fingerprint(item), item]));
  const after = new Map(current.map((item) => [fingerprint(item), item]));
  const added: ContextComponent[] = [];
  const removed: ContextComponent[] = [];
  const changed: ContextComponent[] = [];
  let unchanged = 0;
  for (const [key, item] of after) {
    const old = before.get(key);
    if (!old) added.push(item);
    else if (old.hash === item.hash) unchanged++;
    else changed.push(item);
  }
  for (const [key, item] of before) if (!after.has(key)) removed.push(item);
  const tools = (items: ContextComponent[]) => items.filter((item) => item.type === "tool" || item.type === "mcp_tools");
  return {
    traceId: "",
    baselineTraceId: null,
    systemHashChanged: stableHash(previous.filter((item) => item.type === "system")) !== stableHash(current.filter((item) => item.type === "system")),
    toolCount: tools(current).length,
    mcpToolCount: current.filter((item) => item.type === "mcp_tools").length,
    toolHashChanged: stableHash(tools(previous)) !== stableHash(tools(current)),
    added,
    removed,
    changed,
    unchanged,
  };
}
