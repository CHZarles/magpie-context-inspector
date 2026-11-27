const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { once } = require("node:events");
const { chromium, webkit } = require("playwright");

test("context length and percentage, composition, diff, filtering, settings and responsive layout", async () => {
  const folder = mkdtempSync(join(tmpdir(), "context-ui-"));
  const service = spawn("bun", ["-e", `
    import { TraceStore } from './src/store.ts';
    import { createCapture } from './src/capture.ts';
    import { createInspectorServer } from './src/server.ts';
    const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
      if (new URL(request.url).pathname !== '/v1/models') return new Response(null, { status: 404 });
      return Response.json({ data: [
        { id: 'test-model', context_window: 1000, max_context_window: 2000 },
        { id: 'other-model', context_window: 200 },
        { id: 'group/example', context_window: 1000 },
        { id: 'code-model', context_window: 0 },
      ] });
    } });
    process.env.MAGPIE_ADDR = gateway.url.host;
    const store = new TraceStore({ path: process.env.UI_DATABASE, recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
    const capture = createCapture(store);
    for (const content of ['Initial instructions', 'Revised instructions']) {
      const ctx = { protocol: 'chat', session: 'context-ui', agent: 'codex', state: {} };
      await capture.onRequest({ model: 'test-model', messages: [{ role: 'system', content }, { role: 'user', content: 'Analyze the context <script>unsafe()</script>' }] }, ctx);
      capture.onResponse({ choices: [{ message: { content: 'Done' } }], usage: { prompt_tokens: 120, completion_tokens: 5 } }, { ...ctx, success: true });
      await Bun.sleep(20);
    }
    await capture.onRequest({ model: 'other-model', messages: [{ role: 'user', content: 'A different session' }] }, { protocol: 'chat', session: 'other-ui', agent: 'codex', state: {} });
    const long = (index) => store.begin({ id: 'history-' + index, ctx: { protocol: 'chat', session: 'long', agent: 'codex', query: 'Long history' }, parsed: null, body: {} });
    for (let index = 1; index <= 105; index++) long(index);
    process.stdin.on('data', () => long(106));
    store.setRaw(true);
    const tools = [{ type: 'function', function: { name: 'run_code', description: 'Execute a program in \\x60Python\\x60' } }];
    const args = '{ "description": "Print sample", "code": "print(1)\\\\n" }';
    const tool = { id: 'call_code', type: 'function', function: { name: 'run_code', arguments: args } };
    const prompt = { role: 'user', content: [{ type: 'text', text: 'Tool with attachments' }, { type: 'image_url', image_url: { url: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' } }, { type: 'file', file: { filename: 'empty.txt', size: 0 } }] };
    const toolCtx = { protocol: 'chat', session: 'tools-ui', agent: 'codex', state: {} };
    await capture.onRequest({ model: 'code-model', tools, messages: [prompt] }, toolCtx);
    capture.onResponse({ choices: [{ message: { tool_calls: [tool] } }] }, { ...toolCtx, success: true });
    await capture.onRequest({ model: 'code-model', tools, messages: [prompt, { role: 'assistant', tool_calls: [tool] }, { role: 'tool', tool_call_id: 'call_code', content: 'null' }] }, { ...toolCtx, state: {} });
    const server = createInspectorServer(store, 0, process.env.UI_PAGE_DIR);
    await server.ready;
    console.log(server.url());
  `], { cwd: resolve(__dirname, ".."), env: { ...process.env, UI_DATABASE: join(folder, "trace.sqlite") }, stdio: ["pipe", "pipe", "inherit"] });
  const ended = once(service, "exit");
  let browser;
  try {
    const base = await new Promise((resolve, reject) => {
      let output = "";
      service.stdout.on("data", (chunk) => { output += chunk; if (output.includes("\n")) resolve(output.trim()); });
      service.once("error", reject);
      service.once("exit", () => reject(new Error("UI service exited before starting")));
    });
    browser = await (process.env.BROWSER === "webkit" ? webkit : chromium).launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const requestRows = page.locator('.trajectory-row[data-kind="request"]');
    await page.goto(base);
    const windows = await (await fetch(`${base}/api/model-windows`)).json();
    assert.deepEqual(windows, { "test-model": 1000, "other-model": 200 });
    await page.locator(".session-item", { hasText: "Analyze the context" }).click();
    await requestRows.nth(1).waitFor();
    await requestRows.first().getByText("上下文 120 tokens (12%)", { exact: true }).waitFor();
    assert.match(await requestRows.first().innerText(), /输出 5 tokens/);
    assert.equal(await page.locator('.trajectory-row[data-kind="request"]').count(), 2);
    assert.equal(await page.locator('.trajectory-row[data-kind="user"]').count(), 1);
    assert.equal(await page.locator(".context-card").count(), 0);
    assert.equal(await page.locator("#overview").evaluate((node) => node.getBoundingClientRect().height), 50);
    assert.ok(await page.locator('.trajectory-row[data-kind="user"]').evaluate((node) => node.getBoundingClientRect().height <= 38));
    await page.locator('.trajectory-row[data-kind="request"]').nth(1).click();
    assert.match(await page.locator("#diff-content").innerText(), /修改 1/);
    await page.locator('.trajectory-row[data-kind="user"]').click();
    assert.match(await page.locator("#detail-body").innerText(), /<script>unsafe\(\)<\/script>/);
    assert.equal(await page.locator("#detail-body script").count(), 0);
    await page.keyboard.press("Escape");
    await page.locator("#search").fill("no matching component");
    assert.equal(await page.locator(".trajectory-row").count(), 0);
    assert.match(await page.locator("#trajectory").innerText(), /没有匹配/);
    await page.locator("#search").fill("");
    await page.locator('.trajectory-row[data-kind="request"]').first().click();
    await page.getByText("首条请求建立基线", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".overview-mark.tag-request").first().click();
    assert.match(await page.locator("#detail-title").innerText(), /请求 #1/);
    await page.keyboard.press("Escape");
    await page.locator("#show-duration").click();
    assert.ok(await page.locator(".row-time").count() > 0);
    await page.locator("#group-requests").click();
    assert.equal(await page.locator('.trajectory-row[data-kind="request"]').count(), 0);
    await page.locator("#group-requests").click();
    await page.locator(".session-item", { hasText: "A different session" }).click();
    await page.locator('.trajectory-row[data-kind="request"]', { hasText: "other-model" }).waitFor();
    assert.equal(await requestRows.count(), 1);
    await requestRows.first().getByText("上下文 ≈5 tokens (≈2.5%)", { exact: true }).waitFor();
    await page.locator(".session-item", { hasText: "Analyze the context" }).click();
    await page.locator('.trajectory-row[data-kind="request"]').nth(1).waitFor();
    await page.locator('.trajectory-row[data-kind="request"]').nth(1).click();
    if (process.env.UI_SCREENSHOT) await page.screenshot({ path: process.env.UI_SCREENSHOT });
    for (const width of [1100, 720, 420]) {
      await page.setViewportSize({ width, height: 900 });
      assert.match(await requestRows.first().innerText(), /上下文 120 tokens \(12%\)/);
      await page.locator('.trajectory-row[data-kind="request"]').first().click();
      assert.ok(await page.locator("#detail").isVisible());
      assert.ok(await page.locator(".sidebar").isVisible());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.keyboard.press("Escape");
    }
    await page.setViewportSize({ width: 1280, height: 700 });
    await page.locator(".session-item", { hasText: "Tool with attachments" }).click();
    const toolRow = page.locator('.trajectory-row[data-kind="tool"]');
    await toolRow.waitFor();
    assert.doesNotMatch(await requestRows.first().innerText(), /%/);
    await page.getByRole("button", { name: "调用", exact: true }).click();
    assert.equal(await toolRow.count(), 0);
    await page.locator("#search").fill("Print sample");
    await toolRow.waitFor();
    await page.locator("#search").fill("");
    await page.locator(".overview-mark.tag-tool").click();
    await toolRow.waitFor();
    await page.getByRole("button", { name: "代码", exact: true }).click();
    assert.equal(await page.locator(".program .code-line").count(), 2);
    assert.match(await page.locator(".program").innerText(), /print\(1\)/);
    await page.getByRole("button", { name: "换行", exact: true }).click();
    assert.ok(await page.locator(".program.wrap").count());
    await page.locator("[data-args]").click();
    assert.match(await page.locator("#detail-body pre").innerText(), /\{ "description":/);
    await page.locator("[data-args]").click();
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.copiedProgram = text; } } }));
    await page.getByRole("button", { name: "复制", exact: true }).click();
    assert.equal(await page.evaluate(() => window.copiedProgram), "print(1)\n");
    await page.getByRole("button", { name: "结果", exact: true }).click();
    assert.equal(await page.locator("[data-tree=result]").innerText(), "null");
    await page.getByRole("button", { name: "定位观察到结果的请求", exact: true }).click();
    assert.match(await page.locator("#detail-title").innerText(), /请求 #2/);
    await page.locator('[data-tab="timing"]').click();
    assert.match(await page.locator("#detail-body").innerText(), /TTFT/);
    await page.keyboard.press("Escape");
    await page.locator('.trajectory-row[data-kind="user"]').click();
    assert.match(await page.locator("#detail-body").innerText(), /empty.txt/);
    assert.match(await page.locator("#detail-body").innerText(), /0 B/);
    await page.locator("[data-lightbox]").click();
    assert.ok(await page.locator("#lightbox").isVisible());
    await page.getByRole("button", { name: "关闭图片" }).click();
    await page.locator("#close-detail").click();
    await page.locator("[data-mode=sequence]").click();
    const track = await page.locator("#overview-track").boundingBox();
    await page.locator(".overview-mark.tag-tool").hover();
    await page.locator("#overview-tooltip").waitFor();
    assert.match(await page.locator("#overview-tooltip").innerText(), /run_code/);
    await page.mouse.move(track.x + 2, track.y + 4);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width / 4, track.y + 4, { steps: 5 });
    await page.mouse.up();
    await page.locator("#clear-focus").waitFor();
    assert.ok(await page.locator('.trajectory-row[data-kind="request"]').count() < 2);
    await page.mouse.click(track.x + 10, track.y + 4, { button: "right" });
    await page.locator("#clear-focus").waitFor({ state: "hidden" });
    const markCount = await page.locator(".overview-mark").count();
    await page.mouse.move(track.x + 8, track.y + 4);
    for (let count = 0; count < 5; count++) await page.mouse.wheel(0, -120);
    await page.waitForFunction((count) => document.querySelectorAll(".overview-mark").length < count, markCount);
    await page.locator("[data-mode=actual]").click();
    assert.equal(await page.locator("[data-mode=actual]").getAttribute("aria-pressed"), "true");

    await page.locator(".session-item", { hasText: "Long history" }).click();
    const lastHistoricalRequest = page.locator('.trajectory-row[data-event="history-105:request:0"]');
    await lastHistoricalRequest.waitFor();
    assert.match(await lastHistoricalRequest.innerText(), /上下文 未知/);
    assert.equal(await page.locator("#session-meta").innerText(), "50 / 105 请求 · long");
    assert.ok(await page.locator(".trajectory-row").count() < 50);
    await page.locator("#ledger").evaluate((node) => { node.scrollTop = 0; });
    await page.locator('.trajectory-row[data-event="history-56:request:0"]').waitFor();
    await page.locator("#load-older").click();
    await page.waitForFunction(() => document.getElementById("session-meta").textContent.startsWith("100 / 105"));
    assert.equal(await page.locator('.trajectory-row[data-event="history-56:request:0"]').isVisible(), true);
    assert.equal(await page.locator("#follow-tail").getAttribute("aria-pressed"), "false");
    service.stdin.write("append\n");
    await page.waitForFunction(() => document.getElementById("session-meta").textContent.startsWith("101 / 106"));
    assert.equal(await page.locator('.trajectory-row[data-event="history-106:request:0"]').count(), 0);
    await page.locator("#follow-tail").click();
    await page.locator('.trajectory-row[data-event="history-106:request:0"]').waitFor();

    await page.locator(".settings > summary").click();
    for (const checked of [false, true, false]) {
      await page.locator("#raw").setChecked(checked);
      await page.waitForFunction(() => !document.getElementById("raw").disabled);
      assert.equal((await (await fetch(`${base}/api/status`)).json()).recordRaw, checked);
    }
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("#clear").click();
    await page.locator("#empty:not(.hidden)").waitFor();
    assert.equal(await page.locator(".trajectory-row").count(), 0);
    assert.deepEqual(errors, []);
    let launchSupported = true;
    let addressAvailable = true;
    await page.route("**/_magpie/bridge.js", (route) => route.fulfill({ contentType: "text/javascript", body: `window.magpie = { ready: Promise.resolve({ lang: "zh-CN" }), options: { get: async () => ({ port: 3488 }) }, openLocalService: ${launchSupported ? "async (port) => { window.openedPort = port; }" : "undefined"} };` }));
    await page.route(/\/inspector-port-3488\.js\?/, (route) => addressAvailable ? route.fulfill({ contentType: "text/javascript", body: `globalThis.inspectorPort = 49378; globalThis.inspectorDashboard = ${JSON.stringify({ requests: 41, lastRequestAt: Date.now(), recordRaw: false, updatedAt: Date.now() })};` }) : route.fulfill({ status: 404 }));
    await page.goto(`${base}/plugin.html`);
    await page.waitForFunction(() => !document.getElementById("copy-address").disabled);
    assert.equal(await page.locator("#inspector-address").inputValue(), "http://127.0.0.1:49378");
    assert.equal(await page.locator("#entry-requests").textContent(), "41");
    assert.equal(await page.locator("#entry-storage").textContent(), "仅保存摘要");
    assert.notEqual(await page.locator("#entry-last-request").textContent(), "—");
    await page.locator("#open-inspector").click();
    assert.equal(await page.evaluate(() => window.openedPort), 49378);
    for (const width of [1100, 720, 420, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await page.locator("#copy-address").isVisible());
    }
    await page.setViewportSize({ width: 1100, height: 530 });
    if (process.env.UI_SCREENSHOT) await page.screenshot({ path: process.env.UI_SCREENSHOT.replace(/\.png$/, "-entry.png") });
    launchSupported = false;
    addressAvailable = false;
    await page.reload();
    await page.locator("#retry-address").waitFor();
    assert.equal(await page.locator("#entry-requests").textContent(), "—");
    addressAvailable = true;
    await page.locator("#retry-address").click();
    await page.waitForFunction(() => !document.getElementById("copy-address").disabled);
    assert.equal(await page.locator("#open-inspector").isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    service.kill("SIGTERM");
    await ended;
    rmSync(folder, { recursive: true, force: true });
  }
});
