import {
  ActivityCancellationType, ActivityFailure, ApplicationFailure, CancellationScope,
  condition, defineQuery, defineSignal, isCancellation, log, proxyActivities, setHandler, sleep, TimeoutFailure,
} from "@temporalio/workflow";
import type * as activities from "./activities";
import type { Run } from "./domain";
import type { ReviewedIssue } from "./issue/activities";
import type { CodingInput, Decision, RunOptions } from "./temporal/protocol";

const setup = proxyActivities<typeof activities>({
  startToCloseTimeout: "20 seconds",
  scheduleToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 3, initialInterval: "1 second" },
});

const durableSetup = proxyActivities<typeof activities>({
  startToCloseTimeout: "20 seconds",
  scheduleToCloseTimeout: "1 minute",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 3, initialInterval: "1 second" },
});

const agent = proxyActivities<typeof activities>({
  startToCloseTimeout: "40 seconds",
  scheduleToCloseTimeout: "1 minute",
  heartbeatTimeout: "6 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 1 },
});

const collection = proxyActivities<Pick<typeof activities, "verifyAndCollect">>({
  startToCloseTimeout: "40 seconds",
  scheduleToCloseTimeout: "2 minutes",
  heartbeatTimeout: "6 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 3, initialInterval: "1 second" },
});

const issueSetup = proxyActivities<Pick<typeof activities, "prepareIssue" | "verifyIssue">>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "3 minutes",
  heartbeatTimeout: "6 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 2 },
});

const issueAgent = proxyActivities<Pick<typeof activities, "executeIssue">>({
  startToCloseTimeout: "3 minutes",
  heartbeatTimeout: "6 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 1 },
});

const issuePublish = proxyActivities<Pick<typeof activities, "publishIssue">>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "5 minutes",
  heartbeatTimeout: "6 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 2 },
});

export const statusQuery = defineQuery<Run>("status");
export const approvalSignal = defineSignal<[Decision]>("approval");

export async function codingWorkflow(input: CodingInput) {
  if (input.options) return durableRun(input, input.options);
  // Histories started before Step 5 retain the original Activity sequence.
  return basicRun(input);
}

async function durableRun(input: CodingInput, options: RunOptions): Promise<Run> {
  const createdAt = new Date().toISOString();
  const run: Run = { id: input.runId, createdAt, updatedAt: createdAt, status: "provisioning" };
  const update = (status: Run["status"]) => {
    run.status = status;
    run.updatedAt = new Date().toISOString();
  };
  let decision: Decision | undefined;
  let primaryError: unknown;
  const issue = options.issueNumber === undefined ? undefined
    : { runId: input.runId, number: options.issueNumber, prompt: input.prompt };
  let reviewed: ReviewedIssue | undefined;
  setHandler(statusQuery, () => run);
  setHandler(approvalSignal, (value) => {
    if (run.status === "awaiting_approval" && decision === undefined && (value === "approved" || value === "rejected")) {
      decision = value;
    }
  });

  try {
    try {
      if (issue) {
        const base = await issueSetup.prepareIssue(issue);
        run.workspaceId = input.runId;
        update("running");
        const result = await issueAgent.executeIssue(issue);
        run.result = { exitCode: result.exitCode };
        if (result.status !== "succeeded") {
          throw ApplicationFailure.nonRetryable("Codex execution failed", result.status);
        }
        update("verifying");
        const verified = await issueSetup.verifyIssue(issue, run, base);
        run.result.verificationExitCode = verified.verificationExitCode;
        run.artifactId = input.runId;
        if (!verified.passed) throw ApplicationFailure.nonRetryable("Independent tests failed", "verification_failed");
        reviewed = { ...base, patchSha256: verified.patchSha256 };
      } else {
        await durableSetup.createWorkspace(input.runId, options);
        run.workspaceId = input.runId;
        if (options.delayBeforeAgentMs) await sleep(options.delayBeforeAgentMs);
        update("running");
        const result = await agent.executeAgent(input);
        run.result = { exitCode: result.exitCode, threadId: result.threadId };
        update("verifying");
        const verified = await collection.verifyAndCollect(input, run, result.status === "succeeded");
        run.artifactId = verified.artifactId;
        run.result.verificationExitCode = verified.verificationExitCode;
        if (result.status !== "succeeded") {
          throw ApplicationFailure.nonRetryable("Agent execution failed", result.status === "failed" ? "agent_failed" : result.status);
        }
        if (!verified.passed) throw ApplicationFailure.nonRetryable("Independent tests failed", "verification_failed");
      }
    } catch (error) {
      primaryError = error;
      if (isCancellation(error)) update("cancelling");
      throw error;
    } finally {
      try {
        await CancellationScope.nonCancellable(() => durableSetup.destroyWorkspace(input.runId, options));
      } catch (error) {
        if (!primaryError) {
          throw ApplicationFailure.nonRetryable("Workspace cleanup failed", "cleanup_failed");
        }
        log.error("Workspace cleanup failed", { runId: input.runId });
      }
    }

    const scope = CancellationScope.current();
    if (scope.consideredCancelled) await scope.cancelRequested;
    if (issue || options.approvalRequired) {
      update("awaiting_approval");
      const received = await condition(() => decision !== undefined, options.approvalTimeoutMs ?? 3_600_000);
      if (!received || decision === "rejected") {
        run.error = received
          ? { code: "rejected", message: "Approval was rejected." }
          : { code: "approval_expired", message: "Approval deadline expired." };
        update("rejected");
        return run;
      }
    }
    if (issue && reviewed) {
      if (scope.consideredCancelled) await scope.cancelRequested;
      update("publishing");
      run.draftPr = await issuePublish.publishIssue(issue, reviewed);
    }
    update("completed");
    return run;
  } catch (error) {
    if (isCancellation(error)) {
      update("cancelled");
      throw error;
    }
    if (error instanceof ActivityFailure && error.cause instanceof TimeoutFailure) {
      run.error = { code: "timed_out", message: "Activity timed out" };
      update("failed");
      throw ApplicationFailure.nonRetryable("Activity timed out", "timed_out");
    }
    run.error = error instanceof ApplicationFailure
      ? { code: error.type ?? "failed", message: error.message }
      : { code: "failed", message: "Workflow failed." };
    update("failed");
    throw error;
  }
}

async function basicRun(input: CodingInput) {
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
