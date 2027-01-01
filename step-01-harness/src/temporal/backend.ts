import { Client, WorkflowNotFoundError } from "@temporalio/client";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { assertRunId } from "../workspace/provider";
import type { ArtifactName, Run } from "../domain";
import { artifactsRoot, taskQueue } from "./config";
import type { Decision, RunOptions } from "./protocol";
import type { codingWorkflow } from "../workflows";

const artifactNames = ["agent.jsonl", "agent.stderr.log", "test.log", "patch.diff", "summary.json"] as const;

export class TemporalBackend {
  constructor(private readonly client: Client) {}

  async enqueue(prompt: string, options: RunOptions = {}) {
    const runId = randomUUID();
    await this.client.workflow.start<typeof codingWorkflow>("codingWorkflow", {
      workflowId: runId, taskQueue, args: [{ runId, prompt, options }],
    });
    return { runId, status: "queued" as const };
  }

  async get(id: string): Promise<Run | undefined> {
    try { assertRunId(id); } catch { return; }
    const handle = this.client.workflow.getHandle(id);
    try {
      const info = await handle.describe();
      if (info.type !== "codingWorkflow") return;
      const run: Run = {
        id,
        status: info.status.name === "RUNNING" ? "running" : info.status.name === "COMPLETED" ? "completed"
          : info.status.name === "CANCELLED" ? "cancelled" : "failed",
        createdAt: info.startTime.toISOString(),
        updatedAt: (info.closeTime ?? info.startTime).toISOString(),
      };
      if (run.status === "running") {
        try {
          const state = await this.client.connection.withDeadline(Date.now() + 1_250, () => handle.query<Run>("status"));
          return { ...state, stateAvailable: true };
        } catch {
          return { ...run, stateAvailable: false };
        }
      } else if (run.status === "completed") {
        Object.assign(run, await handle.result());
      } else if (run.status === "failed") {
        try {
          await handle.result();
        } catch (error) {
          const cause = (error as Error & { cause?: Error & { type?: string } }).cause;
          run.error = { code: cause?.type ?? info.status.name.toLowerCase(), message: cause?.message ?? "Workflow failed." };
        }
      }
      return run;
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return;
      throw error;
    }
  }

  async approve(id: string, decision: Decision) {
    const run = await this.get(id);
    if (!run) return 404;
    if (run.stateAvailable === false) return 503;
    if (run.status !== "awaiting_approval") return 409;
    await this.client.workflow.getHandle(id).signal("approval", decision);
    return 202;
  }

  async cancel(id: string) {
    const run = await this.get(id);
    if (!run) return 404;
    if (["completed", "failed", "rejected", "cancelled"].includes(run.status)) return 409;
    await this.client.workflow.getHandle(id).cancel();
    return 202;
  }

  async getArtifacts(id: string): Promise<ReadonlyMap<ArtifactName, string> | undefined> {
    if (!await this.get(id)) return;
    const artifacts = new Map<ArtifactName, string>();
    for (const name of artifactNames) {
      for (const file of [join(artifactsRoot, id, "collected", name), join(artifactsRoot, id, name)]) {
        try {
          if ((await stat(file)).isFile()) {
            artifacts.set(name, file);
            break;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    return artifacts;
  }
}
