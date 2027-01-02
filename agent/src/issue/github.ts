import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type Draft = { number: number; url: string; branch: string };
export type IssueTarget = { repository: string; base: string };
export type Issue = { title: string; body: string };

export interface IssueRemote {
  target: IssueTarget;
  readIssue(number: number, signal: AbortSignal): Promise<Issue>;
  checkout(path: string, signal: AbortSignal): Promise<string>;
  push(path: string, branch: string, signal: AbortSignal): Promise<void>;
  draft(number: number, branch: string, signal: AbortSignal): Promise<Draft>;
}

export async function issueGit(cwd: string, signal: AbortSignal, args: string[], config: string[][] = []) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(config.length),
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  };
  config.forEach(([key, value], index) => {
    env["GIT_CONFIG_KEY_" + index] = key;
    env["GIT_CONFIG_VALUE_" + index] = value;
  });
  try {
    const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd, signal, env, timeout: 25_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
    });
    return stdout.trim();
  } catch {
    signal.throwIfAborted();
    throw new Error("Issue Git operation failed");
  }
}

export async function checkoutBase(path: string, url: string, base: string, signal: AbortSignal, config?: string[][]) {
  await issueGit(path, signal, ["init", "--template="]);
  await issueGit(path, signal, ["fetch", "--no-tags", "--depth=1", "--", url, "refs/heads/" + base], config);
  await issueGit(path, signal, ["checkout", "--detach", "FETCH_HEAD"]);
  return issueGit(path, signal, ["rev-parse", "HEAD"]);
}

type Pull = { number: number; html_url: string; draft: boolean; base: { ref: string } };

export class GitHubIssueRemote implements IssueRemote {
  constructor(readonly target: IssueTarget, private readonly token: string) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(target.repository) || target.repository.split("/").some((p) => p === "." || p === "..") ||
        !/^[a-zA-Z0-9][a-zA-Z0-9./_-]*$/.test(target.base) || !token || /[\r\n]/.test(token)) {
      throw new Error("Set ISSUE_REPOSITORY, ISSUE_BASE_BRANCH and ISSUE_GITHUB_TOKEN on the worker");
    }
  }

  private get url() {
    return "https://github.com/" + this.target.repository + ".git";
  }

  private get config() {
    return [
      ["http.followRedirects", "false"],
      ["http.extraHeader", "Authorization: Basic " + Buffer.from("x-access-token:" + this.token).toString("base64")],
    ];
  }

  private async api<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
    const response = await fetch("https://api.github.com/repos/" + this.target.repository + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: {
        Authorization: "Bearer " + this.token,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new Error("GitHub operation failed (HTTP " + response.status + ")");
    return await response.json() as T;
  }

  async readIssue(number: number, signal: AbortSignal) {
    const issue = await this.api<{ title: string; body: string | null; pull_request?: unknown }>("/issues/" + number, signal);
    if (issue.pull_request) throw new Error("The selected number is a pull request");
    return { title: issue.title, body: issue.body ?? "" };
  }

  checkout(path: string, signal: AbortSignal) {
    return checkoutBase(path, this.url, this.target.base, signal, this.config);
  }

  async push(path: string, branch: string, signal: AbortSignal) {
    const ref = "refs/heads/" + branch;
    const commit = await issueGit(path, signal, ["rev-parse", "HEAD"]);
    const existing = await issueGit(path, signal, ["ls-remote", "--refs", "--", this.url, ref], this.config);
    if (existing === commit + "\t" + ref) return;
    if (existing) throw new Error("The draft branch already points to a different commit");
    await issueGit(path, signal, ["-c", "push.followTags=false", "push", "--force-with-lease=" + ref + ":",
      "--", this.url, "HEAD:" + ref], this.config);
  }

  async draft(number: number, branch: string, signal: AbortSignal) {
    const owner = this.target.repository.split("/")[0];
    const query = new URLSearchParams({ state: "all", head: owner + ":" + branch });
    const existing = await this.api<Pull[]>("/pulls?" + query, signal);
    const pull = existing[0] ?? await this.api<Pull>("/pulls", signal, {
      title: "Fix issue #" + number,
      body: "Proposed fix for #" + number + ".",
      head: branch,
      base: this.target.base,
      draft: true,
    });
    if (!pull.draft || pull.base.ref !== this.target.base) throw new Error("The existing PR differs from the requested draft");
    return { number: pull.number, url: pull.html_url, branch };
  }
}
