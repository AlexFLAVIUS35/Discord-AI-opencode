import { randomBytes } from "node:crypto";

/**
 * Authentication for the local OpenCode server.
 *
 * OpenCode 2.x uses OPENCODE_PASSWORD for `opencode serve`.
 * OPENCODE_SERVER_PASSWORD remains supported here as a compatibility alias
 * for existing deployments that used the older variable.
 */
const DEFAULT_USERNAME = "opencode";

function getPassword(): string | undefined {
  const pw = process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD;
  return pw && pw.length > 0 ? pw : undefined;
}

/**
 * Ensure the bot and the OpenCode child process share a stable password.
 * If no secret was configured, generate one once for this Node process.
 * The child receives it as OPENCODE_PASSWORD; API requests use the same value.
 */
export function ensureServerPassword(): string {
  const configured = getPassword();
  const password = configured ?? randomBytes(32).toString("base64url");
  process.env.OPENCODE_PASSWORD = password;
  return password;
}

function getUsername(): string {
  const user = process.env.OPENCODE_SERVER_USERNAME;
  return user && user.length > 0 ? user : DEFAULT_USERNAME;
}

/** Returns the Basic-auth token expected by the local OpenCode server. */
export function getAuthToken(): string | undefined {
  const pw = getPassword();
  if (!pw) return undefined;
  return Buffer.from(`${getUsername()}:${pw}`).toString("base64");
}

/** Returns true when an OpenCode server password is configured. */
export function isAuthEnabled(): boolean {
  return getPassword() !== undefined;
}

/** Returns an Authorization header when auth is enabled. */
export function getAuthHeaders(): Record<string, string> {
  const token = getAuthToken();
  if (!token) return {};
  return { Authorization: `Basic ${token}` };
}

/**
 * Throws a clear error when the OpenCode server rejects an internal request.
 */
export function assertNotAuthError(status: number, context: string): void {
  if (status !== 401 && status !== 403) return;
  if (isAuthEnabled()) {
    throw new Error(
      `${context}: opencode server rejected credentials (HTTP ${status}). ` +
        `Check OPENCODE_PASSWORD (or legacy OPENCODE_SERVER_PASSWORD) and ` +
        `ensure it matches the password used by the opencode server.`,
    );
  }
  throw new Error(
    `${context}: opencode server requires authentication (HTTP ${status}) but ` +
      `no password is configured. The bot will generate one automatically before starting the server.`,
  );
}
