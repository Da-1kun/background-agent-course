import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../src/api";
import type { Run } from "../src/domain";
import { RunQueue } from "../src/queue";
import { FakeRunner } from "../src/runner/fake";
import type { AgentRunner } from "../src/runner/types";
import { withFixtureWorkspace } from "../src/workspace";

function post(prompt: string) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  };
}

type SubmitRequest = (path: string, init?: RequestInit) => Response | Promise<Response>;

async function enqueue(request: SubmitRequest, prompt: string) {
  const response = await request("/runs", post(prompt));
  assert.equal(response.status, 202);
  const result = await response.json() as { runId: string; status: string };
  assert.equal(result.status, "queued");
  assert.match(result.runId, /^[0-9a-f-]{36}$/);
  return result.runId;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  while (!await check()) await delay(10, undefined, { signal: deadline });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("API starts at most two runs, dequeues FIFO, and exposes results and artifacts", async () => {
  await withFixtureWorkspace(async (logDir) => {
    const started = new Map<string, string>();
    const prompts = ["first", "second", "third", "fourth"];
    const gates = new Map(prompts.map((prompt) => [prompt, gate()]));
    const fake = new FakeRunner({ delayMs: 1, logDir });
    const runner: AgentRunner = {
      async run(input, options) {
        started.set(input.prompt, input.cwd);
        await gates.get(input.prompt)!.promise;
        return fake.run(input, options);
      },
    };
    const app = createApp(new RunQueue(runner));
    const request = app.request.bind(app);
    const ids = await Promise.all(prompts.slice(0, 3).map((prompt) => enqueue(request, prompt)));
    const [first, second, third] = ids;
    const fourth = await enqueue(request, "fourth");
    const get = async (id: string): Promise<Run> => (await request(`/runs/${id}`)).json();

    try {
      await waitFor(() => started.size === 2);
      assert.deepEqual(new Set(started.keys()), new Set(["first", "second"]));
      assert.equal((await get(first)).status, "running");
      assert.equal((await get(second)).status, "running");
      assert.equal((await get(third)).status, "queued");
      assert.equal((await get(fourth)).status, "queued");
      assert.equal((await request(`/runs/${third}/artifacts`)).status, 200);

      gates.get("second")!.resolve();
      await waitFor(() => started.has("third"));
      assert.equal((await get(second)).status, "completed");
      assert.equal((await get(third)).status, "running");
      assert.equal((await get(fourth)).status, "queued");

      gates.get("first")!.resolve();
      await waitFor(() => started.has("fourth"));
      assert.equal(new Set(started.values()).size, 4);
      gates.get("third")!.resolve();
      gates.get("fourth")!.resolve();

      for (const id of [...ids, fourth]) {
        await waitFor(async () => (await get(id)).status === "completed");
        const run = await get(id);
        assert.equal(run.result?.exitCode, 0);
        assert.equal(run.result?.verificationExitCode, 0);
      }
      for (const cwd of started.values()) await assert.rejects(access(cwd), { code: "ENOENT" });

      const list = await request(`/runs/${second}/artifacts`);
      const { artifacts } = await list.json() as { artifacts: { name: string; href: string }[] };
      assert.deepEqual(artifacts.map(({ name }) => name), ["agent.stdout.jsonl", "agent.stderr.log", "verification.log"]);
      assert.match(await (await request(artifacts[0].href)).text(), /thread.started/);
      assert.match(await (await request(artifacts[2].href)).text(), /pass 2/);
      assert.equal((await request(`/runs/${second}/artifacts/unknown`)).status, 404);
    } finally {
      for (const held of gates.values()) held.resolve();
      await waitFor(async () => {
        const runs = await Promise.all([...ids, fourth].map(get));
        return runs.every(({ status }) => status === "completed" || status === "failed");
      });
    }
  });
});

test("API validates input and distinguishes runner failure, verification failure and timeout", async () => {
  await withFixtureWorkspace(async (logDir) => {
    const failing = new FakeRunner({ delayMs: 1, logDir, outcome: "failure" });
    const success = new FakeRunner({ delayMs: 1, logDir });
    const slow = new FakeRunner({ delayMs: 60_000, logDir });
    const runner: AgentRunner = {
      async run(input, options) {
        if (input.prompt === "fail") return failing.run(input, options);
        if (input.prompt === "timeout") return slow.run(input, options);

        const original = await readFile(join(input.cwd, "calculate.mjs"));
        const result = await success.run(input, options);
        await writeFile(join(input.cwd, "calculate.mjs"), original);
        return result;
      },
    };
    const app = createApp(new RunQueue(runner, 1_000));
    const request = app.request.bind(app);
    assert.equal((await request("/runs", { method: "POST" })).status, 415);
    assert.equal((await request("/runs", { ...post("invalid"), body: "{" })).status, 400);
    assert.equal((await request("/runs", post(" "))).status, 400);
    assert.equal((await request("/runs", { ...post("ok"), body: JSON.stringify({ prompt: "ok", runId: "external" }) })).status, 400);
    assert.equal((await request("/runs", post("x".repeat(4_097)))).status, 413);
    assert.equal((await request("/runs", post("x".repeat(16_385)))).status, 413);
    assert.equal((await request("/runs/unknown")).status, 404);
    assert.equal((await request("/runs/unknown/artifacts")).status, 404);
    const get = async (id: string): Promise<Run> => (await request(`/runs/${id}`)).json();

    const cases = [
      ["fail", "failed"],
      ["verification", "verification_failed"],
      ["timeout", "timed_out"],
    ];
    const ids = await Promise.all(cases.map(([prompt]) => enqueue(request, prompt)));

    for (const [index, id] of ids.entries()) {
      await waitFor(async () => (await get(id)).status === "failed");
      assert.equal((await get(id)).error?.code, cases[index][1]);
    }
    assert.equal((await get(ids[1])).result?.verificationExitCode, 1);
  });
});

async function kill(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill("SIGKILL");
  await closed;
}

async function startApi() {
  const env = { ...process.env, PORT: "0", FAKE_RUNNER_DELAY_MS: "20000", FAKE_RUNNER_OUTCOME: "success" };
  const child = spawn(process.execPath, ["--import", "tsx", "src/api.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const output = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(5_000) }),
      once(child, "exit").then(() => { throw new Error("API exited before listening"); }),
    ]);
    assert.match(line, /^Listening on http:\/\/127\.0\.0\.1:\d+$/);
    const base = line.slice("Listening on ".length);
    return { child, request: (path: string, init?: RequestInit) => fetch(base + path, init) };
  } catch (error) {
    await kill(child);
    throw error;
  } finally {
    output.close();
  }
}

test("20-second FakeRunner returns 202 immediately and SIGKILL loses in-memory state", {
  skip: process.env.RUN_API_SMOKE !== "1",
}, async () => {
  const first = await startApi();
  let runId: string;
  try {
    const start = performance.now();
    runId = await enqueue(first.request, "20-second Fixture repair");
    assert.ok(performance.now() - start < 5_000);
    const get = async (): Promise<Run> => (await first.request(`/runs/${runId}`)).json();
    await waitFor(async () => (await get()).status === "running");
    await waitFor(async () => (await get()).status === "completed", 28_000);
    assert.equal((await get()).result?.verificationExitCode, 0);
  } finally {
    await kill(first.child);
  }

  const restarted = await startApi();
  try {
    assert.equal((await restarted.request(`/runs/${runId}`)).status, 404);
    assert.equal((await restarted.request(`/runs/${runId}/artifacts`)).status, 404);
  } finally {
    await kill(restarted.child);
  }
});
