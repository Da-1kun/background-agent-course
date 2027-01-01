import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { CodexRunner } from "../src/runner/codex";
import { FakeRunner } from "../src/runner/fake";
import type { AgentRunner } from "../src/runner/types";
import { withFixtureWorkspace } from "../src/workspace";

const exec = promisify(execFile);
const fixture = resolve(__dirname, "../fixtures/buggy-app");
const prompt = "calculate.mjs の不具合を修正してください。テストファイルは変更せず、node --test で確認してください。";

function checkFixture(cwd: string) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return exec(process.execPath, ["--test", "calculate.test.mjs"], { cwd, env });
}

function input(cwd: string, instruction = prompt) {
  return { runId: "runner-test", cwd, prompt: instruction };
}

test("FakeRunner substitutes for Codex and repairs a fresh Fixture", async () => {
  await withFixtureWorkspace(async (cwd) => {
    const runner: AgentRunner = new FakeRunner({ delayMs: 1, logDir: join(cwd, "logs") });
    const result = await runner.run(input(cwd));
    assert.equal(result.status, "succeeded");
    assert.equal(result.exitCode, 0);
    assert.equal(result.events[0].thread_id, result.threadId);
    await checkFixture(cwd);
    assert.deepEqual(
      await readFile(join(cwd, "calculate.test.mjs")),
      await readFile(join(fixture, "calculate.test.mjs")),
    );
  });

  await withFixtureWorkspace(async (cwd) => {
    await assert.rejects(checkFixture(cwd), { code: 1 });
  });
});

test("FakeRunner reports failure and can be aborted during its delay", async () => {
  await withFixtureWorkspace(async (cwd) => {
    const logDir = join(cwd, "logs");
    const failing: AgentRunner = new FakeRunner({ delayMs: 1, outcome: "failure", logDir });
    const failure = await failing.run(input(cwd));
    assert.equal(failure.status, "failed");
    assert.equal(failure.exitCode, 1);
    assert.match(await readFile(failure.stderrPath, "utf8"), /Simulated runner failure/);

    const controller = new AbortController();
    const slow: AgentRunner = new FakeRunner({ delayMs: 1_000, logDir });
    const pending = slow.run(input(cwd), { signal: controller.signal });
    await delay(20);
    controller.abort();
    assert.equal((await pending).status, "aborted");
    assert.deepEqual(await readFile(join(cwd, "calculate.mjs")), await readFile(join(fixture, "calculate.mjs")));
  });
});

test("CodexRunner captures events and reports process outcomes", async (t) => {
  await withFixtureWorkspace(async (cwd) => {
    const executable = join(cwd, "codex-double");
    await writeFile(executable, `#!${process.execPath}
const args = process.argv.slice(2);
const prompt = args.at(-1);
switch (prompt) {
  case "fail":
    process.exitCode = 7;
    break;
  case "wait":
    setInterval(() => {}, 1000);
    break;
  case "overflow":
    process.stderr.write("e".repeat(100));
    process.stdout.write("o".repeat(4096));
    break;
  default:
    process.stdout.write('{"type":"thread.st');
    setTimeout(() => {
      process.stdout.write('arted","thread_id":"thread-123"}\\ninvalid line\\n');
      process.stdout.write(JSON.stringify({ type: "turn.completed", args }) + "\\n");
    }, 10);
    process.stderr.write("separate stderr\\n");
}
`, { mode: 0o700 });
    const logDir = join(cwd, "logs");

    await t.test("keeps a literal prompt and parses complete JSONL events across writes", async () => {
      const runner: AgentRunner = new CodexRunner({ executable, logDir });
      const instruction = '--prompt "literal" $(no-shell) 日本語';
      const result = await runner.run(input(cwd, instruction));
      assert.equal(result.status, "succeeded");
      assert.equal(result.exitCode, 0);
      assert.equal(result.threadId, "thread-123");
      assert.deepEqual(result.events.map((event) => event.type), ["thread.started", "turn.completed"]);
      assert.deepEqual(result.events[1].args, ["exec", "--json", "--sandbox", "workspace-write", "--", instruction]);
      assert.match(await readFile(result.logPath, "utf8"), /invalid line/);
      assert.equal(await readFile(result.stderrPath, "utf8"), "separate stderr\n");
    });

    await t.test("distinguishes command startup errors and nonzero exit", async () => {
      const missing = new CodexRunner({ executable: join(cwd, "missing"), logDir });
      const startup = await missing.run(input(cwd));
      assert.equal(startup.status, "start_error");
      assert.equal(startup.exitCode, null);
      assert.match(startup.error ?? "", /ENOENT/);

      const runner = new CodexRunner({ executable, logDir });
      const failure = await runner.run(input(cwd, "fail"));
      assert.equal(failure.status, "failed");
      assert.equal(failure.exitCode, 7);
    });

    await t.test("stops on timeout, abort or combined output limit", async () => {
      const timeout = new CodexRunner({ executable, logDir, timeoutMs: 80 });
      assert.equal((await timeout.run(input(cwd, "wait"))).status, "timed_out");

      const runner = new CodexRunner({ executable, logDir, maxOutputBytes: 120 });
      const controller = new AbortController();
      const pending = runner.run(input(cwd, "wait"), { signal: controller.signal });
      await delay(20);
      controller.abort();
      assert.equal((await pending).status, "aborted");
      assert.equal((await runner.run(input(cwd), { signal: controller.signal })).status, "aborted");

      const overflow = await runner.run(input(cwd, "overflow"));
      assert.equal(overflow.status, "output_limit");
      const stdout = await readFile(overflow.logPath);
      const stderr = await readFile(overflow.stderrPath);
      assert.equal(stdout.length + stderr.length, 120);
    });
  });
});

test("real CodexRunner repairs a separate Fixture", {
  skip: process.env.RUN_REAL_CODEX !== "1",
}, async () => {
  await withFixtureWorkspace(async (cwd) => {
    const git = (args: string[]) => exec("git", args, { cwd });
    await git(["init"]);
    await git(["add", "calculate.mjs", "calculate.test.mjs"]);
    await git(["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", "commit", "-m", "initial fixture"]);

    const runner: AgentRunner = new CodexRunner();
    const result = await runner.run(input(cwd));
    assert.equal(result.status, "succeeded", `Codex run status: ${result.status}`);
    assert.ok(result.threadId);
    assert.ok(result.events.some((event) => event.type === "turn.completed"));

    await checkFixture(cwd);
    const diff = await git(["diff", "HEAD", "--", "calculate.mjs"]);
    assert.match(diff.stdout, /^\+\s+return a \+ b;$/m);
    const status = await git(["status", "--short"]);
    assert.equal(status.stdout.trimEnd(), " M calculate.mjs");
    assert.deepEqual(
      await readFile(join(cwd, "calculate.test.mjs")),
      await readFile(join(fixture, "calculate.test.mjs")),
    );
  });
});
