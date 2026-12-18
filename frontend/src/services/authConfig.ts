import axios from "axios";
import { awaitWithAbortSignal } from "./authSession";
import { logger } from "./logger";

export type SignInMode = "none" | "password_only" | "oidc_or_password" | "oidc_only";

export interface OidcPublicConfig {
  display_name: string;
  authorization_path: string;
}

export interface AuthConfig {
  sign_in_mode: SignInMode;
  oidc: OidcPublicConfig | null;
}

interface CanonicalAuthConfigResponse {
  sign_in_mode: SignInMode;
  oidc?: OidcPublicConfig | null;
}

let authConfigCache: AuthConfig | null = null;
let pendingAuthConfig: Promise<AuthConfig> | null = null;
const AUTH_CONFIG_TIMEOUT_MS = 10_000;

export function getCachedAuthConfig(): AuthConfig | null {
  return authConfigCache;
}

export async function getAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
  signal?.throwIfAborted();
  if (authConfigCache) return authConfigCache;

  if (!pendingAuthConfig) {
    const baseURL = import.meta.env["VITE_API_URL"] || "/api";
    const lookup = axios
      .get<unknown>(`${baseURL}/auth/config`, { timeout: AUTH_CONFIG_TIMEOUT_MS })
      .then(({ data }) => {
        if (pendingAuthConfig !== lookup) throw new Error("Authentication configuration changed during lookup.");
        authConfigCache = parseAuthConfig(data);
        logger.info(`Auth configuration loaded: ${authConfigCache.sign_in_mode}`, {}, "auth");
        return authConfigCache;
      })
      .catch((error: unknown) => {
        logger.error("Failed to load auth configuration", { error }, "auth");
        throw error;
      })
      .finally(() => {
        if (pendingAuthConfig === lookup) pendingAuthConfig = null;
      });
    pendingAuthConfig = lookup;
  }
  return awaitWithAbortSignal(pendingAuthConfig, signal);
}

function isOidcPublicConfig(value: unknown): value is OidcPublicConfig {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate["display_name"] === "string" && typeof candidate["authorization_path"] === "string";
}

export function parseAuthConfig(value: unknown): AuthConfig {
  if (typeof value !== "object" || value === null) {
    throw new Error("Invalid authentication configuration");
  }

  const candidate = value as Partial<CanonicalAuthConfigResponse>;
  if (
    candidate.sign_in_mode === "none" ||
    candidate.sign_in_mode === "password_only" ||
    candidate.sign_in_mode === "oidc_or_password" ||
    candidate.sign_in_mode === "oidc_only"
  ) {
    const oidc = candidate.oidc ?? null;
    if (candidate.sign_in_mode !== "none" && candidate.sign_in_mode !== "password_only" && !isOidcPublicConfig(oidc)) {
      throw new Error("OIDC authentication configuration is incomplete");
    }
    if (oidc !== null && !isOidcPublicConfig(oidc)) {
      throw new Error("Invalid OIDC authentication configuration");
    }
    return { sign_in_mode: candidate.sign_in_mode, oidc };
  }

  throw new Error("Invalid authentication configuration");
}

/**
 * Check if authentication is required
 */
export async function isAuthRequired(): Promise<boolean> {
  const config = await getAuthConfig();
  return config.sign_in_mode !== "none";
}

/**
 * Clear cached auth configuration (useful for testing or when config changes)
 */
export function clearAuthConfigCache(): void {
  authConfigCache = null;
  pendingAuthConfig = null;
}
