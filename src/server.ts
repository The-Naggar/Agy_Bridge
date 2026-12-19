import crypto from "node:crypto";
import express from "express";
import { spawn } from "node:child_process";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig, type AppConfig } from "./config.js";
import { registerAuthRoutes, requireAuth } from "./auth.js";
import { validateWorkspacePath } from "./workspace.js";

type JobStatus = "running" | "completed" | "failed" | "timed_out";

interface JobRecord {
  jobId: string;
  status: JobStatus;
  workspace: string;
  cmd: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

const MAX_JOBS = 100;
const MAX_LOG_CHARS = 10 * 1024 * 1024;
const jobs = new Map<string, JobRecord>();

function appendCapped(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_LOG_CHARS) return combined;
  return combined.slice(combined.length - MAX_LOG_CHARS);
}

function pruneOldJobs(): void {
  if (jobs.size < MAX_JOBS) return;
  for (const [id, job] of jobs) {
    if (jobs.size < MAX_JOBS) break;
    if (job.status !== "running") jobs.delete(id);
  }
}

function startBackgroundJob(
  config: AppConfig,
  workspace: string,
  args: string[]
): JobRecord {
  pruneOldJobs();

  const jobId = crypto.randomBytes(8).toString("hex");
  const cmdLabel = `${config.agyBin} ${args.slice(0, -1).join(" ")}`.trim();

  const job: JobRecord = {
    jobId,
    status: "running",
    workspace,
    cmd: cmdLabel,
    startedAt: new Date().toISOString(),
    stdout: "",
    stderr: "",
  };
  jobs.set(jobId, job);

  const child = spawn(config.agyBin, args, {
    cwd: workspace,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const timer = setTimeout(() => {
    if (job.status === "running") {
      job.status = "timed_out";
      job.error = `Job exceeded AGY_TIMEOUT_MS (${config.agyTimeoutMs} ms) and was terminated.`;
      job.finishedAt = new Date().toISOString();
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }
  }, config.agyTimeoutMs);
  timer.unref();

  child.stdout?.on("data", (chunk: Buffer) => {
    job.stdout = appendCapped(job.stdout, chunk.toString("utf8"));
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    job.stderr = appendCapped(job.stderr, chunk.toString("utf8"));
  });

  child.on("error", (err) => {
    clearTimeout(timer);
    if (job.status === "running") {
      job.status = "failed";
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
      console.error(`[job ${jobId}] spawn error:`, err.message);
    }
  });

  child.on("close", (code) => {
    clearTimeout(timer);
    if (job.status === "running") {
      job.exitCode = code;
      job.status = code === 0 ? "completed" : "failed";
      job.finishedAt = new Date().toISOString();
      console.log(`[job ${jobId}] finished status=${job.status} exitCode=${code}`);
    }
  });

  console.log(`[dispatch] job=${jobId} cwd=${workspace} cmd=${cmdLabel}`);
  return job;
}

function createMcpServer(config: AppConfig): McpServer {
  const server = new McpServer({
    name: "antigravity-bridge",
    version: "1.0.0",
  });

  server.tool(
    "list_allowed_workspaces",
    "List the local workspace root directories allowlisted for Antigravity tasks.",
    {},
    async () => {
      const text =
        config.allowedWorkspaces.length > 0
          ? config.allowedWorkspaces.join("\n")
          : "No workspaces are currently allowlisted. Set ALLOWED_WORKSPACES in .env.";
      return { content: [{ type: "text", text }] };
    }
  );

  server.tool(
    "dispatch_to_antigravity",
    "Start a coding or workspace task asynchronously with the local Antigravity CLI agent inside an allowlisted directory. Returns a jobId immediately; poll get_job_status for completion and output.",
    {
      workspace: z.string().min(1).describe("Absolute path to the target local repository"),
      prompt: z.string().min(1).describe("Instructions for the Antigravity agent"),
      extraArgs: z
        .array(z.string())
        .optional()
        .describe("Optional extra CLI flags passed before the prompt"),
    },
    async ({ workspace, prompt, extraArgs }) => {
      const safeWorkspace = await validateWorkspacePath(workspace, config.allowedWorkspaces);
      const args = [...(extraArgs ?? []), config.agySubcommand, prompt];
      const job = startBackgroundJob(config, safeWorkspace, args);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                jobId: job.jobId,
                status: job.status,
                workspace: job.workspace,
                startedAt: job.startedAt,
                message: "Task started in background. Call get_job_status with this jobId to check progress and output.",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    "get_job_status",
    "Check the status and captured output of a background job started by dispatch_to_antigravity.",
    {
      jobId: z.string().min(1).describe("The jobId returned by dispatch_to_antigravity"),
    },
    async ({ jobId }) => {
      const job = jobs.get(jobId);
      if (!job) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Job "${jobId}" not found (it may have expired or the server restarted).`,
            },
          ],
        };
      }

      return {
        isError: job.status === "failed" || job.status === "timed_out",
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                jobId: job.jobId,
                status: job.status,
                workspace: job.workspace,
                startedAt: job.startedAt,
                finishedAt: job.finishedAt ?? null,
                exitCode: job.exitCode ?? null,
                error: job.error ?? null,
                stdout: job.stdout.trim() || "(no stdout yet)",
                stderr: job.stderr.trim() || null,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

const config = loadConfig();
const app = express();

app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "antigravity-bridge",
    allowedWorkspacesCount: config.allowedWorkspaces.length,
    oauthEnabled: Boolean(config.oauthClientId && config.oauthClientSecret),
    activeJobs: [...jobs.values()].filter((j) => j.status === "running").length,
  });
});

registerAuthRoutes(app, config);

app.post("/mcp", requireAuth(config), async (req, res) => {
  const server = createMcpServer(config);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[mcp] request error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

app.get("/mcp", requireAuth(config), (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless mode." },
    id: null,
  });
});

app.delete("/mcp", requireAuth(config), (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless mode." },
    id: null,
  });
});

app.listen(config.port, config.host, () => {
  console.log(`MCP bridge listening on http://${config.host}:${config.port}/mcp`);
  if (config.allowedWorkspaces.length === 0) {
    console.warn("WARNING: ALLOWED_WORKSPACES is empty. dispatch_to_antigravity will reject all paths until configured.");
  }
});
