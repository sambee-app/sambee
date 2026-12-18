import { createContext, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { type createBrowserRouter, useLocation } from "react-router-dom";
import { isAuthRequired } from "../../services/authConfig";
import { authSession } from "../../services/authSession";
import { logger } from "../../services/logger";
import { isPasswordChangeRequired } from "../../services/passwordChange";
import { type BrowseRouteState, WORKSPACE_COPY_QUERY_KEY } from "./routing";
import { claimWorkspaceTabs, FRESH_WORKSPACE_HISTORY_KEY, readFreshWorkspace, type WorkspaceTabClaim } from "./workspaceTabStorage";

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
  const [initialFresh] = useState(readFreshWorkspace);
  const [claimed, setClaimed] = useState<{ userScope: string | null; claim: WorkspaceTabClaim } | null>(null);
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
    void claimWorkspaceTabs(scope, currentRoute(), lifetime.signal, { fresh: initialFresh }).then((result) => {
      if (!lifetime.signal.aborted && userScope === authSession.getUserId()) setClaimed({ userScope, claim: result });
    });
    return () => lifetime.abort();
  }, [initialFresh, started, suspended, userScope, waitForAuth]);

  return !suspended && claimed?.userScope === userScope ? claimed.claim : null;
}

const COPY_ENTRY_KEY = "sambeeWorkspaceCopyEntry";

export function useWorkspaceCopyClaim(router: ReturnType<typeof createBrowserRouter>, accessEpoch: number | null) {
  const location = useLocation();
  const scope = useWorkspaceTabUserScope();
  const id = /^\/browse\/?$/i.test(location.pathname) ? new URLSearchParams(location.search).get(WORKSPACE_COPY_QUERY_KEY) : null;
  const [completed, setCompleted] = useState<{ scope: string | null; claim: WorkspaceTabClaim; signal: AbortSignal } | null>(null);
  const [attemptEntry, setAttemptEntry] = useState<string | null>(null);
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
      authSession.getIdentity().epoch === accessEpoch &&
      authSession.getUserId() === scope &&
      !isPasswordChangeRequired() &&
      (scope === null || authSession.hasUsableAccessToken());
    const entryCurrent = () => router.state.location.key === location.key;
    const isCurrent = () => !lifetime.signal.aborted && entryCurrent() && identityCurrent();
    const params = new URLSearchParams(location.search);
    params.delete(WORKSPACE_COPY_QUERY_KEY);
    const search = params.size ? `?${params}` : "";
    const clean = { pathname: location.pathname, search, hash: location.hash };
    let prepared: WorkspaceTabClaim | null = null;

    // Let the router commit the clean entry before FileBrowser can reconcile the saved route.
    const unsubscribe = router.subscribe(({ location: next }) => {
      if (committed || next.key === location.key) return;
      if (
        replacing &&
        prepared &&
        identityCurrent() &&
        next.state?.[COPY_ENTRY_KEY] === location.key &&
        next.pathname === clean.pathname &&
        next.search === search &&
        next.hash === clean.hash
      ) {
        prepared.finishCopy();
        committed = true;
        owner.current?.lifetime.abort();
        owner.current = { scope, lifetime };
        setCompleted({ scope, claim: prepared, signal: lifetime.signal });
      } else {
        lifetime.abort();
      }
    });

    setAttemptEntry(location.key);
    void (async () => {
      if (!isCurrent()) return;
      const tokenReady = scope !== null && authSession.hasUsableAccessToken();
      if (!tokenReady && (scope !== null || (await isAuthRequired()))) return;
      if (!isCurrent()) return;
      prepared = await claimWorkspaceTabs(scope, { left: null, right: null, activePaneId: "left" }, lifetime.signal, {
        copy: { id, isCurrent },
      });
      if (!isCurrent()) return;
      replacing = true;
      await router.navigate(clean, {
        replace: true,
        state: { ...location.state, [COPY_ENTRY_KEY]: location.key, [FRESH_WORKSPACE_HISTORY_KEY]: prepared.freshWorkspace },
      });
      if (!committed) lifetime.abort();
    })().catch((error: unknown) => {
      lifetime.abort();
      logger.warn("Cannot complete the workspace copy launch", { error }, "browser");
    });

    return () => {
      unsubscribe();
      if (!committed) lifetime.abort();
    };
  }, [accessEpoch, id, location, router, scope]);

  const claim = completed?.scope === scope && !completed.signal.aborted ? completed.claim : null;
  const replacing = !completed && attemptEntry !== null && location.state?.[COPY_ENTRY_KEY] === attemptEntry;
  return { claim, active: id !== null || replacing || claim !== null };
}
