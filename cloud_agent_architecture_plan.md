# Cloud-Based Coding Agent: Architecture & Implementation Plan

## 1. Hardware & Resource Strategy (Bare-Metal Host)
Running directly on the host OS without Docker keeps overhead near zero, giving your **Intel i5, 16GB RAM, and 500GB NVMe** maximum responsiveness for agent CLIs (`opencode` and `cursor-cli`), language servers (LSPs), and Git operations.
* **RAM Allocation (16GB):**
  * OS & Backend Control Plane: ~1GB
  * Active Agent Session (`tmux` + `opencode` or `cursor-cli` + LSPs): ~500MB–1.5GB per active session.
  * Plenty of headroom for multiple concurrent sessions across different repositories without containerization overhead.
* **Storage Strategy (500GB NVMe):**
  * All repositories live directly on the NVMe under a dedicated workspace root: `/var/lib/cloud-agent/repos/<owner>/<repo-name>`.

---

## 2. System Architecture

```
[ Browser (HTML/JS UI) ]      [ Gemini / MCP Clients (im.geekah@gmail.com) ]
       │                                      │
       ├── HTTP / WSS (Google Session)        └── MCP Streamable HTTP / SSE (Google OAuth Bearer)
       │                                      │
       └──────────────────┬───────────────────┘
                          ▼
              [ Cloud Agent Control Plane :4000 ]
              [ Auth Gatekeeper (im.geekah@gmail.com only) ]
                          │
                          ├── MCP 2-Tier Router (/mcp)
                          ├── Host `gh` CLI (Pre-authenticated via Console)
                          ├── SQLite DB (Encrypted AI Keys, Repos, Sessions)
                          └── Host Tmux Session Manager
                                 ├── [ tmux: sess_repoA ] -> opencode   (cwd: /repos/repoA)
                                 └── [ tmux: sess_repoB ] -> cursor-cli (cwd: /repos/repoB)
```

---

## 3. Authentication & Git Host Setup (`im.geekah@gmail.com` Only)

### A. Strict Single-User Google OAuth (Web UI & API)
* **Google Identity Provider:** The entire platform is locked behind **Google OAuth 2.0 / OpenID Connect**.
* **Hardcoded Email Allowlist:** Both the login callback and every authenticated middleware check validate the verified Google account email (`email_verified === true`) against `ALLOWED_GOOGLE_EMAIL=im.geekah@gmail.com`. Any other Google account receives an immediate `403 Forbidden` and no session cookie is issued.

### B. Host `gh` CLI Integration (No GitHub Web Login)
* **Console-Authenticated `gh` CLI:** Rather than implementing GitHub OAuth in the web app, GitHub authentication is configured once directly on the host console (`gh auth login` + `gh auth setup-git`).
* **Seamless Agent Access:** Because `gh` is configured globally on the host user account, both `opencode` and `cursor-cli` (as well as the control plane's `gh repo list` / `gh repo clone` commands) can freely clone repositories, create PRs, and push commits without extra token plumbing.

### C. Gemini-Compatible MCP Authentication
* **Transport:** Expose the MCP server over **Streamable HTTP / SSE** (`https://<your-domain>/mcp`) so Gemini CLI, Google AI Studio / Gemini extensions, and remote MCP clients can connect directly to your bare-metal server.
* **Auth Mechanism:**
  1. **Google OAuth 2.0 / OIDC Bearer Flow (Primary for Gemini):** Implements MCP OAuth discovery (`/.well-known/oauth-protected-resource`) backed by Google OAuth. Incoming requests must carry a valid Google OAuth Access Token or OIDC ID Token whose verified `email` claim equals `im.geekah@gmail.com`.
  2. **Scoped Personal API Key Fallback:** For headless CLI setups where interactive OAuth isn't convenient, allow generating a revocable `mcp_live_...` bearer token inside the web UI (only accessible while logged in as `im.geekah@gmail.com`), mapped directly to your user identity.

---

## 4. Gemini-Compatible MCP Server (2-Tier Architecture)

The MCP server exposes 6 tools strictly separated into **Tier 1 (Asynchronous Mutating Calls)** and **Tier 2 (Synchronous Read-Only Calls)**.

### Tier 1: Mutating / Asynchronous Calls
*Behavior:* These tools validate inputs, enqueue the background task on the host daemon, and **immediately return an `OK` acknowledgment** without blocking for completion.

1. **`add_repo`**
   * **Inputs:** `repo` (`owner/name` or HTTPS URL).
   * **Action:** Queues a background `gh repo clone <repo> /var/lib/cloud-agent/repos/<owner>/<repo>` on the host. The clone needs only the repository.
   * **Response:** Immediate `{ "status": "OK", "accepted": true, "job_id": "..." }`.

2. **`execute_plan`**
   * **Inputs:** `repo` (target repo slug/ID), `plan_md` (required `.md` string content), `mockup_html` (optional `.html` string content), `agent_cli` (optional `'opencode' | 'cursor-cli'`, defaults to `'opencode'`; locked for the lifetime of the session), `model` (optional). Work always stays on the default `main` or `master` branch.
   * **Action:**
     * Enforces the **1 active session per repo** rule (automatically suspending any existing active session on that repo).
     * Writes the plan to `.opencode/PLAN.md` (and `.opencode/MOCKUP.html` if provided) inside the repo workspace (ignored by `.git/info/exclude` so working trees stay clean).
     * Launches a new `tmux` session running the locked agent runtime (`opencode` or `cursor-cli`) and dispatches the prompt instructing the agent to execute the plan against the reference HTML mockup.
   * **Response:** Immediate `{ "status": "OK", "accepted": true, "session_id": "...", "agent_cli": "..." }`.

### Tier 2: Read-Only / Inspection Calls
*Behavior:* Synchronous, non-mutating queries (`readOnlyHint: true`) that allow Gemini to poll progress and inspect repository/session state.

3. **`get_all_repos`**
   * **Inputs:** None.
   * **Returns:** List of all registered repositories, clone status, and whether an active session currently holds the repo lock. Production and development URLs are omitted.

4. **`get_repo_info`**
   * **Inputs:** `repo` (slug or ID).
   * **Returns:** Detailed repository metadata, active lock info, and the full list of associated sessions (including each session's locked `agent_cli` runtime and status). Production and development URLs are omitted.

4b. **`get_version`**
   * **Inputs:** None.
   * **Returns:** The running cloud-agent version. The same payload is public at `GET /version` and is shown on the login page.

5. **`get_repo_status`**
   * **Inputs:** `repo` (slug or ID).
   * **Returns:** Runs a non-destructive filesystem and `git status` / `git rev-list` check and normalizes the result into one of four explicit states:
     * `error` (clone failed, missing directory, or git corruption)
     * `cloned_success` (clean working tree, up to date with remote)
     * `changes_not_pushed` (uncommitted modifications or local commits ahead of `origin`)
     * `everything_pushed` (clean working tree and all local commits pushed to `origin`)

6. **`get_session_info`**
   * **Inputs:** `session_id`.
   * **Returns:** Current session execution state (`working`, `finished`, `suspended`, or `error`), the locked `agent_cli` (`opencode` or `cursor-cli`), and `last_agent_message`—the most recent structured message/output returned by the agent in that session.

---

## 5. Core Host Workflows & Constraints

### A. Immutable Agent CLI Selection (`opencode` vs `cursor-cli`)
* **Creation-Time Choice:** When creating a new session (via the Web UI toggle or the MCP `execute_plan` parameter), you choose between **`opencode`** and **`cursor-cli`**.
* **Locked After Start:** Because each CLI maintains its own internal conversation format, tool-call state, and terminal TUI/PTY wrapper inside `tmux`, the `agent_cli` field is **immutable once the session is created**. Resuming a suspended session always re-attaches to its original CLI binary.

### B. AI Provider Keys & Model Selection
* **Supported Providers & Credentials:**
  * **Amazon Ergo:** API Key + AWS Region/Endpoint (`ergo-pro`, `ergo-lite`).
  * **Anthropic Claude:** `ANTHROPIC_API_KEY` (`claude-sonnet-4-6`, `claude-opus-4-6`).
  * **Grok / Composer:** XAI/Composer API Key + Gateway Base URL (`grok-3`, `composer-1`).
* **Encryption at Rest:** Provider API keys are encrypted in SQLite using `AES-256-GCM` derived from a `MASTER_ENCRYPTION_KEY` stored in the host `.env` file.
* **Dynamic Model Gating & Injection:** Only models with configured keys are selectable; credentials and model flags are injected directly into each `tmux` session environment.

### C. Repository info
* **No Local Server Spawning:** Sessions modify repository files directly on disk without starting local dev servers or containers.
* **No target URLs:** Repository info does not include a production URL or a development URL. The served UI is `web/index.html`.
* **Version:** `VERSION` is shown on the login page and returned by public `GET /version`.

### D. Resumable Sessions & Single-Active-Session Lock
* **Persistence via `tmux`:** Every session runs inside a detached `tmux` session (`tmux new-session -d -s sess_<id> -c <repo_path> "<agent_cli>"`).
* **Strict 1 Active Session per Repository:** Only **one active session** is permitted per cloned repository at any time to prevent concurrent file edits and branch conflicts. Starting or resuming a session automatically suspends any other active session on that repository.

---

## 6. Recommended Tech Stack

| Layer | Technology | Why |
| :--- | :--- | :--- |
| **Frontend UI** | Single-file HTML + Tailwind + `xterm.js` | Zero build-step needed, fast terminal rendering. |
| **Backend API** | Node.js (Fastify/Express) + `ws` | Native WebSocket support and clean TypeScript integration with MCP SDK. |
| **MCP Server** | `@modelcontextprotocol/sdk` (Streamable HTTP) | Official MCP protocol implementation compatible with Gemini & external agents. |
| **Auth** | Google OAuth 2.0 (`google-auth-library`) | Enforces `im.geekah@gmail.com` across Web UI and MCP Bearer tokens. |
| **Git / GitHub** | Host `gh` CLI (`gh repo list`, `gh repo clone`) | Pre-authenticated on the console; works seamlessly inside `opencode` and `cursor-cli`. |
| **PTY Bridge** | `node-pty` + host `tmux` | Connects WebSockets directly to native `tmux` sessions on the host. |
| **Database** | SQLite (`better-sqlite3`) | Zero-maintenance single-file DB on your NVMe drive. |
| **Public listen** | Fastify on `:4000` | No reverse proxy; LAN clients connect directly. Use `PUBLIC_URL` for OAuth/MCP discovery. |