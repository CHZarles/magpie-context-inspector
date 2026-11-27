import { expect, test } from "bun:test";
import { compactTrace, redact, truncate } from "../src/privacy";
import { parseRequest } from "../src/parsers";

test("credentials are removed recursively before storage", () => {
  expect(redact({
    Authorization: "Bearer secret",
    nested: { api_key: "secret", cookie: "secret", safe: "kept" },
    messages: [{ role: "user", content: "hello" }],
  })).toEqual({
    Authorization: "[redacted]",
    nested: { api_key: "[redacted]", cookie: "[redacted]", safe: "kept" },
    messages: [{ role: "user", content: "hello" }],
  });
});

test("large values carry a visible truncation marker", () => {
  expect(truncate("abcdef", 3)).toBe("abc\n[truncated]");
});

test("redacts secrets encoded in tool arguments without reformatting safe arguments", () => {
  const safe = '{ "code": "print(1)\\n" }';
  expect(redact([{ arguments: '{ "api_key": "longsecretvalue" }' }, { arguments: safe }])).toEqual([
    { arguments: '{"api_key":"[redacted]"}' }, { arguments: safe },
  ]);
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
