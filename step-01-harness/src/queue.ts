import { randomUUID } from "node:crypto";
import type { ArtifactName, Run } from "./domain";
import type { AgentRunner } from "./runner/types";
import { verify } from "./verify";
import { withFixtureWorkspace } from "./workspace";

type Entry = { run: Run; artifacts: Map<ArtifactName, string> };

const concurrency = 2;
const pendingLimit = 100;

export class RunQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly pending: Entry[] = [];
  private active = 0;

  constructor(private readonly runner: AgentRunner, private readonly timeoutMs = 30_000) {}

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
      entry.run.status = "running";
      entry.run.updatedAt = new Date().toISOString();
      void this.execute(entry).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async execute({ run, artifacts }: Entry) {
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      await withFixtureWorkspace(async (cwd) => {
        signal.throwIfAborted();
        const result = await this.runner.run({ runId: run.id, cwd, prompt: run.prompt }, { signal });
        artifacts.set("agent.stdout.jsonl", result.logPath);
        artifacts.set("agent.stderr.log", result.stderrPath);
        run.result = { exitCode: result.exitCode, threadId: result.threadId };
        signal.throwIfAborted();

        if (result.status !== "succeeded" || result.exitCode !== 0) {
          run.error = { code: result.status === "succeeded" ? "failed" : result.status, message: "Runner failed." };
          return;
        }

        const verification = await verify(cwd, result.logPath, signal);
        artifacts.set("verification.log", verification.verificationPath);
        run.result.verificationExitCode = verification.exitCode;
        if (verification.exitCode !== 0) {
          run.error = { code: "verification_failed", message: "Independent Fixture verification failed." };
        }
      });
      signal.throwIfAborted();
    } catch {
      run.error = signal.aborted
        ? { code: "timed_out", message: "Run exceeded its execution deadline." }
        : { code: "run_error", message: "Run could not be executed or verified." };
    } finally {
      run.status = run.error ? "failed" : "completed";
      run.updatedAt = new Date().toISOString();
    }
  }
}
