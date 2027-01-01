import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const fixture = resolve(__dirname, "../fixtures/buggy-app");
const workspaceRoot = resolve(__dirname, "../.local");

export async function withFixtureWorkspace<T>(use: (cwd: string) => Promise<T>): Promise<T> {
  await mkdir(workspaceRoot, { recursive: true });
  const cwd = await mkdtemp(join(workspaceRoot, "fixture-"));
  try {
    await cp(fixture, cwd, { recursive: true });
    return await use(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
