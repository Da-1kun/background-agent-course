export type RunInput = {
  runId: string;
  cwd: string;
  prompt: string;
};

export type RunnerEvent = Record<string, unknown> & { type: string };

export type RunnerResult = {
  status: "succeeded" | "failed" | "start_error" | "timed_out" | "aborted" | "output_limit";
  exitCode: number | null;
  threadId?: string;
  events: RunnerEvent[];
  logPath: string;
  stderrPath: string;
  error?: string;
};

export interface AgentRunner {
  run(input: RunInput, options?: { signal?: AbortSignal }): Promise<RunnerResult>;
}
