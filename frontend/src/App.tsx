import { Alert, Button, Container, ThemeProvider } from "@mui/material";
import CssBaseline from "@mui/material/CssBaseline";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  createBrowserRouter,
  createRoutesFromElements,
  Navigate,
  Outlet,
  Route,
  RouterProvider,
  useLocation,
  useMatch,
  useOutletContext,
} from "react-router-dom";
import AppUpdatePrompt from "./components/AppUpdatePrompt";
import ErrorBoundary from "./components/ErrorBoundary";
import { SettingsCategoryContent } from "./components/Settings/SettingsCategoryContent";
import { SettingsLayout } from "./components/Settings/SettingsLayout";
import { SETTINGS_CATEGORY_ORDER, SETTINGS_ROUTE_BY_CATEGORY, type SettingsCategory } from "./components/Settings/settingsNavigation";
import { useSettingsAccess } from "./components/Settings/useSettingsAccess";
import { useBackendRecoveryMonitor } from "./hooks/useBackendRecoveryMonitor";
import { useDraftRecoveryCleanup } from "./hooks/useDraftRecoveryCleanup";
import { useFocusTrap } from "./hooks/useFocusTrap";
import { translate } from "./i18n";
import { CompanionSettingsSync } from "./i18n/CompanionSettingsSync";
import { LocalePreferencesProvider } from "./i18n/LocalePreferencesProvider";
import { parseBrowseRoute } from "./pages/FileBrowser/routing";
import { useWorkspaceCopyClaim, useWorkspaceTabClaim, WorkspaceTabClaimContext } from "./pages/FileBrowser/useWorkspaceTabClaim";
import {
  readFreshWorkspace,
  readWorkspacePageIds,
  stampFreshWorkspace,
  stampWorkspacePageHistory,
} from "./pages/FileBrowser/workspaceTabStorage";
import PasswordChange, { PasswordChangeGate } from "./pages/PasswordChange";
import { authSession } from "./services/authSession";
import { useBackendAvailability } from "./services/backendAvailability";
import { emitBackendRecoveryConfirmed, emitBackendRecoveryReconnect } from "./services/backendRecoveryEvents";
import { LOGIN_PATH, OIDC_CALLBACK_PATH, requiresExplicitSignIn } from "./services/oidcAuth";
import { PASSWORD_CHANGE_PATH } from "./services/passwordChange";
import { SambeeThemeProvider, useSambeeTheme } from "./theme";

// Lazy load route components for better code splitting
const Login = lazy(() => import("./pages/Login"));
const OidcCallback = lazy(() => import("./pages/OidcCallback"));
const FileBrowser = lazy(() => import("./pages/FileBrowser"));
/** Production builds do not contain this page. */
const BaseTablePreview = import.meta.env.DEV ? lazy(() => import("./bases/dev/BaseTablePreview")) : null;

function SettingsRoutePage({ item }: { item: SettingsCategory }) {
  const { isAdmin } = useSettingsAccess();
  return <SettingsCategoryContent item={item} isAdmin={isAdmin} />;
}

function ProtectedRoutes() {
  const { ready, onAccess, copyPending, retryCopy } = useOutletContext<{
    ready: boolean;
    onAccess: (epoch: number | null) => void;
    copyPending: boolean;
    retryCopy: (() => void) | null;
  }>();
  return (
    <PasswordChangeGate ready={ready} onAccess={onAccess}>
      {copyPending ? (
        <Container maxWidth="sm" sx={{ py: 4 }}>
          {retryCopy ? (
            <>
              <Alert severity="error">{translate("auth.passwordChange.checkFailed")}</Alert>
              <Button onClick={retryCopy}>{translate("common.actions.retry")}</Button>
            </>
          ) : (
            <div role="status">{translate("app.loading")}</div>
          )}
        </Container>
      ) : undefined}
    </PasswordChangeGate>
  );
}

//
// AppContent
//

/**
 * Inner app component that uses the theme
 */
function AppContent() {
  const { muiTheme } = useSambeeTheme();
  const appRef = useRef<HTMLDivElement>(null);
  const [authBootstrapComplete, setAuthBootstrapComplete] = useState(authSession.isBootstrapComplete());
  const [accessEpoch, setAccessEpoch] = useState<number | null>(null);
  const backendAvailability = useBackendAvailability();
  const location = useLocation();
  const browseMatch = useMatch("/browse/:targetType/:targetId/*");
  const browseIndex = useMatch("/browse");
  const settingsMatch = useMatch("/settings/*");
  const shouldStartWorkspace =
    location.pathname === "/" || Boolean(browseMatch || browseIndex) || (settingsMatch !== null && readWorkspacePageIds().length > 0);
  const copy = useWorkspaceCopyClaim(router, accessEpoch);
  const ordinaryClaim = useWorkspaceTabClaim(
    parseBrowseRoute({
      targetType: browseMatch?.params.targetType,
      targetId: browseMatch?.params.targetId,
      path: browseMatch?.params["*"],
      searchParams: new URLSearchParams(location.search),
    }),
    shouldStartWorkspace && !copy.active,
    true,
    copy.active
  );
  const workspaceClaim = copy.claim ?? ordinaryClaim;

  // biome-ignore lint/correctness/useExhaustiveDependencies: each router entry needs the page ID, even when the owner is unchanged
  useLayoutEffect(() => {
    if (workspaceClaim?.pageId) {
      stampWorkspacePageHistory([workspaceClaim.pageId, ...readWorkspacePageIds().filter((id) => id !== workspaceClaim.pageId)]);
    } else {
      stampWorkspacePageHistory();
    }
  }, [location, workspaceClaim]);

  useLayoutEffect(() => {
    const stampFreshMarker = () => stampFreshWorkspace(readFreshWorkspace());
    stampFreshMarker();
    return router.subscribe(stampFreshMarker);
  }, []);

  useFocusTrap(appRef);
  useDraftRecoveryCleanup();

  useEffect(() => {
    const unsubscribe = authSession.subscribeToBootstrap(() => setAuthBootstrapComplete(true));
    if (requiresExplicitSignIn()) authSession.completeLoginBootstrap();
    else void authSession.bootstrap().finally(() => setAuthBootstrapComplete(true));
    return unsubscribe;
  }, []);

  useBackendRecoveryMonitor({
    status: backendAvailability.status,
    onReconnectNow: (reason) => {
      emitBackendRecoveryReconnect(reason);
    },
    onRecovered: (reason, availabilityChanged) => {
      emitBackendRecoveryConfirmed(reason, availabilityChanged);
    },
  });

  return (
    <ThemeProvider theme={muiTheme}>
      <CssBaseline />
      <AppUpdatePrompt />
      <CompanionSettingsSync />
      <div ref={appRef}>
        <Suspense fallback={<div>{translate("app.loading")}</div>}>
          <WorkspaceTabClaimContext.Provider value={workspaceClaim}>
            <Outlet
              context={{ ready: authBootstrapComplete, onAccess: setAccessEpoch, copyPending: copy.pending, retryCopy: copy.retry }}
            />
          </WorkspaceTabClaimContext.Provider>
        </Suspense>
      </div>
    </ThemeProvider>
  );
}

//
// App
//

const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={<AppContent />}>
      <Route path={LOGIN_PATH} element={<Login />} />
      <Route path={OIDC_CALLBACK_PATH} element={<OidcCallback />} />
      <Route path={PASSWORD_CHANGE_PATH} element={<PasswordChange />} />
      {BaseTablePreview && <Route path="/dev/bases" element={<BaseTablePreview />} />}
      <Route element={<ProtectedRoutes />}>
        <Route path="/browse/:targetType/:targetId/*" element={<FileBrowser />} />
        <Route path="/browse" element={<FileBrowser />} />
        <Route path="/settings" element={<SettingsLayout />}>
          <Route index element={<Navigate to="/settings/appearance" replace />} />
          {SETTINGS_CATEGORY_ORDER.map((item) => (
            <Route
              key={item}
              path={SETTINGS_ROUTE_BY_CATEGORY[item].slice("/settings/".length)}
              element={<SettingsRoutePage item={item} />}
            />
          ))}
          <Route path="sessions" element={<Navigate to="/settings/account" replace />} />
          <Route path="preferences" element={<Navigate to="/settings/appearance" replace />} />
          <Route path="connections/smb" element={<Navigate to="/settings/connections" replace />} />
        </Route>
        <Route path="/" element={<Navigate to="/browse" replace />} />
      </Route>
      <Route path="*" element={null} />
    </Route>
  )
);

function App() {
  return (
    <ErrorBoundary>
      <LocalePreferencesProvider>
        <SambeeThemeProvider>
          <RouterProvider router={router} />
        </SambeeThemeProvider>
      </LocalePreferencesProvider>
    </ErrorBoundary>
  );
}

export default App;
