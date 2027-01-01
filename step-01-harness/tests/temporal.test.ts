import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { stop, until, withTemporalLab } from "./temporal-harness";

test("Temporal preserves a queued run across API, Worker and Server restarts", {
  skip: process.env.RUN_TEMPORAL_SMOKE !== "1",
}, async () => {
  await withTemporalLab(async (lab) => {
    const server = await lab.startServer();
    const api = await lab.startApi();
    const id = await lab.submit("Repair the example Fixture");
    const client = await lab.connect();
    assert.equal((await client.workflow.getHandle(id).describe()).status.name, "RUNNING");
    await stop(api, "SIGKILL");
    await lab.startApi();
    assert.equal((await lab.get(id)).id, id);

    const worker = await lab.startWorker();
    const result = await until(async () => {
      const run = await lab.get(id);
      return ["completed", "failed"].includes(run.status) ? run : undefined;
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.equal(result.result?.verificationExitCode, 0);
    const handle = client.workflow.getHandle(id);
    const before = await handle.fetchHistory();
    assert.deepEqual(before.events?.flatMap((event) =>
      event.activityTaskScheduledEventAttributes?.activityType?.name ?? []),
    ["createWorkspace", "executeAgent", "verifyAndCollect", "destroyWorkspace"]);

    await stop(worker);
    await stop(server);
    await lab.startServer();

    const restored = await lab.connect();
    const after = await restored.workflow.getHandle(id).fetchHistory();
    assert.deepEqual(after.events, before.events);
    assert.equal((await lab.get(id)).status, "completed");
    assert.deepEqual(await readdir(join(lab.root, "workspaces", "temporal")), []);
    const patch = await fetch(lab.base + `/runs/${id}/artifacts/patch.diff`);
    assert.equal(patch.status, 200);
    assert.match(await patch.text(), /return a \+ b/);
    assert.equal((await fetch(lab.uiUrl)).status, 200);
  });
});
