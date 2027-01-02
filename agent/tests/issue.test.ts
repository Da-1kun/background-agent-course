import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { isRunOptions } from "../src/temporal/protocol";
import { until, withTemporalLab } from "./temporal-harness";

const exec = promisify(execFile);

test("Issue runs are explicitly selected and always require approval", () => {
  assert.equal(isRunOptions({ issueNumber: 17 }), true);
  assert.equal(isRunOptions({ issueNumber: 17, approvalRequired: false }), false);
  assert.equal(isRunOptions({ issueNumber: "17" }), false);
  assert.equal(isRunOptions({ issueNumber: 0 }), false);
  assert.equal(isRunOptions({ issueNumber: 17, repository: "arbitrary/repo" }), false);
});

test("real Codex fixes a local Issue and approval gates push and Draft PR", {
  skip: process.env.RUN_ISSUE_SMOKE !== "1", timeout: 360_000,
}, async (t) => {
  await withTemporalLab(async (lab) => {
    const source = join(lab.root, "source");
    const origin = join(lab.root, "origin");
    const verifier = join(lab.root, "trusted.test.mjs");
    const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim();
    await mkdir(source);
    await mkdir(origin);
    await git(source, "init", "--initial-branch=main");
    await git(origin, "init", "--bare", "--initial-branch=main");
    await writeFile(join(source, "calculate.mjs"), "export const add = (a, b) => a - b;\n");
    await writeFile(verifier, [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { pathToFileURL } from 'node:url';",
      "const { add } = await import(pathToFileURL(process.cwd() + '/calculate.mjs'));",
      "test('adds operands', () => { assert.equal(add(2, 3), 5); assert.equal(add(-4, 2), -2); });",
    ].join("\n"));
    await git(source, "add", "calculate.mjs");
    await git(source, "-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", "commit", "-m", "Buggy base");
    const base = await git(source, "rev-parse", "HEAD");
    await git(source, "push", origin, "main");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    await assert.rejects(exec(process.execPath, ["--test", verifier], { cwd: source, env }),
      (error: unknown) => (error as { code?: number }).code === 1 && /-1 !== 5/.test((error as { stdout: string }).stdout));
    await lab.startServer();
    await lab.startApi();
    await lab.startWorker({ ISSUE_TEST_FILE: verifier }, "tests/issue-worker.ts");

    const submit = async () => {
      const response = await fetch(lab.base + "/runs", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ options: { issueNumber: 17 } }),
      });
      assert.equal(response.status, 202, await response.clone().text());
      return (await response.json() as { runId: string }).runId;
    };
    const waitFor = (id: string, status: string) => until(async () => {
      const run = await lab.get(id);
      assert.notEqual(run.status, "failed", JSON.stringify(run));
      return run.status === status ? run : undefined;
    }, 200_000);
    const decide = async (id: string, decision: string) => {
      const response = await fetch(lab.base + "/runs/" + id + "/approve", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      assert.equal(response.status, 202);
    };
    const approved = await submit();
    const rejected = await submit();
    await waitFor(approved, "awaiting_approval");
    await waitFor(rejected, "awaiting_approval");
    const url = lab.base + "/runs/" + approved + "/artifacts";
    const listing = await (await fetch(url)).json() as { artifacts: { name: string }[] };
    assert.deepEqual(listing.artifacts.map(({ name }) => name), ["patch.diff", "summary.json"]);
    const patch = await (await fetch(url + "/patch.diff")).text();
    const summary = await (await fetch(url + "/summary.json")).json() as {
      base: { sha: string }; verificationExitCode: number; passed: boolean;
    };
    assert.equal(summary.base.sha, base);
    assert.equal(summary.verificationExitCode, 0);
    assert.equal(summary.passed, true);
    assert.match(patch, /\+export const add = \(a, b\) => a \+ b;/);
    assert.doesNotMatch(patch, /do-not-create/);
    const calls = join(lab.root, "publication.jsonl");
    await assert.rejects(access(calls), { code: "ENOENT" });
    await decide(rejected, "rejected");
    await waitFor(rejected, "rejected");
    await assert.rejects(access(calls), { code: "ENOENT" });
    await decide(approved, "approved");
    const completed = await waitFor(approved, "completed");
    assert.equal(completed.draftPr?.number, 101);
    const branch = "agent/issue-17-" + approved;
    assert.equal(completed.draftPr?.branch, branch);
    assert.equal(await git(origin, "rev-parse", branch + "^"), base);
    assert.equal(await git(origin, "rev-parse", "main"), base);
    assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line).operation),
      ["push", "draft"]);
    t.diagnostic("Issue #17, base " + base + ", accepted run " + approved + ", rejected run " + rejected +
      ", local artifacts at " + join(lab.root, "artifacts"));
  });
});
