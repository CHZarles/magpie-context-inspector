import { expect, test } from "bun:test";
import { projectTrajectory, componentsOf, componentDelta } from "../page/trajectory.js";
import { parseRequest } from "../src/parsers";
import { codeProgram } from "../page/inspector.js";
import { deriveTimeline, focusIndexes } from "../page/overview.js";

const user = { role: "user", content: "Read README.md" };
const system = { role: "system", content: "Be precise." };
const call = { id: "call_read", type: "function", function: { name: "mcp__files__read", arguments: '{"path":"README.md"}' } };
function request(id: string, messages: unknown[], response: unknown = null) {
  return { id, startedAt: 1000, request: parseRequest("chat", { messages }), response };
}

test("repeated history, system instructions and tool calls occupy one event each", () => {
  const first = request("r1", [system, user], { text: "", toolCalls: [{ id: call.id, name: call.function.name, arguments: call.function.arguments }] });
  const second = request("r2", [system, user, { role: "assistant", tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: "# Project" }], { text: "Done", toolCalls: [] });
  const third = request("r3", [system, user, { role: "assistant", tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: "# Project" }, { role: "assistant", content: "Done" }, { role: "user", content: "Continue" }]);
  const events = projectTrajectory([first, second, third]);
  expect(events.filter((event) => event.kind === "user").map((event) => event.text)).toEqual(["Read README.md", "Continue"]);
  expect(events.filter((event) => event.kind === "tool")).toHaveLength(1);
  expect(events.find((event) => event.kind === "tool")?.call.result.content).toBe("# Project");
  expect(events.filter((event) => event.kind === "assistant")).toHaveLength(1);
  expect(events.filter((event) => event.kind === "context")).toHaveLength(1);
});

test("prompt updates do not repeat the user prompt or imply a history replacement", () => {
  const events = projectTrajectory([request("r1", [system, user]), request("r2", [{ ...system, content: "New instruction" }, user])]);
  expect(events.filter((event) => event.kind === "user")).toHaveLength(1);
  expect(events.filter((event) => event.kind === "context").map((event) => event.text)).toEqual(["初始指令与工具 · 1 项", "指令与工具更新 · 新增 0、修改 1、移除 0"]);
});

test("a genuinely repeated user message is retained when appended to history", () => {
  const events = projectTrajectory([request("r1", [user]), request("r2", [user, { role: "assistant", content: "Done" }, user])]);
  expect(events.filter((event) => event.kind === "user")).toHaveLength(2);
});

test("legacy double-counted system components are hidden without rewriting saved data", () => {
  const system = { type: "system", name: "client_system", hash: "same", estimatedTokens: 12 };
  const duplicate = { ...system, type: "messages", name: "system_0" };
  const current = { request: { components: [system, duplicate] } };
  expect(componentsOf(current)).toEqual([system]);
  expect(current.request.components).toHaveLength(2);
  expect(componentDelta(componentsOf(current), componentsOf(current))).toEqual({ added: [], changed: [], removed: [] });
});

test("multiple system instructions have separate identities in both protocols", () => {
  const messages = [system, { role: "developer", content: "Use tools" }, user];
  for (const protocol of ["chat", "responses"] as const) {
    const before = parseRequest(protocol, protocol === "chat" ? { messages } : { input: messages })!;
    const updated = [{ ...system, content: "Updated" }, ...messages.slice(1)];
    const after = parseRequest(protocol, protocol === "chat" ? { messages: updated } : { input: updated })!;
    const delta = componentDelta(after.components, before.components);
    expect(delta.changed).toHaveLength(1);
    expect(delta.added).toHaveLength(0);
    expect(delta.removed).toHaveLength(0);
  }
});

test("history replacement is reported without claiming compaction", () => {
  const events = projectTrajectory([request("r1", [user]), request("r2", [{ role: "user", content: "Short summary" }])]);
  expect(events.filter((event) => event.text.includes("历史上下文已替换"))).toHaveLength(1);
  expect(events.some((event) => event.text.includes("compaction"))).toBe(false);
});


test("later event ids stay stable when an earlier response arrives", () => {
  const first = request("r1", [user]);
  const second = request("r2", [user, { role: "user", content: "Continue" }]);
  const before = projectTrajectory([first, second]).filter((event) => event.traceId === "r2").map((event) => event.id);
  const after = projectTrajectory([{ ...first, response: { text: "Response arrived", toolCalls: [] } }, second]).filter((event) => event.traceId === "r2").map((event) => event.id);
  expect(after).toEqual(before);
});

test("an explicit compaction item is shown once", () => {
  const parsed = parseRequest("responses", { input: [{ type: "compaction", encrypted_content: "opaque" }] });
  const events = projectTrajectory([{ id: "r1", startedAt: 1000, request: parsed }, { id: "r2", startedAt: 1000, request: parsed }]);
  expect(events.filter((event) => event.kind === "compaction")).toHaveLength(1);
  expect(events.find((event) => event.kind === "turn")?.text).toBe("轮次之间");
});

test("Responses deltas keep tool results on the original call and usage includes the unloaded prefix", () => {
  const first = { id: "r1", startedAt: 100, endedAt: 200, request: parseRequest("responses", { input: "Read README" }), usage: { input: 8 }, response: { toolCalls: [{ id: "call_1", name: "read", arguments: "{}" }] } };
  const next = { id: "r2", startedAt: 900, request: parseRequest("responses", { previous_response_id: "resp_1", input: [{ type: "function_call_output", call_id: "call_1", output: "README content" }] }), usage: { input: 4 } };
  const events = projectTrajectory([first, next], { count: 5, input: 50 });
  expect(events.filter((event) => event.kind === "turn")).toHaveLength(1);
  expect(events.some((event) => event.text.includes("历史上下文已替换"))).toBe(false);
  expect(events.find((event) => event.kind === "tool")).toMatchObject({ traceId: "r1", startedAt: 200, resultTraceId: "r2", resultObservedAt: 900, call: { result: { content: "README content" } } });
  expect(events.filter((event) => event.kind === "request").map(({ requestNumber, totals }) => [requestNumber, totals.input])).toEqual([[6, 58], [7, 62]]);
});

test("timelines preserve exact overlaps, collapse idle gaps, and leave pending records as points", () => {
  const events = [
    { id: "first", startedAt: 100, durationMs: 50, kind: "request" },
    { id: "tool", startedAt: 149, kind: "tool" },
    { id: "pending", startedAt: 500, kind: "request" },
    { id: "missing", kind: "assistant" },
  ];
  const actual = deriveTimeline(events, "actual");
  expect(actual.spans.map(({ start, end }) => [start, end])).toEqual([[100, 150], [149, 149], [500, 500]]);
  expect([...focusIndexes(actual.spans, { start: 149, end: 149 })!]).toEqual(["first", "tool"]);
  expect(deriveTimeline(events, "duration").spans.at(-1)?.start).toBe(150);
  expect(deriveTimeline(events, "time").spans[0].end).toBe(100);
  expect(deriveTimeline(events, "sequence").spans).toHaveLength(4);
});

test("program inspection preserves exact whitespace and only uses the recorded language hints", () => {
  const source = "def greet():\n    return 'hi'\n";
  const raw = `{ "description" : "Greet", "code" : ${JSON.stringify(source)} }`;
  const call = { name: "run_code", arguments: raw };
  expect(codeProgram({ call, schema: JSON.stringify({ function: { description: "Execute a program in `Python`" } }) })).toEqual({ source, raw, description: "Greet", language: "python" });
  expect(codeProgram({ call, schema: JSON.stringify({ description: "Execute a program in `Ruby`", parameters: { properties: { code: { description: "Python" } } } }) })?.language).toBeNull();
});
