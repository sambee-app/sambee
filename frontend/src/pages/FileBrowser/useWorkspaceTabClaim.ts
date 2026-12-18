import { createContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type createBrowserRouter, type Location, useLocation } from "react-router-dom";
import { isAuthRequired } from "../../services/authConfig";
import { authSession } from "../../services/authSession";
import { logger } from "../../services/logger";
import { LOGIN_PATH, loginPath, loginReturnPath, OIDC_CALLBACK_PATH, sanitizeReturnPath } from "../../services/oidcAuth";
import { isPasswordChangeRequired, PASSWORD_CHANGE_PATH } from "../../services/passwordChange";
import { type BrowseRouteState, WORKSPACE_COPY_QUERY_KEY } from "./routing";
import { claimWorkspaceTabs, readFreshWorkspace, type WorkspaceTabClaim } from "./workspaceTabStorage";

/** Undefined means there is no app owner; null means that its claim is pending. */
export const WorkspaceTabClaimContext = createContext<WorkspaceTabClaim | null | undefined>(undefined);

const subscribeToUser = (notify: () => void) => authSession.subscribeToIdentity(notify);
const getUser = () => authSession.getUserId();

export function useWorkspaceTabUserScope(): string | null {
  return useSyncExternalStore(subscribeToUser, getUser);
}

export function useWorkspaceTabClaim(
  route: BrowseRouteState,
  shouldStart: boolean,
  waitForAuth = false,
  suspended = false
): WorkspaceTabClaim | null {
  const userScope = useWorkspaceTabUserScope();
  const [claimed, setClaimed] = useState<{ userScope: string | null; claim: WorkspaceTabClaim; signal: AbortSignal } | null>(null);
  const [started, setStarted] = useState(shouldStart);
  if (shouldStart && !started) setStarted(true);
  const currentRoute = useEffectEvent(() => route);

  useEffect(() => {
    if (!started || suspended) return;
    const lifetime = new AbortController();
    setClaimed(null);
    const scope =
      waitForAuth && !authSession.isBootstrapComplete()
        ? authSession.bootstrap().then(() => {
            if (userScope !== authSession.getUserId()) lifetime.abort();
            return userScope;
          })
        : userScope;
    void claimWorkspaceTabs(scope, currentRoute(), lifetime.signal, { fresh: readFreshWorkspace() }).then((result) => {
      if (!lifetime.signal.aborted && userScope === authSession.getUserId()) {
        setClaimed({ userScope, claim: result, signal: lifetime.signal });
      }
    });
    return () => lifetime.abort();
  }, [started, suspended, userScope, waitForAuth]);

  return !suspended && claimed?.userScope === userScope && !claimed.signal.aborted ? claimed.claim : null;
}

const COPY_ENTRY_KEY = "sambeeWorkspaceCopyEntry";
const EMPTY_WORKSPACE_ROUTE: BrowseRouteState = { left: null, right: null, activePaneId: "left" };

function getCopyId({ pathname, search }: { pathname: string; search: string }): string | null {
  return /^\/browse\/?$/i.test(pathname) ? new URLSearchParams(search).get(WORKSPACE_COPY_QUERY_KEY) : null;
}

function hasPendingCopyReturn({ pathname, search }: { pathname: string; search: string }): boolean {
  const path = pathname.toLowerCase().replace(/\/$/, "");
  const returnPath =
    path === LOGIN_PATH || path === OIDC_CALLBACK_PATH
      ? loginReturnPath(search)
      : path === PASSWORD_CHANGE_PATH
        ? sanitizeReturnPath(new URLSearchParams(search).get("return_path"))
        : null;
  return returnPath !== null && getCopyId(new URL(returnPath, window.location.origin)) !== null;
}

export function useWorkspaceCopyClaim(router: ReturnType<typeof createBrowserRouter>, accessEpoch: number | null) {
  const location = useLocation();
  const scope = useWorkspaceTabUserScope();
  const id = getCopyId(location);
  const authDetour = useMemo(() => hasPendingCopyReturn(location), [location]);
  const [completed, setCompleted] = useState<{
    scope: string | null;
    entry: string;
    claim: WorkspaceTabClaim;
    signal: AbortSignal;
  } | null>(null);
  const [attemptEntry, setAttemptEntry] = useState<string | null>(null);
  const [failedEntry, setFailedEntry] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const owner = useRef<{ scope: string | null; lifetime: AbortController } | null>(null);

  useEffect(
    () => () => {
      if (owner.current?.scope === scope) {
        owner.current.lifetime.abort();
        owner.current = null;
      }
    },
    [scope]
  );

  useEffect(() => {
    if (id === null || accessEpoch === null) return;
    const lifetime = new AbortController();
    let committed = false;
    let replacing = false;
    const identityCurrent = () =>
      authSession.getIdentity().epoch === accessEpoch && authSession.getUserId() === scope && !isPasswordChangeRequired();
    const attemptCurrent = () => !lifetime.signal.aborted && router.state.location.key === location.key && identityCurrent();
    const hasAccess = () => scope === null || authSession.hasUsableAccessToken();
    const isCurrent = () => attemptCurrent() && hasAccess();
    const params = new URLSearchParams(location.search);
    params.delete(WORKSPACE_COPY_QUERY_KEY);
    const search = params.size ? `?${params}` : "";
    const clean = { pathname: location.pathname, search, hash: location.hash };
    const isReplacement = (next: Location) =>
      next.state?.[COPY_ENTRY_KEY] === location.key &&
      next.pathname === clean.pathname &&
      next.search === search &&
      next.hash === clean.hash;
    let prepared: WorkspaceTabClaim | null = null;

    // Let the router commit the clean entry before FileBrowser can reconcile the saved route.
    const unsubscribe = router.subscribe(({ location: next }) => {
      if (committed || next.key === location.key) return;
      if (replacing && prepared && !lifetime.signal.aborted && identityCurrent() && hasAccess() && isReplacement(next)) {
        prepared.finishCopy();
        committed = true;
        owner.current?.lifetime.abort();
        owner.current = { scope, lifetime };
        setCompleted({ scope, entry: location.key, claim: prepared, signal: lifetime.signal });
      } else {
        lifetime.abort();
      }
    });

    setAttemptEntry(location.key);
    setFailedEntry(null);
    async function launch(copyId: string) {
      try {
        if (!attemptCurrent()) return;
        if (!hasAccess()) await authSession.refreshIfNeeded({ signal: lifetime.signal });
        if (!attemptCurrent()) return;
        const needsLogin = scope === null ? await isAuthRequired() : !hasAccess();
        if (!attemptCurrent()) return;
        if (needsLogin) {
          await router.navigate(loginPath(location.pathname + location.search), { replace: true });
          return;
        }
        prepared = await claimWorkspaceTabs(scope, EMPTY_WORKSPACE_ROUTE, lifetime.signal, { copy: { id: copyId, isCurrent } });
        if (!isCurrent()) {
          if (attemptCurrent()) setFailedEntry(location.key);
          return;
        }
        replacing = true;
        await router.navigate(clean, {
          replace: true,
          state: { ...location.state, [COPY_ENTRY_KEY]: location.key },
        });
        if (!committed && isReplacement(router.state.location)) {
          // Clearance can change just as the clean entry commits. Keep the unconsumed launch retryable.
          lifetime.abort();
          await router.navigate(location, { replace: true, state: location.state });
        }
      } catch (error) {
        if (attemptCurrent()) {
          logger.warn("Cannot complete the workspace copy launch; retry to resume", { error, retryCount }, "browser");
          setFailedEntry(location.key);
        }
      } finally {
        if (!committed) lifetime.abort();
      }
    }
    void launch(id);

    return () => {
      unsubscribe();
      if (!committed) lifetime.abort();
    };
  }, [accessEpoch, id, location, retryCount, router, scope]);

  const replacing = attemptEntry !== null && location.state?.[COPY_ENTRY_KEY] === attemptEntry && completed?.entry !== attemptEntry;
  const pending = id !== null || replacing;
  const claim = !pending && !authDetour && completed?.scope === scope && !completed.signal.aborted ? completed.claim : null;
  return {
    claim,
    pending,
    active: pending || authDetour || claim !== null,
    retry: failedEntry === location.key ? () => setRetryCount((count) => count + 1) : null,
  };
}
