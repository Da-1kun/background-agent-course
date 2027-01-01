import { readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { setTimeout } from "node:timers/promises";

const [runId, delayMs, outcome] = process.argv.slice(2);
const threadId = `fake-${runId}`;
console.log(JSON.stringify({ type: "thread.started", thread_id: threadId }));

try {
  if (Object.values(networkInterfaces()).flat().some((address) => !address.internal)) {
    throw new Error("Expected only loopback network interfaces");
  }
  await setTimeout(Number(delayMs));
  if (outcome === "failure") throw new Error("Simulated runner failure");
  const file = "/workspace/calculate.mjs";
  const source = await readFile(file, "utf8");
  if (!source.includes("return a - b;")) throw new Error("Expected an unmodified Fixture");
  if (outcome !== "unchanged") await writeFile(file, source.replace("return a - b;", "return a + b;"));
  console.log(JSON.stringify({ type: "turn.completed" }));
} catch (error) {
  console.error(error.message);
  console.log(JSON.stringify({ type: "turn.failed" }));
  process.exitCode = 1;
}
