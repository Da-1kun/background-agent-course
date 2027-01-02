import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Run } from "../domain";

const exec = promisify(execFile);
const fixture = resolve(__dirname, "../../fixtures/buggy-app");
const maxDiffBytes = 256 * 1024;

export function assertRunId(id: string) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) {
    throw new Error("Invalid run ID");
  }
}

async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  const { stdout } = await exec("git", args, {
    cwd, signal, killSignal: "SIGKILL", maxBuffer: maxDiffBytes,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout;
}

export type Workspace = { id: string; path: string; initialCommit: string };
type Owner = { pid: number; initialCommit?: string };

export class WorkspaceProvider {
  constructor(
    readonly root = resolve(__dirname, "../../workspaces"),
    readonly artifactsRoot = resolve(__dirname, "../../artifacts"),
    private readonly ownership: "process" | "durable" = "process",
  ) {}

  async create(id: string, signal: AbortSignal, provision?: (path: string) => Promise<void>): Promise<Workspace> {
    assertRunId(id);
    signal.throwIfAborted();
    const destination = join(this.root, id);
    const existing = await this.readReady(id);
    if (existing) return existing;

    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(this.root, `.provision-${id}-`));
    const path = join(staging, "fixture");
    try {
      const marker = join(staging, "owner.json");
      await writeFile(marker, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
      if (!provision) {
        await cp(fixture, path, { recursive: true });
        await git(path, signal, "init", "--template=");
        await git(path, signal, "add", "--", ".");
        await git(path, signal, "-c", "user.name=Lab", "-c", "user.email=lab@example.invalid",
          "commit", "--no-gpg-sign", "-m", "initial fixture");
      } else {
        await provision(path);
      }
      const initialCommit = (await git(path, signal, "rev-parse", "HEAD")).trim();
      await writeFile(marker, JSON.stringify({ pid: process.pid, initialCommit }), { mode: 0o600 });
      signal.throwIfAborted();
      try {
        await rename(staging, destination);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        const winner = await this.readReady(id);
        if (winner) return winner;
        throw error;
      }

      return { id, path: join(destination, "fixture"), initialCommit };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async collect(workspace: Workspace, stagingDirectory?: string): Promise<{ artifactId: string; patchPath: string }> {
    const signal = AbortSignal.timeout(5_000);
    await git(workspace.path, signal, "add", "--intent-to-add", "--", ".");
    const diff = await git(workspace.path, signal, "diff", "--binary", "--no-ext-diff",
      "--no-textconv", workspace.initialCommit, "--");
    const patchPath = stagingDirectory ? join(stagingDirectory, "patch.diff")
      : await this.writeArtifact(workspace.id, "patch.diff", diff);
    if (stagingDirectory) await writeFile(patchPath, diff, { flag: "wx", mode: 0o600 });
    return { artifactId: workspace.id, patchPath };
  }

  artifactPath(id: string, name: "patch.diff" | "summary.json" | "agent.jsonl" | "test.log") {
    assertRunId(id);
    return join(this.artifactsRoot, id, name);
  }

  async writeArtifact(id: string, name: "patch.diff" | "summary.json" | "test.log", content: string) {
    const path = this.artifactPath(id, name);
    const directory = join(this.artifactsRoot, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path, content, { flag: "wx", mode: 0o600 });
    return path;
  }

  async summarize(run: Run, workspace: Workspace, stagingDirectory?: string) {
    const summary = JSON.stringify({ ...run, prompt: undefined, initialCommit: workspace.initialCommit }, null, 2) + "\n";
    if (!stagingDirectory) return this.writeArtifact(run.id, "summary.json", summary);
    const path = join(stagingDirectory, "summary.json");
    await writeFile(path, summary, { flag: "wx", mode: 0o600 });
    return path;
  }

  async destroy(id: string) {
    assertRunId(id);
    if (!await this.readReady(id)) return;
    await rm(join(this.root, id), { recursive: true, force: true });
  }

  get(id: string) {
    return this.readReady(id);
  }

  async removeStaging(id: string) {
    assertRunId(id);
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      if (name.startsWith(`.provision-${id}-`)) {
        await rm(join(this.root, name), { recursive: true, force: true });
      }
    }
  }

  private async readReady(id: string): Promise<Workspace | undefined> {
    assertRunId(id);
    const directory = join(this.root, id);
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid Workspace directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const owner: Owner = JSON.parse(await readFile(join(directory, "owner.json"), "utf8"));
    if ((this.ownership === "process" && owner.pid !== process.pid) || typeof owner.initialCommit !== "string" ||
        !/^[a-f\d]{40,64}$/.test(owner.initialCommit)) {
      throw new Error("Workspace belongs to a different process or is incomplete");
    }
    return { id, path: join(directory, "fixture"), initialCommit: owner.initialCommit };
  }
}
