import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const defaultLogDir = resolve(__dirname, "../../artifacts");

export async function saveLogs(root: string, stdout: Buffer | string, stderr: Buffer | string) {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "run-"));
  const logPath = join(directory, "agent.stdout.jsonl");
  const stderrPath = join(directory, "agent.stderr.log");

  await Promise.all([
    writeFile(logPath, stdout, { mode: 0o600 }),
    writeFile(stderrPath, stderr, { mode: 0o600 }),
  ]);

  return { logPath, stderrPath };
}
