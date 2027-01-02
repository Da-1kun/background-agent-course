export const faults = [
  "create_before", "create_after", "agent_failed", "verification_failed", "collect_after", "destroy_before",
] as const;
export type Fault = typeof faults[number];
export type RunOptions = {
  issueNumber?: number;
  faults?: Fault[];
  delayBeforeAgentMs?: number;
  agentDelayMs?: number;
  approvalRequired?: boolean;
  approvalTimeoutMs?: number;
};
export type CodingInput = { runId: string; prompt: string; options?: RunOptions };
export type Decision = "approved" | "rejected";

export function isRunOptions(input: unknown): input is RunOptions {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if ("issueNumber" in input && Object.keys(input).some((key) => key !== "issueNumber" && key !== "approvalTimeoutMs")) {
    return false;
  }
  return Object.entries(input).every(([key, value]) => {
    switch (key) {
      case "issueNumber":
        return Number.isSafeInteger(value) && value > 0;
      case "faults":
        return Array.isArray(value) && value.length <= faults.length &&
          value.every((item) => faults.includes(item));
      case "approvalRequired":
        return typeof value === "boolean";
      case "delayBeforeAgentMs":
      case "agentDelayMs":
        return Number.isInteger(value) && value >= 0 && value <= 60_000;
      case "approvalTimeoutMs":
        return Number.isInteger(value) && value >= 100 && value <= 3_600_000;
      default:
        return false;
    }
  });
}
