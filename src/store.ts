import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import type { HookContext, ParsedRequest, ParsedResponse } from "./types";
import type { ContextDelta } from "./diff";
import { summarize } from "./parsers/common";
import { compactComponent, compactTrace, truncate } from "./privacy";

export interface StoreOptions {
  path: string;
  recordRaw: boolean;
  retentionDays: number;
  maxDatabaseMB: number;
  now?: () => number;
}

export function normalizePort(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function storeOptions(overrides: Partial<StoreOptions>): StoreOptions {
  const days = Number(overrides.retentionDays);
  const capacity = Number(overrides.maxDatabaseMB);
  return {
    path: overrides.path ?? "",
    recordRaw: overrides.recordRaw === true,
    retentionDays: Number.isFinite(days) && days > 0 ? Math.floor(days) : 14,
    maxDatabaseMB: Number.isFinite(capacity) && capacity >= 16 ? Math.floor(capacity) : 512,
    now: overrides.now,
  };
}

export interface TraceRow {
  id: string;
  sessionKey: string;
  sessionId: string | null;
  agent: string;
  title: string;
  cwd: string;
  protocol: string;
  model: string;
  stream: number;
  kind: string;
  kindEvidence: string;
  kindConfidence: number;
  query: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  status: string;
  success: number | null;
  responseText: string;
  reasoningSummary: string;
  finishReason: string | null;
  requestJson: string | null;
  responseJson: string | null;
  parsedRequestJson: string;
  parsedResponseJson: string | null;
  contextHash: string;
  estimatedTokens: number;
  usageJson: string;
  contextJson: string;
  error: string | null;
}

const traceColumns = `id, session_key as sessionKey, session_id as sessionId, agent, title, cwd,
  protocol, model, stream, kind, kind_evidence as kindEvidence, kind_confidence as kindConfidence,
  query, started_at as startedAt, ended_at as endedAt, duration_ms as durationMs, status, success,
  response_text as responseText, reasoning_summary as reasoningSummary, finish_reason as finishReason,
  request_json as requestJson, response_json as responseJson, parsed_request_json as parsedRequestJson,
  parsed_response_json as parsedResponseJson, context_hash as contextHash, estimated_tokens as estimatedTokens,
  usage_json as usageJson, context_json as contextJson, error`;

export class TraceStore {
  readonly db: Database;
  private readonly options: StoreOptions;
  private pruneAt = 0;

  constructor(options: StoreOptions) {
    this.options = { now: Date.now, ...options };
    mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(options.path), 0o700);
    this.db = new Database(options.path, { create: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=1000;`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS traces (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        session_id TEXT,
        agent TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        protocol TEXT NOT NULL,
        model TEXT NOT NULL,
        stream INTEGER NOT NULL,
        kind TEXT NOT NULL,
        kind_evidence TEXT NOT NULL,
        kind_confidence REAL NOT NULL,
        query TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        status TEXT NOT NULL,
        success INTEGER,
        response_text TEXT NOT NULL,
        reasoning_summary TEXT NOT NULL,
        finish_reason TEXT,
        request_json TEXT,
        response_json TEXT,
        parsed_request_json TEXT NOT NULL,
        parsed_response_json TEXT,
        context_hash TEXT NOT NULL,
        estimated_tokens INTEGER NOT NULL,
        usage_json TEXT NOT NULL,
        context_json TEXT NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS traces_session_time ON traces(session_key, started_at);
      CREATE INDEX IF NOT EXISTS traces_time ON traces(started_at);
      CREATE TABLE IF NOT EXISTS thought_events (
        id TEXT PRIMARY KEY,
        session_key TEXT,
        trace_id TEXT,
        parent_id TEXT,
        source TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        content TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        association_method TEXT NOT NULL,
        confidence REAL NOT NULL,
        raw_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thought_session_time ON thought_events(session_key, started_at);
      CREATE TABLE IF NOT EXISTS context_diffs (
        trace_id TEXT PRIMARY KEY,
        diff_json TEXT NOT NULL,
        computed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    try { chmodSync(options.path, 0o600); } catch {}
    this.db.exec(`
      UPDATE traces SET status = 'interrupted', ended_at = COALESCE(ended_at, ?)
      WHERE status = 'pending';
    `, [this.now()]);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  begin(input: {
    id: string;
    ctx: HookContext;
    parsed: ParsedRequest | null;
    body: unknown;
  }): TraceRow {
    const now = this.now();
    const sessionId = input.ctx.session?.trim() || null;
    const agent = input.ctx.agent || input.ctx.caller?.agent || "unknown";
    const sessionKey = sessionId ? `${agent}:${sessionId}` : `unbound:${agent}`;
    const query = input.ctx.query || input.parsed?.query || "";
    const parsedRequest = input.parsed;
    const raw = this.recordRaw();
    const savedRequest = raw ? parsedRequest : compactTrace(parsedRequest, null, this.recordConversationText()).request;
    const request = raw
      ? truncate(JSON.stringify(input.body), 2 * 1024 * 1024)
      : null;
    this.db.query(`
      INSERT INTO traces (
        id, session_key, session_id, agent, title, cwd, protocol, model, stream,
        kind, kind_evidence, kind_confidence, query, started_at, status,
        response_text, reasoning_summary, request_json, parsed_request_json,
        context_hash, estimated_tokens, usage_json, context_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?, ?, ?, ?, ?)
    `).run(
      input.id, sessionKey, sessionId, agent, summarize(query, 80) || "Untitled request",
      input.ctx.cwd || "", input.ctx.protocol || "unknown", parsedRequest?.model || input.ctx.model || "",
      input.ctx.stream === true ? 1 : 0, parsedRequest?.kind || "unknown",
      parsedRequest?.kindEvidence || "unknown", parsedRequest?.kindConfidence ?? 0,
      summarize(query), now, request, JSON.stringify(savedRequest),
      parsedRequest?.components.map((item) => item.hash).join(":") || "",
      parsedRequest?.components.reduce((total, item) => total + item.estimatedTokens, 0) ?? 0,
      JSON.stringify({ input: null, output: null, cached: null, cacheWrite: null, reasoning: null, source: "unknown" }),
      JSON.stringify(savedRequest?.components ?? []),
    );
    this.prune();
    return this.get(input.id)!;
  }

  finish(id: string, response: ParsedResponse | null, success: boolean | undefined, body: unknown, error?: string): TraceRow | null {
    const endedAt = this.now();
    const current = this.get(id);
    if (!current) return null;
    const durationMs = Math.max(0, endedAt - current.startedAt);
    const raw = this.recordRaw();
    const savedResponse = raw ? response : compactTrace(null, response, this.recordConversationText()).response;
    const responseJson = raw && body !== null
      ? truncate(JSON.stringify(body), 2 * 1024 * 1024)
      : null;
    const status = success === true ? "complete"
      : success === false ? (error ? "error" : "interrupted")
        : "response_missing";
    this.db.query(`
      UPDATE traces SET ended_at = ?, duration_ms = ?, status = ?, success = ?,
        response_text = ?, reasoning_summary = ?, finish_reason = ?, response_json = ?,
        parsed_response_json = ?, usage_json = ?, error = ? WHERE id = ?
    `).run(
      endedAt, durationMs, status, success === undefined ? null : success ? 1 : 0,
      summarize(response?.text ?? "", 4000), response?.reasoningSummary ?? "",
      response?.finishReason ?? null, responseJson,
      savedResponse ? JSON.stringify(savedResponse) : null, JSON.stringify(response?.usage ?? {
        input: null, output: null, cached: null, cacheWrite: null, reasoning: null, source: "unknown",
      }), error ?? null, id,
    );
    return this.get(id);
  }

  get(id: string): TraceRow | null {
    return this.db.query(`SELECT ${traceColumns} FROM traces WHERE id = ?`).get(id) as TraceRow | null;
  }

  latest(limit = 100, before?: number): TraceRow[] {
    return this.db.query(`
      SELECT ${traceColumns} FROM traces
      WHERE (? IS NULL OR started_at < ?)
      ORDER BY started_at DESC LIMIT ?
    `).all(before ?? null, before ?? null, limit) as TraceRow[];
  }

  sessions(): Array<Record<string, unknown>> {
    return this.db.query(`
      SELECT session_key as sessionKey, MAX(session_id) as sessionId, MAX(agent) as agent,
        MAX(CASE WHEN query != '' THEN title END) as title, MAX(cwd) as cwd, MIN(started_at) as firstSeen,
        MAX(started_at) as lastSeen, COUNT(*) as requestCount,
        SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) as successCount,
        MAX(estimated_tokens) as contextPeak
      FROM traces GROUP BY session_key ORDER BY lastSeen DESC LIMIT 200
    `).all() as Array<Record<string, unknown>>;
  }

  dashboard() {
    const now = this.now();
    const activity = this.db.query(`
      SELECT (SELECT COUNT(*) FROM traces WHERE started_at >= ?) AS requests,
             (SELECT MAX(started_at) FROM traces) AS lastRequestAt
    `).get(now - 86_400_000) as { requests: number; lastRequestAt: number | null };
    return { ...activity, recordRaw: this.recordRaw(), recordConversationText: this.recordConversationText(), updatedAt: now };
  }

  session(sessionKey: string, limit = 500, before?: number): TraceRow[] {
    return this.db.query(`
      SELECT ${traceColumns} FROM traces WHERE session_key = ?
        AND (? IS NULL OR started_at < ?)
      ORDER BY started_at ASC LIMIT ?
    `).all(sessionKey, before ?? null, before ?? null, limit) as TraceRow[];
  }

  trajectoryPage(sessionKey: string, before: string | null) {
    const anchor = before ? this.db.query(`SELECT started_at, rowid FROM traces WHERE session_key = ? AND id = ?`)
      .get(sessionKey, before) as { started_at: number; rowid: number } | null : null;
    if (before && !anchor) return null;
    const rows = this.db.query(`
      SELECT ${traceColumns}, rowid AS position FROM traces WHERE session_key = ?
        AND (? IS NULL OR (started_at, rowid) < (?, ?))
      ORDER BY started_at DESC, rowid DESC LIMIT 51
    `).all(sessionKey, anchor?.rowid ?? null, anchor?.started_at ?? null, anchor?.rowid ?? null) as (TraceRow & { position: number })[];
    const requests = rows.slice(0, 50).reverse();
    const first = requests[0];
    const prefix = first ? this.db.query(`
      SELECT COUNT(*) AS count,
        SUM(json_extract(usage_json, '$.input')) AS input,
        SUM(json_extract(usage_json, '$.output')) AS output,
        SUM(json_extract(usage_json, '$.cached')) AS cached,
        SUM(json_extract(usage_json, '$.cacheWrite')) AS cacheWrite,
        SUM(json_extract(usage_json, '$.reasoning')) AS reasoning
      FROM traces WHERE session_key = ? AND (started_at, rowid) < (?, ?)
    `).get(sessionKey, first.startedAt, first.position) : null;
    return { requests, prefix, older: rows.length > 50 ? first.id : null };
  }

  addThought(event: Record<string, unknown>): "inserted" | "duplicate" | "invalid" {
    const id = String(event.id ?? event.event_id ?? "");
    if (!id) return "invalid";
    const sessionId = event.session_id ? String(event.session_id) : null;
    const traceId = event.trace_id ? String(event.trace_id) : null;
    const association = this.thoughtAssociation(sessionId, traceId);
    const result = this.db.query(`
      INSERT OR IGNORE INTO thought_events (
        id, session_key, trace_id, parent_id, source, sequence, event_type,
        content, started_at, ended_at, association_method, confidence, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, association.sessionKey, association.traceId, event.parent_thought_event_id ? String(event.parent_thought_event_id) : null,
      String(event.source ?? "unknown"), Number(event.sequence ?? 0), String(event.event_type ?? "thought"),
      truncate(String(event.content ?? event.summary ?? ""), 256 * 1024),
      parseTime(event.started_at), event.ended_at ? parseTime(event.ended_at) : null,
      association.method, association.sessionKey ? Number(event.confidence ?? 1) : 0,
      truncate(JSON.stringify(event), 256 * 1024),
    );
    return result.changes > 0 ? "inserted" : "duplicate";
  }

  private thoughtAssociation(sessionId: string | null, traceId: string | null): {
    sessionKey: string | null;
    traceId: string | null;
    method: string;
  } {
    if (traceId) {
      const trace = this.get(traceId);
      if (trace && (!sessionId || trace.sessionId === sessionId)) {
        return { sessionKey: trace.sessionKey, traceId, method: "explicit_id" };
      }
      return { sessionKey: null, traceId: null, method: sessionId ? "mismatch" : "unknown_trace" };
    }
    if (!sessionId) return { sessionKey: null, traceId: null, method: "unassociated" };
    const trace = this.db.query(`SELECT session_key FROM traces WHERE session_id = ? LIMIT 1`).get(sessionId) as { session_key: string } | null;
    return trace
      ? { sessionKey: trace.session_key, traceId: null, method: "explicit_session" }
      : { sessionKey: null, traceId: null, method: "unassociated" };
  }

  thoughts(sessionKey: string | null, limit = 500): Array<Record<string, unknown>> {
    return this.db.query(`
      SELECT id, session_key as sessionKey, trace_id as traceId, parent_id as parentId,
        source, sequence, event_type as eventType, content, started_at as startedAt,
        ended_at as endedAt, association_method as associationMethod, confidence
      FROM thought_events WHERE (? IS NULL OR session_key = ?)
      ORDER BY started_at ASC LIMIT ?
    `).all(sessionKey, sessionKey, limit) as Array<Record<string, unknown>>;
  }

  putDiff(traceId: string, diff: ContextDelta): void {
    const compact = { ...diff, added: diff.added.map(compactComponent), removed: diff.removed.map(compactComponent), changed: diff.changed.map(compactComponent) };
    this.db.query(`
      INSERT INTO context_diffs (trace_id, diff_json, computed_at) VALUES (?, ?, ?)
      ON CONFLICT(trace_id) DO UPDATE SET diff_json = excluded.diff_json, computed_at = excluded.computed_at
    `).run(traceId, JSON.stringify(compact), this.now());
  }

  diff(traceId: string): unknown {
    const row = this.db.query(`SELECT diff_json FROM context_diffs WHERE trace_id = ?`).get(traceId) as { diff_json: string } | null;
    return row ? JSON.parse(row.diff_json) : null;
  }

  clear(): void {
    this.db.exec(`DELETE FROM traces; DELETE FROM thought_events; DELETE FROM context_diffs;`);
  }

  traceIdFor(sessionId: string): string | null {
    const row = this.db.query(`SELECT id FROM traces WHERE session_id = ? ORDER BY started_at ASC LIMIT 1`).get(sessionId) as { id: string } | null;
    return row?.id ?? null;
  }

  setRaw(enabled: boolean): void {
    this.db.transaction(() => {
      if (!enabled) {
        const conversationText = this.recordConversationText();
        const rows = this.db.query(`SELECT id, parsed_request_json AS request, parsed_response_json AS response
          FROM traces WHERE request_json IS NOT NULL OR response_json IS NOT NULL`).all() as { id: string; request: string; response: string | null }[];
        const update = this.db.query(`UPDATE traces SET request_json = NULL, response_json = NULL,
          parsed_request_json = ?, parsed_response_json = ?, context_json = ?, response_text = ?, reasoning_summary = ? WHERE id = ?`);
        for (const row of rows) {
          const { request, response } = compactTrace(JSON.parse(row.request), row.response ? JSON.parse(row.response) : null, conversationText);
          update.run(JSON.stringify(request), response ? JSON.stringify(response) : null, JSON.stringify(request?.components ?? []), response?.text ?? "", response?.reasoningSummary ?? "", row.id);
        }
        if (rows.length) {
          const diffs = this.db.query(`SELECT trace_id, diff_json FROM context_diffs`).all() as { trace_id: string; diff_json: string }[];
          for (const row of diffs) this.putDiff(row.trace_id, JSON.parse(row.diff_json));
        }
      }
      this.db.query(`
        INSERT INTO settings (key, value) VALUES ('recordRaw', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(enabled ? "1" : "0");
    })();
  }

  private rawPreference(): boolean | undefined {
    const row = this.db.query(`SELECT value FROM settings WHERE key = 'recordRaw'`).get() as { value: string } | null;
    return row === null ? undefined : row.value === "1";
  }

  recordRaw(): boolean {
    return this.rawPreference() ?? this.options.recordRaw;
  }

  recordConversationText(): boolean {
    const row = this.db.query(`SELECT value FROM settings WHERE key = 'recordConversationText'`).get() as { value: string } | null;
    return row?.value === "1";
  }

  setConversationText(enabled: boolean): void {
    this.db.query(`INSERT INTO settings (key, value) VALUES ('recordConversationText', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(enabled ? "1" : "0");
  }

  setRawDefault(enabled: boolean): void {
    if (this.rawPreference() !== undefined) return;
    this.db.query(`INSERT INTO settings (key, value) VALUES ('recordRaw', ?)
      ON CONFLICT(key) DO NOTHING`).run(enabled ? "1" : "0");
  }

  setRetention(days: number): void {
    if (!Number.isFinite(days) || days <= 0) return;
    this.options.retentionDays = Math.max(1, Math.floor(days));
    this.pruneAt = 0;
  }

  setCapacity(megabytes: number): void {
    if (!Number.isFinite(megabytes) || megabytes <= 0) return;
    this.options.maxDatabaseMB = Math.max(16, Math.floor(megabytes));
    this.pruneAt = 0;
  }

  private prune(): void {
    const now = this.now();
    if (now < this.pruneAt) return;
    this.pruneAt = now + 60_000;
    const cutoff = now - Math.max(1, this.options.retentionDays) * 86_400_000;
    this.db.query(`DELETE FROM traces WHERE started_at < ?`).run(cutoff);
    this.db.query(`DELETE FROM context_diffs WHERE trace_id NOT IN (SELECT id FROM traces)`).run();
    const maxBytes = Math.max(16, this.options.maxDatabaseMB) * 1024 * 1024;
    const size = this.db.query(`PRAGMA page_count`).get() as { page_count: number };
    const pageSize = this.db.query(`PRAGMA page_size`).get() as { page_size: number };
    if (size.page_count * pageSize.page_size > maxBytes) {
      this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
      while (size.page_count * pageSize.page_size > maxBytes) {
        const removed = this.db.query(`DELETE FROM traces WHERE id IN (SELECT id FROM traces ORDER BY started_at ASC LIMIT 100)`).run();
        if (removed.changes === 0) break;
        Object.assign(size, this.db.query(`PRAGMA page_count`).get());
      }
    }
  }

  close(): void {
    this.db.close();
  }
}

function parseTime(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}
