import { ApplicationFailure, Context } from "@temporalio/activity";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DockerFakeRunner, DockerSandbox } from "./runner/docker";
import type { Run } from "./domain";
import { createIssueActivities } from "./issue/activities";
import { publishCollection } from "./temporal/artifacts";
import { artifactsRoot, workspaceRoot } from "./temporal/config";
import type { CodingInput, Fault, RunOptions } from "./temporal/protocol";
import { verify } from "./verify";
import { WorkspaceProvider } from "./workspace/provider";

const workspaces = new WorkspaceProvider(workspaceRoot, artifactsRoot, "durable");
const docker = new DockerSandbox();
export const { prepareIssue, executeIssue, verifyIssue, publishIssue } = createIssueActivities(workspaces, docker);

const getWorkspace = (runId: string) => workspaces.create(runId, Context.current().cancellationSignal);

function inject(options: RunOptions | undefined, fault: Fault) {
  if (options?.faults?.includes(fault) && Context.current().info.attempt === 1) {
    throw ApplicationFailure.retryable(`Injected first-attempt failure at ${fault}`, fault);
  }
}

export async function createWorkspace(runId: string, options?: RunOptions) {
  inject(options, "create_before");
  const workspace = await getWorkspace(runId);
  inject(options, "create_after");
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

export async function executeAgent(input: CodingInput) {
  return withHeartbeat("running", async (signal) => {
    const workspace = await getWorkspace(input.runId);
    const delayMs = input.options?.agentDelayMs ?? Number(process.env.FAKE_RUNNER_DELAY_MS ?? 2000);
    const faults = input.options?.faults;
    const outcome = faults?.includes("verification_failed") ? "unchanged"
      : faults?.includes("agent_failed") || process.env.FAKE_RUNNER_OUTCOME === "failure" ? "failure" : "success";
    const runner = new DockerFakeRunner(docker, { delayMs, outcome, logDir: artifactsRoot });
    const result = await runner.run({ ...input, cwd: workspace.path }, { signal });
    signal.throwIfAborted();
    return { status: result.status, exitCode: result.exitCode, threadId: result.threadId };
  });
}

export async function verifyAndCollect(input: CodingInput, run: Run, verifyAgent: boolean) {
  return withHeartbeat("verifying", async (signal) => {
    const workspace = await getWorkspace(input.runId);
    async function collect(staging?: string) {
      let verificationExitCode: number | null | undefined;
      if (verifyAgent) {
        const logfile = staging ? join(staging, "agent.jsonl") : workspaces.artifactPath(input.runId, "agent.jsonl");
        const verification = await verify(workspace.path, logfile, signal,
          (testName) => docker.execute({ ...input, cwd: workspace.path }, "verify", ["node", "--test", testName], signal));
        verificationExitCode = verification.exitCode;
      } else {
        const message = "Verification skipped because the Agent did not succeed.\n";
        if (staging) await writeFile(join(staging, "test.log"), message, { mode: 0o600 });
        else await workspaces.writeArtifact(input.runId, "test.log", message);
      }
      signal.throwIfAborted();
      const { artifactId } = await workspaces.collect(workspace, staging);
      const passed = verifyAgent && verificationExitCode === 0;
      await workspaces.summarize({
        ...run, artifactId, status: passed ? "completed" : "failed",
        result: { exitCode: run.result?.exitCode ?? null, threadId: run.result?.threadId, verificationExitCode },
      }, workspace, staging);
      return { passed, artifactId, verificationExitCode };
    }
    if (!input.options) return collect();
    const result = await publishCollection(join(artifactsRoot, input.runId), collect);
    inject(input.options, "collect_after");
    return result;
  });
}

export async function cleanupResources(runId: string, issueRun = false) {
  await docker.removeAbandoned(runId, issueRun ? undefined : async (container) => {
    const { status, stdout, stderr } = await docker.logs(container);
    if (status !== "succeeded") return;
    const directory = join(artifactsRoot, runId);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await Promise.allSettled([
        writeFile(join(directory, "agent.jsonl"), stdout, { flag: "wx", mode: 0o600 }),
        writeFile(join(directory, "agent.stderr.log"), stderr, { flag: "wx", mode: 0o600 }),
      ]);
    } catch {
      // Cleanup remains possible if the optional log destination is unavailable.
    }
  });
  await workspaces.destroy(runId);
  await workspaces.removeStaging(runId);
}

export async function destroyWorkspace(runId: string, options?: RunOptions) {
  inject(options, "destroy_before");
  try {
    await cleanupResources(runId, options?.issueNumber !== undefined);
  } catch {
    throw ApplicationFailure.retryable("Could not clean up Docker Workspace", "cleanup_failed");
  }
}
