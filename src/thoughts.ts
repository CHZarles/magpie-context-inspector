import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync, watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import { redact } from "./privacy";
import type { TraceStore } from "./store";

export interface ThoughtCollector {
  close: () => void;
}

export function startThoughtCollector(store: TraceStore, path: string): ThoughtCollector {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) closeSync(openSync(path, "a", 0o600));
  let offset = existsSync(path) ? statSync(path).size : 0;
  let carry = "";
  let decoder = new TextDecoder();
  const consume = () => {
    if (!existsSync(path)) return;
    const size = statSync(path).size;
    if (size < offset) {
      offset = 0;
      carry = "";
      decoder = new TextDecoder();
    }
    if (size === offset) return;
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(size - offset);
      let position = 0;
      while (position < buffer.length) {
        const count = readSync(fd, buffer, position, buffer.length - position, offset + position);
        if (count === 0) break;
        position += count;
      }
      offset += position;
      carry += decoder.decode(buffer.subarray(0, position), { stream: true });
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try { store.addThought(redact(JSON.parse(line)) as Record<string, unknown>); } catch {}
      }
    } finally {
      closeSync(fd);
    }
  };
  consume();
  const watcher: FSWatcher = watch(path, { persistent: false }, consume);
  watcher.on("error", () => {});
  return { close: () => watcher.close() };
}

export function thoughtExample(): string {
  return JSON.stringify({
    id: "thought-001",
    source: "external-collector",
    event_type: "thought",
    sequence: 1,
    content: "Independent collector event",
  });
}

export function appendThought(path: string, event: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify(redact(event))}\n`, { mode: 0o600 });
}
