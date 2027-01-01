import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Collection = { artifactId: string; passed: boolean; verificationExitCode?: number | null };

export async function publishCollection(directory: string, create: (staging: string) => Promise<Collection>) {
  const destination = join(directory, "collected");
  const load = async () => JSON.parse(await readFile(join(destination, "collection.json"), "utf8")) as Collection;
  try {
    return await load();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(directory, ".collect-"));
  try {
    const value = await create(staging);
    await writeFile(join(staging, "collection.json"), JSON.stringify(value), { mode: 0o600 });
    try {
      await rename(staging, destination);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return await load();
    }
    return value;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
