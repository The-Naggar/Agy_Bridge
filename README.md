# agy_Bridge

> **Your Gemini in the browser wants to talk to your local Antigravity. Let it in.**

Gemini lives in the cloud. Your code, tests, and Antigravity CLI (`agy`) live on your laptop. `agy_Bridge` is the tiny bouncer that stands between them—checks IDs at the door, only lets Gemini touch the folders you allowlist, runs long jobs in the background without timing out, and pipes the results straight back to chat.

---

## What's Inside

- **One-command Python launcher (`start_bridge.py`)** — starts Cloudflare Tunnel, updates `PUBLIC_BASE_URL` automatically, boots the MCP server, and prints the exact values to paste into Gemini.
- **Non-blocking async jobs** — `dispatch_to_antigravity` returns a `jobId` in milliseconds (goodbye `DEADLINE_EXCEEDED`), and `get_job_status` fetches `stdout`/`stderr` when the job finishes.
- **Stateless OAuth 2.0 + Bearer auth** — HMAC-SHA256 signed tokens survive server restarts, so restarting `npm start` won't kick Gemini out.
- **Allowlisted workspaces only** — symlink-safe path checks ensure Gemini can only dispatch inside directories you explicitly list in `ALLOWED_WORKSPACES`.

---

## Quick Start (Recommended)

### 1. Prerequisites
- **Node.js 18+** (comes with `npm`)
- **Python 3.9+**
- **`cloudflared`** (Cloudflare Tunnel CLI)
  - Fedora: `sudo dnf install -y https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-x86_64.rpm`
  - macOS: `brew install cloudflared`
  - Windows: `winget install --id Cloudflare.cloudflared`
- **`agy`** (Antigravity CLI) installed and logged in on your machine

### 2. Launch everything with one command
```bash
python3 start_bridge.py
```

On your first run, `start_bridge.py` will:
1. Ask for your `ALLOWED_WORKSPACES` (comma-separated absolute paths).
2. Auto-generate strong `MCP_AUTH_TOKEN`, `OAUTH_CLIENT_ID`, and `OAUTH_CLIENT_SECRET` secrets into a git-ignored `.env`.
3. Run `npm install` if needed.
4. Open a Cloudflare HTTPS tunnel and auto-update `PUBLIC_BASE_URL` in `.env`.
5. Start the MCP server and print your ready-to-paste **MCP URL**, **Client ID**, and **Client Secret**.

> Keep that terminal open while you use the bridge. Press `Ctrl+C` to cleanly stop both the server and the tunnel.

### 3. Connect in Gemini
1. Open [Gemini Connectors](https://gemini.google.com/customize/connectors).
2. Click **+ Custom**.
3. Paste the **MCP URL** printed by `start_bridge.py` (`https://<your-subdomain>.trycloudflare.com/mcp`).
4. Expand **Additional settings** and paste your `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`.
5. Click **Next** → **Connect**.

> **Important:** Quick `trycloudflare.com` URLs change every time you restart `cloudflared`. If you restart it, update the URL in Gemini Connectors—or set up a named Cloudflare Tunnel on your own domain for a permanent URL.

---

## Allowlist Commands in Antigravity (Avoid Headless Denials!)

When `agy` runs in headless print mode (`-p`), it cannot pop up an interactive *"Allow this command?"* prompt—so shell commands get auto-denied unless you allowlist them in Antigravity's `settings.json`.

Find your config file:
```bash
find ~ -maxdepth 4 -name "settings.json" 2>/dev/null | grep -iE "antigravity|agy|jetski"
```

Merge a `permissions.allow` block with only the commands you're comfortable letting Gemini trigger:
```json
{
  "permissions": {
    "allow": [
      "command(git *)",
      "command(python3 *)",
      "command(ls *)",
      "command(cat *)"
    ]
  }
}
```

---

## Available MCP Tools

| Tool | What it does |
| :--- | :--- |
| `list_allowed_workspaces` | Lists the local repo roots allowed by `ALLOWED_WORKSPACES`. |
| `dispatch_to_antigravity` | Spawns `agy` in the background inside an allowlisted folder and returns a `jobId` immediately. |
| `get_job_status` | Polls a `jobId` and returns `running`, `completed`, `failed`, or `timed_out` plus `stdout`/`stderr`. |

Try it in a **new** Gemini chat:
> Use `@agy_Bridge` to list my allowed workspaces, then run `dispatch_to_antigravity` on `/path/to/your/repo` to summarize `git status` and list open TODOs.

*(Older Gemini chats created before connecting may cache the old connector list—start a fresh chat if it says the bridge is unreachable.)*

---

## Manual Setup (If You Prefer DIY)

```bash
npm install
cp .env.example .env
# Edit .env with openssl rand -hex 32 secrets and ALLOWED_WORKSPACES
npm start
```

In a second terminal:
```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

Copy the `https://<subdomain>.trycloudflare.com` URL into `PUBLIC_BASE_URL` in `.env` and restart `npm start`.

---

## Security & Repo Hygiene

- **Never commit `.env`** — it's already in `.gitignore`. If you ever committed one, rotate `MCP_AUTH_TOKEN`, `OAUTH_CLIENT_ID`, and `OAUTH_CLIENT_SECRET` immediately.
- **Keep `ALLOWED_WORKSPACES` narrow** — allowlist specific project folders, not `/` or your entire home directory.
- **Watch `extraArgs`** — only pass `--dangerously-skip-permissions` when you fully trust a specific task. Using `permissions.allow` in `settings.json` is much safer.
- **`npm audit` note** — you may see a high-severity advisory on Zod v3 (`<4.6.6`). Don't run `npm audit fix --force`, as Zod v4 introduces breaking changes with `@modelcontextprotocol/sdk`. All `/mcp` routes require auth and cap payloads at `2mb`.

---

## Troubleshooting

- **"CLI mismatch: unexpected argument 'chat'"** — make sure `AGY_SUBCOMMAND=-p` in `.env` (default in this release).
- **"`401 Unauthorized` after editing `.env`"** — re-authorize once in Gemini Connectors if you rotated `MCP_AUTH_TOKEN`; normal restarts preserve sessions automatically.
- **"Job not found"** — job history lives in memory (up to 100 jobs), so restarting the server clears old `jobId` records.
- **"`npm start` ran fine, no output in Gemini"** — check `permissions.allow` in Antigravity's `settings.json` (see above).
