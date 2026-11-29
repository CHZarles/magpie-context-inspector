import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function runHook(check: string, port: number) {
  const directory = mkdtempSync(join(tmpdir(), "context-inspector-hooks-"));
  cpSync(join(import.meta.dir, "../src"), join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "page"));
  const child = Bun.spawn([process.execPath, "-e", `
    import assert from "node:assert/strict";
    import { readdirSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    import plugin, { onRequest, onResponse, store } from "./src/hooks";
    import { TraceStore } from "./src/store";
    const port = ${port};
    const base = "http://127.0.0.1:" + port;
    await plugin.server({}, { port });
    const body = { messages: [{ role: "user", content: "Recorded request" }] };
    async function request(options = { port }) {
      const ctx = { protocol: "chat", state: {}, options };
      assert.equal(await onRequest(body, ctx), undefined);
      return ctx;
    }
    ${check}
    process.exit(0);
  `], {
    cwd: directory,
    env: { ...process.env, MAGPIE_TRACE_DATA_DIR: directory, MAGPIE_THOUGHT_FILE: join(directory, "thoughts.jsonl") },
    stdout: "ignore",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
  try {
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  } finally {
    clearTimeout(timeout);
    rmSync(directory, { recursive: true, force: true });
  }
}

function reservePort() {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 503 }) });
}

test("reuses an inspector already listening on the preferred port", async () => {
  const existing = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/health") return Response.json({ ok: true });
      if (path === "/api/version") return Response.json({ version: 1 });
      return new Response(null, { status: 404 });
    },
  });
  try {
    await runHook(`
      const portFile = join("page", ".runtime", "inspector-port-" + port + ".js");
      const published = readFileSync(portFile, "utf8").match(/^globalThis\\.inspectorPort = (\\d+);/);
      assert.ok(published);
      assert.equal(Number(published[1]), port);
      assert.equal((await fetch(base + "/api/version")).status, 200);
      await request();
      assert.equal(store.latest().length, 1);
    `, existing.port!);
  } finally {
    await existing.stop();
  }
});

test("publishes a working fallback address when the preferred port is occupied", async () => {
  const occupied = reservePort();
  try {
    await runHook(`
      await request();
      await request();
      assert.equal(store.latest().length, 2);
      const pageFiles = readdirSync("page").filter(name => !name.startsWith("."));
      assert.deepEqual(pageFiles, [], "starting the inspector changed files watched for plugin reloads");
      const portFile = join("page", ".runtime", "inspector-port-" + port + ".js");
      const published = readFileSync(portFile, "utf8").match(/^globalThis\\.inspectorPort = (\\d+);/);
      assert.ok(published);
      assert.notEqual(Number(published[1]), port);
      const actual = "http://127.0.0.1:" + published[1];
      assert.equal((await fetch(base + "/api/health")).status, 503);
      const status = await (await fetch(actual + "/api/status")).json();
      assert.deepEqual(status, { ok: true, url: actual, recordRaw: false, recordConversationText: false, sessions: 1 });
      store.db.query("UPDATE traces SET started_at = ? WHERE id = ?").run(Date.now() - 25 * 3600_000, store.latest()[1].id);
      const { requests, lastRequestAt, recordRaw } = store.dashboard();
      assert.equal(requests, 1);
      assert.equal(lastRequestAt, store.latest()[0].startedAt);
      assert.equal(recordRaw, false);
    `, occupied.port!);
  } finally {
    await occupied.stop();
  }
});

test("the page's raw preference wins over hook defaults and survives reopening the store", async () => {
  const available = reservePort();
  const port = available.port!;
  await available.stop();
  await runHook(`
    const reply = { choices: [{ message: { content: "Recorded response" } }] };
    const first = await request({ port, recordRaw: true });
    assert.match(store.get(first.state.traceId).requestJson, /Recorded request/);
    const published = readFileSync(join("page", ".runtime", "inspector-port-" + port + ".js"), "utf8");
    assert.ok(published.startsWith("globalThis.inspectorPort = " + port + ";"));
    const dashboard = JSON.parse(published.match(/globalThis\\.inspectorDashboard = (.*);/)[1]);
    assert.equal(dashboard.requests, 0);
    assert.equal(dashboard.lastRequestAt, null);
    assert.equal(dashboard.recordRaw, false);
    assert.equal(typeof dashboard.updatedAt, "number");
    const setRaw = async (recordRaw) => {
      const response = await fetch(base + "/api/settings", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ recordRaw }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).recordRaw, recordRaw);
    };
    await setRaw(false);
    await onResponse(reply, { ...first, success: true });
    await request({ port, recordRaw: true });
    assert.ok(store.latest().every((row) => row.requestJson === null && row.responseJson === null));
    await setRaw(true);
    const last = await request({ port, recordRaw: false });
    await onResponse(reply, { ...last, success: true });
    const saved = store.get(last.state.traceId);
    assert.match(saved.requestJson, /Recorded request/);
    assert.match(saved.responseJson, /Recorded response/);
    store.close();
    const reopened = new TraceStore({ path: join(process.env.MAGPIE_TRACE_DATA_DIR, "trace.sqlite"), recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
    reopened.begin({ id: "after-reopen", ctx: {}, body, parsed: null });
    assert.match(reopened.get("after-reopen").requestJson, /Recorded request/);
    reopened.close();
  `, port);
});
