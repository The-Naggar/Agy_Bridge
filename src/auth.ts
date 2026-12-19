import crypto from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import type { AppConfig } from "./config.js";

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  expiresAt: number;
}

interface SignedTokenPayload {
  typ: "access" | "refresh";
  sub: string;
  exp: number;
}

const ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const authCodes = new Map<string, AuthCodeRecord>();

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signToken(payload: SignedTokenPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(
  token: string,
  secret: string,
  expectedType: "access" | "refresh"
): SignedTokenPayload | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;

  const body = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac("sha256", secret).update(body).digest("base64url");

  if (!safeEqual(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SignedTokenPayload;
    if (
      parsed.typ !== expectedType ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function getBaseUrl(req: Request, config: AppConfig): string {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol;
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host");
  return `${proto}://${host}`;
}

function verifyPkce(verifier: string, challenge: string, method?: string): boolean {
  if (!method || method === "plain") {
    return safeEqual(verifier, challenge);
  }
  if (method === "S256") {
    const hash = crypto.createHash("sha256").update(verifier).digest("base64url");
    return safeEqual(hash, challenge);
  }
  return false;
}

/**
 * Mounts RFC 9728 / OAuth 2.0 discovery & stateless token endpoints so Gemini's
 * Custom Connector OAuth flow survives server restarts.
 */
export function registerAuthRoutes(app: Express, config: AppConfig): void {
  app.get("/.well-known/oauth-protected-resource", (req, res) => {
    const baseUrl = getBaseUrl(req, config);
    res.json({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
    });
  });

  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    const baseUrl = getBaseUrl(req, config);
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "client_credentials", "refresh_token"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256", "plain"],
    });
  });

  app.get("/oauth/authorize", (req, res) => {
    if (!config.oauthClientId || !config.oauthClientSecret) {
      res.status(501).json({ error: "oauth_not_configured" });
      return;
    }

    const clientId = String(req.query.client_id ?? "");
    const redirectUri = String(req.query.redirect_uri ?? "");
    const state = req.query.state ? String(req.query.state) : undefined;
    const codeChallenge = req.query.code_challenge ? String(req.query.code_challenge) : undefined;
    const codeChallengeMethod = req.query.code_challenge_method
      ? String(req.query.code_challenge_method)
      : undefined;

    if (!safeEqual(clientId, config.oauthClientId) || !redirectUri) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }

    const code = crypto.randomBytes(24).toString("base64url");
    authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      expiresAt: Date.now() + CODE_TTL_MS,
    });

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);

    res.redirect(302, target.toString());
  });

  app.post("/oauth/token", (req, res) => {
    if (!config.oauthClientId || !config.oauthClientSecret) {
      res.status(501).json({ error: "oauth_not_configured" });
      return;
    }

    let clientId = String(req.body?.client_id ?? "");
    let clientSecret = String(req.body?.client_secret ?? "");

    // Support HTTP Basic auth on token endpoint
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Basic ")) {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        clientId = decoded.slice(0, sep);
        clientSecret = decoded.slice(sep + 1);
      }
    }

    if (!safeEqual(clientId, config.oauthClientId) || !safeEqual(clientSecret, config.oauthClientSecret)) {
      res.status(401).json({ error: "invalid_client" });
      return;
    }

    const grantType = String(req.body?.grant_type ?? "");

    if (grantType === "authorization_code") {
      const code = String(req.body?.code ?? "");
      const redirectUri = String(req.body?.redirect_uri ?? "");
      const codeVerifier = req.body?.code_verifier ? String(req.body.code_verifier) : undefined;
      const record = authCodes.get(code);
      authCodes.delete(code);

      if (!record || record.expiresAt < Date.now() || record.redirectUri !== redirectUri) {
        res.status(400).json({ error: "invalid_grant" });
        return;
      }

      if (record.codeChallenge) {
        if (!codeVerifier || !verifyPkce(codeVerifier, record.codeChallenge, record.codeChallengeMethod)) {
          res.status(400).json({ error: "invalid_grant", error_description: "PKCE verification failed" });
          return;
        }
      }
    } else if (grantType === "refresh_token") {
      const refreshToken = String(req.body?.refresh_token ?? "");
      const verified = verifyToken(refreshToken, config.authToken, "refresh");
      if (!verified || !safeEqual(verified.sub, clientId)) {
        res.status(400).json({ error: "invalid_grant" });
        return;
      }
    } else if (grantType !== "client_credentials") {
      res.status(400).json({ error: "unsupported_grant_type" });
      return;
    }

    const now = Date.now();
    const accessToken = signToken(
      { typ: "access", sub: clientId, exp: now + ACCESS_TOKEN_TTL_MS },
      config.authToken
    );
    const refreshToken = signToken(
      { typ: "refresh", sub: clientId, exp: now + REFRESH_TOKEN_TTL_MS },
      config.authToken
    );

    res.json({
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    });
  });
}

/**
 * Express middleware enforcing either static Bearer MCP_AUTH_TOKEN
 * or a stateless HMAC-signed OAuth 2.0 access token.
 */
export function requireAuth(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    const baseUrl = getBaseUrl(req, config);

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
      );
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const token = authHeader.slice("Bearer ".length).trim();

    if (safeEqual(token, config.authToken)) {
      next();
      return;
    }

    if (verifyToken(token, config.authToken, "access")) {
      next();
      return;
    }

    res.setHeader(
      "WWW-Authenticate",
      `Bearer error="invalid_token", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
    );
    res.status(401).json({ error: "Unauthorized" });
  };
}
