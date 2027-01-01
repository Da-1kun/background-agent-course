import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const testName = "calculate.test.mjs";
const originalTest = resolve(__dirname, "../fixtures/buggy-app", testName);

type TestExecutor = (testName: string) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>;

export async function verify(cwd: string, logPath: string, signal: AbortSignal, execute?: TestExecutor) {
  const [expected, actual] = await Promise.all([
    readFile(originalTest, { signal }),
    readFile(join(cwd, testName), { signal }),
  ]);
  const verificationPath = join(dirname(logPath), execute ? "test.log" : "verification.log");
  let output: string;
  let exitCode: number | null;

  if (!expected.equals(actual)) {
    output = "The Workspace test differs from the original Fixture test.\n";
    exitCode = null;
  } else if (execute) {
    const result = await execute(testName);
    output = result.stdout + result.stderr;
    exitCode = result.exitCode;
  } else {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    try {
      const { stdout, stderr } = await exec(process.execPath, ["--test", testName], {
        cwd, env, signal, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      });
      output = stdout + stderr;
      exitCode = 0;
    } catch (cause) {
      signal.throwIfAborted();
      const error = cause as Error & { code?: string | number; stdout?: string; stderr?: string };
      exitCode = typeof error.code === "number" ? error.code : null;
      output = (error.stdout ?? "") + (error.stderr ?? "");
      if (exitCode === null) output += `Verification process error: ${error.code ?? "unknown"}\n`;
    }
  }

  await writeFile(verificationPath, output, { flag: "wx", mode: 0o600 });
  return { exitCode, verificationPath };
}
