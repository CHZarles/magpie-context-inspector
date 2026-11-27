import { createHash } from "node:crypto";
import type {
  ContextComponent,
  EvidenceLevel,
  ParsedMessage,
  ToolCall,
} from "../types";

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      const item = object(part);
      if (typeof item.text === "string") return item.text;
      if (["input_image", "image_url", "output_image"].includes(text(item.type))) return "[image]";
      if (["input_file", "file", "output_file"].includes(text(item.type))) return "[file]";
      return "";
    }).filter(Boolean).join("\n");
  }
  return "";
}

export function imageCount(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  return value.filter((part) => {
    const item = object(part);
    return ["image_url", "input_image", "output_image"].includes(text(item.type));
  }).length;
}

function attachmentsFrom(value: unknown): NonNullable<ParsedMessage["attachments"]> {
  return list(value).flatMap((part, index) => {
    const item = object(part);
    if (!["input_image", "image_url", "output_image", "input_file", "file", "output_file"].includes(text(item.type))) return [];
    const kind = ["input_file", "file", "output_file"].includes(text(item.type)) ? "file" : "image";
    const file = object(item.file);
    const name = text(item.filename ?? file.filename) || undefined;
    const mime = text(item.mime_type ?? file.mime_type) || undefined;
    const bytes = numberOrNull(item.size ?? file.size) ?? undefined;
    const width = numberOrNull(item.width ?? object(item.image_url).width) ?? undefined;
    const height = numberOrNull(item.height ?? object(item.image_url).height) ?? undefined;
    return [{ index, kind, name, mime, bytes, width, height }];
  });
}

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function estimateTokens(value: string): number {
  if (!value) return 0;
  return Math.ceil(Buffer.byteLength(value, "utf8") / 4);
}

export function component(
  type: string,
  name: string,
  value: unknown,
  evidence: EvidenceLevel = "confirmed",
  metadata?: Record<string, unknown>,
): ContextComponent {
  const serialized = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return {
    type,
    name,
    hash: hash(serialized),
    text: serialized,
    estimatedTokens: estimateTokens(serialized),
    evidence,
    confidence: evidence === "confirmed" ? 1 : evidence === "inferred" ? 0.6 : 0,
    metadata,
  };
}

export function summarize(value: string, limit = 240): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

export function toolIdentity(name: string): Pick<ToolCall, "kind" | "server"> {
  const match = /^mcp__([^_]+)__(.+)$/.exec(name);
  if (match) return { kind: "mcp", server: match[1] };
  if (/^(?:skill|Skill)$/i.test(name)) return { kind: "skill" };
  if (/^(?:agent|task|subagent)$/i.test(name)) return { kind: "subagent" };
  return { kind: "tool" };
}

export function parseArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

export function message(
  role: string,
  value: unknown,
  kind: ParsedMessage["kind"],
  extra: Partial<ParsedMessage> = {},
): ParsedMessage {
  const attachments = attachmentsFrom(value);
  return {
    role,
    text: contentText(value),
    kind,
    imageCount: imageCount(value),
    ...(attachments.length ? { attachments } : {}),
    fingerprint: hash(JSON.stringify([value, extra.toolCalls, extra.toolCallId, extra.toolName])),
    ...extra,
  };
}

export function emptyUsage() {
  return {
    input: null,
    output: null,
    cached: null,
    cacheWrite: null,
    reasoning: null,
    source: "unknown" as const,
  };
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
