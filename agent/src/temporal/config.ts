import { join, resolve } from "node:path";

export const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
export const namespace = "default";
export const taskQueue = process.env.TEMPORAL_TASK_QUEUE ?? "background-agent";
const dataDir = resolve(process.env.TEMPORAL_DATA_DIR ?? join(__dirname, "../.."));
export const workspaceRoot = join(dataDir, "workspaces", "temporal");
export const artifactsRoot = join(dataDir, "artifacts");
