import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { TraceStore } from "../src/store";
import { parseRequest } from "../src/parsers";

const stores: TraceStore[] = [];
const folders: string[] = [];

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), "magpie-trace-test-"));
  folders.push(folder);
  const store = new TraceStore({
    path: join(folder, "trace.sqlite"), recordRaw: false, retentionDays: 14, maxDatabaseMB: 64,
  });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("TraceStore", () => {
  test("persists a pending request before a response exists", () => {
    const store = fixture();
    const parsed = parseRequest("chat", { model: "gpt-5", messages: [{ role: "user", content: "hello" }] });
    store.begin({ id: "trace-1", ctx: { session: "s1", agent: "codex", protocol: "chat" }, parsed, body: { secret: "not stored" } });
    const row = store.get("trace-1")!;
    expect(row.status).toBe("pending");
    expect(row.sessionKey).toBe("codex:s1");
    expect(row.requestJson).toBeNull();
    expect(statSync(store.db.filename).mode & 0o777).toBe(0o600);
    expect((store.db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
  });

  test("keeps requests after restart and marks abandoned ones interrupted", () => {
    const folder = mkdtempSync(join(tmpdir(), "magpie-trace-restart-"));
    folders.push(folder);
    const path = join(folder, "trace.sqlite");
    const first = new TraceStore({ path, recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
    first.begin({ id: "trace-1", ctx: { session: "s1", protocol: "chat" }, parsed: parseRequest("chat", { messages: [] }), body: {} });
    first.close();
    const second = new TraceStore({ path, recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
    stores.push(second);
    expect(second.get("trace-1")!.status).toBe("interrupted");
    expect(second.sessions()[0].requestCount).toBe(1);
  });

  test("deduplicates explicit thought ids and keeps unassociated events", () => {
    const store = fixture();
    expect(store.addThought({ id: "thought-1", source: "collector", content: "one" })).toBe("inserted");
    expect(store.addThought({ id: "thought-1", source: "collector", content: "changed" })).toBe("duplicate");
    expect(store.thoughts(null)[0]).toMatchObject({ id: "thought-1", content: "one", associationMethod: "unassociated" });
  });

  test("clear removes traces and thought events", () => {
    const store = fixture();
    store.begin({ id: "trace-1", ctx: {}, parsed: null, body: {} });
    store.addThought({ id: "thought-1", source: "collector" });
    store.clear();
    expect(store.latest()).toHaveLength(0);
    expect(store.thoughts(null)).toHaveLength(0);
  });

  test("persists the raw-body preference and can erase existing bodies", () => {
    const folder = mkdtempSync(join(tmpdir(), "magpie-trace-raw-"));
    folders.push(folder);
    const path = join(folder, "trace.sqlite");
    const options = { path, recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 };
    const first = new TraceStore(options);
    first.setRaw(true);
    const original = "start ".repeat(500) + "raw body tail marker";
    first.begin({ id: "trace-1", ctx: {}, parsed: parseRequest("chat", { messages: [{ role: "user", content: original }] }), body: { value: "stored" } });
    expect(first.get("trace-1")!.requestJson).toContain("stored");
    expect(first.get("trace-1")!.parsedRequestJson).toContain("raw body tail marker");
    first.close();
    const second = new TraceStore(options);
    stores.push(second);
    expect(second.recordRaw()).toBe(true);
    second.setRaw(false);
    expect(second.get("trace-1")!.requestJson).toBeNull();
    expect(second.get("trace-1")!.parsedRequestJson).not.toContain("raw body tail marker");
    expect(second.recordRaw()).toBe(false);
  });

  test("does not attach mismatched thought ids to a session", () => {
    const store = fixture();
    store.begin({ id: "trace-1", ctx: { session: "s1", agent: "codex", protocol: "chat" }, parsed: parseRequest("chat", { messages: [] }), body: {} });
    store.addThought({ id: "thought-1", session_id: "s1", trace_id: "trace-2", content: "wrong" });
    expect(store.thoughts("codex:s1")).toHaveLength(0);
    expect(store.thoughts(null)[0]).toMatchObject({ traceId: null, associationMethod: "mismatch", confidence: 0 });
  });
});

test("SQLite is available without native build dependencies", () => {
  const db = new Database(":memory:");
  expect((db.query("SELECT sqlite_version() AS version").get() as { version: string }).version).toMatch(/^3\./);
  db.close();
});
