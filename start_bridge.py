#!/usr/bin/env python3
"""
One-command launcher for agy_Bridge.
Starts Cloudflare Tunnel, updates PUBLIC_BASE_URL in .env, starts the local MCP server,
and prints everything you need to paste into Gemini Connectors.
"""

from __future__ import annotations

import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
ENV_FILE = ROOT_DIR / ".env"
TUNNEL_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")


def read_env(path: Path) -> dict[str, str]:
    data: dict[str, str] = {}
    if not path.exists():
        return data
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        data[key.strip()] = value.strip()
    return data


def upsert_env_key(path: Path, key: str, value: str) -> None:
    if path.exists():
        lines = path.read_text(encoding="utf-8").splitlines()
    else:
        lines = []
    updated = False
    for idx, line in enumerate(lines):
        if line.strip().startswith(f"{key}="):
            lines[idx] = f"{key}={value}"
            updated = True
            break
    if not updated:
        lines.append(f"{key}={value}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def check_command(name: str, install_hint: str, required: bool = True) -> bool:
    if shutil.which(name):
        return True
    prefix = "ERROR" if required else "WARN"
    print(f"[{prefix}] `{name}` was not found on your PATH.")
    print(f"        {install_hint}")
    return False


def ensure_env_file() -> dict[str, str]:
    env = read_env(ENV_FILE)
    if ENV_FILE.exists() and env.get("MCP_AUTH_TOKEN") and env.get("MCP_AUTH_TOKEN") != "replace-with-a-long-random-secret":
        return env

    print("\n--- First-time setup: creating your .env file ---")
    print("Enter the absolute path(s) to folders Antigravity is allowed to access.")
    print("Separate multiple paths with commas (e.g. /home/you/projects,/home/you/sandbox)")
    try:
        workspaces = input("ALLOWED_WORKSPACES: ").strip()
    except (EOFError, KeyboardInterrupt):
        print("\nSetup cancelled.")
        sys.exit(1)

    auth_token = secrets.token_hex(32)
    oauth_id = f"agy-bridge-{secrets.token_hex(8)}"
    oauth_secret = secrets.token_hex(32)

    content = f"""HOST=127.0.0.1
PORT=8787

MCP_AUTH_TOKEN={auth_token}
ALLOWED_WORKSPACES="{workspaces}"

AGY_BIN=agy
AGY_SUBCOMMAND=-p
AGY_TIMEOUT_MS=300000

PUBLIC_BASE_URL=
OAUTH_CLIENT_ID={oauth_id}
OAUTH_CLIENT_SECRET={oauth_secret}
"""
    ENV_FILE.write_text(content, encoding="utf-8")
    print(f"[OK] Saved secrets and configuration to {ENV_FILE.name} (git-ignored).\n")
    return read_env(ENV_FILE)


def ensure_node_modules() -> None:
    if (ROOT_DIR / "node_modules").is_dir():
        return
    print("[SETUP] Installing Node.js dependencies (npm install)...")
    result = subprocess.run(["npm", "install"], cwd=ROOT_DIR)
    if result.returncode != 0:
        print("[ERROR] npm install failed. Fix the error above and try again.")
        sys.exit(result.returncode)


def stream_pipe(pipe, prefix: str, on_line=None) -> None:
    try:
        for line in iter(pipe.readline, ""):
            if not line:
                break
            text = line.rstrip()
            if on_line:
                on_line(text)
            if prefix:
                print(f"[{prefix}] {text}", flush=True)
    finally:
        pipe.close()


def main() -> None:
    print("=========================================")
    print("  agy_Bridge launcher — let Gemini in!")
    print("=========================================\n")

    ok = True
    ok &= check_command("node", "Install Node.js 18+: https://nodejs.org/")
    ok &= check_command("npm", "npm usually ships with Node.js: https://nodejs.org/")
    ok &= check_command(
        "cloudflared",
        "Install cloudflared:\n"
        "        - Fedora:  sudo dnf install -y https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-x86_64.rpm\n"
        "        - macOS:   brew install cloudflared\n"
        "        - Windows: winget install --id Cloudflare.cloudflared\n"
        "        - Other:   https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/",
    )
    check_command(
        "agy",
        "Make sure the Antigravity CLI (`agy`) is installed and on your PATH (or set AGY_BIN in .env).",
        required=False,
    )
    if not ok:
        sys.exit(1)

    env = ensure_env_file()
    ensure_node_modules()

    port = env.get("PORT", "8787")
    host = env.get("HOST", "127.0.0.1")
    local_url = f"http://{host}:{port}"

    tunnel_url_holder: dict[str, str] = {}
    tunnel_ready = threading.Event()

    def detect_tunnel(line: str) -> None:
        if tunnel_ready.is_set():
            return
        match = TUNNEL_RE.search(line)
        if match:
            tunnel_url_holder["url"] = match.group(0)
            tunnel_ready.set()

    print(f"[TUNNEL] Starting Cloudflare quick tunnel to {local_url} ...")
    tunnel_proc = subprocess.Popen(
        ["cloudflared", "tunnel", "--url", local_url],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    tunnel_thread = threading.Thread(
        target=stream_pipe,
        args=(tunnel_proc.stdout, "cloudflared", detect_tunnel),
        daemon=True,
    )
    tunnel_thread.start()

    server_proc: subprocess.Popen | None = None

    def shutdown(_signum=None, _frame=None) -> None:
        print("\n[STOP] Shutting down agy_Bridge and Cloudflare Tunnel...")
        for proc in (server_proc, tunnel_proc):
            if proc and proc.poll() is None:
                proc.terminate()
        time.sleep(0.5)
        for proc in (server_proc, tunnel_proc):
            if proc and proc.poll() is None:
                proc.kill()
        sys.exit(0)

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    if not tunnel_ready.wait(timeout=30):
        print("[ERROR] Timed out waiting for trycloudflare.com URL.")
        shutdown()

    tunnel_url = tunnel_url_holder["url"]
    upsert_env_key(ENV_FILE, "PUBLIC_BASE_URL", tunnel_url)
    env = read_env(ENV_FILE)

    print(f"\n[OK] Tunnel live: {tunnel_url}")
    print("[OK] Updated PUBLIC_BASE_URL in .env automatically.\n")

    print("[SERVER] Starting MCP bridge (npm start) ...")
    server_proc = subprocess.Popen(
        ["npm", "start"],
        cwd=ROOT_DIR,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    server_thread = threading.Thread(
        target=stream_pipe,
        args=(server_proc.stdout, "mcp", None),
        daemon=True,
    )
    server_thread.start()

    time.sleep(1.5)

    print("\n" + "=" * 62)
    print("  agy_Bridge is READY! Paste these into Gemini Connectors:")
    print("  https://gemini.google.com/customize/connectors")
    print("=" * 62)
    print(f"  MCP URL:              {tunnel_url}/mcp")
    if env.get("OAUTH_CLIENT_ID") and env.get("OAUTH_CLIENT_SECRET"):
        print(f"  OAUTH_CLIENT_ID:      {env['OAUTH_CLIENT_ID']}")
        print(f"  OAUTH_CLIENT_SECRET:  {env['OAUTH_CLIENT_SECRET']}")
    else:
        print(f"  Bearer Token:         {env.get('MCP_AUTH_TOKEN', '(see .env)')}")
    print("=" * 62)
    print("  Keep this terminal open. Press Ctrl+C to stop both.\n")

    try:
        while True:
            if tunnel_proc.poll() is not None:
                print("[ERROR] cloudflared exited unexpectedly.")
                shutdown()
            if server_proc.poll() is not None:
                print("[ERROR] MCP server exited unexpectedly.")
                shutdown()
            time.sleep(1)
    except KeyboardInterrupt:
        shutdown()


if __name__ == "__main__":
    main()
