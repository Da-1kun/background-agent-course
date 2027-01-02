export type RunStatus = "queued" | "provisioning" | "running" | "verifying" |
  "awaiting_approval" | "publishing" | "completed" | "failed" | "rejected" | "cancelling" | "cancelled";

export type Run = {
  id: string;
  prompt?: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  workspaceId?: string;
  artifactId?: string;
  draftPr?: { number: number; url: string; branch: string };
  stateAvailable?: boolean;
  result?: {
    exitCode: number | null;
    threadId?: string;
    verificationExitCode?: number | null;
  };
  error?: { code: string; message: string };
};

export type ArtifactName = "agent.stdout.jsonl" | "agent.jsonl" | "agent.stderr.log" |
  "verification.log" | "test.log" | "patch.diff" | "summary.json";
