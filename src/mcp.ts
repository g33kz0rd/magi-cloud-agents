import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { HttpError } from "./errors.js";
import { queueClone, repoInfo, repoStatus, listRepos } from "./repos.js";
import { executePlan, sessionInfo } from "./sessions.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function text(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function failure(err: unknown) {
  const message = err instanceof HttpError ? err.message : err instanceof Error ? err.message : "internal error";
  return { content: [{ type: "text" as const, text: message }], isError: true as const };
}

export function buildMcpServer(): McpServer {
  const server = new McpServer({ name: "cloud-agent-mcp", version: "1.3.0" });

  server.registerTool(
    "add_repo",
    {
      title: "Add Repository (Async)",
      description:
        "Queues a GitHub repository to be cloned via the host gh CLI. Returns as soon as the job is accepted.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        repo: z.string().min(3).describe("owner/name or a github.com HTTPS URL"),
      },
    },
    async ({ repo }) => {
      try {
        const ack = queueClone({ repo });
        return text({
          status: "OK",
          accepted: true,
          message: `Request received. Cloning '${repo}' via host gh CLI in the background.`,
          repo,
          job_id: ack.job_id || null,
        });
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "execute_plan",
    {
      title: "Execute Plan in Repo (Async)",
      description:
        "Starts or replaces the active agent session on a repository, locks opencode or cursor-cli for that session, and feeds it a Markdown plan plus an optional HTML mockup. Returns as soon as the session is dispatched.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        repo: z.string().min(3).describe("Repository slug or id"),
        plan_md: z.string().min(1).describe("Markdown plan to execute"),
        mockup_html: z.string().optional().describe("Optional HTML mockup reference"),
        agent_cli: z.enum(["opencode", "cursor-cli"]).default("opencode"),
        branch: z.string().optional().describe("Branch to create or checkout"),
        model: z.string().optional().describe("Model override"),
      },
    },
    async ({ repo, plan_md, mockup_html, agent_cli, branch, model }) => {
      try {
        const ack = await executePlan({
          repo,
          plan_md,
          mockup_html: mockup_html ?? null,
          agent_cli,
          branch: branch ?? null,
          model: model ?? null,
        });
        return text({
          status: "OK",
          accepted: true,
          message: `Plan execution started in '${repo}' using ${ack.agent_cli}.`,
          repo,
          session_id: ack.session_id,
          agent_cli: ack.agent_cli,
          branch: ack.branch,
          has_mockup_html: Boolean(mockup_html),
        });
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_all_repos",
    {
      title: "Get All Repositories",
      description: "Lists registered repositories, clone status, and the active session lock. Repo info has no production or development URLs.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => text(listRepos()),
  );

  server.registerTool(
    "get_repo_info",
    {
      title: "Get Repository Information & Sessions",
      description: "Returns repository metadata, lock state, and sessions with their locked CLI. Repo info has no production or development URLs.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { repo: z.string().min(1).describe("Repository slug or id") },
    },
    async ({ repo }) => {
      try {
        return text(repoInfo(repo));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_version",
    {
      title: "Get Cloud Agent Version",
      description: "Returns the running cloud-agent version. The same value is public at GET /version.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => {
      let version = "0.0.0";
      try {
        version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim() || version;
      } catch {
        /* keep default */
      }
      return text({ ok: true, service: "cloud-agent", version });
    },
  );

  server.registerTool(
    "get_repo_status",
    {
      title: "Get Repository Git & Clone Status",
      description:
        "Returns error, cloned_success, changes_not_pushed, or everything_pushed for the repository working tree.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { repo: z.string().min(1).describe("Repository slug or id") },
    },
    async ({ repo }) => {
      try {
        return text(await repoStatus(repo));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "get_session_info",
    {
      title: "Get Session Status & Last Agent Message",
      description: "Returns working, finished, suspended, or error, plus the locked CLI and the latest terminal text.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { session_id: z.string().min(1) },
    },
    async ({ session_id }) => {
      try {
        return text(await sessionInfo(session_id));
      } catch (err) {
        return failure(err);
      }
    },
  );

  return server;
}

export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
  await transport.handleRequest(req, res, body);
}
