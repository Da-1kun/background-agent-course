import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { defaultLogDir, saveLogs } from "./logs";
import type { AgentRunner, RunnerEvent, RunnerResult, RunInput } from "./types";

type FakeRunnerOptions = {
  delayMs?: number;
  outcome?: "success" | "failure";
  logDir?: string;
};

export class FakeRunner implements AgentRunner {
  constructor(private readonly options: FakeRunnerOptions = {}) {}

  async run(input: RunInput, { signal }: { signal?: AbortSignal } = {}): Promise<RunnerResult> {
    let status: RunnerResult["status"];
    let error: string | undefined;
    try {
      await setTimeout(this.options.delayMs ?? 2_000, undefined, { signal });
      if (this.options.outcome === "failure") throw new Error("Simulated runner failure");

      const file = join(input.cwd, "calculate.mjs");
      const original = await readFile(file, { encoding: "utf8", signal });
      if (!original.includes("return a - b;")) throw new Error("Expected an unmodified Fixture");
      signal?.throwIfAborted();
      await writeFile(file, original.replace("return a - b;", "return a + b;"));
      status = "succeeded";
    } catch (cause) {
      status = signal?.aborted ? "aborted" : "failed";
      if (status === "failed") error = cause instanceof Error ? cause.message : String(cause);
    }

    const threadId = `fake-${input.runId}`;
    const events: RunnerEvent[] = [
      { type: "thread.started", thread_id: threadId },
      { type: status === "succeeded" ? "turn.completed" : "turn.failed", status },
    ];
    const stdout = events.map((event) => JSON.stringify(event) + "\n").join("");
    return {
      status,
      exitCode: status === "aborted" ? null : status === "succeeded" ? 0 : 1,
      threadId,
      events,
      ...await saveLogs(this.options.logDir ?? defaultLogDir, stdout, error ? error + "\n" : ""),
      error,
    };
  }
}
