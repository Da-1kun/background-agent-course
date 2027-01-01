export type RunStatus = "queued" | "running" | "completed" | "failed";

export type Run = {
  id: string;
  prompt: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  result?: {
    exitCode: number | null;
    threadId?: string;
    verificationExitCode?: number | null;
  };
  error?: { code: string; message: string };
};

export type ArtifactName = "agent.stdout.jsonl" | "agent.stderr.log" | "verification.log";
