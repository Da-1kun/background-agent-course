import { Client, Connection } from "@temporalio/client";
import { cleanupResources } from "../activities";
import { assertRunId } from "../workspace/provider";
import { address, namespace } from "./config";

export async function reclaimClosedRun(client: Client, id: string, ttlMs = 3_600_000) {
  assertRunId(id);
  const info = await client.workflow.getHandle(id).describe();
  if (info.type !== "codingWorkflow" || !info.closeTime || info.status.name === "RUNNING") {
    throw new Error("Workflow is active or does not belong to this project");
  }
  const age = Date.now() - info.closeTime.getTime();
  if (age < ttlMs) throw new Error("Closed Workflow is still within the retention window");
  await cleanupResources(id);
}

async function main() {
  const id = process.argv[2] ?? "";
  assertRunId(id);
  const ttlMs = Number(process.env.TEMPORAL_GC_TTL_MS ?? 3_600_000);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 100) throw new Error("Invalid TEMPORAL_GC_TTL_MS");
  const connection = await Connection.connect({ address });
  try {
    await reclaimClosedRun(new Client({ connection, namespace }), id, ttlMs);
    console.log(`Reclaimed closed Workflow ${id}`);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  void main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
