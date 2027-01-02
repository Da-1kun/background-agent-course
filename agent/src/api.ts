import { serve } from "@hono/node-server";
import { Client, Connection } from "@temporalio/client";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { open } from "node:fs/promises";
import type { ArtifactName } from "./domain";
import { RunQueue } from "./queue";
import { DockerFakeRunner, DockerSandbox } from "./runner/docker";
import { FakeRunner } from "./runner/fake";
import { TemporalBackend } from "./temporal/backend";
import { address, namespace } from "./temporal/config";
import { isRunOptions } from "./temporal/protocol";
import { WorkspaceProvider } from "./workspace/provider";

const maxBodyBytes = 16 * 1024;
const maxPromptBytes = 4 * 1024;
const maxArtifactBytes = 1024 * 1024;

export function createApp(queue: RunQueue | TemporalBackend = new RunQueue(new FakeRunner())) {
  const app = new Hono();
  const boundedBody = bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) => c.json({ error: "body_too_large" }, 413),
  });
  app.post("/runs", boundedBody, async (c) => {
    if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return c.json({ error: "expected_json" }, 415);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => key !== "prompt" && (key !== "options" || !(queue instanceof TemporalBackend)))) {
      return c.json({ error: "expected_prompt_only" }, 400);
    }
    const options = "options" in body ? body.options : undefined;
    if (options !== undefined && !isRunOptions(options)) return c.json({ error: "invalid_run_options" }, 400);
    const prompt = "prompt" in body ? body.prompt : options?.issueNumber ? "" : undefined;
    if (typeof prompt !== "string" || (!prompt.trim() && !options?.issueNumber)) {
      return c.json({ error: "expected_prompt_only" }, 400);
    }
    if (Buffer.byteLength(prompt) > maxPromptBytes) {
      return c.json({ error: "prompt_too_large" }, 413);
    }
    const accepted = queue instanceof TemporalBackend
      ? await queue.enqueue(prompt, options)
      : await queue.enqueue(prompt);
    return accepted ? c.json(accepted, 202) : c.json({ error: "queue_full" }, 503);
  });

  if (queue instanceof TemporalBackend) {
    app.post("/runs/:id/approve", boundedBody, async (c) => {
      const body: unknown = await c.req.json().catch(() => undefined);
      if (!body || typeof body !== "object" || !("decision" in body) || Object.keys(body).length !== 1 ||
          (body.decision !== "approved" && body.decision !== "rejected")) {
        return c.json({ error: "invalid_approval_decision" }, 400);
      }
      const status = await queue.approve(c.req.param("id"), body.decision);
      if (status === 404) return c.json({ error: "run_not_found" }, status);
      if (status === 503) return c.json({ error: "worker_state_unavailable" }, status);
      if (status === 409) return c.json({ error: "run_not_awaiting_approval" }, status);
      return c.json({ status: "accepted" }, status);
    });

    app.post("/runs/:id/cancel", async (c) => {
      const status = await queue.cancel(c.req.param("id"));
      if (status === 404) return c.json({ error: "run_not_found" }, status);
      if (status === 409) return c.json({ error: "run_already_closed" }, status);
      return c.json({ status: "accepted" }, status);
    });
  }

  app.get("/runs/:id", async (c) => {
    const run = await queue.get(c.req.param("id"));
    return run ? c.json(run) : c.json({ error: "run_not_found" }, 404);
  });

  app.get("/runs/:id/artifacts", async (c) => {
    const id = c.req.param("id");
    const artifacts = await queue.getArtifacts(id);
    if (!artifacts) return c.json({ error: "run_not_found" }, 404);
    return c.json({
      artifacts: [...artifacts.keys()].map((name) => ({ name, href: `/runs/${id}/artifacts/${name}` })),
    });
  });

  app.get("/runs/:id/artifacts/:name", async (c) => {
    const name = c.req.param("name") as ArtifactName;
    const path = (await queue.getArtifacts(c.req.param("id")))?.get(name);
    if (!path) return c.json({ error: "artifact_not_found" }, 404);
    try {
      const file = await open(path, "r");
      try {
        const { size } = await file.stat();
        if (size > maxArtifactBytes) return c.json({ error: "artifact_too_large" }, 413);
        const buffer = new Uint8Array(size);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await file.read(buffer, offset, size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return c.body(buffer.subarray(0, offset), 200, {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        });
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: "artifact_not_found" }, 404);
      }
      throw error;
    }
  });

  return app;
}

async function main() {
  const port = Number(process.env.PORT ?? 3000);
  const delayMs = Number(process.env.FAKE_RUNNER_DELAY_MS ?? 2000);
  const outcome = process.env.FAKE_RUNNER_OUTCOME ?? "success";
  const mode = process.env.RUNNER_MODE ?? "host";
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
  if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
    throw new Error("Invalid FAKE_RUNNER_DELAY_MS");
  }
  if (outcome !== "success" && outcome !== "failure") throw new Error("Invalid FAKE_RUNNER_OUTCOME");
  if (mode !== "host" && mode !== "docker" && mode !== "temporal") throw new Error("Invalid RUNNER_MODE");

  const docker = new DockerSandbox();
  const queue = mode === "temporal"
    ? new TemporalBackend(new Client({ connection: await Connection.connect({ address }), namespace }))
    : mode === "docker"
    ? new RunQueue(new DockerFakeRunner(docker, { delayMs, outcome }), 30_000, {
      docker, workspaces: new WorkspaceProvider(),
    })
    : new RunQueue(new FakeRunner({ delayMs, outcome }));
  const app = createApp(queue);
  serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (address) => {
    console.log(`Listening on http://${address.address}:${address.port}`);
  });
}

if (require.main === module) {
  void main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
