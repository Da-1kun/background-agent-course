import { ApplicationFailure, Context } from "@temporalio/activity";
import { basename } from "node:path";
import { DockerFakeRunner, DockerSandbox } from "./runner/docker";
import type { Run } from "./domain";
import type { RunInput } from "./runner/types";
import { artifactsRoot, workspaceRoot } from "./temporal/config";
import { verify } from "./verify";
import { WorkspaceProvider } from "./workspace/provider";

const workspaces = new WorkspaceProvider(workspaceRoot, artifactsRoot, "durable");
const docker = new DockerSandbox();

type WorkflowInput = Omit<RunInput, "cwd">;
const getWorkspace = (runId: string) => workspaces.create(runId, Context.current().cancellationSignal);

export async function createWorkspace(runId: string) {
  const workspace = await getWorkspace(runId);
  return { initialCommit: workspace.initialCommit };
}

async function withHeartbeat<T>(stage: string, work: (signal: AbortSignal) => Promise<T>) {
  const context = Context.current();
  context.heartbeat(stage);
  const timer = setInterval(() => context.heartbeat(stage), 1_000);
  try {
    return await work(context.cancellationSignal);
  } finally {
    clearInterval(timer);
  }
}

export async function executeAgent(input: WorkflowInput) {
  return withHeartbeat("running", async (signal) => {
    const workspace = await getWorkspace(input.runId);
    const delayMs = Number(process.env.FAKE_RUNNER_DELAY_MS ?? 2000);
    const outcome = process.env.FAKE_RUNNER_OUTCOME === "failure" ? "failure" : "success";
    const runner = new DockerFakeRunner(docker, { delayMs, outcome, logDir: artifactsRoot });
    const result = await runner.run({ ...input, cwd: workspace.path }, { signal });
    signal.throwIfAborted();
    return { status: result.status, exitCode: result.exitCode, threadId: result.threadId };
  });
}

export async function verifyAndCollect(input: WorkflowInput, run: Run, verifyAgent: boolean) {
  return withHeartbeat("verifying", async (signal) => {
    const workspace = await getWorkspace(input.runId);
    let verificationExitCode: number | null | undefined;
    if (verifyAgent) {
      const verification = await verify(workspace.path, workspaces.artifactPath(input.runId, "agent.jsonl"), signal,
        (testName) => docker.execute({ ...input, cwd: workspace.path }, "verify", ["node", "--test", testName], signal));
      verificationExitCode = verification.exitCode;
    } else {
      await workspaces.writeArtifact(input.runId, "test.log", "Verification skipped because the Agent did not succeed.\n");
    }
    signal.throwIfAborted();
    const { artifactId } = await workspaces.collect(workspace);
    const passed = verifyAgent && verificationExitCode === 0;
    await workspaces.summarize({
      ...run, artifactId, status: passed ? "completed" : "failed",
      result: { exitCode: run.result?.exitCode ?? null, threadId: run.result?.threadId, verificationExitCode },
    }, workspace);
    return { passed, artifactId, verificationExitCode };
  });
}

export async function destroyWorkspace(runId: string) {
  try {
    await docker.removeAbandoned(runId);
    await workspaces.destroy(runId);
  } catch {
    throw ApplicationFailure.retryable("Could not clean up Docker Workspace", "cleanup_failed", basename(runId));
  }
}
