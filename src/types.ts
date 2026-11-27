export type EvidenceLevel = "confirmed" | "inferred" | "unknown";

export type RequestKind =
  | "conversation"
  | "tool_followup"
  | "pure_prompt"
  | "tool_call_response"
  | "mcp_call"
  | "skill_call"
  | "subagent"
  | "auxiliary"
  | "compaction"
  | "unknown";

export interface Usage {
  input: number | null;
  output: number | null;
  cached: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  source: "response" | "unknown";
}

export interface ContextComponent {
  type: string;
  name: string;
  hash: string;
  text: string;
  estimatedTokens: number;
  evidence: EvidenceLevel;
  confidence: number;
  metadata?: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  kind: "tool" | "mcp" | "skill" | "subagent";
  server?: string;
  arguments: string;
  sourceTraceId?: string;
  result?: {
    content: string;
    isError: boolean;
    sourceTraceId?: string;
  };
}

export interface ParsedMessage {
  role: string;
  text: string;
  kind: "user" | "assistant" | "system" | "tool_result" | "reasoning" | "compaction" | "other";
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  imageCount: number;
  fingerprint?: string;
  attachments?: { index: number; kind: "image" | "file"; name?: string; mime?: string; bytes?: number; width?: number; height?: number }[];
}

export interface ParsedRequest {
  protocol: "chat" | "responses";
  model: string;
  stream: boolean;
  kind: RequestKind;
  kindEvidence: EvidenceLevel;
  kindConfidence: number;
  query: string;
  system: ContextComponent[];
  tools: ContextComponent[];
  messages: ParsedMessage[];
  components: ContextComponent[];
  toolCalls: ToolCall[];
  hasToolResults: boolean;
  hasCompactionMarker: boolean;
  previousResponseId?: string;
  unsupportedReason?: string;
}

export interface ParsedResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  reasoningSummary: string;
  messages?: (ParsedMessage & { messageIndex: number })[];
  finishReason?: string;
  providerRequestId?: string;
}

export interface HookContext {
  protocol?: string;
  model?: string;
  stream?: boolean;
  path?: string;
  agent?: string;
  caller?: { agent?: string; name?: string; via?: string[] };
  session?: string;
  cwd?: string;
  query?: string;
  kind?: string;
  origin?: string;
  options?: Record<string, unknown>;
  state?: Record<string, unknown>;
  request?: unknown;
  success?: boolean;
}
