import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { stop, until, withTemporalLab } from "./temporal-harness";
import type { Run } from "../src/domain";

const exec = promisify(execFile);
const terminal = new Set(["completed", "failed", "rejected", "cancelled"]);
const enabled = process.env.RUN_DURABLE_SMOKE === "1";

async function containers(id: string, active = false) {
  const args = ["ps", "--quiet", "--filter", `label=background-agent-course.run=${id}`];
  if (!active) args.push("--all");
  return (await exec("docker", args)).stdout.trim();
}

test("final demo handles replay, retries and approval using real Temporal and Docker", { skip: !enabled }, async (t) => {
  await withTemporalLab(async (lab) => {
    await lab.startServer();
    await lab.startApi();
    let worker = await lab.startWorker();
    const client = await lab.connect();
    const [fail, replay, approval] = await Promise.all([
      lab.submit("Intentional runner failure", { faults: ["agent_failed"] }),
      lab.submit("Replay after Worker stops", {
        delayBeforeAgentMs: 8000, faults: ["create_after", "collect_after", "destroy_before"],
      }),
      lab.submit("Wait for human approval", { approvalRequired: true, faults: ["create_before"] }),
    ]);
    const end = (id: string) => until(async () => {
      const run = await lab.get(id);
      return terminal.has(run.status) ? run : undefined;
    });
    const approved = (id: string) => until(async () => {
      const run = await lab.get(id);
      return run.status === "awaiting_approval" ? run : undefined;
    });
    const signalApproval = (id: string, decision: string) => fetch(lab.base + `/runs/${id}/approve`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision }),
    });

    const handle = client.workflow.getHandle(replay);
    const historyWithTimer = await until(async () => {
      const history = await handle.fetchHistory();
      return history.events?.some((event) => event.timerStartedEventAttributes) ? history : undefined;
    });
    const workspace = join(lab.root, "workspaces", "temporal", replay);
    const owner = await readFile(join(workspace, "owner.json"), "utf8");

    assert.equal((await end(fail)).error?.code, "agent_failed");
    assert.equal((await approved(approval)).stateAvailable, true);
    await assert.rejects(access(join(lab.root, "workspaces", "temporal", approval)), { code: "ENOENT" });
    assert.equal((await signalApproval(approval, "undecided")).status, 400);
    await stop(worker, "SIGKILL");
    assert.equal((await lab.get(approval)).stateAvailable, false);

    await until(async () => (await handle.fetchHistory()).events?.some((event) => event.timerFiredEventAttributes) || undefined, 16_000);
    assert.equal(await readFile(join(workspace, "owner.json"), "utf8"), owner);
    worker = await lab.startWorker();
    assert.equal((await approved(approval)).stateAvailable, true);
    assert.equal((await signalApproval(approval, "approved")).status, 202);
    assert.equal((await end(approval)).status, "completed");
    assert.equal((await signalApproval(approval, "rejected")).status, 409);
    assert.equal((await end(replay)).status, "completed");

    const history = await handle.fetchHistory();
    assert.equal(historyWithTimer.events?.filter((event) => event.activityTaskCompletedEventAttributes).length, 1);
    const activities = new Map<string, number>();
    for (const event of history.events ?? []) {
      const started = event.activityTaskStartedEventAttributes;
      if (!started) continue;
      const scheduled = history.events?.find((entry) => String(entry.eventId) === String(started.scheduledEventId));
      const name = scheduled?.activityTaskScheduledEventAttributes?.activityType?.name;
      if (name) activities.set(name, Number(started.attempt));
    }
    assert.deepEqual(Object.fromEntries(activities), {
      createWorkspace: 2, executeAgent: 1, verifyAndCollect: 2, destroyWorkspace: 2,
    });
    const approvalHistory = await client.workflow.getHandle(approval).fetchHistory();
    assert.equal(approvalHistory.events?.find((event) => event.activityTaskStartedEventAttributes)
      ?.activityTaskStartedEventAttributes?.attempt, 2);

    for (const id of [fail, replay, approval]) {
      const response = await fetch(lab.base + `/runs/${id}/artifacts`);
      const list = await response.json() as { artifacts: { name: string; href: string }[] };
      assert.equal(list.artifacts.length, 5);
      for (const { href } of list.artifacts) assert.equal((await fetch(lab.base + href)).status, 200);
      assert.equal(await containers(id), "");
    }
    assert.deepEqual(await readdir(join(lab.root, "workspaces", "temporal")), []);
    const resultDir = join(lab.root, "artifacts", replay);
    assert.deepEqual((await readdir(resultDir)).sort(), ["agent.jsonl", "agent.stderr.log", "collected"]);
    assert.match(await readFile(join(resultDir, "collected", "patch.diff"), "utf8"), /return a \+ b/);
    const description = await client.workflow.getHandle(replay).describe();
    const runPath = `/namespaces/default/workflows/${replay}/${description.runId}/history`;
    assert.equal((await fetch(lab.uiUrl + runPath)).status, 200);
    const timeline = await fetch(lab.uiUrl + `/api/v1/namespaces/default/workflows/${replay}/history?execution.runId=${description.runId}`);
    assert.equal(timeline.status, 200);
    const data = await timeline.json() as { history?: { events: unknown[] } };
    assert.ok((data.history?.events.length ?? 0) > 0);
    t.diagnostic(`Demo history and artifacts: ${lab.root}; runs: ${fail}, ${replay}, ${approval}`);
  });
});

test("Temporal distinguishes rejection, expiry, test failure, cancellation and Worker loss", { skip: !enabled }, async () => {
  await withTemporalLab(async (lab) => {
    await lab.startServer();
    await lab.startApi();
    const worker = await lab.startWorker();
    const [rejectId, expireId, brokenId, cancelId] = await Promise.all([
      lab.submit("Reject", { approvalRequired: true }),
      lab.submit("Expire", { approvalRequired: true, approvalTimeoutMs: 500 }),
      lab.submit("Test failure", { faults: ["verification_failed"] }),
      lab.submit("Cancel Docker", { agentDelayMs: 60_000 }),
    ]);
    const wait = (id: string, predicate: (run: Run) => boolean) => until(async () => {
      const run = await lab.get(id);
      return predicate(run) ? run : undefined;
    });
    await until(async () => await containers(cancelId, true) || undefined);
    const cancellation = await fetch(lab.base + `/runs/${cancelId}/cancel`, { method: "POST" });
    assert.equal(cancellation.status, 202);
    assert.equal((await wait(cancelId, (run) => terminal.has(run.status))).status, "cancelled");
    assert.equal(await containers(cancelId), "");

    await wait(rejectId, (run) => run.status === "awaiting_approval");
    assert.equal((await fetch(lab.base + `/runs/${rejectId}/approve`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "rejected" }),
    })).status, 202);
    assert.equal((await wait(rejectId, (run) => terminal.has(run.status))).error?.code, "rejected");
    assert.equal((await wait(expireId, (run) => terminal.has(run.status))).error?.code, "approval_expired");
    assert.equal((await wait(brokenId, (run) => terminal.has(run.status))).error?.code, "verification_failed");
    assert.match(await readFile(join(lab.root, "artifacts", brokenId, "collected", "test.log"), "utf8"), /fail 2/);

    const abandoned = await lab.submit("Worker killed during Agent", { agentDelayMs: 60_000 });
    await until(async () => {
      const id = await containers(abandoned, true);
      if (!id) return;
      const { stdout } = await exec("docker", ["logs", id]);
      return stdout.includes("thread.started") || undefined;
    });
    await stop(worker, "SIGKILL");
    await lab.startWorker();
    const timed = await wait(abandoned, (run) => terminal.has(run.status));
    assert.equal(timed.error?.code, "timed_out");
    assert.match(await readFile(join(lab.root, "artifacts", abandoned, "agent.jsonl"), "utf8"), /thread.started/);
    assert.equal(await containers(abandoned), "");
    assert.deepEqual(await readdir(join(lab.root, "workspaces", "temporal")), []);

    const terminated = await lab.submit("Force termination skips Workflow cleanup", { agentDelayMs: 60_000 });
    await until(async () => await containers(terminated, true) || undefined);
    await assert.rejects(lab.reclaim(terminated, 100), (error: unknown) =>
      /Workflow is active/.test(String((error as { stderr: string }).stderr)));
    const client = await lab.connect();
    await client.workflow.getHandle(terminated).terminate("TTL recovery exercise");
    await assert.rejects(lab.reclaim(terminated, 3_600_000), (error: unknown) =>
      /within the retention window/.test(String((error as { stderr: string }).stderr)));
    await lab.reclaim(terminated, 100);
    assert.equal(await containers(terminated), "");
    assert.deepEqual(await readdir(join(lab.root, "workspaces", "temporal")), []);
  });
});
