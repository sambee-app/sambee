import { clearAuthConfigCache, getAuthConfig, getCachedAuthConfig } from "./authConfig";
import { AUTH_DISPATCH_MARGIN_MS, authSession } from "./authSession";

export interface RequestCredentials {
  epoch: number;
  token: string | null;
  deadline: number | null;
}

interface RequestCredentialOptions {
  signal?: AbortSignal;
  renew?: boolean;
  checkPolicy?: boolean;
  respectRefreshSchedule?: boolean;
}

export function invalidateAnonymousAuthPolicy(): void {
  if (getCachedAuthConfig()?.sign_in_mode === "none") clearAuthConfigCache();
}

export function getReadyRequestCredentials(epoch: number): RequestCredentials | null {
  if (authSession.getIdentity().epoch !== epoch) return null;
  const token = authSession.getAccessToken();
  if (token) {
    return authSession.hasUsableAccessToken(AUTH_DISPATCH_MARGIN_MS)
      ? { epoch, token, deadline: authSession.getCredentialDeadline() }
      : null;
  }
  return getCachedAuthConfig()?.sign_in_mode === "none" ? { epoch, token: null, deadline: null } : null;
}

export async function getRequestCredentials(
  epoch: number,
  { signal, renew = true, checkPolicy = true, respectRefreshSchedule = false }: RequestCredentialOptions = {}
): Promise<RequestCredentials | null> {
  signal?.throwIfAborted();
  if (authSession.getIdentity().epoch !== epoch) return null;
  const ready = getReadyRequestCredentials(epoch);
  if (ready) return ready;

  if (renew && authSession.canRenewAccessToken() && (!respectRefreshSchedule || authSession.canStartScheduledRefresh())) {
    await authSession.requestRefresh(signal ? { signal } : undefined);
  } else if (checkPolicy && authSession.getAccessToken() === null && getCachedAuthConfig() === null) {
    await getAuthConfig(signal);
  }
  signal?.throwIfAborted();
  return getReadyRequestCredentials(epoch);
}
