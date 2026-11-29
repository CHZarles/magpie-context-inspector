import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

async function existingInspector(port: number): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(500);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal });
    if (!health.ok || !(await health.json()).ok) return false;
    const version = await fetch(`http://127.0.0.1:${port}/api/version`, { signal });
    return version.ok && (await version.json()).version === 1;
  } catch {
    return false;
  }
}

async function startService(port: number, portFile?: string): Promise<void> {
  try {
    if (portFile) {
      mkdirSync(dirname(portFile), { recursive: true, mode: 0o700 });
      rmSync(portFile, { force: true });
    }
    let service: Awaited<ReturnType<typeof listen>> | undefined;
    try {
      service = await listen(port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      if (await existingInspector(port)) serviceLog(`Reusing the inspector already listening at http://127.0.0.1:${port}`);
      else service = await listen(0);
    }
    const servicePort = service?.port() ?? port;
    const serviceURL = service?.url() ?? `http://127.0.0.1:${port}`;
    if (servicePort !== port) serviceLog(`Port ${port} is occupied. Listening at ${serviceURL}`);
    if (!portFile) {
      console.log(serviceURL);
      return;
    }
    const publish = () => {
      const temporary = `${portFile}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, `globalThis.inspectorPort = ${servicePort};\nglobalThis.inspectorDashboard = ${JSON.stringify(store.dashboard())};\n`, { mode: 0o600 });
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
    await startService(port, join(import.meta.dir, "../page/.runtime", `inspector-port-${port}.js`));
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
