import { NativeConnection, Worker } from "@temporalio/worker";
import * as activities from "./activities";
import { address, namespace, taskQueue } from "./temporal/config";

async function main() {
  const connection = await NativeConnection.connect({ address });
  try {
    const worker = await Worker.create({
      connection, namespace, taskQueue,
      workflowsPath: require.resolve("./workflows"),
      activities,
      maxConcurrentActivityTaskExecutions: 2,
      maxHeartbeatThrottleInterval: 2_000,
    });
    await worker.run();
  } finally {
    await connection.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
