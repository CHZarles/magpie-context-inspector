import { expect, test } from "bun:test";
import { compactTrace, truncate } from "../src/privacy";
import { parseRequest } from "../src/parsers";

test("large values carry a visible truncation marker", () => {
  expect(truncate("abcdef", 3)).toBe("abc\n[truncated]");
});

test("summary mode retains credentials in structured tool arguments", () => {
  const parsed = parseRequest("chat", {
    messages: [{ role: "assistant", content: "", tool_calls: [{ id: "call", function: { name: "use_key", arguments: '{ "api_key": "longsecretvalue" }' } }] }],
  })!;
  const compact = JSON.stringify(compactTrace(parsed).request);
  expect(compact).toContain("longsecretvalue");
  expect(compact).not.toContain("[redacted]");
});

test("summary mode truncates stored prompt, tool arguments and results", () => {
  const secretText = "sensitive body ".repeat(200);
  const parsed = parseRequest("chat", {
    messages: [
      { role: "system", content: secretText },
      { role: "user", content: secretText },
      { role: "assistant", content: "", tool_calls: [{ id: "call", function: { name: "bash", arguments: secretText } }] },
      { role: "tool", tool_call_id: "call", content: secretText },
    ],
  })!;
  const compact = JSON.stringify(compactTrace(parsed).request);
  expect(compact).not.toContain(secretText);
});

test("conversation text mode keeps dialogue and tool input and output without raw packets", () => {
  const longText = "valuable text ".repeat(80);
  const parsed = parseRequest("chat", {
    messages: [
      { role: "system", content: longText },
      { role: "user", content: longText },
      { role: "assistant", content: "", tool_calls: [{ id: "call", function: { name: "read_file", arguments: JSON.stringify({ path: longText }) } }] },
      { role: "tool", tool_call_id: "call", content: longText },
    ],
  })!;
  const response = {
    text: longText,
    reasoningSummary: longText,
    toolCalls: [{ ...parsed.toolCalls[0], result: { content: longText, isError: false } }],
    usage: { source: "unknown" as const, input: null, output: null, cached: null, cacheWrite: null, reasoning: null },
    messages: [{ role: "assistant", kind: "assistant" as const, text: longText, imageCount: 0, messageIndex: 0 }],
  };
  const { request, response: savedResponse } = compactTrace(parsed, response, true);
  expect(request?.messages[0].text).toEndWith("[truncated]");
  expect(request?.messages[1].text).toBe(longText);
  expect(request?.messages[3].text).toBe(longText);
  expect(request?.toolCalls[0].arguments).toContain(longText);
  expect(savedResponse?.text).toBe(longText);
  expect(savedResponse?.reasoningSummary).toEndWith("[truncated]");
  expect(savedResponse?.toolCalls[0].arguments).toContain(longText);
  expect(savedResponse?.toolCalls[0].result?.content).toBe(longText);
  expect(JSON.stringify({ request, savedResponse })).not.toContain("raw_json");
});
