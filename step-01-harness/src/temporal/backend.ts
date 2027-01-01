import { Client, WorkflowNotFoundError } from "@temporalio/client";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { assertRunId } from "../workspace/provider";
import type { ArtifactName, Run } from "../domain";
import { artifactsRoot, taskQueue } from "./config";
import type { codingWorkflow } from "../workflows";

const artifactNames = ["agent.jsonl", "agent.stderr.log", "test.log", "patch.diff", "summary.json"] as const;

export class TemporalBackend {
  constructor(private readonly client: Client) {}

  async enqueue(prompt: string) {
    const runId = randomUUID();
    await this.client.workflow.start<typeof codingWorkflow>("codingWorkflow", {
      workflowId: runId, taskQueue, args: [{ runId, prompt }],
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
        status: info.status.name === "RUNNING" ? "running" : info.status.name === "COMPLETED" ? "completed" : "failed",
        createdAt: info.startTime.toISOString(),
        updatedAt: (info.closeTime ?? info.startTime).toISOString(),
      };
      if (run.status === "completed") {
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

  async getArtifacts(id: string): Promise<ReadonlyMap<ArtifactName, string> | undefined> {
    if (!await this.get(id)) return;
    const artifacts = new Map<ArtifactName, string>();
    for (const name of artifactNames) {
      const file = join(artifactsRoot, id, name);
      try {
        if ((await stat(file)).isFile()) artifacts.set(name, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return artifacts;
  }
}
