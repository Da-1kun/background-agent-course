import {
  ActivityCancellationType, ApplicationFailure, CancellationScope, log, proxyActivities,
} from "@temporalio/workflow";
import type * as activities from "./activities";
import type { Run } from "./domain";

const setup = proxyActivities<typeof activities>({
  startToCloseTimeout: "20 seconds",
  scheduleToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 3, initialInterval: "1 second" },
});

const agent = proxyActivities<typeof activities>({
  startToCloseTimeout: "40 seconds",
  scheduleToCloseTimeout: "1 minute",
  heartbeatTimeout: "6 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 1 },
});

export async function codingWorkflow(input: { runId: string; prompt: string }) {
  const createdAt = new Date().toISOString();
  const run: Run = { id: input.runId, createdAt, updatedAt: createdAt, status: "provisioning" };
  let failed = false;
  try {
    await setup.createWorkspace(input.runId);
    run.workspaceId = input.runId;
    const result = await agent.executeAgent(input);
    run.result = { exitCode: result.exitCode, threadId: result.threadId };
    const verified = await agent.verifyAndCollect(input, run, result.status === "succeeded");
    if (result.status !== "succeeded") {
      throw ApplicationFailure.nonRetryable("Agent execution failed", result.status === "failed" ? "agent_failed" : result.status);
    }
    if (!verified.passed) {
      throw ApplicationFailure.nonRetryable("Independent tests failed", "verification_failed");
    }
    return {
      workspaceId: input.runId, artifactId: verified.artifactId,
      result: { ...run.result, verificationExitCode: verified.verificationExitCode },
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await CancellationScope.nonCancellable(() => setup.destroyWorkspace(input.runId));
    } catch (error) {
      if (!failed) throw error;
      log.error("Workspace cleanup failed", { runId: input.runId });
    }
  }
}
