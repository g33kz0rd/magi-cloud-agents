import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Cloud Agent — MCP Server (Compatible with Gemini & stdio/HTTP MCP clients)
 *
 * Restricted to im.geekah@gmail.com via Control Plane Google OAuth Bearer verification.
 * GitHub operations rely on the host's pre-authenticated `gh` CLI.
 *
 * Exposes a 2-tier tool architecture:
 *   1. Mutating / Asynchronous Tools (Fire-and-forget; return immediate OK ACK)
 *      - add_repo
 *      - execute_plan (supports locked agent_cli: 'opencode' | 'cursor-cli')
 *   2. Read-Only / Inspection Tools (Synchronous state & status queries)
 *      - get_all_repos
 *      - get_repo_info
 *      - get_repo_status
 *      - get_session_info
 */

const CONTROL_PLANE_URL =
  process.env.CLOUD_AGENT_API_URL || "http://127.0.0.1:4000/api";
const CONTROL_PLANE_TOKEN = process.env.CLOUD_AGENT_API_TOKEN || "";

function controlPlaneOrigin() {
  const url = new URL(CONTROL_PLANE_URL);
  return `${url.protocol}//${url.host}`;
}

function omitTargetUrls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitTargetUrls);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "prod_url" || key === "dev_url") continue;
    out[key] = omitTargetUrls(item);
  }
  return out;
}

async function callControlPlane<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${CONTROL_PLANE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(CONTROL_PLANE_TOKEN
        ? { Authorization: `Bearer ${CONTROL_PLANE_TOKEN}` }
        : {}),
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Control Plane API error (${res.status} ${res.statusText}): ${errBody}`
    );
  }

  return (await res.json()) as T;
}

const server = new McpServer({
  name: "cloud-agent-mcp",
  version: "1.3.0",
});

// ============================================================================
// TIER 1: MUTATING / ASYNCHRONOUS TOOLS
// These dispatch background jobs on the host and return an immediate OK ACK.
// ============================================================================

server.registerTool(
  "add_repo",
  {
    title: "Add Repository (Async)",
    description:
      "Queues a GitHub repository to be cloned onto the bare-metal NVMe host via the host's authenticated `gh` CLI. Cloning only needs the repository. Returns immediately once accepted.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      repo: z
        .string()
        .min(3)
        .describe(
          "GitHub repository slug in 'owner/name' format (e.g. 'acme/backend-api') or full HTTPS clone URL."
        ),
    },
  },
  async ({ repo }) => {
    const ack = await callControlPlane<{ job_id?: string; repo_id?: string }>(
      "/repos/async",
      {
        method: "POST",
        body: JSON.stringify({ repo }),
      }
    );

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "OK",
              accepted: true,
              message: `Request received. Cloning '${repo}' via host gh CLI in the background.`,
              repo,
              job_id: ack.job_id ?? null,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  "execute_plan",
  {
    title: "Execute Plan in Repo (Async)",
    description:
      "Starts or replaces the active agent session on the specified repository (enforcing the 1-active-session-per-repo lock), locks the chosen CLI runtime ('opencode' or 'cursor-cli') for that session, and feeds it a Markdown implementation plan and an optional HTML mockup file. Returns immediately once dispatched.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      repo: z
        .string()
        .min(3)
        .describe(
          "Target cloned repository slug (e.g. 'acme/backend-api') or project ID."
        ),
      plan_md: z
        .string()
        .min(1)
        .describe(
          "The implementation plan in Markdown (.md content) to execute inside the repository."
        ),
      mockup_html: z
        .string()
        .optional()
        .describe(
          "Optional single-file HTML (.html content) serving as a UI/UX visual reference mockup for the agent."
        ),
      agent_cli: z
        .enum(["opencode", "cursor-cli"])
        .default("opencode")
        .describe(
          "Agent CLI runtime to launch for this session ('opencode' or 'cursor-cli'). Locked once the session starts and cannot be changed later."
        ),
      branch: z
        .string()
        .optional()
        .describe(
          "Optional git branch name to create/checkout for this session (defaults to an auto-generated plan branch)."
        ),
      model: z
        .string()
        .optional()
        .describe(
          "Optional model override (e.g. 'anthropic/claude-sonnet-4-6', 'amazon-ergo/ergo-pro', 'xai/grok-3')."
        ),
    },
  },
  async ({ repo, plan_md, mockup_html, agent_cli, branch, model }) => {
    const ack = await callControlPlane<{
      session_id?: string;
      branch?: string;
      agent_cli?: "opencode" | "cursor-cli";
    }>("/sessions/execute-plan", {
      method: "POST",
      body: JSON.stringify({
        repo,
        plan_md,
        mockup_html: mockup_html ?? null,
        agent_cli,
        branch: branch ?? null,
        model: model ?? null,
      }),
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "OK",
              accepted: true,
              message: `Plan execution received and started asynchronously in '${repo}' using ${agent_cli}.`,
              repo,
              session_id: ack.session_id ?? null,
              agent_cli: ack.agent_cli ?? agent_cli,
              branch: ack.branch ?? branch ?? null,
              has_mockup_html: Boolean(mockup_html),
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// ============================================================================
// TIER 2: READ-ONLY / INSPECTION TOOLS
// Synchronous queries for inspecting repositories, git states, and sessions.
// ============================================================================

server.registerTool(
  "get_all_repos",
  {
    title: "Get All Repositories",
    description:
      "Lists all repositories registered on the Cloud Agent host along with clone status and active session lock status. Repository info does not include production or development URLs.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {},
  },
  async () => {
    const data = await callControlPlane<{ repos: unknown[] }>("/repos", {
      method: "GET",
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(omitTargetUrls(data), null, 2),
        },
      ],
    };
  }
);

server.registerTool(
  "get_version",
  {
    title: "Get Cloud Agent Version",
    description:
      "Returns the running cloud-agent version. The same value is on the login page and at GET /version.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {},
  },
  async () => {
    const res = await fetch(`${controlPlaneOrigin()}/version`);
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `Control Plane version error (${res.status} ${res.statusText}): ${errBody}`
      );
    }
    const data = await res.json();
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
    };
  }
);

server.registerTool(
  "get_repo_info",
  {
    title: "Get Repository Information & Sessions",
    description:
      "Returns detailed metadata for a specific repository, including its active lock state and all associated sessions (with each session's locked agent_cli runtime). Production and development URLs are not part of repository info.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      repo: z
        .string()
        .min(1)
        .describe("Repository slug (e.g. 'acme/backend-api') or project ID."),
    },
  },
  async ({ repo }) => {
    const encoded = encodeURIComponent(repo);
    const data = await callControlPlane(`/repos/${encoded}`, {
      method: "GET",
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(omitTargetUrls(data), null, 2),
        },
      ],
    };
  }
);

server.registerTool(
  "get_repo_status",
  {
    title: "Get Repository Git & Clone Status",
    description:
      "Returns the current filesystem and Git synchronization state of a repository. Possible states: 'error', 'cloned_success', 'changes_not_pushed', or 'everything_pushed'.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      repo: z
        .string()
        .min(1)
        .describe("Repository slug (e.g. 'acme/backend-api') or project ID."),
    },
  },
  async ({ repo }) => {
    const encoded = encodeURIComponent(repo);
    const data = await callControlPlane<{
      repo: string;
      status:
        | "error"
        | "cloned_success"
        | "changes_not_pushed"
        | "everything_pushed";
      branch?: string;
      uncommitted_files?: number;
      unpushed_commits?: number;
      error_message?: string;
    }>(`/repos/${encoded}/status`, {
      method: "GET",
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
    };
  }
);

server.registerTool(
  "get_session_info",
  {
    title: "Get Session Status & Last Agent Message",
    description:
      "Returns the current execution state of a session (e.g. 'working', 'finished', 'suspended', 'error'), its locked agent_cli runtime ('opencode' or 'cursor-cli'), and the last message returned by the agent.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      session_id: z
        .string()
        .min(1)
        .describe("The unique session identifier (e.g. 'sess_8f92a')."),
    },
  },
  async ({ session_id }) => {
    const encoded = encodeURIComponent(session_id);
    const data = await callControlPlane<{
      session_id: string;
      repo: string;
      branch: string;
      agent_cli: "opencode" | "cursor-cli";
      model: string;
      state: "working" | "finished" | "suspended" | "error";
      last_agent_message: string;
      updated_at: string;
    }>(`/sessions/${encoded}`, {
      method: "GET",
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
    };
  }
);

// ============================================================================
// SERVER BOOTSTRAP
// ============================================================================

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Cloud Agent MCP Server running on stdio (im.geekah@gmail.com)");
}

main().catch((err) => {
  console.error("Fatal MCP Server error:", err);
  process.exit(1);
});