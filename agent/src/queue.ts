import { randomUUID } from "node:crypto";
import type { ArtifactName, Run } from "./domain";
import type { AgentRunner } from "./runner/types";
import { DockerCleanupError, type DockerSandbox } from "./runner/docker";
import { verify } from "./verify";
import { withFixtureWorkspace } from "./workspace";
import type { Workspace, WorkspaceProvider } from "./workspace/provider";

type Entry = { run: Run; artifacts: Map<ArtifactName, string> };

const concurrency = 2;
const pendingLimit = 100;

export class RunQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly pending: Entry[] = [];
  private active = 0;

  constructor(
    private readonly runner: AgentRunner,
    private readonly timeoutMs = 30_000,
    private readonly sandbox?: { docker: DockerSandbox; workspaces: WorkspaceProvider },
  ) {}

  enqueue(prompt: string): { runId: string; status: "queued" } | undefined {
    if (this.pending.length >= pendingLimit) return;
    const id = randomUUID();
    const now = new Date().toISOString();
    const entry: Entry = {
      run: { id, prompt, status: "queued", createdAt: now, updatedAt: now },
      artifacts: new Map(),
    };
    this.entries.set(id, entry);
    this.pending.push(entry);
    setImmediate(() => this.drain());
    return { runId: id, status: "queued" };
  }

  get(id: string): Run | undefined {
    return this.entries.get(id)?.run;
  }

  getArtifacts(id: string): ReadonlyMap<ArtifactName, string> | undefined {
    return this.entries.get(id)?.artifacts;
  }

  private drain() {
    while (this.active < concurrency && this.pending.length > 0) {
      const entry = this.pending.shift()!;
      this.active++;
      this.updateStatus(entry.run, this.sandbox ? "provisioning" : "running");
      void this.execute(entry).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private updateStatus(run: Run, status: Run["status"]) {
    run.status = status;
    run.updatedAt = new Date().toISOString();
  }

  private async execute(entry: Entry) {
    const { run, artifacts } = entry;
    const signal = AbortSignal.timeout(this.timeoutMs);
    const workspaces = this.sandbox?.workspaces;
    let workspace: Workspace | undefined;
    let retainWorkspace = false;
    try {
      if (workspaces) {
        workspace = await workspaces.create(run.id, signal);
        run.workspaceId = workspace.id;
        this.updateStatus(run, "running");
        await this.runFixture(entry, workspace.path, signal);
      } else {
        await withFixtureWorkspace((cwd) => this.runFixture(entry, cwd, signal));
      }
      signal.throwIfAborted();
    } catch (error) {
      retainWorkspace = error instanceof DockerCleanupError;
      run.error = retainWorkspace
        ? { code: "cleanup_failed", message: "Docker cleanup failed; Workspace retained for recovery." }
        : signal.aborted
        ? { code: "timed_out", message: "Run exceeded its execution deadline." }
        : { code: "run_error", message: "Run could not be executed or verified." };
    }

    if (workspace && workspaces) {
      try {
        const { artifactId, patchPath } = await workspaces.collect(workspace);
        run.artifactId = artifactId;
        artifacts.set("patch.diff", patchPath);
      } catch {
        run.error ??= { code: "collection_failed", message: "Workspace diff could not be collected." };
      }
      const summary: Run = {
        ...run, status: run.error ? "failed" : "completed", updatedAt: new Date().toISOString(),
      };
      try {
        artifacts.set("summary.json", await workspaces.summarize(summary, workspace));
      } catch {
        run.error ??= { code: "collection_failed", message: "Run summary could not be saved." };
      }
      if (!retainWorkspace) {
        try {
          await workspaces.destroy(run.id);
        } catch {
          run.error = { code: "cleanup_failed", message: "Workspace could not be removed." };
          artifacts.delete("summary.json");
        }
      }
    }
    this.updateStatus(run, run.error ? "failed" : "completed");
  }

  private async runFixture({ run, artifacts }: Entry, cwd: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const input = { runId: run.id, cwd, prompt: run.prompt ?? "" };
    const docker = this.sandbox?.docker;
    const result = await this.runner.run(input, { signal });
    artifacts.set(docker ? "agent.jsonl" : "agent.stdout.jsonl", result.logPath);
    artifacts.set("agent.stderr.log", result.stderrPath);
    run.result = { exitCode: result.exitCode, threadId: result.threadId };
    signal.throwIfAborted();

    if (result.status !== "succeeded" || result.exitCode !== 0) {
      run.error = { code: result.status === "succeeded" ? "failed" : result.status, message: "Runner failed." };
      return;
    }

    if (docker) this.updateStatus(run, "verifying");
    const verification = await verify(cwd, result.logPath, signal, docker
      ? (testName) => docker.execute(input, "verify", ["node", "--test", testName], signal)
      : undefined);
    artifacts.set(docker ? "test.log" : "verification.log", verification.verificationPath);
    run.result.verificationExitCode = verification.exitCode;
    if (verification.exitCode !== 0) {
      run.error = { code: "verification_failed", message: "Independent Fixture verification failed." };
    }
  }
}
