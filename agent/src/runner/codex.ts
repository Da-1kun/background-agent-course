import { spawn } from "node:child_process";
import { defaultLogDir, saveLogs } from "./logs";
import type { AgentRunner, RunnerEvent, RunnerResult, RunInput } from "./types";

type CodexRunnerOptions = {
  executable?: string;
  logDir?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  isolated?: { env: NodeJS.ProcessEnv; args: string[] };
};

type StopReason = "timed_out" | "aborted" | "output_limit";

function readEvents(stdout: Buffer, truncated: boolean): RunnerEvent[] {
  const lines = stdout.toString("utf8").split("\n");
  if (truncated) lines.pop();

  const events: RunnerEvent[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === "object" && "type" in value && typeof value.type === "string") {
        events.push(value as RunnerEvent);
      }
    } catch {
      // Keep malformed lines in the raw log and continue reading events.
    }
  }

  return events;
}

export class CodexRunner implements AgentRunner {
  private readonly executable: string;
  private readonly logDir: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly isolated;

  constructor(options: CodexRunnerOptions = {}) {
    this.executable = options.executable ?? "codex";
    this.logDir = options.logDir ?? defaultLogDir;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
    this.isolated = options.isolated;

    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new RangeError("timeoutMs must be an integer between 1 and 2147483647");
    }
    if (!Number.isSafeInteger(this.maxOutputBytes) || this.maxOutputBytes < 1) {
      throw new RangeError("maxOutputBytes must be a positive safe integer");
    }
  }

  async run(input: RunInput, { signal }: { signal?: AbortSignal } = {}): Promise<RunnerResult> {
    if (signal?.aborted) {
      return {
        status: "aborted", exitCode: null, events: [],
        ...await saveLogs(this.logDir, "", ""),
      };
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let spawnError: Error | undefined;
    let stopReason: StopReason | undefined;
    let outputBytes = 0;
    let stdoutTruncated = false;
    const useProcessGroup = process.platform !== "win32";
    let processResult: { code: number | null; exitSignal: NodeJS.Signals | null };

    try {
      const child = spawn(
        this.executable,
        ["exec", "--json", ...(this.isolated?.args ?? ["--sandbox", "workspace-write"]), "--", input.prompt],
        { cwd: input.cwd, env: this.isolated?.env, shell: false, detached: useProcessGroup,
          stdio: ["ignore", "pipe", "pipe"] },
      );

      processResult = await new Promise((resolve) => {
        const stop = (reason: StopReason) => {
          if (stopReason) return;
          stopReason = reason;
          if (!child.pid) return;
          if (!useProcessGroup) {
            child.kill("SIGKILL");
            return;
          }
          try {
            // Kill the process group even if the CLI has already exited and a child still holds its pipes.
            process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
              spawnError ??= error as Error;
              child.kill("SIGKILL");
            }
          }
        };
        const onAbort = () => stop("aborted");
        const timer = setTimeout(() => stop("timed_out"), this.timeoutMs);

        const capture = (target: Buffer[], chunk: Buffer) => {
          const length = Math.min(chunk.length, this.maxOutputBytes - outputBytes);
          if (length) target.push(chunk.subarray(0, length));
          outputBytes += length;
          if (length < chunk.length) {
            if (target === stdout) stdoutTruncated = true;
            stop("output_limit");
          }
        };

        child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
        child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
        child.on("error", (error) => { spawnError ??= error; });
        child.once("close", (code, exitSignal) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve({ code, exitSignal });
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    } catch (error) {
      spawnError = error as Error;
      processResult = { code: null, exitSignal: null };
    }

    const stdoutLog = Buffer.concat(stdout);
    const events = readEvents(stdoutLog, stdoutTruncated);
    const thread = events.find((event) => event.type === "thread.started" && typeof event.thread_id === "string");
    const status = stopReason ?? (spawnError ? "start_error" : processResult.code === 0 ? "succeeded" : "failed");

    return {
      status,
      exitCode: spawnError && !stopReason ? null : processResult.code,
      threadId: thread?.thread_id as string | undefined,
      events,
      ...await saveLogs(this.logDir, stdoutLog, Buffer.concat(stderr)),
      error: spawnError?.message ?? (processResult.exitSignal ? `Process received ${processResult.exitSignal}` : undefined),
    };
  }
}
