import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DockerSandbox } from "../runner/docker";
import { assertRunId, WorkspaceProvider } from "./provider";

export async function recoverWorkspace(id: string, provider: WorkspaceProvider, docker: DockerSandbox) {
  assertRunId(id);
  const source = await readdir(provider.root);
  const matching = source.filter((name) => name === id || name.startsWith(`.provision-${id}-`));
  if (!matching.length) throw new Error("No Workspace marker for this run");

  for (const name of matching) {
    const owner = JSON.parse(await readFile(join(provider.root, name, "owner.json"), "utf8"));
    if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) throw new Error("Invalid Workspace owner");
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
      throw error;
    }
    throw new Error("Workspace owner is still running");
  }

  await docker.removeAbandoned(id);
  for (const name of matching) {
    await rm(join(provider.root, name), { recursive: true, force: true });
  }
}

if (require.main === module) {
  recoverWorkspace(process.argv[2] ?? "", new WorkspaceProvider(), new DockerSandbox()).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
