import { Client, Connection } from "@temporalio/client";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Run } from "../src/domain";

const local = resolve(__dirname, "../.local");
const exec = promisify(execFile);

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => server.close(() => done()));
  return address.port;
}

type Managed = { child: ChildProcess; closed: Promise<unknown>; output: () => string };

function start(command: string, args: string[], env: NodeJS.ProcessEnv): Managed {
  let output = "";
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-16_000);
    });
  }
  const closed = new Promise((done) => {
    child.once("error", (error) => { output += error.message; });
    child.once("close", done);
  });
  return { child, closed, output: () => output };
}

export async function stop(process: Managed, signal: NodeJS.Signals = "SIGTERM") {
  if (process.child.exitCode === null && process.child.signalCode === null) {
    process.child.kill(signal);
    const timer = setTimeout(() => process.child.kill("SIGKILL"), 4_000);
    try { await process.closed; } finally { clearTimeout(timer); }
  }
}

export async function until<T>(check: () => Promise<T | undefined>, timeout = 35_000): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  while (true) {
    deadline.throwIfAborted();
    const value = await check();
    if (value !== undefined) return value;
    await delay(40, undefined, { signal: deadline });
  }
}

export async function withTemporalLab<T>(use: (lab: {
  root: string;
  base: string;
  uiUrl: string;
  startServer(): Promise<Managed>;
  startApi(): Promise<Managed>;
  startWorker(overrides?: NodeJS.ProcessEnv, script?: string): Promise<Managed>;
  connect(): Promise<Client>;
  reclaim(id: string, ttlMs: number): Promise<unknown>;
  submit(prompt: string, options?: Record<string, unknown>): Promise<string>;
  get(id: string): Promise<Run>;
}) => Promise<T>): Promise<T> {
  await mkdir(local, { recursive: true });
  const root = await mkdtemp(join(local, "temporal-smoke-"));
  let cli = process.env.TEMPORAL_CLI ?? join(local, "bin/temporal");
  if (!process.env.TEMPORAL_CLI) {
    try { await access(cli); } catch { cli = "temporal"; }
  }
  const grpcPort = await freePort();
  const uiPort = await freePort();
  const apiPort = await freePort();
  const base = `http://127.0.0.1:${apiPort}`;
  const uiUrl = `http://127.0.0.1:${uiPort}`;
  const env = {
    ...process.env, TEMPORAL_ADDRESS: `127.0.0.1:${grpcPort}`, TEMPORAL_DATA_DIR: root,
    TEMPORAL_TASK_QUEUE: "background-agent-smoke", PORT: String(apiPort), RUNNER_MODE: "temporal",
  };
  const processes: Managed[] = [];
  const connections: Connection[] = [];
  async function connect() {
    const connection = await Connection.connect({ address: env.TEMPORAL_ADDRESS, connectTimeout: 750 });
    connections.push(connection);
    return new Client({ connection });
  }
  function launch(program: string, args: string[], overrides = {}) {
    const managed = start(program, args, { ...env, ...overrides });
    processes.push(managed);
    return managed;
  }
  async function ready(process: Managed, check: () => Promise<boolean>) {
    try {
      await Promise.race([
        until(async () => await check() || undefined, 15_000),
        process.closed.then(() => { throw new Error("Process exited before readiness"); }),
      ]);
    } catch (error) {
      throw new Error(process.output(), { cause: error });
    }
    return process;
  }

  try {
    return await use({
      root, base, uiUrl,
      startServer: async () => ready(launch(cli, [
        "server", "start-dev", "--ip", "127.0.0.1", "--port", String(grpcPort),
        "--ui-port", String(uiPort), "--db-filename", join(root, "temporal.db"),
      ]), async () => {
        try {
          const client = await connect();
          await client.connection.close();
          connections.pop();
          return true;
        } catch { return false; }
      }),
      startApi: async () => ready(launch(process.execPath, ["--import", "tsx", "src/api.ts"]),
        async () => { try { return (await fetch(base, { signal: AbortSignal.timeout(500) })).status === 404; } catch { return false; } }),
      startWorker: async (overrides, script = "src/worker.ts") => {
        const processHandle = launch(process.execPath, ["--import", "tsx", script], {
          FAKE_RUNNER_DELAY_MS: "50", ...overrides,
        });
        return ready(processHandle, async () => /state: 'RUNNING'|state: "RUNNING"/.test(processHandle.output()));
      },
      connect,
      reclaim: (id, ttlMs) => exec(process.execPath, ["--import", "tsx", "src/temporal/gc.ts", id], {
        env: { ...env, TEMPORAL_GC_TTL_MS: String(ttlMs) }, timeout: 15_000,
      }),
      submit: async (prompt, options) => {
        const response = await fetch(base + "/runs", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt, options }), signal: AbortSignal.timeout(10_000),
        });
        assert.equal(response.status, 202, await response.clone().text());
        return ((await response.json()) as { runId: string }).runId;
      },
      get: async (id) => {
        const response = await fetch(base + "/runs/" + id, { signal: AbortSignal.timeout(5_000) });
        assert.equal(response.status, 200, await response.clone().text());
        return await response.json() as Run;
      },
    });
  } finally {
    await Promise.allSettled(connections.map((connection) => connection.close()));
    for (const process of processes.reverse()) await stop(process);
  }
}
