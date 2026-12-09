const API_PATH_SUFFIX = "/api";

export function getSambeeServerUrl(apiBaseUrl: string | undefined): string {
  if (!apiBaseUrl || apiBaseUrl === API_PATH_SUFFIX) {
    return window.location.origin;
  }

  const resolvedUrl = new URL(apiBaseUrl, window.location.origin);
  const normalizedPath = resolvedUrl.pathname.replace(/\/+$/, "");

  if (normalizedPath === API_PATH_SUFFIX) {
    resolvedUrl.pathname = "";
  } else if (normalizedPath.endsWith(API_PATH_SUFFIX)) {
    resolvedUrl.pathname = normalizedPath.slice(0, -API_PATH_SUFFIX.length) || "/";
  }

  resolvedUrl.search = "";
  resolvedUrl.hash = "";
  return resolvedUrl.toString().replace(/\/$/, "");
}

export function getCurrentSambeeServerUrl(): string {
  const baseUrl = import.meta.env["VITE_API_URL"] || (import.meta.env.MODE === "test" ? "http://localhost:3000/api" : "/api");
  return getSambeeServerUrl(baseUrl);
}

export function normalizeSambeeServerUrl(value: string): string {
  return getSambeeServerUrl(value);
}
