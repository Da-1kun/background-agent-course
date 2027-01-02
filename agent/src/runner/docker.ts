import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { assertRunId } from "../workspace/provider";
import { defaultLogDir } from "./logs";
import type { AgentRunner, RunInput, RunnerEvent, RunnerResult } from "./types";

const exec = promisify(execFile);
const label = "background-agent-course.run";
type Phase = "run" | "verify";
type ProcessResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  status: RunnerResult["status"];
};

export class DockerCleanupError extends Error {}

export class DockerSandbox {
  constructor(private readonly executable = "docker") {}

  async execute(input: RunInput, phase: Phase, command: string[], signal?: AbortSignal,
    trustedTest?: string): Promise<ProcessResult> {
    assertRunId(input.runId);
    if (!isAbsolute(input.cwd) || input.cwd.includes(",")) throw new Error("Unsupported Workspace path");
    if (signal?.aborted) return { stdout: "", stderr: "", exitCode: null, status: "aborted" };

    const name = `agent-${input.runId}-${phase}`;
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined) throw new Error("Docker Workspace requires a Unix host");
    const mount = `type=bind,source=${input.cwd},target=/workspace${phase === "verify" ? ",readonly" : ""}`;
    if (trustedTest && (phase !== "verify" || !isAbsolute(trustedTest) || trustedTest.includes(","))) {
      throw new Error("Unsupported trusted test path");
    }

    const created = await this.call([
      "create", "--name", name, "--label", `${label}=${input.runId}`, "--pull", "never",
      "--init", "--network", "none", "--cpus", "1", "--memory", "512m", "--pids-limit", "128",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m", "--user", `${uid}:${gid}`,
      "--env", "HOME=/tmp", "--mount", mount, "--workdir", "/workspace",
      ...(trustedTest ? ["--log-driver", "none", "--mount",
        `type=bind,source=${trustedTest},target=/opt/agent/issue.test.mjs,readonly`] : []),
      "background-agent-lab:local", ...command,
    ], 5_000);
    if (created.status !== "succeeded") {
      if (created.status === "timed_out" || created.status === "output_limit") {
        try {
          await this.removeAbandoned(input.runId);
        } catch {
          throw new DockerCleanupError("Could not confirm cleanup after Docker create failed");
        }
      }
      return { ...created, status: "start_error" };
    }

    const container = created.stdout.trim();
    if (!/^[a-f\d]{64}$/.test(container)) throw new Error("Invalid container ID from Docker");
    let result: ProcessResult;
    try {
      result = signal?.aborted
        ? { stdout: "", stderr: "", exitCode: null, status: "aborted" }
        : await this.call(["start", "--attach", container], 30_000, signal);
    } finally {
      const removed = await this.call(["rm", "--force", container], 5_000);
      if (removed.status !== "succeeded" && !/No such container/i.test(removed.stderr)) {
        throw new DockerCleanupError("Docker container cleanup failed");
      }
    }
    return result;
  }

  async removeAbandoned(runId: string, beforeRemove?: (container: string) => Promise<void>) {
    assertRunId(runId);
    const matches = await this.call([
      "ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}=${runId}`,
    ], 5_000);
    if (matches.status !== "succeeded") throw new Error("Could not list Docker containers");
    for (const container of matches.stdout.trim().split(/\s+/).filter(Boolean)) {
      if (!/^[a-f\d]{64}$/.test(container)) throw new Error("Invalid container ID from Docker");
      try {
        await beforeRemove?.(container);
      } finally {
        const removed = await this.call(["rm", "--force", container], 5_000);
        if (removed.status !== "succeeded" && !/No such container/i.test(removed.stderr)) {
          throw new Error("Could not remove abandoned container");
        }
      }
    }
  }

  async logs(container: string) {
    if (!/^[a-f\d]{64}$/.test(container)) throw new Error("Invalid container ID from Docker");
    return this.call(["logs", container], 3_000);
  }

  private async call(args: string[], timeout: number, signal?: AbortSignal): Promise<ProcessResult> {
    try {
      const { stdout, stderr } = await exec(this.executable, args, {
        timeout, signal, killSignal: "SIGKILL", maxBuffer: 128 * 1024,
      });
      return { stdout, stderr, exitCode: 0, status: "succeeded" };
    } catch (cause) {
      const error = cause as Error & {
        code?: number | string; killed?: boolean; stdout?: string; stderr?: string;
      };
      const status: ProcessResult["status"] = signal?.aborted ? "aborted"
        : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output_limit"
        : error.killed ? "timed_out"
        : typeof error.code === "number" ? "failed"
        : "start_error";
      return {
        status,
        stdout: error.stdout ?? "",
        stderr: error.stderr || `Docker process ended with status ${status}.\n`,
        exitCode: typeof error.code === "number" ? error.code : null,
      };
    }
  }
}

export class DockerFakeRunner implements AgentRunner {
  constructor(
    private readonly sandbox: DockerSandbox,
    private readonly options: { delayMs?: number; outcome?: "success" | "failure" | "unchanged"; logDir?: string } = {},
  ) {}

  async run(input: RunInput, { signal }: { signal?: AbortSignal } = {}): Promise<RunnerResult> {
    const result = await this.sandbox.execute(input, "run", [
      "node", "/opt/agent/fake-runner.mjs", input.runId,
      String(this.options.delayMs ?? 2_000), this.options.outcome ?? "success",
    ], signal);
    const directory = join(this.options.logDir ?? defaultLogDir, input.runId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const logPath = join(directory, "agent.jsonl");
    const stderrPath = join(directory, "agent.stderr.log");
    await Promise.all([
      writeFile(logPath, result.stdout, { flag: "wx", mode: 0o600 }),
      writeFile(stderrPath, result.stderr, { flag: "wx", mode: 0o600 }),
    ]);
    const events: RunnerEvent[] = [];
    for (const line of result.stdout.split("\n")) {
      try {
        const event = JSON.parse(line);
        if (event && typeof event.type === "string") events.push(event);
      } catch {
        // Non-JSON diagnostics remain available in the raw log.
      }
    }
    const threadId = events.find((event) => event.type === "thread.started")?.thread_id;
    return {
      status: result.status, exitCode: result.exitCode, logPath, stderrPath, events,
      threadId: typeof threadId === "string" ? threadId : undefined,
    };
  }
}
