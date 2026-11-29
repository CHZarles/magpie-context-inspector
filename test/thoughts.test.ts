import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceStore } from "../src/store";
import { appendThought, startThoughtCollector } from "../src/thoughts";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0)) run(); });

test("JSONL collector preserves credentials in events", async () => {
  const folder = mkdtempSync(join(tmpdir(), "magpie-thoughts-test-"));
  const path = join(folder, "thoughts.jsonl");
  const store = new TraceStore({ path: join(folder, "trace.sqlite"), recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
  const collector = startThoughtCollector(store, path);
  cleanup.push(() => { collector.close(); store.close(); rmSync(folder, { recursive: true, force: true }); });
  appendThought(path, { id: "thought-1", source: "collector", content: "one", authorization: "secret" });
  await Bun.sleep(100);
  expect(store.thoughts(null)).toHaveLength(1);
  expect(store.thoughts(null)[0]).toMatchObject({ id: "thought-1", associationMethod: "unassociated" });
  expect(readFileSync(path, "utf8")).toContain("secret");
  expect((store.db.query("SELECT raw_json FROM thought_events WHERE id = ?").get("thought-1") as { raw_json: string }).raw_json).toContain("secret");
  appendThought(path, { id: "thought-1", source: "collector", content: "changed" });
  await Bun.sleep(100);
  expect(store.thoughts(null)).toHaveLength(1);
  expect(store.thoughts(null)[0].content).toBe("one");
});

test("JSONL collector keeps a partial line until the append completes", async () => {
  const folder = mkdtempSync(join(tmpdir(), "magpie-thoughts-partial-"));
  const path = join(folder, "thoughts.jsonl");
  const store = new TraceStore({ path: join(folder, "trace.sqlite"), recordRaw: false, retentionDays: 14, maxDatabaseMB: 64 });
  const collector = startThoughtCollector(store, path);
  cleanup.push(() => { collector.close(); store.close(); rmSync(folder, { recursive: true, force: true }); });
  appendFileSync(path, '{"id":"partial","source":"collector",');
  await Bun.sleep(100);
  expect(store.thoughts(null)).toHaveLength(0);
  appendFileSync(path, '"content":"complete"}\n');
  await Bun.sleep(100);
  expect(store.thoughts(null)).toHaveLength(1);
  expect(store.thoughts(null)[0]).toMatchObject({ id: "partial", content: "complete" });
});
