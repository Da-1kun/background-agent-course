import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createApp } from "../src/api";
import type { Run } from "../src/domain";
import { RunQueue } from "../src/queue";
import { DockerFakeRunner, DockerSandbox } from "../src/runner/docker";
import { withFixtureWorkspace } from "../src/workspace";
import { WorkspaceProvider } from "../src/workspace/provider";
import { recoverWorkspace } from "../src/workspace/recover";

const signal = () => AbortSignal.timeout(10_000);
const exec = promisify(execFile);

test("Workspace retries preserve edits and collect initial-commit diffs before removal", async () => {
  await withFixtureWorkspace(async (root) => {
    const provider = new WorkspaceProvider(join(root, "workspaces"), join(root, "artifacts"));
    const id = randomUUID();
    const [first, duplicate] = await Promise.all([provider.create(id, signal()), provider.create(id, signal())]);
    assert.deepEqual(duplicate, first);
    await writeFile(join(first.path, "calculate.mjs"), "export const add = (a, b) => a + b;\n");
    await writeFile(join(first.path, "new.txt"), "included in the diff\n");
    assert.deepEqual(await provider.create(id, signal()), first);
    await assert.rejects(recoverWorkspace(id, provider, new DockerSandbox("unexpected-docker-call")), /still running/);
    await assert.rejects(provider.create("../outside", signal()), /Invalid run ID/);

    const { patchPath } = await provider.collect(first);
    await provider.destroy(id);
    await provider.destroy(id);
    await assert.rejects(access(first.path), { code: "ENOENT" });
    const patch = await readFile(patchPath, "utf8");
    assert.match(patch, /-  return a - b;/);
    assert.match(patch, /\+included in the diff/);
  });
});

async function dockerDouble(root: string) {
  const path = join(root, "docker-double");
  const calls = join(root, "docker-calls");
  const state = join(root, "containers");
  await mkdir(state);
  await writeFile(path, `#!${process.execPath}
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
switch (args[0]) {
  case "create": {
    const id = createHash("sha256").update(args[args.indexOf("--name") + 1]).digest("hex");
    fs.writeFileSync(join(state, id), JSON.stringify(args));
    process.stdout.write(id + "\\n");
    break;
  }
  case "start": {
    const config = JSON.parse(fs.readFileSync(join(state, args.at(-1)), "utf8"));
    const cwd = config[config.indexOf("--mount") + 1].split(",")[1].slice("source=".length);
    const command = config.slice(config.indexOf("background-agent-lab:local") + 1);
    if (command[1] === "--test") {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, command.slice(1), { cwd, env, stdio: "inherit" });
      process.exitCode = result.status;
      break;
    }
    const [, , runId, , outcome] = command;
    console.log(JSON.stringify({ type: "thread.started", thread_id: "fake-" + runId }));
    if (outcome === "failure") {
      console.error("Simulated runner failure");
      process.exitCode = 1;
      break;
    }
    if (Number(command[3]) === 60000) {
      setInterval(() => {}, 1000);
      break;
    }
    const file = join(cwd, "calculate.mjs");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("a - b", "a + b"));
    console.log(JSON.stringify({ type: "turn.completed" }));
    break;
  }
  case "rm":
    fs.unlinkSync(join(state, args.at(-1)));
    break;
  case "ps":
    for (const id of fs.readdirSync(state)) {
      const config = JSON.parse(fs.readFileSync(join(state, id), "utf8"));
      if (config.includes(args.at(-1).slice("label=".length))) console.log(id);
    }
    break;
  default:
    process.exitCode = 1;
}
`, { mode: 0o700 });
  return { docker: new DockerSandbox(path), calls, state };
}

async function runToEnd(queue: RunQueue, prompt: string, onAccepted?: (id: string) => void) {
  const app = createApp(queue);
  const request = app.request.bind(app);
  const accepted = await request("/runs", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }),
  });
  assert.equal(accepted.status, 202);
  const { runId } = await accepted.json() as { runId: string };
  onAccepted?.(runId);
  const deadline = AbortSignal.timeout(35_000);
  while (!["completed", "failed"].includes(queue.get(runId)?.status ?? "")) {
    await delay(15, undefined, { signal: deadline });
  }
  const result = await request(`/runs/${runId}`);
  const run = await result.json() as Run;
  const entry = await request(`/runs/${runId}/artifacts`);
  const { artifacts } = await entry.json() as { artifacts: { name: string; href: string }[] };
  const logs = new Map<string, string>();
  for (const { name, href } of artifacts) {
    const artifact = await request(href);
    assert.equal(artifact.status, 200);
    logs.set(name, await artifact.text());
  }
  return { run, logs };
}

test("Docker API orchestration preserves per-run artifacts and cleans up after success, failure and timeout", async () => {
  await withFixtureWorkspace(async (root) => {
    const { docker, calls, state } = await dockerDouble(root);
    const workspaces = new WorkspaceProvider(join(root, "workspaces"), join(root, "artifacts"));
    const runner = new DockerFakeRunner(docker, { delayMs: 1, logDir: workspaces.artifactsRoot });
    const queue = new RunQueue(runner, 30_000, { docker, workspaces });
    const [one, two] = await Promise.all([runToEnd(queue, "first"), runToEnd(queue, "second")]);
    assert.notEqual(one.run.workspaceId, two.run.workspaceId);
    for (const { run, logs } of [one, two]) {
      assert.equal(run.status, "completed");
      assert.equal(run.result?.verificationExitCode, 0);
      assert.equal(run.artifactId, run.id);
      assert.match(logs.get("patch.diff") ?? "", /\+  return a \+ b;/);
      assert.match(logs.get("agent.jsonl") ?? "", /turn.completed/);
      assert.match(logs.get("test.log") ?? "", /pass 2/);
      assert.equal(JSON.parse(logs.get("summary.json") ?? "").id, run.id);
      await assert.rejects(access(join(workspaces.root, run.id)), { code: "ENOENT" });
    }

    const failing = new DockerFakeRunner(docker, { delayMs: 1, outcome: "failure", logDir: workspaces.artifactsRoot });
    const failure = await runToEnd(new RunQueue(failing, 30_000, { docker, workspaces }), "fail");
    assert.equal(failure.run.error?.code, "failed");
    assert.equal(failure.logs.get("patch.diff"), "");
    assert.match(failure.logs.get("agent.stderr.log") ?? "", /Simulated runner failure/);

    const slow = new DockerFakeRunner(docker, { delayMs: 60_000, logDir: workspaces.artifactsRoot });
    const timeout = await runToEnd(new RunQueue(slow, 1_500, { docker, workspaces }), "timeout");
    assert.equal(timeout.run.error?.code, "timed_out");
    assert.deepEqual(await readdir(workspaces.root), []);
    assert.deepEqual(await readdir(state), []);

    const commands = (await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
    const creates = commands.filter(([operation]) => operation === "create");
    const verifications = creates.filter((args) => args.includes("--test"));
    assert.equal(verifications.length, 2);
    assert.ok(verifications.every((args) => args[args.indexOf("--mount") + 1].endsWith(",readonly")));
    const timedCreate = creates.find((args) => args.includes("60000"));
    assert.ok(timedCreate);
    const timedName = timedCreate[timedCreate.indexOf("--name") + 1];
    const timedId = createHash("sha256").update(timedName).digest("hex");
    assert.ok(commands.some((args) => args[0] === "start" && args.at(-1) === timedId));
    for (const args of creates) {
      assert.equal(args[args.indexOf("--network") + 1], "none");
      assert.equal(args[args.indexOf("--memory") + 1], "512m");
      assert.equal(args[args.indexOf("--pids-limit") + 1], "128");
      assert.equal(args.filter((arg) => arg === "--mount").length, 1);
      assert.equal(args.filter((arg) => arg === "--env").length, 1);
      assert.equal(args[args.indexOf("--env") + 1], "HOME=/tmp");
      assert.ok(!args.some((arg) => arg.includes("docker.sock")));
    }
    assert.equal(commands.filter(([operation]) => operation === "rm").length, creates.length);
  });
});

test("recovery removes only an abandoned Workspace and its labeled containers", async () => {
  await withFixtureWorkspace(async (root) => {
    const { docker, state } = await dockerDouble(root);
    const workspaces = new WorkspaceProvider(join(root, "workspaces"), join(root, "artifacts"));
    const { stdout } = await exec(process.execPath, ["-p", "process.pid"]);
    const pid = Number(stdout);
    const run = randomUUID();
    const workspace = join(workspaces.root, `.provision-${run}-test`);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "owner.json"), JSON.stringify({ pid }));
    const abandoned = "a".repeat(64);
    const unrelated = "b".repeat(64);
    await writeFile(join(state, abandoned), JSON.stringify([`background-agent-course.run=${run}`]));
    await writeFile(join(state, unrelated), JSON.stringify(["unrelated"]));

    await recoverWorkspace(run, workspaces, docker);
    assert.deepEqual(await readdir(workspaces.root), []);
    assert.deepEqual(await readdir(state), [unrelated]);
  });
});

test("real Docker isolates parallel runs and preserves diagnostics", {
  skip: process.env.RUN_DOCKER_SMOKE !== "1",
}, async () => {
  await withFixtureWorkspace(async (root) => {
    const docker = new DockerSandbox();
    const workspaces = new WorkspaceProvider(join(root, "workspaces"), join(root, "artifacts"));
    const queue = new RunQueue(new DockerFakeRunner(docker, { delayMs: 10, logDir: workspaces.artifactsRoot }),
      30_000, { docker, workspaces });
    const results = await Promise.all([runToEnd(queue, "first"), runToEnd(queue, "second")]);
    for (const { run, logs } of results) {
      assert.equal(run.status, "completed", logs.get("agent.stderr.log"));
      assert.match(logs.get("patch.diff") ?? "", /\+  return a \+ b;/);
      assert.equal(run.result?.verificationExitCode, 0);
    }
    const failure = new DockerFakeRunner(docker, { delayMs: 1, outcome: "failure", logDir: workspaces.artifactsRoot });
    const failed = await runToEnd(new RunQueue(failure, 30_000, { docker, workspaces }), "failure");
    assert.equal(failed.run.error?.code, "failed");
    assert.match(failed.logs.get("agent.stderr.log") ?? "", /Simulated runner failure/);

    const slowRunner = new DockerFakeRunner(docker, { delayMs: 60_000, logDir: workspaces.artifactsRoot });
    const slowQueue = new RunQueue(slowRunner, 5_000, { docker, workspaces });
    let runId = "";
    const pending = runToEnd(slowQueue, "timeout", (id) => { runId = id; });
    const deadline = AbortSignal.timeout(4_500);
    try {
      while (!runId) await delay(10, undefined, { signal: deadline });
      let active = "";
      while (!active) {
        const { stdout } = await exec("docker", [
          "ps", "--quiet", "--filter", `label=background-agent-course.run=${runId}`,
        ]);
        active = stdout.trim().split("\n")[0];
        if (!active) await delay(50, undefined, { signal: deadline });
      }
      const { stdout } = await exec("docker", [
        "inspect", "--format", "{{.HostConfig.NetworkMode}} {{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}", active,
      ]);
      assert.equal(stdout.trim(), "none 536870912 128");
    } finally {
      const timed = await pending;
      assert.equal(timed.run.error?.code, "timed_out");
      for (const { run } of [...results, failed, timed]) {
        const { stdout } = await exec("docker", [
          "ps", "--all", "--quiet", "--filter", `label=background-agent-course.run=${run.id}`,
        ]);
        assert.equal(stdout.trim(), "");
      }
    }
    assert.deepEqual(await readdir(workspaces.root), []);
    assert.match(await readFile(resolve(__dirname, "../fixtures/buggy-app/calculate.mjs"), "utf8"), /return a - b;/);
  });
});
