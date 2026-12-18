import type { AuthToken } from "../types";
import { authSession } from "./authSession";
import { notifyCompanionSettingsChanged } from "./companionSettingsEvents";
import { logger } from "./logger";
import { PASSWORD_CHANGE_PATH } from "./passwordChange";

export const OIDC_ATTEMPT_MARKER = "sambee_oidc_attempted";
export const OIDC_LOGOUT_MARKER = "sambee_oidc_logout";
export const OIDC_RETURN_PATH_MARKER = "sambee_oidc_return_path";
export const OIDC_LOGIN_CHANNEL = "sambee-oidc-login";
export const LOGIN_PATH = "/login";
export const OIDC_CALLBACK_PATH = "/login/oidc/callback";
const PASSWORD_REAUTHENTICATION_MARKER = "sambee_password_reauthentication";

export function requireExplicitSignIn(): void {
  sessionStorage.setItem(PASSWORD_REAUTHENTICATION_MARKER, "1");
}

export function requiresExplicitSignIn(): boolean {
  return sessionStorage.getItem(PASSWORD_REAUTHENTICATION_MARKER) === "1";
}

export function notifyOidcLogin(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(OIDC_LOGIN_CHANNEL);
    channel.postMessage({ type: "completed" });
    channel.close();
  } catch (error) {
    logger.warn("Could not notify other tabs of OIDC sign-in; they can recover when focused", { error }, "auth");
  }
}

export function sanitizeReturnPath(returnPath: string | null | undefined): string {
  if (!returnPath?.startsWith("/") || returnPath.startsWith("//") || returnPath.includes("\\")) return "/browse";
  try {
    const resolved = new URL(returnPath, window.location.origin);
    if (resolved.origin !== window.location.origin || resolved.pathname === LOGIN_PATH || resolved.pathname.startsWith(`${LOGIN_PATH}/`))
      return "/browse";
    return resolved.pathname + resolved.search;
  } catch {
    return "/browse";
  }
}

export function loginReturnPath(search: string): string {
  if (sessionStorage.getItem(OIDC_LOGOUT_MARKER)) return "/browse";
  const requestedPath = new URLSearchParams(search).get("return_path");
  return sanitizeReturnPath(requestedPath ?? sessionStorage.getItem(OIDC_RETURN_PATH_MARKER));
}

export function loginPath(returnPath: string): string {
  return `${LOGIN_PATH}?return_path=${encodeURIComponent(sanitizeReturnPath(returnPath))}`;
}

export function startOidcAuthorization(path: string, returnPath = "/browse"): void {
  const sanitizedReturnPath = sanitizeReturnPath(returnPath);
  sessionStorage.setItem(OIDC_RETURN_PATH_MARKER, sanitizedReturnPath);
  const separator = path.includes("?") ? "&" : "?";
  window.location.assign(`${path}${separator}return_path=${encodeURIComponent(sanitizedReturnPath)}`);
}

export async function completeAuthentication(response: AuthToken, fallbackReturnPath?: string, renewable = true): Promise<string> {
  authSession.installLogin(response, renewable);
  authSession.completeLoginBootstrap();
  notifyCompanionSettingsChanged(true);
  sessionStorage.removeItem(OIDC_ATTEMPT_MARKER);
  sessionStorage.removeItem(OIDC_LOGOUT_MARKER);
  sessionStorage.removeItem(PASSWORD_REAUTHENTICATION_MARKER);
  const returnPath = sanitizeReturnPath(response.return_path ?? fallbackReturnPath ?? sessionStorage.getItem(OIDC_RETURN_PATH_MARKER));
  sessionStorage.removeItem(OIDC_RETURN_PATH_MARKER);
  if (response.password_change_required) return `${PASSWORD_CHANGE_PATH}?return_path=${encodeURIComponent(returnPath)}`;
  await logger.initializeBackendTracing();
  return returnPath;
}
