import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceStore } from "../src/store";
import { createCapture } from "../src/capture";
import type { HookContext } from "../src/types";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0)) run();
});

function setup() {
  const folder = mkdtempSync(join(tmpdir(), "magpie-capture-test-"));
  const store = new TraceStore({ path: join(folder, "trace.sqlite"), recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
  cleanup.push(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  return { store, capture: createCapture(store) };
}

test("hook never changes the request and keeps a pending record when response delivery is lost", async () => {
  const { store, capture } = setup();
  const body = { model: "gpt-5", messages: [{ role: "user", content: "hello" }] };
  const ctx: HookContext = { protocol: "chat", session: "s1", agent: "codex", state: {} };
  expect(await capture.onRequest(body, ctx)).toBeUndefined();
  expect(body).toEqual({ model: "gpt-5", messages: [{ role: "user", content: "hello" }] });
  expect(store.latest()[0]).toMatchObject({ status: "pending", sessionKey: "codex:s1" });
  expect(typeof ctx.state?.traceId).toBe("string");
});

test("response loss is harmless and failed responses update the same record", async () => {
  const { store, capture } = setup();
  const ctx: HookContext = { protocol: "responses", session: "s1", state: {} };
  await capture.onRequest({ model: "gpt-5", input: "hello" }, ctx);
  expect(() => capture.onResponse(null, { ...ctx, success: false })).not.toThrow();
  expect(store.latest()[0]).toMatchObject({ status: "error", success: 0 });
  expect(store.latest()).toHaveLength(1);
});

test("unsupported and no-session requests fail open", async () => {
  const { store, capture } = setup();
  const body = { model: "claude", messages: [] };
  expect(await capture.onRequest(body, { protocol: "anthropic", state: {} })).toBeUndefined();
  expect(store.latest()).toHaveLength(0);
  await capture.onRequest({ model: "gpt-5", messages: [{ role: "user", content: "hello" }] }, { protocol: "chat", agent: "other", state: {} });
  expect(store.latest()[0].sessionKey).toBe("unbound:other");
});

test("closed stores never escape an exception into the gateway", async () => {
  const { store, capture } = setup();
  store.close();
  await expect(capture.onRequest({ messages: [] }, { protocol: "chat", state: {} })).resolves.toBeUndefined();
  expect(() => capture.onResponse({}, { protocol: "chat", success: true, state: { traceId: "none" } })).not.toThrow();
});

test("the first request stores an identified baseline diff", async () => {
  const { store, capture } = setup();
  const ctx: HookContext = { protocol: "chat", session: "s1", state: {} };
  await capture.onRequest({ messages: [{ role: "user", content: "hello" }] }, ctx);
  await Bun.sleep(20);
  const row = store.latest()[0];
  expect(store.diff(row.id)).toMatchObject({ traceId: row.id, baselineTraceId: null });
});

test("applies validated hook options without depending on response delivery", async () => {
  const { store, capture } = setup();
  await capture.onRequest({ messages: [{ role: "user", content: "hello" }] }, {
    protocol: "chat", state: {}, options: { recordRaw: true, retentionDays: 3, maxDatabaseMB: 32, port: 3478 },
  });
  expect(store.recordRaw()).toBe(true);
  expect(store.latest()[0].requestJson).toContain("hello");
});

test("raw capture preserves credential values in requests and responses", async () => {
  const { store, capture } = setup();
  store.setRaw(true);
  const ctx: HookContext = { protocol: "chat", session: "s1", state: {} };
  await capture.onRequest({
    model: "gpt-5", authorization: "Bearer request-secret", messages: [{ role: "user", content: "hello" }],
  }, ctx);
  expect(store.latest()[0].requestJson).toContain("Bearer request-secret");
  capture.onResponse({ choices: [{ message: { content: "done" } }], access_token: "response-secret" }, { ...ctx, success: true });
  expect(store.latest()[0].responseJson).toContain("response-secret");
});
