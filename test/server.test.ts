import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceStore } from "../src/store";
import { createInspectorServer, type InspectorServer } from "../src/server";
import { parseChatRequest, parseChatResponse } from "../src/parsers/chat";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0)) await run();
});

async function setup() {
  const folder = mkdtempSync(join(tmpdir(), "magpie-server-test-"));
  const store = new TraceStore({ path: join(folder, "trace.sqlite"), recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
  const service = createInspectorServer(store, 0);
  await service.ready;
  cleanup.push(async () => { await service.close(); store.close(); rmSync(folder, { recursive: true, force: true }); });
  return { store, service, base: `http://127.0.0.1:${service.port()}` };
}

test("serves the page API on loopback and rejects a foreign Host", async () => {
  const { base } = await setup();
  expect((await fetch(`${base}/api/health`)).status).toBe(200);
  expect((await fetch(`${base}/api/health`, { headers: { Host: "evil.example" } })).status).toBe(403);
});

test("serves the standalone inspector and its launcher page without the Magpie bridge", async () => {
  const { base } = await setup();
  const inspector = await fetch(`${base}/`, { headers: { Origin: "null" } });
  expect(inspector.status).toBe(200);
  expect(inspector.headers.get("content-type")).toContain("text/html");
  const html = await inspector.text();
  expect(html).toContain('src="app.js"');
  expect(html).not.toContain("_magpie/bridge.js");
  expect((await fetch(`${base}/app.js`)).status).toBe(200);
  expect((await fetch(`${base}/trajectory.js`)).status).toBe(200);
  expect((await fetch(`${base}/style.css`)).status).toBe(200);
  const launcher = await fetch(`${base}/plugin.html`);
  expect(launcher.status).toBe(200);
  expect(await launcher.text()).toContain('src="plugin.js"');
});

test("status reports the local address and persisted raw preference", async () => {
  const { base, store } = await setup();
  store.setRaw(true);
  const response = await fetch(`${base}/api/status`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, url: base, recordRaw: true });
});

test("recording modes are exclusive and require a local inspector", async () => {
  const { base } = await setup();
  const set = (origin: string, settings: Record<string, boolean>) => fetch(`${base}/api/settings`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(settings),
  });
  expect((await set("null", { recordConversationText: true })).status).toBe(403);
  expect(await (await fetch(`${base}/api/status`)).json()).toMatchObject({ recordRaw: false, recordConversationText: false });
  expect(await (await set(base, { recordConversationText: true })).json()).toEqual({ recordRaw: false, recordConversationText: true });
  expect(await (await set(base, { recordRaw: true })).json()).toEqual({ recordRaw: true, recordConversationText: false });
  expect(await (await set(base, { recordRaw: false, recordConversationText: true })).json()).toEqual({ recordRaw: false, recordConversationText: true });
  expect(await (await fetch(`${base}/api/status`)).json()).toMatchObject({ recordRaw: false, recordConversationText: true });
});

test("rejects a foreign Origin and accepts the sandboxed page", async () => {
  const { base } = await setup();
  expect((await fetch(`${base}/api/sessions`, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  expect((await fetch(`${base}/api/sessions`, { headers: { Origin: "null" } })).status).toBe(200);
});

test("rejects oversized JSON with a response and keeps the service available", async () => {
  const { base } = await setup();
  const response = await fetch(`${base}/api/thoughts`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "null" },
    body: JSON.stringify({ id: "large", content: "x".repeat(2 * 1024 * 1024 + 1) }),
  });
  expect(response.status).toBe(413);
  expect((await fetch(`${base}/api/health`)).status).toBe(200);
});

test("thought ingestion accepts arrays, deduplicates and exposes unassociated events", async () => {
  const { base, store } = await setup();
  const response = await fetch(`${base}/api/thoughts`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "null" },
    body: JSON.stringify([{ id: "t1", source: "collector", content: "first", authorization: "private-secret" }, { id: "t1", source: "collector", content: "changed" }]),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ results: ["inserted", "duplicate"] });
  const events = await (await fetch(`${base}/api/thoughts`, { headers: { Origin: "null" } })).json() as { events: unknown[] };
  expect(events.events).toHaveLength(1);
  expect(events.events[0]).toMatchObject({ id: "t1", content: "first" });
  expect((store.db.query("SELECT raw_json FROM thought_events WHERE id = ?").get("t1") as { raw_json: string }).raw_json).toContain("private-secret");
});

test("demo seed and clear are available through the page API", async () => {
  const { base } = await setup();
  expect((await fetch(`${base}/api/demo`, { method: "POST", headers: { Origin: "null" } })).status).toBe(200);
  const sessions = await (await fetch(`${base}/api/sessions`, { headers: { Origin: "null" } })).json() as { sessions: Array<{ requestCount: number }> };
  expect(sessions.sessions[0].requestCount).toBe(2);
  expect((await fetch(`${base}/api/traces`, { method: "DELETE", headers: { Origin: "null" } })).status).toBe(200);
  expect((await (await fetch(`${base}/api/sessions`, { headers: { Origin: "null" } })).json() as { sessions: unknown[] }).sessions).toHaveLength(0);
});

test("trajectory opens at the tail and pages through equal timestamps without losing requests", async () => {
  const { base, store } = await setup();
  const ctx = { protocol: "chat", session: "long", agent: "codex" };
  const parsed = parseChatRequest({ messages: [{ role: "user", content: "hello" }] });
  const reply = parseChatResponse({ usage: { prompt_tokens: 12, completion_tokens: 3 } });
  for (let index = 1; index <= 101; index++) {
    store.begin({ id: `request-${index}`, ctx, parsed, body: {} });
    store.finish(`request-${index}`, reply, true, {});
  }
  store.db.exec("UPDATE traces SET started_at = 1000");
  const url = `${base}/api/trajectory?key=codex:long`;
  const tail = await (await fetch(url)).json();
  expect(tail.requests.map((row) => row.id)).toEqual(Array.from({ length: 50 }, (_, index) => `request-${index + 52}`));
  expect(tail.prefix).toEqual({ count: 51, input: 612, output: 153, cached: null, cacheWrite: null, reasoning: null });
  expect(tail.older).toBe("request-52");
  const page = await (await fetch(`${url}&before=${tail.older}`)).json();
  expect(page.requests.map((row) => row.id)).toEqual(Array.from({ length: 50 }, (_, index) => `request-${index + 2}`));
  expect(page.prefix.count).toBe(1);
  const first = await (await fetch(`${url}&before=${page.older}`)).json();
  expect(first.requests.map((row) => row.id)).toEqual(["request-1"]);
  expect(first.older).toBeNull();
  expect((await fetch(`${base}/api/trajectory?key=codex:another&before=request-52`)).status).toBe(409);
});
