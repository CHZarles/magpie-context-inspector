import { expect, test } from "bun:test";
import { contextDiff } from "../src/diff";
import { component } from "../src/parsers/common";

test("first request establishes the baseline", () => {
  const diff = contextDiff([component("system", "prompt", "one")]);
  expect(diff.baselineTraceId).toBeNull();
  expect(diff.added).toHaveLength(1);
  expect(diff.unchanged).toBe(0);
});

test("identical components are unchanged", () => {
  const before = [component("system", "prompt", "one"), component("tool", "bash", { name: "bash" })];
  const diff = contextDiff(before, before);
  expect(diff.unchanged).toBe(2);
  expect(diff.systemHashChanged).toBe(false);
  expect(diff.toolHashChanged).toBe(false);
});

test("reports added, removed and changed tools independently", () => {
  const before = [
    component("tool", "keep", { name: "keep" }),
    component("tool", "change", { name: "change", description: "old" }),
    component("mcp_tools", "mcp__old__read", { name: "read" }),
  ];
  const after = [
    component("tool", "keep", { name: "keep" }),
    component("tool", "change", { name: "change", description: "new" }),
    component("mcp_tools", "mcp__new__read", { name: "read" }),
  ];
  const diff = contextDiff(after, before);
  expect(diff.added.map((item) => item.name)).toEqual(["mcp__new__read"]);
  expect(diff.removed.map((item) => item.name)).toEqual(["mcp__old__read"]);
  expect(diff.changed.map((item) => item.name)).toEqual(["change"]);
  expect(diff.toolHashChanged).toBe(true);
});
