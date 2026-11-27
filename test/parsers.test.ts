import { describe, expect, test } from "bun:test";
import { parseRequest, parseResponse } from "../src/parsers";

const chatRequest = {
  model: "gpt-5",
  stream: true,
  messages: [
    { role: "system", content: "Be precise." },
    { role: "user", content: "Read README.md" },
    { role: "assistant", content: null, tool_calls: [{
      id: "call_1",
      type: "function",
      function: { name: "mcp__files__read", arguments: '{"path":"README.md"}' },
    }] },
    { role: "tool", tool_call_id: "call_1", name: "mcp__files__read", content: "# Magpie" },
    { role: "assistant", content: "The project is Magpie." },
  ],
  tools: [{ type: "function", function: { name: "mcp__files__read", parameters: { type: "object" } } }],
};

describe("Chat Completions", () => {
  test("parses context and pairs MCP calls with results", () => {
    const parsed = parseRequest("chat", chatRequest)!;
    expect(parsed.kind).toBe("conversation");
    expect(parsed.system[0].text).toBe("Be precise.");
    expect(parsed.tools[0].type).toBe("mcp_tools");
    expect(parsed.toolCalls[0]).toMatchObject({ kind: "mcp", server: "files", id: "call_1" });
    expect(parsed.toolCalls[0].result?.content).toBe("# Magpie");
    expect(parsed.messages.at(-1)?.text).toBe("The project is Magpie.");
  });

  test("recognizes only a trailing tool result as a follow-up", () => {
    const parsed = parseRequest("chat", {
      ...chatRequest,
      messages: chatRequest.messages.slice(0, 4),
    })!;
    expect(parsed.kind).toBe("tool_followup");
    expect(parsed.kindEvidence).toBe("inferred");
  });

  test("does not infer auxiliary requests from a model name", () => {
    const parsed = parseRequest("chat", {
      model: "gpt-5-mini",
      messages: [{ role: "user", content: "Say hi" }],
    })!;
    expect(parsed.kind).toBe("pure_prompt");
  });

  test("uses only the client subagent marker", () => {
    const parsed = parseRequest("chat", chatRequest, { kind: "subagent" })!;
    expect(parsed.kind).toBe("subagent");
    expect(parsed.kindEvidence).toBe("confirmed");
    expect(parseRequest("chat", chatRequest, { kind: "" })!.kind).toBe("conversation");
  });

  test("parses streamed-consolidated and whole replies", () => {
    for (const body of [
      {
        id: "chatcmpl-1",
        choices: [{ finish_reason: "tool_calls", message: {
          content: null,
          tool_calls: [{ id: "call_2", function: { name: "bash", arguments: '{"command":"pwd"}' } }],
        } }],
        usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } },
      },
      {
        id: "chatcmpl-1",
        choices: [{ finish_reason: "stop", message: { content: "Done." } }],
      },
    ]) {
      const parsed = parseResponse("chat", body)!;
      expect(parsed.providerRequestId).toBe("chatcmpl-1");
      expect(parsed.toolCalls.length + Number(parsed.text === "Done.")).toBe(1);
    }
    expect(parseResponse("chat", {
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } },
    })!.usage).toMatchObject({ input: 20, output: 5, cached: 8, source: "response" });
  });

  test("marks missing usage unknown", () => {
    expect(parseResponse("chat", { choices: [{ message: { content: "ok" } }] })!.usage.source).toBe("unknown");
  });
});

describe("Responses", () => {
  test("parses instructions, namespaces, images and function output", () => {
    const parsed = parseRequest("responses", {
      model: "gpt-5",
      instructions: "Use tools carefully.",
      tools: [{ type: "namespace", name: "mcp__files", tools: [
        { type: "function", name: "read", parameters: { type: "object" } },
      ] }],
      input: [
        { role: "user", content: [
          { type: "input_text", text: "Inspect this" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        ] },
        { type: "function_call", call_id: "fc_1", name: "mcp__files__read", arguments: '{"path":"a"}' },
        { type: "function_call_output", call_id: "fc_1", output: "file text" },
      ],
    })!;
    expect(parsed.kind).toBe("tool_followup");
    expect(parsed.system[0].text).toBe("Use tools carefully.");
    expect(parsed.tools[0].name).toBe("mcp__files__read");
    expect(parsed.messages[0].imageCount).toBe(1);
    expect(parsed.toolCalls[0].result?.content).toBe("file text");
  });

  test("keeps reasoning summaries separate from visible text", () => {
    const response = parseResponse("responses", {
      id: "resp_1",
      status: "completed",
      output: [
        { type: "reasoning", summary: [{ type: "summary_text", text: "Checked the file." }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
        { type: "function_call", call_id: "fc_2", name: "bash", arguments: "{}" },
      ],
      usage: { input_tokens: 10, output_tokens: 4, input_tokens_details: { cached_tokens: 3 } },
    })!;
    expect(response.text).toBe("Done.");
    expect(response.reasoningSummary).toBe("Checked the file.");
    expect(response.toolCalls[0].id).toBe("fc_2");
    expect(response.usage.cached).toBe(3);
  });

  test("recognizes compaction only from an explicit item", () => {
    expect(parseRequest("responses", {
      model: "gpt-5",
      input: [{ type: "compaction", encrypted_content: "sealed" }],
    })!.kind).toBe("compaction");
    expect(parseRequest("responses", {
      model: "gpt-5",
      input: [{ role: "user", content: "A much shorter conversation" }],
    })!.kind).toBe("pure_prompt");
  });
});

test("unsupported protocols are not guessed", () => {
  expect(parseRequest("anthropic", {})).toBeNull();
  expect(parseResponse("gemini", {})).toBeNull();
});

test("attachment-only output keeps ordered metadata without storing image URLs in the projection", () => {
  const result = parseResponse("responses", { output: [
    { type: "reasoning", summary: [] },
    { type: "message", content: [
      { type: "output_image", image_url: "https://example.invalid/private-image" },
      { type: "output_file", filename: "empty.txt", size: 0 },
    ] },
  ] });
  expect(result?.messages).toMatchObject([{ messageIndex: 1, imageCount: 1, attachments: [
    { kind: "image", index: 0 }, { kind: "file", index: 1, name: "empty.txt", bytes: 0 },
  ] }]);
  expect(JSON.stringify(result)).not.toContain("example.invalid");
});


test("system and developer instructions appear once in context composition for both protocols", () => {
  const messages = [
    { role: "system", content: "System instruction" },
    { role: "developer", content: "Developer instruction" },
    { role: "user", content: "Analyze context" },
  ];
  for (const protocol of ["chat", "responses"] as const) {
    const parsed = parseRequest(protocol, protocol === "chat" ? { messages } : { input: messages })!;
    expect(parsed.components.map((item) => item.text)).toEqual(messages.map((item) => item.content));
    expect(parsed.components.filter((item) => item.type === "system")).toHaveLength(2);
    expect(parsed.components.filter((item) => item.type === "messages")).toHaveLength(0);
  }
});
