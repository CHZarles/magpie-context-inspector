import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TraceStore } from "./store";
import { contextDiff } from "./diff";
import { component } from "./parsers/common";

export interface InspectorServer {
  server: ReturnType<typeof createServer>;
  port: () => number;
  url: () => string;
  ready: Promise<void>;
  close: () => Promise<void>;
}

export function createInspectorServer(store: TraceStore, requestedPort = 3478, pageDir = join(dirname(fileURLToPath(import.meta.url)), "../page")): InspectorServer {
  const server = createServer((request, response) => handle(request, response, store, pageDir));
  const ready = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", resolve);
  });
  const port = () => {
    const address = server.address();
    return typeof address === "object" && address !== null ? address.port : 0;
  };
  return {
    server,
    port,
    url: () => `http://127.0.0.1:${port()}`,
    ready,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function handle(request: IncomingMessage, response: ServerResponse, store: TraceStore, pageDir: string): void {
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  const host = request.headers.host ?? "";
  const port = request.socket.localPort ?? 0;
  if (!/^127\.0\.0\.1:\d+$/.test(host) || Number(host.split(":")[1]) !== port) {
    json(response, 403, { error: "loopback host required" });
    return;
  }
  const origin = request.headers.origin;
  if (origin && origin !== "null" && origin !== `http://${host}`) {
    json(response, 403, { error: "origin refused" });
    return;
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204).end();
    return;
  }
  let url: URL;
  try { url = new URL(request.url ?? "/", `http://${host}`); } catch {
    json(response, 400, { error: "bad path" });
    return;
  }
  try {
    if (request.method === "GET" && url.pathname === "/api/health") return json(response, 200, { ok: true });
    if (request.method === "GET" && url.pathname === "/api/version") return json(response, 200, { version: 1 });
    if (request.method === "GET" && url.pathname === "/api/status") return json(response, 200, {
      ok: true, url: `http://${host}`, recordRaw: store.recordRaw(),
      recordConversationText: store.recordConversationText(),
      sessions: store.sessions().length,
    });
    if (request.method === "GET" && url.pathname === "/api/model-windows") {
      void readModelWindows().then((windows) => json(response, 200, windows));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/sessions") return json(response, 200, { sessions: store.sessions() });
    if (request.method === "GET" && url.pathname === "/api/requests") {
      return json(response, 200, { requests: publicRows(store.latest(100, numberParam(url, "before"))) });
    }
    if (request.method === "GET" && url.pathname === "/api/session") {
      const sessionKey = url.searchParams.get("key");
      if (!sessionKey) return json(response, 400, { error: "session key required" });
      return json(response, 200, { requests: publicRows(store.session(sessionKey, 500, numberParam(url, "before"))) });
    }
    if (request.method === "GET" && url.pathname === "/api/trajectory") {
      const key = url.searchParams.get("key");
      if (!key) return json(response, 400, { error: "session key required" });
      const result = store.trajectoryPage(key, url.searchParams.get("before"));
      if (!result) return json(response, 409, { error: "history was removed; reload the tail" });
      return json(response, 200, {
        ...result,
        requests: publicRows(result.requests).map((row, index) => ({ ...row, position: result.requests[index].position })),
      });
    }
    if (request.method === "GET" && url.pathname === "/api/trace") {
      const trace = store.get(url.searchParams.get("id") ?? "");
      return trace ? json(response, 200, publicTrace(trace)) : json(response, 404, { error: "trace not found" });
    }
    if (request.method === "GET" && url.pathname === "/api/diff") {
      const trace = store.get(url.searchParams.get("id") ?? "");
      if (!trace) return json(response, 404, { error: "trace not found" });
      return json(response, 200, { diff: store.diff(trace.id) });
    }
    if (request.method === "GET" && url.pathname === "/api/thoughts") {
      const key = url.searchParams.get("session");
      return json(response, 200, { events: store.thoughts(key || null) });
    }
    if (request.method === "POST" && url.pathname === "/api/thoughts") return readJson(request, response, (body) => {
      const events = Array.isArray(body) ? body : [body];
      const results = events.map((event) => store.addThought(event as Record<string, unknown>));
      json(response, 200, { results });
    });
    if (request.method === "POST" && url.pathname === "/api/settings") return readJson(request, response, (body) => {
      if (typeof body.recordConversationText === "boolean" && origin !== `http://${host}`) {
        return json(response, 403, { error: "same-origin inspector required" });
      }
      if (body.recordRaw === true) {
        store.setConversationText(false);
        store.setRaw(true);
      } else if (body.recordConversationText === true) {
        store.setConversationText(true);
        store.setRaw(false);
      } else {
        if (typeof body.recordConversationText === "boolean") store.setConversationText(body.recordConversationText);
        if (typeof body.recordRaw === "boolean") store.setRaw(body.recordRaw);
      }
      json(response, 200, { recordRaw: store.recordRaw(), recordConversationText: store.recordConversationText() });
    });
    if (request.method === "POST" && url.pathname === "/api/demo") {
      seedDemo(store);
      return json(response, 200, { ok: true });
    }
    if (request.method === "DELETE" && url.pathname === "/api/traces") {
      store.clear();
      return json(response, 200, { ok: true });
    }
    if (request.method === "GET") {
      const files = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/trajectory.js": "trajectory.js", "/overview.js": "overview.js", "/inspector.js": "inspector.js", "/style.css": "style.css", "/favicon.svg": "icon.svg", "/icon.svg": "icon.svg", "/plugin.html": "plugin.html", "/plugin.js": "plugin.js" };
      const file = Object.hasOwn(files, url.pathname) ? files[url.pathname] : null;
      if (file) return page(response, pageDir, file);
    }
    json(response, 404, { error: "not found" });
  } catch (error) {
    response.statusCode = 400;
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : "request failed" }));
  }
}

async function readModelWindows(): Promise<Record<string, number>> {
  try {
    const gateway = process.env.MAGPIE_ADDR || "127.0.0.1:3425";
    const response = await fetch(new URL("/v1/models", `http://${gateway}`), { signal: AbortSignal.timeout(2000), redirect: "error" });
    if (!response.ok) return {};
    const { data } = await response.json() as { data?: { id?: string; context_window?: number }[] };
    if (!Array.isArray(data)) return {};
    const windows = new Map<string, number>();
    for (const model of data) {
      if (typeof model?.id !== "string" || !model.id || /(^|\/)group\//.test(model.id)) continue;
      const window = model.context_window;
      if (typeof window === "number" && Number.isSafeInteger(window) && window > 0) windows.set(model.id, window);
    }
    return Object.fromEntries(windows);
  } catch {
    return {};
  }
}

function page(response: ServerResponse, pageDir: string, file: string): void {
  try {
    const body = readFileSync(join(pageDir, file));
    const type = file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".css") ? "text/css; charset=utf-8" : file.endsWith(".svg") ? "image/svg+xml" : "text/javascript; charset=utf-8";
    response.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    }).end(body);
  } catch {
    json(response, 404, { error: "page not found" });
  }
}

function readJson(request: IncomingMessage, response: ServerResponse, run: (body: Record<string, unknown>) => void): void {
  let size = 0;
  let tooLarge = false;
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => {
    if (tooLarge) return;
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      tooLarge = true;
      chunks.length = 0;
      json(response, 413, { error: "JSON body exceeds 2 MiB" });
      return;
    }
    chunks.push(chunk);
  });
  request.on("end", () => {
    if (tooLarge) return;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || typeof parsed !== "object") throw new Error("JSON value required");
      run(parsed);
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : "invalid JSON" });
    }
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status).end(JSON.stringify(body));
}

function numberParam(url: URL, key: string): number | undefined {
  const value = Number(url.searchParams.get(key));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function publicRows(rows: ReturnType<TraceStore["latest"]>) {
  return rows.map((row) => ({
    id: row.id, sessionKey: row.sessionKey, sessionId: row.sessionId, agent: row.agent,
    title: row.title, cwd: row.cwd, protocol: row.protocol, model: row.model,
    kind: row.kind, kindEvidence: row.kindEvidence, query: row.query, startedAt: row.startedAt,
    endedAt: row.endedAt, durationMs: row.durationMs, status: row.status, success: row.success,
    responseSummary: row.responseText, estimatedTokens: row.estimatedTokens,
    usage: JSON.parse(row.usageJson), error: row.error, finishReason: row.finishReason,
    hasRaw: row.requestJson !== null || row.responseJson !== null,
    request: JSON.parse(row.parsedRequestJson),
    response: row.parsedResponseJson ? JSON.parse(row.parsedResponseJson) : null,
  }));
}

function publicTrace(row: NonNullable<ReturnType<TraceStore["get"]>>) {
  return {
    ...publicRows([row])[0],
    rawRequest: rawValue(row.requestJson),
    rawResponse: rawValue(row.responseJson),
    context: JSON.parse(row.contextJson),
  };
}

function rawValue(value: string | null) {
  if (value === null) return null;
  try { return JSON.parse(value); } catch { return value; }
}

function seedDemo(store: TraceStore): void {
  const demo = "demo-openai";
  const start = Date.now() - 20_000;
  store.db.query(`DELETE FROM traces WHERE session_key = ?`).run(`codex:${demo}`);
  store.db.query(`DELETE FROM thought_events WHERE id = ?`).run("demo-thought");
  const system = [component("system", "prompt", "Be precise.")];
  const tools = [component("mcp_tools", "mcp__files__read", { type: "function", function: { name: "mcp__files__read" } })];
  const user = "Read README.md and summarize the project";
  const first = store.begin({
    id: randomUUID(),
    ctx: { session: demo, agent: "codex", protocol: "chat", model: "gpt-5", cwd: "/demo/project" },
    parsed: {
      protocol: "chat", model: "gpt-5", stream: true, kind: "conversation", kindEvidence: "inferred", kindConfidence: 0.7,
      query: user, system, tools,
      messages: [{ role: "user", text: user, kind: "user", imageCount: 0 }],
      components: [...system, ...tools, component("conversation", "user_0", user)], toolCalls: [], hasToolResults: false, hasCompactionMarker: false,
    },
    body: { demo: true },
  });
  store.finish(first.id, {
    text: "", toolCalls: [{ id: "call_demo", name: "mcp__files__read", kind: "mcp", server: "files", arguments: '{"path":"README.md"}' }],
    usage: { input: 120, output: 8, cached: 80, cacheWrite: null, reasoning: null, source: "response" },
    reasoningSummary: "", finishReason: "tool_calls",
  }, true, {});
  const second = store.begin({
    id: randomUUID(),
    ctx: { session: demo, agent: "codex", protocol: "chat", model: "gpt-5", cwd: "/demo/project" },
    parsed: {
      protocol: "chat", model: "gpt-5", stream: true, kind: "tool_followup", kindEvidence: "inferred", kindConfidence: 0.7,
      query: "", system, tools,
      components: [...system, ...tools, component("conversation", "user_0", user), component("tool_results", "tool_0", "# Demo project\nA local inspector.")],
      hasToolResults: true, hasCompactionMarker: false,
      messages: [
        { role: "user", text: user, kind: "user", imageCount: 0 },
        { role: "tool", text: "# Demo project\nA local inspector.", kind: "tool_result", imageCount: 0, toolCallId: "call_demo" },
      ],
      toolCalls: [{ id: "call_demo", name: "mcp__files__read", kind: "mcp", server: "files", arguments: '{"path":"README.md"}', result: { content: "# Demo project", isError: false } }],
    },
    body: { demo: true },
  });
  store.finish(second.id, {
    text: "This project is a local context inspector.", toolCalls: [],
    usage: { input: 145, output: 12, cached: 120, cacheWrite: null, reasoning: null, source: "response" },
    reasoningSummary: "", finishReason: "stop",
  }, true, {});
  const firstRow = store.get(first.id)!;
  const secondRow = store.get(second.id)!;
  store.putDiff(first.id, contextDiff(JSON.parse(firstRow.contextJson)));
  store.putDiff(second.id, contextDiff(JSON.parse(secondRow.contextJson), JSON.parse(firstRow.contextJson)));
  store.addThought({ id: "demo-thought", session_id: demo, trace_id: second.id, source: "synthetic-demo", event_type: "thought", content: "Synthetic independent thought event.", started_at: start + 10_000, association_method: "explicit_id", confidence: 1 });
}
