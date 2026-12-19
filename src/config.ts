import "dotenv/config";
import path from "node:path";

export interface AppConfig {
  host: string;
  port: number;
  authToken: string;
  allowedWorkspaces: string[];
  agyBin: string;
  agySubcommand: string;
  agyTimeoutMs: number;
  publicBaseUrl: string | null;
  oauthClientId: string | null;
  oauthClientSecret: string | null;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map(stripQuotes)
    .filter((entry) => entry.length > 0)
    .map((entry) => path.resolve(entry));
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  const authToken = process.env.MCP_AUTH_TOKEN?.trim() ?? "";
  if (
    !authToken ||
    authToken === "replace-with-a-long-random-secret" ||
    authToken === "change-me-to-a-long-random-secret"
  ) {
    throw new Error(
      "MCP_AUTH_TOKEN is missing or still set to a placeholder. Run `python3 start_bridge.py` or generate one with `openssl rand -hex 32`."
    );
  }

  const publicBaseUrlRaw = process.env.PUBLIC_BASE_URL?.trim();
  const publicBaseUrl = publicBaseUrlRaw ? publicBaseUrlRaw.replace(/\/+$/, "") : null;

  const oauthClientId = process.env.OAUTH_CLIENT_ID?.trim() || null;
  const oauthClientSecret = process.env.OAUTH_CLIENT_SECRET?.trim() || null;

  if ((oauthClientId && !oauthClientSecret) || (!oauthClientId && oauthClientSecret)) {
    throw new Error("Both OAUTH_CLIENT_ID and OAUTH_CLIENT_SECRET must be set together.");
  }

  return {
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: parsePositiveInt(process.env.PORT, 8787),
    authToken,
    allowedWorkspaces: parseAllowlist(process.env.ALLOWED_WORKSPACES),
    agyBin: process.env.AGY_BIN?.trim() || "agy",
    agySubcommand: process.env.AGY_SUBCOMMAND?.trim() || "-p",
    agyTimeoutMs: parsePositiveInt(process.env.AGY_TIMEOUT_MS, 300_000),
    publicBaseUrl,
    oauthClientId,
    oauthClientSecret,
  };
}
