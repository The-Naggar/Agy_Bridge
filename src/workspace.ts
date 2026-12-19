import fs from "node:fs/promises";
import path from "node:path";

/**
 * Resolves a requested workspace directory and verifies it exists, is a directory,
 * and resides strictly inside one of the configured allowlisted roots (symlink-safe).
 */
export async function validateWorkspacePath(
  requestedPath: string,
  allowlist: string[]
): Promise<string> {
  if (allowlist.length === 0) {
    throw new Error(
      "ALLOWED_WORKSPACES is empty. Add at least one absolute directory path to ALLOWED_WORKSPACES in .env."
    );
  }

  if (!path.isAbsolute(requestedPath)) {
    throw new Error(`Workspace path must be absolute: "${requestedPath}"`);
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(requestedPath);
  } catch {
    throw new Error(`Workspace path does not exist or is not accessible: "${requestedPath}"`);
  }

  const stats = await fs.stat(realTarget);
  if (!stats.isDirectory()) {
    throw new Error(`Workspace path is not a directory: "${requestedPath}"`);
  }

  for (const allowedRoot of allowlist) {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(allowedRoot);
    } catch {
      continue;
    }

    const relative = path.relative(realRoot, realTarget);
    const isInside =
      relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));

    if (isInside) {
      return realTarget;
    }
  }

  throw new Error(
    `Workspace "${realTarget}" is outside ALLOWED_WORKSPACES. Update ALLOWED_WORKSPACES in .env to permit it.`
  );
}
