import { homedir } from "node:os";
import { join } from "node:path";
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createCapture } from "./capture";
import { normalizePort, storeOptions, TraceStore } from "./store";
import { createInspectorServer } from "./server";
import type { HookContext } from "./types";
import { startThoughtCollector } from "./thoughts";

const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const dataDir = process.env.MAGPIE_TRACE_DATA_DIR || join(configHome, "magpie", "plugins", "context-inspector");
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const store = new TraceStore(storeOptions({
  path: join(dataDir, "trace.sqlite"),
  recordRaw: false,
  retentionDays: 14,
  maxDatabaseMB: 512,
}));
const capture = createCapture(store);

function serviceLog(message: string): void {
  try {
    appendFileSync(join(dataDir, "service.log"), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch {}
}

async function listen(port: number) {
  const service = createInspectorServer(store, port);
  await service.ready;
  return service;
}

async function startService(port: number, portFile?: string): Promise<void> {
  try {
    if (portFile) rmSync(portFile, { force: true });
    const service = await listen(port).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") throw error;
      return listen(0);
    });
    if (service.port() !== port) serviceLog(`Port ${port} is occupied. Listening at ${service.url()}`);
    if (!portFile) {
      console.log(service.url());
      return;
    }
    const publish = () => {
      const temporary = `${portFile}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, `globalThis.inspectorPort = ${service.port()};\nglobalThis.inspectorDashboard = ${JSON.stringify(store.dashboard())};\n`, { mode: 0o600 });
        renameSync(temporary, portFile);
      } catch (error) {
        serviceLog(`Dashboard snapshot: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    publish();
    setInterval(publish, 15_000).unref();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    serviceLog(`Port ${port}: ${message}`);
    if (!portFile) {
      console.error(message);
      process.exitCode = 1;
    }
  }
}

const thoughtPath = process.env.MAGPIE_THOUGHT_FILE || join(dataDir, "thoughts.jsonl");
let thoughtCollector: ReturnType<typeof startThoughtCollector> | undefined;

export default {
  async server(_input: unknown, options?: HookContext["options"]) {
    const port = normalizePort(options?.port) ?? 3478;
    await startService(port, join(import.meta.dir, "../page", `inspector-port-${port}.js`));
    return {};
  },
};

export async function onRequest(body: unknown, ctx: HookContext): Promise<undefined> {
  thoughtCollector ??= startThoughtCollector(store, thoughtPath);
  return capture.onRequest(body, ctx);
}

if (import.meta.main) {
  await startService(normalizePort(process.env.MAGPIE_TRACE_PORT) ?? 3478);
}

export async function onResponse(reply: unknown, ctx: HookContext): Promise<void> {
  capture.onResponse(reply, ctx);
}

export { store };
export { thoughtCollector };
